// Ключевой якорь (docs/RELAY_RBF_DECISION.md, вариант A) на живом узле.
//
// Доказывается ровно то, ради чего он введён — пиннинг невозможен:
//   * чужой ребёнок без ключа (путь «кто угодно») отвергается, пока родитель
//     не подтверждён 16 блоками — а к тому времени пиннить нечего;
//   * ребёнок с чужим ключом отвергается;
//   * ребёнок сторожа с ключом принимается сразу и разгоняет родителя;
//   * через 16 блоков после подтверждения путь «кто угодно» открывается —
//     якорь не засоряет UTXO-set навсегда.
// На сетях без ключевого якоря (BTC: P2A + full-RBF) тест пропускается.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildVaultState, buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultTransition, anchorFor, extractWithAnchor, TxError } = require('../../src/vault/covenant/transitions.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)]);
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]); return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const mk = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const mkEc = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: secp256k1.getPublicKey(priv, true) }; };

(async () => {
  if (net.anchor !== 'p2wsh-key') {
    console.log(`сеть ${NETKEY}: якорь «${net.anchor}», не ключевой — тест не применим\nИТОГ: 0 пройдено, 0 провалено.`);
    process.exit(0);
  }
  const anchorKey = mkEc(), spec = anchorFor(NETKEY, anchorKey.pub);
  console.log(`сеть ${net.name}: ключевой якорь ${spec.value} сат, CSV «кто угодно» = ${spec.csv}\n`);

  const main = mk(), pult = mk(), revault = mk(), eph = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST', anchorPub: anchorKey.pub });
  const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });

  // Пополнение + два вспомогательных выхода на комиссию (сторожа и атакующего).
  const ftx = await rpc('sendtoaddress', [V.p.address, 0.5], true);
  const helper = (k) => btc.p2wpkh(k.pub, net);
  const wKey = mkEc(), aKey = mkEc();
  const wtx = await rpc('sendtoaddress', [helper(wKey).address, 0.01], true);
  const atx = await rpc('sendtoaddress', [helper(aKey).address, 0.01], true);
  await mine(1);
  const outOf = async (txid, address) => {
    const d = await rpc('getrawtransaction', [txid, true]);
    const v = d.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
    return { txid, vout: v, amount: BigInt(Math.round(d.vout[v].value * 1e8)) };
  };
  const vaultUtxo = await outOf(ftx, V.p.address), wUtxo = await outOf(wtx, helper(wKey).address), aUtxo = await outOf(atx, helper(aKey).address);

  const transition = buildUnvaultTransition({ vaultState: V, unvaultState: U, utxo: vaultUtxo, feeSats: 300n, ephemeralPriv: eph.priv });
  say(transition.anchorKind === 'p2wsh-key' && transition.anchor === spec.value, 'переход собран с ключевым якорем');
  await rpc('sendrawtransaction', [transition.raw]);

  // Ребёнок: якорь + свой вход на комиссию. Финализация якоря — параметр.
  const child = (feeUtxo, feeKey, anchorOpts, seq = 0xfffffffd) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(transition.txid), index: transition.anchorVout,
                 witnessUtxo: { script: spec.script, amount: spec.value }, sequence: seq });
    t.addInput({ txid: hex.decode(feeUtxo.txid), index: feeUtxo.vout,
                 witnessUtxo: { script: helper(feeKey).script, amount: feeUtxo.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: helper(feeKey).script, amount: spec.value + feeUtxo.amount - 60_000n });
    t.signIdx(feeKey.priv, 1); t.finalizeIdx(1);
    return extractWithAnchor(t, 0, NETKEY, anchorOpts);
  };

  console.log('══ атакующий пытается запиннить якорь ══\n');
  // AV-04: библиотека отказывается собирать трату «кто угодно» с выключенным BIP-68 —
  // атакующий соберёт её руками, и узел её отвергнет (следующие две проверки).
  let seqErr = null;
  try { child(aUtxo, aKey, { anchorPub: anchorKey.pub }, 0xffffffff); } catch (e) { seqErr = e; }
  say(seqErr && seqErr.code === 'ANCHOR_CSV_SEQUENCE', 'AV-04: путь «кто угодно» с nSequence без CSV не собирается', seqErr && seqErr.code);
  const pinAnyone = (() => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(transition.txid), index: transition.anchorVout, witnessUtxo: { script: spec.script, amount: spec.value }, sequence: 0xffffffff });
    t.addInput({ txid: hex.decode(aUtxo.txid), index: aUtxo.vout, witnessUtxo: { script: helper(aKey).script, amount: aUtxo.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: helper(aKey).script, amount: spec.value + aUtxo.amount - 60_000n });
    t.signIdx(aKey.priv, 1); t.finalizeIdx(1);
    t.updateInput(0, { finalScriptWitness: spec.witness });
    return hex.encode(t.extract());
  })();
  const r1 = await accept(pinAnyone);
  say(r1 !== 'ПРИНЯТА', 'путь «кто угодно» до подтверждения родителя отвергнут узлом — пиннить нечем', r1);
  const pinAnyoneCsv = child(aUtxo, aKey, { anchorPub: anchorKey.pub }, spec.csv);      // с честным CSV — тоже рано
  const r1b = await accept(pinAnyoneCsv);
  say(r1b !== 'ПРИНЯТА', 'то же с nSequence=16: родитель ещё не подтверждён', r1b);
  let wrongKeyErr = null;
  try { child(aUtxo, aKey, { anchorPub: anchorKey.pub, anchorPriv: aKey.priv }); } catch (e) { wrongKeyErr = e; }
  say(wrongKeyErr instanceof TxError && wrongKeyErr.code === 'WRONG_ANCHOR_KEY', 'чужой приватный ключ отвергается ещё при сборке', wrongKeyErr && wrongKeyErr.code);
  // Атакующий подписывает своим ключом «в обход» сборщика: узел всё равно отвергнет.
  {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(transition.txid), index: transition.anchorVout, witnessUtxo: { script: spec.script, amount: spec.value }, sequence: 0xfffffffd });
    t.addInput({ txid: hex.decode(aUtxo.txid), index: aUtxo.vout, witnessUtxo: { script: helper(aKey).script, amount: aUtxo.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: helper(aKey).script, amount: spec.value + aUtxo.amount - 60_000n });
    t.signIdx(aKey.priv, 1); t.finalizeIdx(1);
    const msg = t.preimageWitnessV0(0, spec.witnessScript, btc.SigHash.ALL, spec.value);
    const sig = secp256k1.sign(msg, aKey.priv, { format: 'der', lowS: true, prehash: false });
    const sigAll = new Uint8Array(sig.length + 1); sigAll.set(sig); sigAll[sig.length] = 1;
    t.updateInput(0, { finalScriptWitness: [sigAll, spec.witnessScript] });
    const r2 = await accept(hex.encode(t.extract()));
    say(r2 !== 'ПРИНЯТА', 'подпись чужим ключом узел отвергает', r2);
  }

  console.log('\n══ сторож разгоняет своим ключом ══\n');
  const bump = child(wUtxo, wKey, { anchorPub: anchorKey.pub, anchorPriv: anchorKey.priv });
  const r3 = await accept(bump);
  say(r3 === 'ПРИНЯТА', 'ребёнок сторожа с ключом принят сразу', r3);
  const bumpTxid = await rpc('sendrawtransaction', [bump]);
  const me = await rpc('getmempoolentry', [transition.txid]);
  const own = Number(me.fees.base) * 1e8 / (me.vsize || me.size), pkg = Number(me.fees.descendant) * 1e8 / (me.descendantsize);
  say(pkg > own * 5, 'ставка пакета выросла', `${own.toFixed(2)} → ${pkg.toFixed(2)} сат/вБ`);
  const r4 = await accept(pinAnyone);
  say(r4 !== 'ПРИНЯТА', 'после ребёнка сторожа чужой ребёнок по-прежнему отвергнут', r4);
  await mine(1);
  say((await rpc('getrawtransaction', [bumpTxid, true])).confirmations === 1, 'родитель и ребёнок сторожа в блоке');

  console.log('\n══ путь «кто угодно» после 16 блоков ══\n');
  // Новый переход того же вида, подтверждаем и ждём CSV якоря.
  const eph2 = mk();
  const V2 = buildVaultState({ unvaultAuthPub: eph2.pub, netKey: NETKEY });
  const ftx2 = await rpc('sendtoaddress', [V2.p.address, 0.3], true); await mine(1);
  const vu2 = await outOf(ftx2, V2.p.address);
  const t2 = buildUnvaultTransition({ vaultState: V2, unvaultState: U, utxo: vu2, feeSats: 3000n, ephemeralPriv: eph2.priv });
  await rpc('sendrawtransaction', [t2.raw]); await mine(1);
  const atx2 = await rpc('sendtoaddress', [helper(aKey).address, 0.01], true); await mine(1);
  const aUtxo2 = await outOf(atx2, helper(aKey).address);
  const sweep = () => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(t2.txid), index: t2.anchorVout, witnessUtxo: { script: spec.script, amount: spec.value }, sequence: spec.csv });
    t.addInput({ txid: hex.decode(aUtxo2.txid), index: aUtxo2.vout, witnessUtxo: { script: helper(aKey).script, amount: aUtxo2.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: helper(aKey).script, amount: spec.value + aUtxo2.amount - 60_000n });
    t.signIdx(aKey.priv, 1); t.finalizeIdx(1);
    return extractWithAnchor(t, 0, NETKEY, { anchorPub: anchorKey.pub });
  };
  const early = await accept(sweep());
  say(early !== 'ПРИНЯТА' && /BIP68|non-final|Locktime/i.test(early), 'при 2 подтверждениях путь «кто угодно» закрыт', early);
  await mine(spec.csv - 2);
  const late = await accept(sweep());
  say(late === 'ПРИНЯТА', `при ${spec.csv} подтверждениях якорь может забрать кто угодно — UTXO-set не засоряется`, late);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
