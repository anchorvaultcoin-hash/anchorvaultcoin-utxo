// ВЫХОД №1. Сдача при частичной трате уходит не обратно в UNVAULT (горячее
// состояние без отмены), а в НОВЫЙ ХОЛОДНЫЙ СЕЙФ, чья цепочка предподписана
// ЗАРАНЕЕ — до публикации самой траты.
//
// Ключевой факт, на котором всё держится: txid segwit-транзакции не зависит от
// свидетеля. Значит outpoint сдачи известен ДО подписания, и под него можно
// предподписать переход/отмену/эвакуацию нового сейфа.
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

const main = K(), pult = K(), cold = K();
const coldScript = btc.p2tr(cold.pub, undefined, net, true).script;
const leafA = S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
const vaultOf = p => { const leaf = S([p, 'CHECKSIG']);
  return { leaf, pay: btc.p2tr(NUMS, [{ script: leaf, leafVersion: LV }], net, true) }; };
const unvaultOf = p => { const leafB = S([p, 'CHECKSIG']);
  return { leafB, pay: btc.p2tr(NUMS, [{ script: leafA, leafVersion: LV }, { script: leafB, leafVersion: LV }], net, true) }; };
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);

function presign({ pay, leaf, utxo, outScript, seq, privs, fee = FEE }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: outScript, amount: utxo.amount - fee });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, amount: utxo.amount - fee };
}

(async () => {
  console.log(`сеть ${NET} | N=${N} P=${P}\n`);
  // ── обычный сейф, доводим до состояния UNVAULT ──
  const a0 = K(), c0 = K();
  const V0 = vaultOf(a0.pub), U0 = unvaultOf(c0.pub);
  const ftx = await rpc('sendtoaddress', [V0.pay.address, 0.5], 'av'); await mine(1);
  const fd = await rpc('getrawtransaction', [ftx, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === V0.pay.address);
  const T0 = presign({ pay: V0.pay, leaf: V0.leaf, utxo: { txid: ftx, vout: fv, amount: BigInt(Math.round(fd.vout[fv].value * 1e8)) },
                       outScript: U0.pay.script, seq: RBF, privs: [a0.priv] });
  a0.priv.fill(0);
  await rpc('sendrawtransaction', [T0.raw]); await mine(N);
  const uUtxo = { txid: T0.txid, vout: 0, amount: T0.amount };
  console.log('сейф в состоянии UNVAULT:', uUtxo.amount.toString(), 'сат, подтверждений', N);

  // ── частичная трата: 0.1 получателю, остальное — в НОВЫЙ сейф ──
  const a1 = K(), c1 = K();
  const V1 = vaultOf(a1.pub), U1 = unvaultOf(c1.pub);
  const send = 10_000_000n;
  const change = uUtxo.amount - send - FEE;
  const dest = btc.p2tr(K().pub, undefined, net, true);

  const spend = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  spend.addInput({ txid: hex.decode(uUtxo.txid), index: uUtxo.vout,
                   witnessUtxo: { script: U0.pay.script, amount: uUtxo.amount }, sequence: N });
  spend.addOutput({ script: dest.script, amount: send });
  spend.addOutput({ script: V1.pay.script, amount: change });     // сдача — в новый ХОЛОДНЫЙ сейф
  const predictedTxid = spend.id;                                  // ДО подписания
  console.log('\ntxid траты, вычисленный ДО подписания:', predictedTxid.slice(0, 24) + '…');

  // Предподписываем цепочку нового сейфа под ещё не опубликованный outpoint.
  const changeUtxo = { txid: predictedTxid, vout: 1, amount: change };
  const T1 = presign({ pay: V1.pay, leaf: V1.leaf, utxo: changeUtxo, outScript: U1.pay.script, seq: RBF, privs: [a1.priv] });
  const u1Utxo = { txid: T1.txid, vout: 0, amount: T1.amount };
  const C1 = presign({ pay: U1.pay, leaf: U1.leafB, utxo: u1Utxo, outScript: coldScript, seq: RBF, privs: [c1.priv] });
  const R1 = presign({ pay: U1.pay, leaf: U1.leafB, utxo: u1Utxo, outScript: coldScript, seq: P, privs: [c1.priv] });
  a1.priv.fill(0); c1.priv.fill(0);                                // эфемерные ключи уничтожены
  say(true, 'цепочка нового сейфа предподписана ДО публикации траты', 'переход, отмена, эвакуация');

  // Теперь подписываем и публикуем саму трату.
  const msg = spend.preimageWitnessV1(0, [U0.pay.script], btc.SigHash.DEFAULT, [uUtxo.amount], undefined, leafA, LV);
  const sigs = [schnorr.sign(msg, main.priv, randomBytes(32)), schnorr.sign(msg, pult.priv, randomBytes(32))];
  spend.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leafA, cbFor(U0.pay, leafA)] });
  const spendRaw = hex.encode(spend.extract());
  const realTxid = spend.id;
  say(realTxid === predictedTxid, 'txid после подписания совпал с предсказанным',
      'свидетель в txid не входит — предсказание надёжно');
  const pushed = await rpc('sendrawtransaction', [spendRaw]);
  say(pushed === predictedTxid, 'узел подтвердил тот же txid', pushed.slice(0, 24) + '…');
  await mine(1);

  // ── проверяем, что предподписанный материал сдачи работает ──
  say((await accept(T1.raw)) === 'ПРИНЯТА', 'переход НОВОГО сейфа (сдача) принимается узлом',
      'сдача под полной защитой, а не в горячем состоянии');
  await rpc('sendrawtransaction', [T1.raw]); await mine(1);
  say((await accept(C1.raw)) === 'ПРИНЯТА', 'отмена для сдачи существует и валидна',
      'то, чего нет в текущей конструкции');
  say((await accept(R1.raw)) !== 'ПРИНЯТА', `эвакуация сдачи ждёт P=${P}`, await accept(R1.raw));
  await mine(P - 1);
  say((await accept(R1.raw)) === 'ПРИНЯТА', 'эвакуация сдачи доступна после P — без единого ключа');

  const balDest = await rpc('scantxoutset', ['start', [{ desc: `addr(${dest.address})` }]]);
  say(balDest.unspents.length === 1, 'получатель получил свою часть', `${balDest.total_amount}`);
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
