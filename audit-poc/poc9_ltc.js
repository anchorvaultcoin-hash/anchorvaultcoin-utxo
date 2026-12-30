// PoC 9. Утверждение 13: поведение на Litecoin. И порог пыли слоя депозита.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { buildUnvaultSpend, anchorFor, dustThresholdFor } = require(R + '/src/vault/covenant/transitions.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { spawnSetupSigner } = require(R + '/src/vault/signer/setup_signer.js');
const { derivedDepositLayer, fundFromDeposit } = require(R + '/src/vault/deposit/deposit_layer.js');
const { newMnemonic } = require(R + '/src/vault/keys/keys.js');
const { parseTx, parseLeaf } = require(R + '/src/vault/tx_parser/parse.js');
const sp = require(R + '/src/bip352/silent_payments.js');

const NET = process.env.AV_NETKEY || 'ltc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const send = async raw => { try { return { ok: true, txid: await rpc('sendrawtransaction', [raw]) }; }
                            catch (e) { return { ok: false, err: e.message }; } };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
function tweakPriv(priv) {
  let d = sp.modN(sp.toInt(priv)); const pub = sp.P.BASE.multiply(d);
  if (!pub.hasEvenY()) d = sp.modN(sp.N - d);
  return sp.be256(sp.modN(d + sp.modN(sp.toInt(sp.taggedHash('TapTweak', pub.toBytes(true).slice(1))))));
}

(async () => {
  console.log('сеть:', NET, '| якорь:', anchorFor(NET).kind, '| значение якоря:', anchorFor(NET).value.toString(), 'сат');
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault_ltc'; fs.rmSync(dir, { recursive: true, force: true });
  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.3 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const spk = hex.encode(btc.OutScript.encode(btc.Address(net).decode(address)));
    const v = d.vout.find(o => o.scriptPubKey.hex === spk);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };
  const signer = await spawnSetupSigner();
  const V = await createVault({ dir, netKey: NET, level: 'TEST_FAST', mainPub: main.pub,
    pultPub: pult.pub, revault, signer, fund, feeSats: 5000n });
  await signer.terminate();
  const U = V.unvault;
  console.log('VAULT  ', V.vault.p.address);
  console.log('UNVAULT', U.p.address, `N=${U.N} P=${U.P}`);
  await send(V.funding.raw); await mine(1);

  const t = parseTx(V.transition.raw, [BigInt(V.funding.amount)]);
  console.log('переход: выходов', t.outputs.length, '| якорный выход',
              t.outputs[1] ? t.outputs[1].amount.toString() + ' сат' : 'нет');
  const st = await send(V.transition.raw);
  console.log('переход -> узел:', st.ok ? 'ПРИНЯТ ' + st.txid : st.err);
  await mine(1);
  const uUtxo = { txid: V.transition.txid, vout: 0, amount: BigInt(V.transition.carried) };

  const dest = btc.p2tr(K().pub, undefined, net, true).address;
  const normal = buildUnvaultSpend({ unvaultState: U, path: 'normal',
    utxo: { ...uUtxo, confirmations: U.N }, toAddress: dest, sendAmount: 'all',
    feeSats: 5000n, keys: { main, pult }, network: net });
  console.log('normal при 1 подтверждении (N=' + U.N + ') -> узел:',
              (await send(normal.raw)).err || 'ПРИНЯТА — окна нет!');
  console.log('  nSequence =', parseTx(normal.raw, [uUtxo.amount]).inputs[0].sequence,
              '| CSV в байтах leafA =', parseLeaf(U.scripts.leafA).csv);
  const cancel = buildUnvaultSpend({ unvaultState: U, path: 'cancel',
    utxo: { ...uUtxo, confirmations: 1 }, toAddress: dest, sendAmount: 'all',
    feeSats: 5000n, keys: { revault }, network: net });
  const cr = await send(cancel.raw);
  console.log('cancel при 1 подтверждении -> узел:', cr.ok ? 'ПРИНЯТА ' + cr.txid : cr.err);

  console.log('\n=== Порог пыли слоя депозита в этой сети ===');
  const layer = derivedDepositLayer({ mnemonic: newMnemonic(24), netKey: NET });
  const d0 = layer.at(0);
  const txid = await rpc('sendtoaddress', [d0.address, 0.00004], 'av');  // 4000 сат
  await mine(1);
  const dec = await rpc('getrawtransaction', [txid, true]);
  const dspk = hex.encode(d0.script);
  const vo = dec.vout.find(o => o.scriptPubKey.hex === dspk);
  const amount = BigInt(Math.round(vo.value * 1e8));
  const vaultAddr = btc.p2tr(K().pub, undefined, net, true).address;
  const outAmt = amount - 1000n;
  console.log('депозит', amount.toString(), 'сат, комиссия 1000 -> выход', outAmt.toString(), 'сат');
  console.log('проверка модуля (порог 330):', outAmt > 330n ? 'ПРОПУЩЕНО' : 'отказ');
  console.log('фактический порог пыли P2TR в', NET + ':', dustThresholdFor(
      btc.OutScript.encode(btc.Address(net).decode(vaultAddr)), NET).toString(), 'сат');
  // подписываем ПРАВИЛЬНО (с тапвиком), чтобы отказ был только из-за пыли
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(txid), index: vo.n, witnessUtxo: { script: d0.script, amount }, sequence: 0xfffffffd });
  tx.addOutput({ script: btc.OutScript.encode(btc.Address(net).decode(vaultAddr)), amount: outAmt });
  const msg = tx.preimageWitnessV1(0, [d0.script], btc.SigHash.DEFAULT, [amount]);
  tx.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, tweakPriv(d0.priv), randomBytes(32))] });
  console.log('такая транзакция -> узел:', (await send(hex.encode(tx.extract()))).err || 'ПРИНЯТА');
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e.message); process.exit(1); });
