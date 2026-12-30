// ИНВАРИАНТ ПРЕДПОДПИСИ: к чему именно привязана заранее подписанная транзакция.
//
// Вся архитектура сейфа держится на одном свойстве Bitcoin: txid НЕ включает
// свидетель, а sighash BIP-341 включает outpoint входа, сумму и scriptPubKey
// тратимого выхода. Отсюда:
//   * родителя можно переподписать — txid не изменится, ребёнок останется валиден;
//   * outpoint будущего выхода известен ДО подписи родителя, значит цепочку
//     нового сейфа можно предподписать заранее (путь встройки в ПУЛЬТ);
//   * защита предподписью конечна: подпись привязана к КОНКРЕТНОМУ outpoint,
//     а не к «любому UTXO такой же формы».
//
// Оракул — узел. Ожидания сформулированы из правил Bitcoin, не из нашего кода.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { buildVaultState, buildUnvaultState, controlBlockFor } = require('../../src/vault/covenant/covenant.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
const LV = 0xc0, RBF = 0xfffffffd;
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const verdict = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
  return r.allowed ? 'ПРИНЯТА' : (r['reject-reason'] || 'отвергнута'); };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)], true);
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectVerdict = async (raw, wantAccept, label, want) => {
  const v = await verdict(raw);
  const good = wantAccept ? v === 'ПРИНЯТА' : (v !== 'ПРИНЯТА' && (!want || v.includes(want)));
  say(good, label, `узел: ${v}`);
  return v;
};

const dsha = b => sha256(sha256(b));
const rev = b => hex.encode(Uint8Array.from(b).reverse());
const txidOf = raw => { const t = btc.RawTx.decode(hex.decode(raw));
  return rev(dsha(btc.RawTx.encode({ ...t, segwitFlag: false, witnesses: undefined }))); };
const patch = (raw, fn) => { const t = btc.RawTx.decode(hex.decode(raw)); fn(t); return hex.encode(btc.RawTx.encode(t)); };

