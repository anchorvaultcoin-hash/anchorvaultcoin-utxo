// ВЫХОД №3. Сторож без ключей — и как он отличает законный вывод владельца
// от навязанного атакующим.
//
// Проблема, которую обязан решать любой сторож: если он отменяет ВСЁ, он ломает
// собственные выводы владельца. Решение: владелец подписывает ключом main
// «разрешение на анвол» конкретного outpoint. Сторож ключей не держит — он только
// ПРОВЕРЯЕТ подпись. Нет разрешения -> публикует предподписанную отмену.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { sha256 } = require(R + '/node_modules/@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');
const { anchorFor, extractWithAnchor } = require(R + '/src/vault/covenant/transitions.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, LV = 0xc0, RBF = 0xfffffffd, FEE = 4000n;
const A = anchorFor(NET);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const S = btc.Script.encode; const addrOf = s => s.address || (s.addresses && s.addresses[0]);
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };

const main = K(), pult = K(), cold = K();
const coldScript = btc.p2tr(cold.pub, undefined, net, true).script;
const leafA = S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
const vaultOf = a => { const l = S([a, 'CHECKSIG']); return { leaf: l, pay: btc.p2tr(NUMS, [{ script: l, leafVersion: LV }], net, true) }; };
const unvaultOf = c => { const lb = S([c, 'CHECKSIG']);
  return { leafB: lb, pay: btc.p2tr(NUMS, [{ script: leafA, leafVersion: LV }, { script: lb, leafVersion: LV }], net, true) }; };
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);
function presign({ pay, leaf, utxo, outScript, seq, privs, fee = FEE, withAnchor = true }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: outScript, amount: utxo.amount - fee - (withAnchor ? A.value : 0n) });
  if (withAnchor) t.addOutput({ script: A.script, amount: A.value });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(k => schnorr.sign(msg, k, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, amount: utxo.amount - fee - (withAnchor ? A.value : 0n), anchorVout: 1 };
}
async function helper(sats) {
  const priv = Uint8Array.from(randomBytes(32));
  const { secp256k1 } = require(R + '/node_modules/@noble/curves/secp256k1.js');
  const p = btc.p2wpkh(secp256k1.getPublicKey(priv, true), net);
  const txid = await rpc('sendtoaddress', [p.address, sats / 1e8], 'av'); await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === p.address);
  return { txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)), script: p.script, priv };
}
function bumpChild(parent, h, fee) {
  const c = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  c.addInput({ txid: hex.decode(parent.txid), index: parent.anchorVout,
               witnessUtxo: { script: A.script, amount: A.value }, sequence: RBF });
  c.addInput({ txid: hex.decode(h.txid), index: h.vout,
               witnessUtxo: { script: h.script, amount: h.amount }, sequence: RBF });
  c.addOutput({ script: h.script, amount: A.value + h.amount - fee });
  c.signIdx(h.priv, 1); c.finalizeIdx(1);
  return extractWithAnchor(c, 0, NET);
}

// ── РАЗРЕШЕНИЕ НА АНВОЛ: подписывает владелец, проверяет сторож ──
const noteMsg = (txid, vout) => sha256(new TextEncoder().encode(`anchorvault:unvault:${txid}:${vout}`));
const signNote = (txid, vout) => hex.encode(schnorr.sign(noteMsg(txid, vout), main.priv, randomBytes(32)));
const verifyNote = (note, txid, vout) => {
  try { return !!note && schnorr.verify(hex.decode(note), noteMsg(txid, vout), main.pub); }
  catch { return false; }
};

// ── СТОРОЖ. Ключей не держит: только байты, публичный ключ main и UTXO на комиссию ──
async function watcher({ instance, notes, feeUtxo, label }) {
  const { fundingTxid, fundingVout, C, T } = instance;
  const authorized = verifyNote(notes[`${fundingTxid}:${fundingVout}`], fundingTxid, fundingVout);
  console.log(`    сторож видит анвол ${T.txid.slice(0, 12)}… | разрешение владельца: ${authorized ? 'ЕСТЬ' : 'НЕТ'}`);
  if (authorized) { console.log('    сторож бездействует — это законный вывод владельца'); return null; }
  // Отмена и разгон публикуются ОДНИМ действием: правило из REPORT_18.
  await rpc('sendrawtransaction', [C.raw]);
  const childRaw = bumpChild(C, feeUtxo, 60_000n);
  const ctxid = await rpc('sendrawtransaction', [childRaw]);
  console.log(`    сторож опубликовал отмену ${C.txid.slice(0, 12)}… и разгон ${ctxid.slice(0, 12)}…`);
  return C.txid;
}

