// Почему предподписанная защита ОБЯЗАТЕЛЬНО конечна.
// Подпись BIP-341 фиксирует outpoint входа. Значит одна предподписанная отмена
// годится ровно для одного outpoint, а каждая отмена рождает новый — не предусмотренный.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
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

(async () => {
  const auth = K(), cold = K();
  const leaf = btc.Script.encode([auth.pub, 'CHECKSIG']);
  const pay = btc.p2tr(NUMS, [{ script: leaf, leafVersion: 0xc0 }], net, true);
  const cb = btc.TaprootControlBlock.encode(pay.tapLeafScript[0][0]);

  // Два ОДИНАКОВЫХ по адресу и сумме выхода, но из разных транзакций.
  const utxos = [];
  for (let i = 0; i < 2; i++) {
    const txid = await rpc('sendtoaddress', [pay.address, 0.1], 'av');
    await mine(1);
    const d = await rpc('getrawtransaction', [txid, true]);
    const vo = d.vout.find(o => o.scriptPubKey.hex === hex.encode(pay.script));
    utxos.push({ txid, vout: vo.n, amount: BigInt(Math.round(vo.value * 1e8)) });
  }
  console.log('два неотличимых выхода: тот же адрес, та же сумма');
  console.log('  A:', utxos[0].txid.slice(0, 16) + '…:' + utxos[0].vout);
  console.log('  B:', utxos[1].txid.slice(0, 16) + '…:' + utxos[1].vout);

  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxos[0].txid), index: utxos[0].vout,
               witnessUtxo: { script: pay.script, amount: utxos[0].amount }, sequence: 0xfffffffd });
  t.addOutput({ script: btc.p2tr(cold.pub, undefined, net, true).script, amount: utxos[0].amount - 3000n });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxos[0].amount], undefined, leaf, 0xc0);
  t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, auth.priv, randomBytes(32)), leaf, cb] });
  const signed = hex.encode(t.extract());
  auth.priv.fill(0);
  console.log('\nпредподписана трата выхода A, ключ уничтожен');
  console.log('  публикация как есть      ->', await accept(signed));

  const moved = btc.RawTx.decode(hex.decode(signed));
  moved.inputs[0].txid = hex.decode(utxos[1].txid);
  moved.inputs[0].index = utxos[1].vout;
  console.log('  тот же свидетель на выход B ->', await accept(hex.encode(btc.RawTx.encode(moved))));
  console.log('\nВывод: подпись привязана к КОНКРЕТНОМУ outpoint. Каждая отмена рождает');
  console.log('новый outpoint, для которого подписи не существует. Отсюда конечность.');
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
