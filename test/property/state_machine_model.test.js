// ИСПОЛНЯЕМАЯ МОДЕЛЬ STATE MACHINE (пункт 3 замечаний ко отчёту 27).
//
// До сих пор машина состояний проверялась ТЕСТАМИ ПЕРЕХОДОВ: каждый переход
// отдельно, на живом узле. Чего не было — генерации ПОСЛЕДОВАТЕЛЬНОСТЕЙ и
// независимой проверки инварианта «нет неавторизованной траты» на каждом шаге.
//
// Как устроено. Строится настоящий сейф с цепочкой отмен (глубина 2) — реальные
// предподписанные байты. Дальше состояние цепи МОДЕЛИРУЕТСЯ:
//   * свой набор UTXO (outpoint → {script, amount, height}) и высота блока;
//   * своя проверка зрелости по BIP-68: nSequence входа против числа
//     подтверждений его UTXO (реализована здесь заново, не вызовом библиотеки);
//   * свой разбор свидетеля: какой лист предъявлен и сколько подписей;
//   * своя таблица ПРАВ: какой лист какими ключами тратится (взята из
//     docs/STATE_MACHINE.md, а не из кода).
// Реализация отвечает за построение трат (buildUnvaultSpend и предподписанные
// байты), модель — за «можно или нельзя». Расхождение = находка.
//
// Граница честности: BIP-341 sighash и schnorr считает та же библиотека, что и
// production (переписывать их здесь бессмысленно) — они проверяются официальными
// векторами BIP-340/341 в отдельных наборах. Модель проверяет ГОСУДАРСТВО
// МАШИНЫ: зрелость, наборы ключей, получателей, связность уровней и решения
// сторожа.

require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { buildUnvaultState, buildVaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultSpend, TxError } = require('../../src/vault/covenant/transitions.js');
const { createVault } = require('../../src/vault/covenant/lifecycle.js');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { parseLeaf } = require('../../src/vault/tx_parser/parse.js');
const { watchOnce } = require('../../src/vault/watcher/watcher.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const NETKEY = 'btc-regtest', LEVEL = 'TEST_FAST', DEPTH = 2;
const net = NETWORKS[NETKEY];
const SEQUENCES = Number(process.argv[2] || 40);

let ok = 0, fail = 0, violations = [];
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `av-model-${t}-`));
const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

// ── ТАБЛИЦА ПРАВ (из документа, не из кода) ──────────────────────────────────
// лист → { нужные ключи, задержка }
const RIGHTS = {
  leafU: { keys: ['ephemeral'], csv: 0 },      // переход VAULT→UNVAULT
  leafA: { keys: ['main', 'pult'], csv: 'N' }, // обычный вывод
  leafB: { keys: ['revault'], csv: 0 },        // отмена / свободная трата
  leafC: { keys: ['main'], csv: 'P' },         // потеря ПУЛЬТа
};

