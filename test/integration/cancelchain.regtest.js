// N-01, гибридное решение: предподписанная цепочка отмен.
//
// Главное утверждение теста: наблюдатель (watchtower) обходится БЕЗ ключа.
// Ему хватает bundle с готовыми байтами. Компрометация наблюдателя не даёт
// атакующему ничего — украсть он не может, а опубликовать отмену безвредно.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'); const path = require('path'); const os = require('os');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault, checksumOf } = require('../../src/vault/covenant/lifecycle.js');
const { verifyChain, ChainError } = require('../../src/vault/covenant/chain.js');
const { buildUnvaultSpend } = require('../../src/vault/covenant/transitions.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const LEVEL = 'TEST_FAST', DEPTH = 2;
const net = NETWORKS[NETKEY];
// Адрес узла: AV_RPC_URL важнее карточки — его задаёт scripts/with_regtest.sh от
// выбранного порта. Без этого тест шёл на порт из карточки и при параллельном
// прогоне разговаривал с ЧУЖИМ узлом (найдено в раунде 7).
const RPC = process.env.AV_RPC_URL || net.rpc, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(w ? RPC + 'wallet/av' : RPC, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
const mkKey = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

(async () => {
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-chain-'));
  const userAddr = await rpc('getnewaddress', [], true);

  const fund = async (address) => {
    const raw = await rpc('createrawtransaction', [[], [{ [address]: 1.0 }]]);
    const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
    const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
    const dec = await rpc('decoderawtransaction', [signed.hex]);
    const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
    return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
  };

  const created = await withSetupSigners(DEPTH + 1, ss => createVault({ anchorPub: ANCHOR_KEY.pub,
    dir, netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
    revault, mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 },
    signers: ss, fund, chainDepth: DEPTH }));

  const chain = created.bundle.presigned.chain;
  say(chain && chain.levels.length === DEPTH + 1,
      `цепочка построена: ${DEPTH} предподписанных отмен, ${DEPTH + 1} сейфов`,
      chain.levels.map(l => l.vault.address.slice(0, 14) + '…').join(' → '));

  // Ключевое свойство: в bundle нет ни одного приватного ключа.
  const blob = JSON.stringify(created.bundle);
  const leaks = [hex.encode(revault.priv), hex.encode(main.priv), hex.encode(pult.priv)]
    .filter(k => blob.includes(k));
  say(leaks.length === 0, 'в bundle нет ни одного приватного ключа',
      'наблюдателю достаточно готовых байтов — ключ revault уходит в холод');

  await rpc('sendrawtransaction', [created.bundle.funding.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  say(true, 'сейф пополнен', created.vault.p.address);

  // Наблюдатель работает с КОПИЕЙ bundle в чистом каталоге и больше ни с чем.
  const watch = fs.mkdtempSync(path.join(os.tmpdir(), 'av-watch-'));
  fs.copyFileSync(path.join(dir, 'bundle.json'), path.join(watch, 'bundle.json'));
  fs.copyFileSync(path.join(dir, 'READY'), path.join(watch, 'READY'));
  const wt = loadVault(watch);
  say(true, 'наблюдатель загрузил bundle и проверил цепочку', `${watch}`);

  // ── РЕГРЕССИЯ B-4 (мутант M19) ──────────────────────────────────────────
  // Находка B-4: подписи предподписанных отмен проверялись только в момент
  // создания. Свидетель не входит в txid, поэтому испорченная подпись не рвала
  // ни одну связь — bundle с НЕРАБОЧЕЙ цепочкой отмен грузился как READY, и
  // владелец узнавал об этом ровно тогда, когда отмена нужна.
  // Мутационный прогон показал, что исправление не проверял ни один тест.
  // Атакующий здесь сильный: он пересчитывает контрольную сумму, то есть
  // ловит его именно проверка подписи, а не целостность файла.
  console.log('\n══ Повреждение цепочки отмен (регрессия B-4) ══\n');
  {
    const tamper = (tag, mutateWitness) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), `av-b4-${tag}-`));
      const b = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
      const L = b.presigned.chain.levels.find(x => x.cancel);
      if (!L) return null;
      const t = btc.RawTx.decode(hex.decode(L.cancel.raw));
      mutateWitness(t);
      L.cancel.raw = hex.encode(btc.RawTx.encode(t));
      const { checksum, ...rest } = b;                    // атакующий пересчитал сумму
      const fixed = { ...rest, checksum: checksumOf(rest) };
      fs.writeFileSync(path.join(d, 'bundle.json'), JSON.stringify(fixed));
      fs.writeFileSync(path.join(d, 'READY'), JSON.stringify({ checksum: fixed.checksum }));
      return d;
    };
    const expectCode = (label, d, code) => {
      if (!d) { say(false, label, 'в bundle нет ни одной отмены — проверять нечего'); return; }
      let err = null;
      try { loadVault(d); } catch (e) { err = e; }
      say(err && err.code === code, label,
          err ? `${err.name}/${err.code}` : 'bundle загрузился как READY — цепочка отмен нерабочая');
    };
    // txid отмены при этом НЕ меняется: свидетель в него не входит.
    const dSig = tamper('sig', t => { t.witnesses[0][0][10] ^= 0xff; });
    expectCode('испорченная подпись отмены ловится при загрузке', dSig, 'CANCEL_BAD_SIGNATURE');
    const dLeaf = tamper('leaf', t => { t.witnesses[0][1] = Uint8Array.from([0x51]); });
    expectCode('подменённый тапскрипт в свидетеле отмены ловится', dLeaf, 'CANCEL_WITNESS');
    const dEmpty = tamper('empty', t => { t.witnesses[0] = [new Uint8Array(64)]; });
    expectCode('обрезанный свидетель отмены ловится', dEmpty, 'CANCEL_WITNESS');
  }

  console.log('\n══ Атака и отмена, уровень за уровнем ══\n');
  for (let i = 0; i < DEPTH; i++) {
    const L = wt.bundle.presigned.chain.levels[i];
    const next = wt.bundle.presigned.chain.levels[i + 1];

    // Атакующий с main+pult публикует единственное, что может, — переход.
    await rpc('sendrawtransaction', [L.transition.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);
    say(true, `уровень ${i}: атакующий опубликовал переход в UNVAULT`, L.transition.txid);

    // Пока вход ЖИВ: подмена получателя должна отвергаться подписью,
    // а не тем, что выход уже потрачен. Проверяем именно причину.
    if (i === 0) {
      const t = btc.Transaction.fromRaw(hex.decode(L.cancel.raw), { allowUnknownOutputs: true });
      const i0 = t.getInput(0);
      const t2 = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
      t2.addInput({ txid: i0.txid, index: i0.index, sequence: i0.sequence,
                    witnessUtxo: { script: wt.unvault.p.script, amount: BigInt(L.transition.carried) } });
      t2.addOutput({ script: btc.OutScript.encode(btc.Address(net).decode(userAddr)),
                     amount: BigInt(L.cancel.amount) });
      t2.updateInput(0, { finalScriptWitness: i0.finalScriptWitness });
      const [bad] = await rpc('testmempoolaccept', [[hex.encode(t2.extract())]]);
      const reason = bad['reject-reason'] || '';
      say(!bad.allowed && /script|Schnorr/i.test(reason),
          'подмена получателя в предподписанной отмене отвергнута ПОДПИСЬЮ',
          `вход ещё не потрачен, причина: ${reason}`);
    }

    // Наблюдатель публикует готовые байты. Никаких ключей.
    const [acc] = await rpc('testmempoolaccept', [[L.cancel.raw]]);
    say(!!acc.allowed, `уровень ${i}: предподписанная отмена принята узлом`,
        acc['reject-reason'] || 'принята');
    await rpc('sendrawtransaction', [L.cancel.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);

    // Средства обязаны оказаться в сейфе следующего уровня, а не где угодно.
    const scan = await rpc('scantxoutset', ['start', [{ desc: `addr(${next.vault.address})` }]]);
    const found = scan.unspents.find(u => u.txid === L.cancel.txid && u.vout === 0);
    say(!!found, `уровень ${i}: средства вернулись в сейф уровня ${i + 1}`,
        found ? `${next.vault.address} ← ${found.amount} BTC` : 'выход не найден');
  }

  console.log('\n══ Терминальное состояние цепочки ══\n');
  {
    const last = wt.bundle.presigned.chain.levels[DEPTH];
    await rpc('sendrawtransaction', [last.transition.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);
    const utxo = { txid: last.transition.txid, vout: 0, amount: BigInt(last.transition.carried) };

    // Замечание 2. Главное про конец цепочки: средства НЕ запираются.
    // Терминальное состояние тратится обычными ключами владельца, ни один
    // из которых не уничтожался.
    const free = buildUnvaultSpend({
      unvaultState: wt.unvault, path: 'cancel',
      utxo: { ...utxo, confirmations: 0 },
      toAddress: userAddr, sendAmount: 'all', feeSats: 1200n,
      keys: { revault }, network: net });
    const [accFree] = await rpc('testmempoolaccept', [[free.raw]]);
    say(!!accFree.allowed, 'терминальное состояние: отмена по revault доступна сразу',
        'аварийный вариант; ключ приходится доставать из холода');

    // ── утечка bundle: что может тот, у кого ТОЛЬКО байты ──
    const leakKeys = { main: mkKey(), pult: mkKey(), revault: mkKey() };
    for (const [path, keys] of [['normal', { main: leakKeys.main, pult: leakKeys.pult }],
                                ['cancel', { revault: leakKeys.revault }],
                                ['deviceLoss', { main: leakKeys.main }]]) {
      let built = null, err = null;
      try {
        built = buildUnvaultSpend({ unvaultState: wt.unvault, path,
          utxo: { ...utxo, confirmations: wt.bundle.P },
          toAddress: userAddr, sendAmount: 'all', feeSats: 1200n, keys, network: net });
      } catch (e) { err = e; }
      if (err) {
        say(err.code === 'WRONG_KEY', `утечка bundle: путь «${path}» не собирается чужими ключами`,
            `${err.code}: построитель сверяет ключ с байтами скрипта`);
      } else {
        const [r] = await rpc('testmempoolaccept', [[built.raw]]);
        say(!r.allowed, `утечка bundle: путь «${path}» отвергается узлом`, r['reject-reason'] || '');
      }
    }
    say(true, 'ВЫВОД: утечка bundle — это griefing, а не кража',
        'обладатель байтов может опубликовать переход или отмену и тем самым\n' +
        '       поднять шум и потратить комиссию, но увести средства не может:\n' +
        '       все пути наружу требуют ключей, которых в bundle нет.');

    // Догоняем N и тратим штатным путём: конец цепочки не тупик.
    await rpc('generatetoaddress', [wt.bundle.N, userAddr], true);
    const normal = buildUnvaultSpend({
      unvaultState: wt.unvault, path: 'normal',
      utxo: { ...utxo, confirmations: wt.bundle.N },
      toAddress: userAddr, sendAmount: 'all', feeSats: 1200n,
      keys: { main, pult }, network: net });
    const txid = await rpc('sendrawtransaction', [normal.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);
    const conf = await rpc('getrawtransaction', [txid, true]);
    say(conf.confirmations >= 1,
        'средства с конца цепочки выведены штатным путём main+pult',
        'уничтоженные эфемерные ключи для этого не нужны — тупика нет');
  }

  console.log('\n══ Отрицательные проверки ══\n');
  {
    // Разорванная цепочка не проходит проверку.
    const broken = JSON.parse(JSON.stringify(created.bundle.presigned.chain));
    broken.levels[1].from.txid = 'ff'.repeat(32);
    let err = null;
    try { verifyChain(broken, { unvaultScriptHex: hex.encode(created.unvault.p.script), netKey: NETKEY, anchorPub: ANCHOR_KEY.pub }); }
    catch (e) { err = e; }
    say(err instanceof ChainError && err.code === 'LINK_BROKEN', 'разорванная цепочка ловится проверкой',
        err ? `${err.code}: ${err.message}` : 'ошибки не было');

    // Связность проверяется в ОБЕ стороны: и «вход уровня = выход предыдущей
    // отмены», и «переход подписан на свой outpoint».
    const broken2 = JSON.parse(JSON.stringify(created.bundle.presigned.chain));
    broken2.levels[0].from.vout = 7;
    let err2 = null;
    try { verifyChain(broken2, { unvaultScriptHex: hex.encode(created.unvault.p.script), netKey: NETKEY, anchorPub: ANCHOR_KEY.pub }); }
    catch (e) { err2 = e; }
    say(err2 instanceof ChainError && err2.code === 'LINK_BROKEN',
        'подмена outpoint нулевого уровня тоже ловится', err2 ? err2.code : 'ошибки не было');

    const broken3 = JSON.parse(JSON.stringify(created.bundle.presigned.chain));
    broken3.levels[1].vault.script = '51' + '00'.repeat(33);
    let err3 = null;
    try { verifyChain(broken3, { unvaultScriptHex: hex.encode(created.unvault.p.script), netKey: NETKEY, anchorPub: ANCHOR_KEY.pub }); }
    catch (e) { err3 = e; }
    say(err3 instanceof ChainError && err3.code === 'CANCEL_DEST',
        'подмена адреса следующего сейфа ловится', err3 ? err3.code : 'ошибки не было');

    // Якорь у отмены обязателен (REPORT_22): отмена без якоря или с чужим
    // «якорем» не проходит проверку — иначе разгон CPFP был бы невозможен.
    const L0c = created.bundle.presigned.chain.levels[0];
    say(L0c.cancel.anchorVout === 1 && BigInt(L0c.cancel.anchor) > 0n,
        'у отмены есть якорный выход', `${L0c.cancel.anchor} сат`);
    const stripAnchor = (raw) => {
      const t = btc.RawTx.decode(hex.decode(raw));
      t.outputs = t.outputs.slice(0, 1);
      return hex.encode(btc.RawTx.encode(t));
    };
    const broken4 = JSON.parse(JSON.stringify(created.bundle.presigned.chain));
    broken4.levels[0].cancel.raw = stripAnchor(broken4.levels[0].cancel.raw);
    let err4 = null;
    try { verifyChain(broken4, { unvaultScriptHex: hex.encode(created.unvault.p.script), netKey: NETKEY, anchorPub: ANCHOR_KEY.pub }); }
    catch (e) { err4 = e; }
    say(err4 instanceof ChainError && err4.code === 'CANCEL_SHAPE',
        'отмена без якоря не проходит проверку', err4 ? err4.code : 'ошибки не было');
    const broken5 = JSON.parse(JSON.stringify(created.bundle.presigned.chain));
    {
      const t = btc.RawTx.decode(hex.decode(broken5.levels[0].cancel.raw));
      t.outputs[1].amount = t.outputs[1].amount + 1n;    // не тот номинал якоря
      broken5.levels[0].cancel.raw = hex.encode(btc.RawTx.encode(t));
    }
    let err5 = null;
    try { verifyChain(broken5, { unvaultScriptHex: hex.encode(created.unvault.p.script), netKey: NETKEY, anchorPub: ANCHOR_KEY.pub }); }
    catch (e) { err5 = e; }
    say(err5 instanceof ChainError && (err5.code === 'CANCEL_ANCHOR' || err5.code === 'FEE_MISMATCH'),
        'подменённый якорь отмены ловится', err5 ? err5.code : 'ошибки не было');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
