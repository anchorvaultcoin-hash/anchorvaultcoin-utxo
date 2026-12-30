// Кто первым занял якорь. Проверка операционного правила «публиковать ребёнка сразу».
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr, secp256k1 } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');
const { anchorFor, extractWithAnchor } = require(R + '/src/vault/covenant/transitions.js');
const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, LV = 0xc0, RBF = 0xfffffffd, NO_RBF = 0xffffffff;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
                              return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const S = btc.Script.encode; const addrOf = s => s.address || (s.addresses && s.addresses[0]);
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };
const A = anchorFor(NET);
const main = K(), pult = K();
const leafA = S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);
async function helper(sats) {
  const priv = Uint8Array.from(randomBytes(32));
  const p = btc.p2wpkh(secp256k1.getPublicKey(priv, true), net);
  const txid = await rpc('sendtoaddress', [p.address, sats / 1e8], 'av'); await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === p.address);
  return { txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)), script: p.script, priv };
}
function child(parent, h, fee, seq) {
  const c = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  c.addInput({ txid: hex.decode(parent.txid), index: 1,
               witnessUtxo: { script: A.script, amount: A.value }, sequence: seq });
  c.addInput({ txid: hex.decode(h.txid), index: h.vout,
               witnessUtxo: { script: h.script, amount: h.amount }, sequence: seq });
  c.addOutput({ script: h.script, amount: A.value + h.amount - fee });
  c.signIdx(h.priv, 1); c.finalizeIdx(1);
  return extractWithAnchor(c, 0, NET);
}
const rateOf = e => Number(e.fees.descendant) * 1e8 / (e.descendantsize || e.vsize || e.size);
(async () => {
  const floor = (await rpc('getnetworkinfo')).relayfee * 1e8 / 1000;
  console.log(`сеть ${NET} | якорь ${A.kind} ${A.value} сат | порог ${floor.toFixed(2)} сат/вБ\n`);
  const auth = K(), cancel = K();
  const leafU = S([auth.pub, 'CHECKSIG']);
  const vault = btc.p2tr(NUMS, [{ script: leafU, leafVersion: LV }], net, true);
  const leafB = S([cancel.pub, 'CHECKSIG']);
  const unv = btc.p2tr(NUMS, [{ script: leafA, leafVersion: LV }, { script: leafB, leafVersion: LV }], net, true);
  const ftxid = await rpc('sendtoaddress', [vault.address, 0.2], 'av'); await mine(1);
  const fd = await rpc('getrawtransaction', [ftxid, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === vault.address);
  const amount = BigInt(Math.round(fd.vout[fv].value * 1e8));
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(ftxid), index: fv, witnessUtxo: { script: vault.script, amount }, sequence: RBF });
  t.addOutput({ script: unv.script, amount: amount - BigInt(Math.ceil(floor * 140 * 1.3)) - A.value });
  t.addOutput({ script: A.script, amount: A.value });
  const msg = t.preimageWitnessV1(0, [vault.script], btc.SigHash.DEFAULT, [amount], undefined, leafU, LV);
  t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, auth.priv, randomBytes(32)), leafU, cbFor(vault, leafU)] });
  const parent = { raw: hex.encode(t.extract()), txid: t.id };
  auth.priv.fill(0);
  const hOwner = await helper(5_000_000), hAtt = await helper(1_000_000);

  await rpc('sendrawtransaction', [parent.raw]);
  const before = rateOf(await rpc('getmempoolentry', [parent.txid]));
  // Владелец публикует разгон СРАЗУ, не дожидаясь атакующего.
  await rpc('sendrawtransaction', [child(parent, hOwner, 200_000n, RBF)]);
  const after = rateOf(await rpc('getmempoolentry', [parent.txid]));
  say(after > before * 5, 'владелец занял якорь первым', `${before.toFixed(2)} -> ${after.toFixed(2)} сат/вБ`);
  const pinTry = await accept(child(parent, hAtt, BigInt(Math.ceil(floor * 250)), NO_RBF));
  say(pinTry !== 'ПРИНЯТА', 'дешёвый пиннинг атакующего после этого отвергнут', pinTry);
  await mine(1);
  const conf = await rpc('getrawtransaction', [parent.txid, true]);
  say(conf.confirmations >= 1, 'скупой родитель подтверждён благодаря разгону');
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