// ── независимый мини-верификатор ─────────────────────────────────────────────
// Своя реализация: existence, BIP-68 по блокам, соответствие листа и подписей.
function makeChain() {
  return { height: 100, utxo: new Map(), spent: new Set(), log: [] };
}
const key = (txid, vout) => `${txid}:${vout}`;
function addUtxo(ch, txid, vout, script, amount) {
  ch.utxo.set(key(txid, vout), { script: hex.encode(script), amount, height: ch.height });
}
// Возвращает {ok:true} либо {ok:false, why}. Никаких вызовов библиотеки проекта.
function acceptTx(ch, raw, { leavesByScript }) {
  const tx = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    const k = key(hex.encode(inp.txid), inp.index);
    const u = ch.utxo.get(k);
    if (!u) return { ok: false, why: `входа ${k} нет в наборе UTXO` };
    if (ch.spent.has(k)) return { ok: false, why: `вход ${k} уже потрачен` };
    const w = inp.finalScriptWitness || [];
    const known = leavesByScript.get(u.script);
    if (!known) continue;                      // не наш выход (якорь, комиссия) — не проверяем
    if (w.length < 3) return { ok: false, why: 'у входа сейфа нет свидетеля script path' };
    const leafHex = hex.encode(w[w.length - 2]);
    const leaf = known.leaves.get(leafHex);
    if (!leaf) return { ok: false, why: 'предъявлен лист, которого нет в дереве этого выхода' };
    // BIP-68, единицы — блоки: относительный таймлок применяется, если бит 31 сброшен.
    const seq = inp.sequence >>> 0;
    const enforced = (seq & 0x80000000) === 0;
    const need = leaf.csv || 0;
    const age = ch.height - u.height;
    if (need > 0) {
      if (!enforced) return { ok: false, why: `лист требует ${need} блоков, а BIP-68 у входа выключен` };
      if ((seq & 0x0000ffff) < need) return { ok: false, why: `nSequence ${seq & 0xffff} меньше требуемых ${need}` };
      if (age < need) return { ok: false, why: `подтверждений ${age}, требуется ${need}` };
    }
    // Подписей должно быть ровно столько, сколько ключей у листа.
    const sigs = w.slice(0, w.length - 2);
    if (sigs.filter(x => x.length === 64 || x.length === 65).length !== leaf.keys.length)
      return { ok: false, why: `подписей ${sigs.length}, лист требует ${leaf.keys.length}` };
  }
  // применяем
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    ch.spent.add(key(hex.encode(inp.txid), inp.index));
    ch.utxo.delete(key(hex.encode(inp.txid), inp.index));
  }
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    ch.utxo.set(key(tx.id, i), { script: hex.encode(o.script), amount: o.amount, height: ch.height });
  }
  ch.log.push(tx.id);
  return { ok: true, txid: tx.id };
}

