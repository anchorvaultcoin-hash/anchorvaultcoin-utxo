// ВЫХОД №2. Тем же механизмом решаются операции, которые «на BTC невозможны»:
//   ротация ключей  = трата в новый сейф, чья цепочка предподписана заранее;
//   пополнение      = ещё один экземпляр сейфа, баланс показывается суммой;
//   частичный вывод = подбор подмножества экземпляров, сдачи может не быть вовсе.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, P = 40, LV = 0xc0, RBF = 0xfffffffd, FEE = 4000n;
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

const leafAFor = (m, p) => S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', m, 'CHECKSIGVERIFY', p, 'CHECKSIG']);
const vaultOf = a => { const leaf = S([a, 'CHECKSIG']);
  return { leaf, pay: btc.p2tr(NUMS, [{ script: leaf, leafVersion: LV }], net, true) }; };
const unvaultOf = (c, m, p) => { const lb = S([c, 'CHECKSIG']), la = leafAFor(m, p);
  return { leafB: lb, leafA: la, pay: btc.p2tr(NUMS, [{ script: la, leafVersion: LV }, { script: lb, leafVersion: LV }], net, true) }; };
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);
function spendTo({ pay, leaf, utxo, outScript, seq, privs, fee = FEE }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: outScript, amount: utxo.amount - fee });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(k => schnorr.sign(msg, k, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, amount: utxo.amount - fee, vsize: t.vsize };
}
// Один экземпляр сейфа: пополняется с кошелька узла, доводится до UNVAULT.
async function instance(btcAmount, mainPub, pultPub) {
  const a = K(), c = K();
  const V = vaultOf(a.pub), U = unvaultOf(c.pub, mainPub, pultPub);
  const tx = await rpc('sendtoaddress', [V.pay.address, btcAmount], 'av'); await mine(1);
  const d = await rpc('getrawtransaction', [tx, true]);
  const v = d.vout.findIndex(o => addrOf(o.scriptPubKey) === V.pay.address);
  const T = spendTo({ pay: V.pay, leaf: V.leaf, utxo: { txid: tx, vout: v, amount: BigInt(Math.round(d.vout[v].value * 1e8)) },
                      outScript: U.pay.script, seq: RBF, privs: [a.priv] });
  a.priv.fill(0); c.priv.fill(0);
  await rpc('sendrawtransaction', [T.raw]);
  return { U, utxo: { txid: T.txid, vout: 0, amount: T.amount } };
}

(async () => {
  const mainOld = K(), pultOld = K();
  console.log(`сеть ${NET}\n═══ Пополнение = набор экземпляров, баланс = сумма ═══`);
  const inst = [];
  for (const amt of [0.1, 0.2, 0.3]) inst.push(await instance(amt, mainOld.pub, pultOld.pub));
  await mine(N);
  const total = inst.reduce((s, i) => s + i.utxo.amount, 0n);
  say(inst.length === 3, 'три независимых экземпляра сейфа', `суммарный баланс ${total} сат`);
  say(new Set(inst.map(i => i.U.pay.address)).size === 3, 'у каждого экземпляра свой адрес',
      'повторного использования адреса нет');

  console.log('\n═══ Частичный вывод подбором подмножества: сдачи нет вовсе ═══');
  const dest = btc.p2tr(K().pub, undefined, net, true);
  const pick = inst[1];                                            // ровно 0.2 — берём целиком
  const w = spendTo({ pay: pick.U.pay, leaf: pick.U.leafA, utxo: pick.utxo,
                      outScript: dest.script, seq: N, privs: [mainOld.priv, pultOld.priv] });
  say((await accept(w.raw)) === 'ПРИНЯТА', 'вывод экземпляра целиком принят',
      'сдачи не возникло — проблема горячего остатка не возникает вообще');
  await rpc('sendrawtransaction', [w.raw]); await mine(1);

  console.log('\n═══ Ротация ключей: main и pult меняются без потери защиты ═══');
  const mainNew = K(), pultNew = K();
  const src = inst[0];
  const aNew = K(), cNew = K();
  const Vn = vaultOf(aNew.pub), Un = unvaultOf(cNew.pub, mainNew.pub, pultNew.pub);
  // Трата старым ключом сразу В НОВЫЙ СЕЙФ; цепочку нового предподписываем до публикации.
  const move = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  move.addInput({ txid: hex.decode(src.utxo.txid), index: src.utxo.vout,
                  witnessUtxo: { script: src.U.pay.script, amount: src.utxo.amount }, sequence: N });
  move.addOutput({ script: Vn.pay.script, amount: src.utxo.amount - FEE });
  const predicted = move.id;
  const Tn = spendTo({ pay: Vn.pay, leaf: Vn.leaf, utxo: { txid: predicted, vout: 0, amount: src.utxo.amount - FEE },
                       outScript: Un.pay.script, seq: RBF, privs: [aNew.priv] });
  aNew.priv.fill(0);
  const m2 = move.preimageWitnessV1(0, [src.U.pay.script], btc.SigHash.DEFAULT, [src.utxo.amount], undefined, src.U.leafA, LV);
  const s2 = [schnorr.sign(m2, mainOld.priv, randomBytes(32)), schnorr.sign(m2, pultOld.priv, randomBytes(32))];
  move.updateInput(0, { finalScriptWitness: [...s2.reverse(), src.U.leafA, cbFor(src.U.pay, src.U.leafA)] });
  await rpc('sendrawtransaction', [hex.encode(move.extract())]); await mine(1);
  say(move.id === predicted, 'перенос в сейф с новыми ключами опубликован', predicted.slice(0, 20) + '…');
  say((await accept(Tn.raw)) === 'ПРИНЯТА', 'цепочка нового сейфа, предподписанная заранее, валидна');
  await rpc('sendrawtransaction', [Tn.raw]); await mine(N);

  const newUtxo = { txid: Tn.txid, vout: 0, amount: Tn.amount };
  const tryOld = spendTo({ pay: Un.pay, leaf: Un.leafA, utxo: newUtxo, outScript: dest.script,
                           seq: N, privs: [mainOld.priv, pultOld.priv] });
  say((await accept(tryOld.raw)).includes('Invalid Schnorr'), 'СТАРЫЕ ключи новым сейфом больше не распоряжаются',
      await accept(tryOld.raw));
  const tryNew = spendTo({ pay: Un.pay, leaf: Un.leafA, utxo: newUtxo, outScript: dest.script,
                           seq: N, privs: [mainNew.priv, pultNew.priv] });
  say((await accept(tryNew.raw)) === 'ПРИНЯТА', 'НОВЫЕ ключи распоряжаются', 'ротация состоялась');

  console.log('\n═══ Цена операций ═══');
  console.log(`  вывод экземпляра целиком : 1 транзакция, ${w.vsize} вБ`);
  console.log(`  ротация одного экземпляра: 2 транзакции (перенос + переход), ${move.vsize + Tn.vsize} вБ`);
  console.log('  пополнение               : 2 транзакции на экземпляр (пополнение + переход)');
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