async function buildInstance(btcAmount) {
  const a = K(), c = K();
  const V = vaultOf(a.pub), U = unvaultOf(c.pub);
  const tx = await rpc('sendtoaddress', [V.pay.address, btcAmount], 'av'); await mine(1);
  const d = await rpc('getrawtransaction', [tx, true]);
  const v = d.vout.findIndex(o => addrOf(o.scriptPubKey) === V.pay.address);
  const amount = BigInt(Math.round(d.vout[v].value * 1e8));
  const T = presign({ pay: V.pay, leaf: V.leaf, utxo: { txid: tx, vout: v, amount }, outScript: U.pay.script, seq: RBF, privs: [a.priv] });
  const C = presign({ pay: U.pay, leaf: U.leafB, utxo: { txid: T.txid, vout: 0, amount: T.amount },
                      outScript: coldScript, seq: RBF, privs: [c.priv] });
  a.priv.fill(0); c.priv.fill(0);
  return { V, U, T, C, fundingTxid: tx, fundingVout: v };
}

(async () => {
  console.log(`сеть ${NET} | окно реакции сторожа N=${N} блоков\n`);
  const notes = {};
  const f1 = await helper(3_000_000), f2 = await helper(3_000_000);

  console.log('═══ Сценарий 1: анвол начал АТАКУЮЩИЙ (разрешения нет) ═══');
  const bad1 = await buildInstance(0.3);
  await rpc('sendrawtransaction', [bad1.T.raw]); await mine(1);
  const cancelled = await watcher({ instance: bad1, notes, feeUtxo: f1, label: 'атака' });
  say(!!cancelled, 'сторож отменил навязанный анвол, ключей у него нет');
  await mine(1);
  const swept = await rpc('scantxoutset', ['start', [{ desc: `addr(${btc.p2tr(cold.pub, undefined, net, true).address})` }]]);
  say(swept.unspents.length >= 1, 'средства эвакуированы на холодный адрес', `${swept.total_amount}`);

  console.log('\n═══ Сценарий 2: анвол начал ВЛАДЕЛЕЦ (разрешение подписано) ═══');
  const good = await buildInstance(0.2);
  notes[`${good.fundingTxid}:${good.fundingVout}`] = signNote(good.fundingTxid, good.fundingVout);
  await rpc('sendrawtransaction', [good.T.raw]); await mine(1);
  const c2 = await watcher({ instance: good, notes, feeUtxo: f2, label: 'законный' });
  say(c2 === null, 'сторож НЕ помешал законному выводу владельца');
  await mine(N - 1);
  const dest = btc.p2tr(K().pub, undefined, net, true);
  const w = presign({ pay: good.U.pay, leaf: leafA, utxo: { txid: good.T.txid, vout: 0, amount: good.T.amount },
                      outScript: dest.script, seq: N, privs: [main.priv, pult.priv], withAnchor: false });
  const [acc] = await rpc('testmempoolaccept', [[w.raw]]);
  say(acc.allowed, 'владелец довёл свой вывод до конца', 'сторож не мешает');

  console.log('\n═══ Что нужно сторожу ═══');
  console.log('  приватных ключей:      0');
  console.log('  публичный ключ main:   для проверки разрешений');
  console.log('  байты bundle:          переходы, отмены, эвакуации');
  console.log('  UTXO на комиссию:      для разгоняющего ребёнка');
  console.log(`  окно реакции:          ${N} блоков (SAFE на Bitcoin — сутки)`);
  console.log('  подделать разрешение:  нельзя — подпись проверяется ключом main');
  const forged = verifyNote(hex.encode(schnorr.sign(noteMsg('aa'.repeat(32), 0), K().priv, randomBytes(32))), 'aa'.repeat(32), 0);
  say(!forged, 'поддельное разрешение чужим ключом сторож отвергает');
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
