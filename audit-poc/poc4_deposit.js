// PoC 4. Слой депозита: можно ли вообще увести средства с адреса депозита в сейф.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { derivedDepositLayer, fundFromDeposit } = require(R + '/src/vault/deposit/deposit_layer.js');
const { newMnemonic } = require(R + '/src/vault/keys/keys.js');
const sp = require(R + '/src/bip352/silent_payments.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch('http://127.0.0.1:18443/' + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const send = async raw => { try { return { ok: true, txid: await rpc('sendrawtransaction', [raw]) }; }
                            catch (e) { return { ok: false, err: e.message }; } };

// Приватный ключ, соответствующий ВЫХОДНОМУ ключу taproot (BIP-341): d' = d + t.
function tweakPriv(priv) {
  let d = sp.modN(sp.toInt(priv));
  const pub = sp.P.BASE.multiply(d);
  if (!pub.hasEvenY()) d = sp.modN(sp.N - d);
  const t = sp.modN(sp.toInt(sp.taggedHash('TapTweak', pub.toBytes(true).slice(1))));
  return sp.be256(sp.modN(d + t));
}

(async () => {
  const layer = derivedDepositLayer({ mnemonic: newMnemonic(24), netKey: NET });
  const d0 = layer.at(0);
  console.log('адрес депозита (BIP-86):', d0.address);

  const txid = await rpc('sendtoaddress', [d0.address, 0.2], 'av');
  await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], 'av')], 'av');
  const dec = await rpc('getrawtransaction', [txid, true]);
  const v = dec.vout.find(o => o.scriptPubKey.address === d0.address);
  const amount = BigInt(Math.round(v.value * 1e8));
  console.log('депозит пришёл:', txid + ':' + v.n, amount.toString(), 'сат');

  const vaultAddr = btc.p2tr(schnorr.getPublicKey(randomBytes(32)), undefined, net, true).address;
  const deposit = { txid, vout: v.n, amount, script: d0.script, priv: d0.priv };

  // Штатный путь модуля.
  const fund = fundFromDeposit({ deposit, netKey: NET, feeSats: 2000n });
  const built = await fund(vaultAddr);
  const r1 = await send(built.raw);
  console.log('\nfundFromDeposit() -> узел:', r1.ok ? 'ПРИНЯТА ' + r1.txid : 'ОТКАЗ: ' + r1.err);

  // Та же транзакция, но подписанная ключом ВЫХОДА (с тапвиком BIP-341).
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(txid), index: v.n,
                witnessUtxo: { script: d0.script, amount }, sequence: 0xfffffffd });
  tx.addOutput({ script: btc.OutScript.encode(btc.Address(net).decode(vaultAddr)), amount: amount - 2000n });
  const msg = tx.preimageWitnessV1(0, [d0.script], btc.SigHash.DEFAULT, [amount]);
  tx.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, tweakPriv(d0.priv), randomBytes(32))] });
  const r2 = await send(hex.encode(tx.extract()));
  console.log('та же трата с тапвиком -> узел:', r2.ok ? 'ПРИНЯТА ' + r2.txid : 'ОТКАЗ: ' + r2.err);

  console.log('\nключ, которым подписывает модуль :', hex.encode(schnorr.getPublicKey(d0.priv)));
  console.log('ключ, записанный в выходе депозита:', hex.encode(d0.script.slice(2)));
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e); process.exit(1); });