(async () => {
  console.log(`сеть ${net.name}: инвариант привязки предподписи к outpoint\n`);
  const main = mk(), pult = mk(), revault = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });
  const SEQ_A = U.paths.normal.seq;

  // Универсальный сборщик траты одного листа.
  // sighashOver позволяет НАМЕРЕННО посчитать sighash по другой сумме/скрипту,
  // оставив фактический prevout правильным — так изолируется, что именно
  // покрывает подпись.
  function spend({ state, leafName, prevout, outs, seq, privs, sighashOver }) {
    const leaf = state.scripts[leafName];
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(prevout.txid), index: prevout.vout,
                 witnessUtxo: { script: prevout.script, amount: prevout.amount }, sequence: seq });
    for (const o of outs) t.addOutput(o);
    const so = sighashOver || {};
    const msg = t.preimageWitnessV1(0, [so.script || prevout.script], btc.SigHash.DEFAULT,
                                    [so.amount !== undefined ? so.amount : prevout.amount], undefined, leaf, LV);
    const cb = controlBlockFor(state, leafName);
    const sign = () => privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
    t.updateInput(0, { finalScriptWitness: [...sign().reverse(), leaf, cb] });
    const raw = hex.encode(t.extract());
    return { raw, txid: txidOf(raw), sign, leaf, cb };
  }

  // Свежий сейф со своим эфемерным ключом; возвращает финансирующий outpoint.
  async function freshVault(btcAmount = 0.5) {
    const eph = mk();
    const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });
    const ftx = await rpc('sendtoaddress', [V.p.address, btcAmount], true);
    const fd = await rpc('getrawtransaction', [ftx, true]);
    const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
    return { V, eph, prevout: { txid: ftx, vout: fv, script: V.p.script,
                                amount: BigInt(Math.round(fd.vout[fv].value * 1e8)) } };
  }

  const FEE = 5000n;
  const mkParent = (v, amt) => spend({ state: v.V, leafName: 'leafU', prevout: v.prevout, seq: RBF,
                                       privs: [v.eph.priv],
                                       outs: [{ script: U.p.script, amount: amt }] });

  // ═══ 1. Несущий инвариант: переподписанный родитель не ломает ребёнка ═══
  console.log('── 1. переподпись родителя не ломает предподписанного ребёнка ──');
  const a = await freshVault();
  const amtA = a.prevout.amount - FEE;
  const Pa = mkParent(a, amtA);
  // Ребёнок подписан против outpoint родителя, которого ЕЩЁ НЕТ в сети.
  const dest = btc.p2tr(mk().pub, undefined, net, true);
  const childOuts = amt => [{ script: dest.script, amount: amt - FEE }];
  const Ca = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                     prevout: { txid: Pa.txid, vout: 0, script: U.p.script, amount: amtA },
                     outs: childOuts(amtA) });

  const PaRe = patch(Pa.raw, t => { t.witnesses[0] = [Pa.sign()[0], Pa.leaf, Pa.cb]; });
  say(txidOf(PaRe) === Pa.txid && PaRe !== Pa.raw,
      'родитель переподписан другим nonce: байты другие, txid тот же', Pa.txid.slice(0, 20) + '…');
  await rpc('sendrawtransaction', [PaRe]);
  await mine(Number(U.N));
  await expectVerdict(Ca.raw, true, 'ребёнок, подписанный до публикации родителя, валиден против ПЕРЕПОДПИСАННОГО родителя');
  // Второй, АЛЬТЕРНАТИВНЫЙ ребёнок того же родителя — предподписан заранее.
  const dest2 = btc.p2tr(mk().pub, undefined, net, true);
  const CaAlt = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                        prevout: { txid: Pa.txid, vout: 0, script: U.p.script, amount: amtA },
                        outs: [{ script: dest2.script, amount: amtA - FEE }] });
  await expectVerdict(CaAlt.raw, true, 'альтернативный ребёнок того же выхода тоже валиден, пока выход не потрачен');
  await rpc('sendrawtransaction', [Ca.raw]); await mine(1);   // выход (Pa,0) потрачен
  await expectVerdict(CaAlt.raw, false,
    'после траты выхода альтернативный предподписанный ребёнок мёртв навсегда', 'missing-inputs');

  // ═══ 2. Предсказание outpoint до подписи родителя (путь встройки в ПУЛЬТ) ═══
  console.log('\n── 2. outpoint предсказуем до подписи родителя ──');
  const b = await freshVault();
  const amtB = b.prevout.amount - FEE;
  // txid родителя, посчитанный по НЕПОДПИСАННОЙ форме
  const unsigned = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  unsigned.addInput({ txid: hex.decode(b.prevout.txid), index: b.prevout.vout,
                      witnessUtxo: { script: b.prevout.script, amount: b.prevout.amount }, sequence: RBF });
  unsigned.addOutput({ script: U.p.script, amount: amtB });
  const predicted = rev(dsha(btc.RawTx.encode({ version: unsigned.version, segwitFlag: false,
    inputs: [{ txid: hex.decode(b.prevout.txid), index: b.prevout.vout,
               finalScriptSig: new Uint8Array(0), sequence: RBF }],
    outputs: [{ amount: amtB, script: U.p.script }], lockTime: 0 })));
  const Pb = mkParent(b, amtB);
  say(predicted === Pb.txid, 'txid родителя предсказан ДО подписи и совпал с фактическим', predicted.slice(0, 20) + '…');

  // ═══ 3. Две неотличимые копии: подпись привязана к outpoint, а не к форме ═══
  console.log('\n── 3. два одинаковых по форме UTXO различимы для подписи ──');
  const c = await freshVault();
  say(c.prevout.amount === a.prevout.amount, 'создан второй сейф с той же суммой (форма выхода отличается только outpoint)');
  const amtC = c.prevout.amount - FEE;
  const Pc = mkParent(c, amtC);
  await rpc('sendrawtransaction', [Pc.raw]);
  await mine(Number(U.N));
  say(Pc.txid !== Pa.txid, 'у второго перехода другой txid при идентичных скрипте и сумме выхода');
  // Тот же ребёнок, у которого переписан ТОЛЬКО outpoint на байт-идентичный prevout
  const CaMoved = patch(Ca.raw, t => { t.inputs[0].txid = hex.decode(Pc.txid); });
  await expectVerdict(CaMoved, false,
    'тот же ребёнок с переписанным outpoint на неотличимый выход: подпись не подходит', 'Schnorr');

  // ═══ 4. Что именно покрывает sighash ═══
  console.log('\n── 4. подпись покрывает сумму и скрипт тратимого выхода ──');
  const Cc = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                     prevout: { txid: Pc.txid, vout: 0, script: U.p.script, amount: amtC },
                     outs: childOuts(amtC) });
  await expectVerdict(Cc.raw, true, 'эталонный ребёнок второго сейфа валиден');
  const CcBadAmt = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                     prevout: { txid: Pc.txid, vout: 0, script: U.p.script, amount: amtC },
                     outs: childOuts(amtC), sighashOver: { amount: amtC - 1n } });
  await expectVerdict(CcBadAmt.raw, false, 'sighash посчитан по сумме −1 сат при верном prevout', 'Schnorr');
  const CcBadScript = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                     prevout: { txid: Pc.txid, vout: 0, script: U.p.script, amount: amtC },
                     outs: childOuts(amtC),
                     sighashOver: { script: btc.p2tr(mk().pub, undefined, net, true).script } });
  await expectVerdict(CcBadScript.raw, false, 'sighash посчитан по чужому scriptPubKey при верном prevout', 'Schnorr');
  const CcBadVout = patch(Cc.raw, t => { t.inputs[0].index = 1; });
  await expectVerdict(CcBadVout, false, 'номер выхода родителя изменён 0 -> 1', 'missing-inputs');

  // ═══ 5. Порядок выходов родителя: привязка к vout, а не к скрипту ═══
  console.log('\n── 5. ребёнок привязан к НОМЕРУ выхода родителя ──');
  const d = await freshVault();
  const side = btc.p2tr(mk().pub, undefined, net, true);
  const amtD = d.prevout.amount - FEE - 20000n;
  // Родитель, где выход сейфа стоит ВТОРЫМ
  const Pd = spend({ state: d.V, leafName: 'leafU', prevout: d.prevout, seq: RBF, privs: [d.eph.priv],
                     outs: [{ script: side.script, amount: 20000n }, { script: U.p.script, amount: amtD }] });
  await rpc('sendrawtransaction', [Pd.raw]);
  await mine(Number(U.N));
  const Cd0 = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                      prevout: { txid: Pd.txid, vout: 0, script: U.p.script, amount: 20000n },
                      outs: childOuts(20000n) });
  await expectVerdict(Cd0.raw, false,
    'ребёнок нацелен на vout 0 с верной суммой, но там чужой скрипт', 'Witness program hash mismatch');
  const Cd1 = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                      prevout: { txid: Pd.txid, vout: 1, script: U.p.script, amount: amtD },
                      outs: childOuts(amtD) });
  await expectVerdict(Cd1.raw, true, 'тот же ребёнок с верным vout 1 принят');

  // ═══ 6. Цепочка глубины 3: переподпись среднего звена ═══
  console.log('\n── 6. цепочка из трёх звеньев: переподпись среднего ──');
  const e = await freshVault();
  const amtE1 = e.prevout.amount - FEE;
  const L1 = mkParent(e, amtE1);
  // L2 — CANCEL (leafB, revault, без CSV), выход снова на адрес UNVAULT
  const amtE2 = amtE1 - FEE;
  const L2 = spend({ state: U, leafName: 'leafB', seq: RBF, privs: [revault.priv],
                     prevout: { txid: L1.txid, vout: 0, script: U.p.script, amount: amtE1 },
                     outs: [{ script: U.p.script, amount: amtE2 }] });
  const amtE3 = amtE2 - FEE;
  const L3 = spend({ state: U, leafName: 'leafB', seq: RBF, privs: [revault.priv],
                     prevout: { txid: L2.txid, vout: 0, script: U.p.script, amount: amtE2 },
                     outs: [{ script: dest.script, amount: amtE3 }] });
  const L2re = patch(L2.raw, t => { t.witnesses[0] = [L2.sign()[0], L2.leaf, L2.cb]; });
  say(txidOf(L2re) === L2.txid, 'среднее звено переподписано: txid тот же');
  await rpc('sendrawtransaction', [L1.raw]);
  await rpc('sendrawtransaction', [L2re]);
  await expectVerdict(L3.raw, true, 'третье звено валидно против ПЕРЕПОДПИСАННОГО второго');

  // ═══ 7. Родитель с другим входом ⇒ ребёнок нацелен в никуда ═══
  console.log('\n── 7. подмена входа родителя ──');
  const f = await freshVault();
  const g = await freshVault();
  const amtF = f.prevout.amount - FEE;
  const Pf = mkParent(f, amtF);
  const Pg = spend({ state: g.V, leafName: 'leafU', prevout: g.prevout, seq: RBF, privs: [g.eph.priv],
                     outs: [{ script: U.p.script, amount: amtF }] });
  say(Pf.txid !== Pg.txid, 'два перехода с идентичным выходом, но разными входами: txid различны');
  await rpc('sendrawtransaction', [Pg.raw]);
  await mine(Number(U.N));
  const Cf = spend({ state: U, leafName: 'leafA', seq: SEQ_A, privs: [main.priv, pult.priv],
                     prevout: { txid: Pf.txid, vout: 0, script: U.p.script, amount: amtF },
                     outs: childOuts(amtF) });
  await expectVerdict(Cf.raw, false, 'ребёнок неопубликованного родителя не подходит к опубликованному близнецу', 'missing-inputs');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
