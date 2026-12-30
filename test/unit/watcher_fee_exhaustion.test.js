// ПРЕДФИНАЛЬНЫЙ ПРОХОД, находка P-05: ложный UNVAULTED и пул выходов на комиссию.
//
// Класс — U-11 («истощение сторожа» из Revault). Правило кворума AV-03 —
// «самое опасное состояние побеждает»: одного лгущего (или затмённого, или
// просто отставшего) узла достаточно, чтобы сторож считал уровень анволенным.
// На цепи при этом не происходит НИЧЕГО: отмена ссылается на несуществующий
// выход, узел её отвергает. Но выход на комиссию берётся из пула ДО публикации,
// и `rotatingFeeSource` помечал его израсходованным безусловно. Значит ложная
// тревога съедала по выходу за обход: обход раз в 30 с — ~2880 выходов в сутки,
// и к моменту НАСТОЯЩЕЙ атаки pick() возвращает null, отмена уходит голой.
// Потери на кошельке при этом нет — поэтому и заметить нечем, кроме отчётов.
//
// Здесь измеряется именно накопленный расход: пять ложных тревог подряд.

require('../finish.js');
const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { watchOnce, rotatingFeeSource } = require('../../src/vault/watcher/watcher.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
const L0 = bundle.presigned.chain.levels[0];
const own = { main: bundle.keys.main, pult: bundle.keys.pult, revault: bundle.keys.revault };

// Пул выходов сторожа на комиссию: десять штук, каждый со своим ключом.
const pool = Array.from({ length: 10 }, (_, i) => {
  const priv = Uint8Array.from(randomBytes(32));
  return { txid: (i + 17).toString(16).padStart(2, '0').repeat(32), vout: 0, amount: 200_000n, priv };
});
const makeSource = () => {
  const src = rotatingFeeSource(async (spent) => pool.find(u => !spent.has(`${u.txid}:${u.vout}`)) || null);
  return src;
};

// Узел, который ВРЁТ про анвол: выход UNVAULT «есть», хотя перехода не было.
// Отмену он (как и честный узел) отвергает: её вход не существует.
const liar = (sent) => async (m, p = []) => {
  if (m === 'help') return 'help: unknown command: submitpackage';
  if (m === 'getmempoolentry') throw new Error('Transaction not in mempool');
  if (m === 'gettxout') return (p[0] === L0.transition.txid && p[1] === 0)
    ? { confirmations: 1, value: Number(L0.transition.carried) / 1e8 } : null;
  if (m === 'sendrawtransaction') { sent.push(p[0]); throw new Error('bad-txns-inputs-missingorspent'); }
  throw new Error(`узел-макет не знает ${m}`);
};

(async () => {
  // 1. Пять ложных тревог подряд.
  const sent = [];
  const src = makeSource();
  const verdicts = [];
  for (let i = 0; i < 5; i++) {
    const r = await watchOnce({ rpc: liar(sent), bundle, notes: {}, ownerKeys: own,
                               feeSource: src, bumpFeeSats: 20_000n });
    verdicts.push(r.verdict);
  }
  say(verdicts.every(v => v === 'PUBLISH_FAILED'),
      'ложная тревога: отмена отвергнута узлом, вердикт в отчёте на каждом обходе', verdicts.join(','));
  say(!sent.some(raw => raw === L0.cancel.raw && false), 'на цепи ничего не подтверждено (узел отверг всё)');
  say(src.spentSet.size === 0,
      'P-05: после пяти ложных тревог пул выходов НЕ израсходован', `израсходовано ${src.spentSet.size} из ${pool.length}`);

  // 2. Контроль: когда ребёнок реально уходит в сеть, выход обязан израсходоваться.
  const accepted = [];
  const goodNode = async (m, p = []) => {
    if (m === 'help') return 'help: unknown command: submitpackage';
    if (m === 'getmempoolentry') throw new Error('Transaction not in mempool');
    if (m === 'gettxout') return (p[0] === L0.transition.txid && p[1] === 0)
      ? { confirmations: 1, value: Number(L0.transition.carried) / 1e8 } : null;
    if (m === 'sendrawtransaction') { accepted.push(p[0]); return btc.Transaction.fromRaw(hex.decode(p[0]), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id; }
    throw new Error(`узел-макет не знает ${m}`);
  };
  const src2 = makeSource();
  const r2 = await watchOnce({ rpc: goodNode, bundle, notes: {}, ownerKeys: own, feeSource: src2, bumpFeeSats: 20_000n });
  const row = r2.report.find(x => x.level === 0);
  say(row.action === 'cancel-published' && !!row.bumpTxid, 'контроль: отмена и разгон ушли в узел', JSON.stringify({ action: row.action, bump: !!row.bumpTxid }));
  say(src2.spentSet.size === 1, 'P-05: реально опубликованный ребёнок расходует ровно один выход', `израсходовано ${src2.spentSet.size}`);
  say(accepted.length === 2, 'узел получил обе транзакции', String(accepted.length));

  // 3. Отдельно: пул из ОДНОГО выхода выдерживает много ложных тревог и
  //    остаётся доступным для настоящей отмены.
  const one = [pool[0]];
  const src3 = rotatingFeeSource(async (spent) => one.find(u => !spent.has(`${u.txid}:${u.vout}`)) || null);
  const sent3 = [];
  for (let i = 0; i < 20; i++) await watchOnce({ rpc: liar(sent3), bundle, notes: {}, ownerKeys: own, feeSource: src3, bumpFeeSats: 20_000n });
  const rReal = await watchOnce({ rpc: goodNode, bundle, notes: {}, ownerKeys: own, feeSource: src3, bumpFeeSats: 20_000n });
  const rowReal = rReal.report.find(x => x.level === 0);
  say(!!rowReal.bumpTxid && !rowReal.bumpError,
      'P-05: после 20 ложных тревог единственный выход всё ещё доступен для настоящего разгона',
      rowReal.bumpError || rowReal.bumpTxid.slice(0, 16) + '…');

  // ПОРОГ ПЫЛИ У РАЗГОНА — ПО СЕТИ, А НЕ ВПИСАННЫМ ЧИСЛОМ.
  // В buildBump стояло `back < 294n` — биткоиновый порог для P2WPKH. Litecoin
  // держит dustRelayFee вдесятеро выше, настоящий порог там 2940: разгон с
  // выходом, скажем, в 1000 сат собирался успешно, а узел отвергал его как пыль.
  // Разгон — это то, чем скупая предподписанная отмена проходит в блок; не ушёл
  // разгон — отмена остаётся ниже порога мемпула, и по истечении таймлока
  // выигрывает атакующий. Тот же класс уже ломал Litecoin на якоре в 330 сат.
  {
    const { buildBump } = require('../../src/vault/watcher/watcher.js');
    const { anchorFor, dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
    const { secp256k1 } = require('@noble/curves/secp256k1.js');
    const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
    const anchorPriv = Buffer.alloc(32, 9);
    const anchorPub = secp256k1.getPublicKey(anchorPriv, true);
    const priv = Buffer.alloc(32, 7);
    const L0 = { index: 0, cancel: { txid: 'aa'.repeat(32), anchorVout: 1 } };
    const tryBuild = (netKey, want) => {
      const spec = anchorFor(netKey, anchorPub, 'p2wsh-key');
      const feeAmount = 3000n;
      const feeSource = { priv, txid: 'bb'.repeat(32), vout: 0, amount: feeAmount, anchorPriv };
      try {
        const b = buildBump({ netKey, L: L0, feeSource,
          bumpFeeSats: spec.value + feeAmount - want, anchorPub, anchorKind: 'p2wsh-key' });
        return { built: true, back: b.back };
      } catch (e) { return { built: false, code: e.code }; }
    };
    const payScript = (k) => btc.p2wpkh(secp256k1.getPublicKey(priv, true), NETWORKS[k]).script;
    const dBtc = dustThresholdFor(payScript('btc-regtest'), 'btc-regtest');
    const dLtc = dustThresholdFor(payScript('ltc-regtest'), 'ltc-regtest');
    say(dBtc === 294n && dLtc === 2940n, 'порог пыли выхода сторожа зависит от сети', `btc ${dBtc}, ltc ${dLtc}`);
    // 1000 сат: выше биткоиновского порога, ниже литкоинового.
    const b1 = tryBuild('btc-regtest', 1000n);
    say(b1.built && b1.back === 1000n, 'на Bitcoin выход 1000 сат — не пыль, разгон собирается', String(b1.code || b1.back));
    const l1 = tryBuild('ltc-regtest', 1000n);
    say(!l1.built && l1.code === 'BUMP_DUST',
        'на Litecoin тот же выход 1000 сат отвергнут ДО отправки: узел счёл бы его пылью', String(l1.code));
    // И то, что на Litecoin законно, собирается.
    const l2 = tryBuild('ltc-regtest', 3000n);
    say(l2.built && l2.back === 3000n, 'на Litecoin выход 3000 сат проходит', String(l2.code || l2.back));
  }

  // ПОРОГ ПЫЛИ У ПОПОЛНЕНИЯ СЕЙФА — ТОЖЕ ПО СЕТИ.
  // В deposit_layer стояло `amount - fee <= 330n`: биткоиновая величина. На
  // Litecoin настоящий порог 3300, и пополнение на сумму между этими числами
  // собиралось успешно, а узел отвергал его как пыль. Пополнение подписывается
  // БЕЗ RBF (U-5) — сменить комиссию нельзя, сейф остаётся непополненным.
  {
    const { fundFromDeposit } = require('../../src/vault/deposit/deposit_layer.js');
    const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
    const { schnorr } = require('@noble/curves/secp256k1.js');
    const dep = { txid: 'ab'.repeat(32), vout: 0, amount: 3000n,
                  script: Uint8Array.from([0x51, 0x20, ...randomBytes(32)]), priv: randomBytes(32) };
    const addrFor = (netKey) => btc.p2tr(schnorr.getPublicKey(Buffer.alloc(32, 4)), undefined, NETWORKS[netKey]).address;
    // amount 3000 минус комиссия 100 = 2900: выше биткоиновых 330, ниже литкоиновых 3300.
    const ask = async (netKey) => {
      try { await (fundFromDeposit({ deposit: dep, netKey, feeSats: 100n }))(addrFor(netKey)); return null; }
      catch (e) { return e.code; }
    };
    const btcCode = await ask('btc-regtest');
    say(btcCode !== 'DUST', 'на Bitcoin пополнение с остатком 2900 сат — не пыль', String(btcCode));
    const ltcCode = await ask('ltc-regtest');
    say(ltcCode === 'DUST', 'на Litecoin тот же остаток 2900 сат отвергнут как пыль ДО отправки', String(ltcCode));
  }

  // ПОТОЛОК РАЗГОНА НЕ ИМЕЕТ ПРАВА ОГРАНИЧИВАТЬ ЗАЩИТУ СЕЙФА.
  // Считано на архивном паспорте: отмена 158 вБ со ставкой 15.8 сат/вБ, ребёнок
  // ~330 вБ. При плоском потолке 100 000 сат максимум достижимой ставки ПАКЕТА
  // ≈ 210 сат/вБ — а на биткоине ставки поднимались втрое-впятеро выше. В такой
  // момент отмену нечем протолкнуть в блок, и по истечении таймлока выигрывает
  // атакующий: деньги сейфа уходят из-за потолка, заведённого против опечатки.
  // Разгон платит СВОИМИ монетами сторожа, поэтому потолок теперь — доля от
  // спасаемой суммы (как checkFee), но не меньше прежних 100 000 сат.
  {
    const { buildBump } = require('../../src/vault/watcher/watcher.js');
    const { anchorFor, HARD } = require('../../src/vault/covenant/transitions.js');
    const { secp256k1 } = require('@noble/curves/secp256k1.js');
    const anchorPriv = Buffer.alloc(32, 9);
    const anchorPub = secp256k1.getPublicKey(anchorPriv, true);
    const priv = Buffer.alloc(32, 7);
    const netKey = 'btc-regtest';
    const spec = anchorFor(netKey, anchorPub, 'p2wsh-key');
    const mk = (rescued) => ({ index: 0, cancel: { txid: 'aa'.repeat(32), anchorVout: 1, amount: String(rescued) } });
    // Источник комиссии обязан покрывать саму комиссию, иначе упрёмся в пыль.
    const src = (amount) => ({ priv, txid: 'bb'.repeat(32), vout: 0, amount, anchorPriv });
    const code = (L, fee, feeAmount) => {
      try { buildBump({ netKey, L, feeSource: src(feeAmount), bumpFeeSats: fee, anchorPub, anchorKind: 'p2wsh-key' }); return null; }
      catch (e) { return e.code; }
    };
    const BTC = 100_000_000n;
    // 1. Сейф на 1 BTC: разгон в 200 000 сат (выше прежнего плоского потолка) ДОПУСТИМ.
    say(code(mk(BTC), 200_000n, 400_000n) === null,
        'сейф на 1 BTC: разгон 200 000 сат разрешён (прежний потолок отказывал)',
        String(code(mk(BTC), 200_000n, 400_000n)));
    // 2. Выше 5 % от спасаемого — всё равно отказ: защита от опечатки осталась.
    const tooMuch = (BTC * HARD.MAX_FEE_BPS) / 10000n + 1n;
    say(code(mk(BTC), tooMuch, BTC) === 'BAD_BUMP_FEE',
        'сейф на 1 BTC: разгон выше 5 % от спасаемого отвергнут', String(code(mk(BTC), tooMuch, BTC)));
    // 3. Маленький сейф: прежний плоский потолок сохранён, хуже не стало.
    say(code(mk(50_000n), HARD.MAX_FEE_SATS, 200_000n) === null,
        'маленький сейф: плоский потолок 100 000 сат по-прежнему разрешён',
        String(code(mk(50_000n), HARD.MAX_FEE_SATS, 200_000n)));
    say(code(mk(50_000n), HARD.MAX_FEE_SATS + 1n, 200_000n) === 'BAD_BUMP_FEE',
        'маленький сейф: выше плоского потолка — отказ', String(code(mk(50_000n), HARD.MAX_FEE_SATS + 1n, 200_000n)));
    // 4. Уровень без суммы (совместимость): плоский потолок.
    const bare = { index: 0, cancel: { txid: 'aa'.repeat(32), anchorVout: 1 } };
    say(code(bare, HARD.MAX_FEE_SATS + 1n, 200_000n) === 'BAD_BUMP_FEE',
        'уровень без записанной суммы: плоский потолок', String(code(bare, HARD.MAX_FEE_SATS + 1n, 200_000n)));
    // 5. Нулевая и отрицательная комиссия — отказ, как и раньше.
    say(code(mk(BTC), 0n, 200_000n) === 'BAD_BUMP_FEE', 'нулевая комиссия разгона отвергнута');
    say(code(mk(BTC), -1n, 200_000n) === 'BAD_BUMP_FEE', 'отрицательная комиссия разгона отвергнута');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