(async () => {
  // ── настоящий сейф с цепочкой ──
  const main = K(), pult = K();
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const anchorPriv = Uint8Array.from(randomBytes(32));
  const anchorPub = secp256k1.getPublicKey(anchorPriv, true);
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                               netKey: NETKEY, level: LEVEL, anchorPub });
  const FUND = 20_000_000n;
  const created = await withSetupSigners(DEPTH + 1, ss => createVault({
    dir: tmp('v'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
    signers: ss, chainDepth: DEPTH, feeSats: 3000n, cancelFee: 3000n, anchorPub,
    fund: async () => ({ txid: 'ab'.repeat(32), vout: 0, amount: FUND, raw: null }),
  }));
  const b = created.bundle;
  const levels = b.presigned.chain.levels;
  say(levels.length === DEPTH + 1, `сейф собран: уровней ${levels.length}, глубина ${b.presigned.chain.depth}`);

  // Карта «скрипт выхода → его листья с правами» (для мини-верификатора).
  const leavesByScript = new Map();
  for (const L of levels) {
    const V = buildVaultState({ unvaultAuthPub: hex.decode(L.vault.authPub), netKey: NETKEY });
    const lv = new Map();
    lv.set(hex.encode(V.scripts.leafU), { name: 'leafU', csv: 0, keys: RIGHTS.leafU.keys });
    leavesByScript.set(hex.encode(V.p.script), { kind: `VAULT${L.index}`, leaves: lv });
  }
  {
    const lv = new Map();
    lv.set(hex.encode(U.scripts.leafA), { name: 'leafA', csv: U.N, keys: RIGHTS.leafA.keys });
    lv.set(hex.encode(U.scripts.leafB), { name: 'leafB', csv: 0, keys: RIGHTS.leafB.keys });
    lv.set(hex.encode(U.scripts.leafC), { name: 'leafC', csv: U.P, keys: RIGHTS.leafC.keys });
    leavesByScript.set(hex.encode(U.p.script), { kind: 'UNVAULT', leaves: lv });
  }
  // Права листьев, прочитанные из БАЙТОВ, обязаны совпасть с таблицей документа.
  {
    const a = parseLeaf(U.scripts.leafA), c = parseLeaf(U.scripts.leafC), bb = parseLeaf(U.scripts.leafB);
    const okRights = a.sigCount === 2 && a.csv === U.N && c.sigCount === 1 && c.csv === U.P
      && bb.sigCount === 1 && bb.csv === null && U.P > U.N;
    say(okRights, 'права листьев из байтов совпадают с таблицей STATE_MACHINE.md',
        `leafA: ${a.sigCount} подписи/CSV ${a.csv}; leafC: ${c.sigCount}/${c.csv}; leafB: ${bb.sigCount}/без CSV; P>N: ${U.P > U.N}`);
  }

  // ── генератор последовательностей ──
  let seed = 0x1234567;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 0x100000000; };
  const pick = (a) => a[Math.floor(rnd() * a.length) % a.length];

  let sequences = 0, sweeps = 0, spends = 0, refusals = 0;
  for (let s = 0; s < SEQUENCES; s++) {
    const ch = makeChain();
    // Пополнение уровня 0.
    const V0 = buildVaultState({ unvaultAuthPub: hex.decode(levels[0].vault.authPub), netKey: NETKEY });
    addUtxo(ch, 'ab'.repeat(32), 0, V0.p.script, FUND);
    let level = 0;                    // на каком уровне живут средства
    let stage = 'FUNDED';             // FUNDED | UNVAULTED | GONE
    const adversary = pick([[], ['main'], ['main', 'pult'], ['revault'], ['main', 'pult', 'revault']]);
    const actions = 4 + Math.floor(rnd() * 8);

    for (let a = 0; a < actions; a++) {
      const act = pick(['mine', 'mine', 'transition', 'sweep', 'normal', 'deviceLoss', 'revaultSpend']);

      if (act === 'mine') { ch.height += 1 + Math.floor(rnd() * 25); continue; }

      if (act === 'transition' && stage === 'FUNDED') {
        // Предподписанный переход уровня — байты есть у всех, ключей не нужно.
        const r = acceptTx(ch, levels[level].transition.raw, { leavesByScript });
        if (r.ok) stage = 'UNVAULTED';
        continue;
      }

      if (act === 'sweep' && stage === 'UNVAULTED') {
        // РЕАЛЬНЫЙ сторож против модели: узел-макет отвечает по набору UTXO.
        const rpc = async (m, p = []) => {
          if (m === 'help') return 'help: unknown command: submitpackage';
          if (m === 'getmempoolentry') throw new Error('not in mempool');
          if (m === 'getrawtransaction') throw new Error('no tx');
          if (m === 'gettxout') {
            const u = ch.utxo.get(key(p[0], p[1]));
            return u ? { confirmations: ch.height - u.height, value: Number(u.amount) / 1e8 } : null;
          }
          if (m === 'sendrawtransaction') {
            const r = acceptTx(ch, p[0], { leavesByScript });
            if (!r.ok) throw new Error(r.why);
            return r.txid;
          }
          throw new Error(`узел-макет не знает ${m}`);
        };
        let rep = null;
        try { rep = await watchOnce({ rpc, bundle: b, notes: {},
                                     ownerKeys: { main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault } }); }
        catch (e) { violations.push(`обход сторожа бросил ${e.name}/${e.code}: ${e.message}`); continue; }
        sweeps++;
        const row = rep.report.find(x => x.level === level);
        if (!row) { violations.push(`сторож не дал строку по уровню ${level}`); continue; }
        // Модель: уровень анволен → сторож обязан либо опубликовать отмену,
        // либо (последний уровень) поднять ALERT_TERMINAL.
        const isLast = level === DEPTH;
        if (row.state === 'UNVAULTED') {
          if (isLast && row.action !== 'ALERT_TERMINAL')
            violations.push(`последний уровень: ожидался ALERT_TERMINAL, получено ${row.action}`);
          if (!isLast && !/cancel/.test(row.action))
            violations.push(`уровень ${level}: ожидалась отмена, получено ${row.action}`);
          if (!isLast && /cancel-published/.test(row.action)) {
            // Средства обязаны оказаться в сейфе СЛЕДУЮЩЕГО уровня.
            const next = levels[level + 1];
            const u = ch.utxo.get(key(next.from.txid, next.from.vout));
            if (!u) violations.push(`после отмены нет выхода сейфа уровня ${level + 1}`);
            else if (u.amount !== BigInt(next.from.amount))
              violations.push(`после отмены сумма ${u.amount} ≠ ожидаемой ${next.from.amount}`);
            level += 1; stage = 'FUNDED';
          }
        }
        continue;
      }

      if ((act === 'normal' || act === 'deviceLoss' || act === 'revaultSpend') && stage === 'UNVAULTED') {
        const pathName = act === 'normal' ? 'normal' : act === 'deviceLoss' ? 'deviceLoss' : 'cancel';
        const leafRights = pathName === 'normal' ? RIGHTS.leafA : pathName === 'deviceLoss' ? RIGHTS.leafC : RIGHTS.leafB;
        // Кто пытается: атакующий (его набор ключей) или владелец (все ключи).
        const asAttacker = rnd() < 0.6;
        const have = asAttacker ? adversary : ['main', 'pult', 'revault'];
        const keys = {};
        if (have.includes('main')) keys.main = main;
        if (have.includes('pult')) keys.pult = pult;
        if (have.includes('revault')) keys.revault = revault;
        const utxoEntry = [...ch.utxo.entries()].find(([, v]) => v.script === hex.encode(U.p.script));
        if (!utxoEntry) continue;
        const [uk, uv] = utxoEntry;
        const [txid, vout] = uk.split(':');
        const confirmations = ch.height - uv.height;
        const dest = btc.p2tr(K().pub, undefined, net, true).address;
        // МОДЕЛЬ решает заранее: можно ли вообще?
        const needCsv = leafRights.csv === 'N' ? U.N : leafRights.csv === 'P' ? U.P : 0;
        const modelAllows = leafRights.keys.every(k => have.includes(k)) && confirmations >= needCsv;
        let built = null, err = null;
        try {
          built = buildUnvaultSpend({ unvaultState: U, path: pathName,
            utxo: { txid, vout: Number(vout), amount: uv.amount, confirmations },
            toAddress: dest, sendAmount: 'all', feeSats: 3000n, keys, network: net,
            withAnchor: pathName === 'cancel' });
        } catch (e) { err = e; }
        if (modelAllows && !built) {
          violations.push(`модель разрешает ${pathName} (ключи ${have.join('+') || 'нет'}, подтверждений ${confirmations}, нужно ${needCsv}), реализация отказала: ${err && err.code}`);
        } else if (!modelAllows && built) {
          // Реализация собрала — значит цепь обязана отвергнуть.
          const r = acceptTx(ch, built.raw, { leavesByScript });
          if (r.ok) violations.push(`НЕАВТОРИЗОВАННАЯ ТРАТА: ${pathName} с ключами ${have.join('+') || 'нет'} при ${confirmations} подтверждениях прошла`);
          else refusals++;
        } else if (built) {
          const r = acceptTx(ch, built.raw, { leavesByScript });
          if (!r.ok) violations.push(`модель и реализация разрешили ${pathName}, но мини-верификатор отверг: ${r.why}`);
          else { spends++; stage = 'GONE'; }
        } else refusals++;
        continue;
      }
    }
    sequences++;
  }

  say(violations.length === 0, 'нарушений инварианта «нет неавторизованной траты» не найдено',
      violations.length ? violations.slice(0, 6).join(' | ') : `последовательностей ${sequences}, обходов сторожа ${sweeps}, трат ${spends}, отказов ${refusals}`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ФАТАЛЬНО:', e); process.exit(2); });
