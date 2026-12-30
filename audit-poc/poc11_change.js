// PoC 11. Сдача при частичной трате: куда она попадает и есть ли для неё отмена.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { buildUnvaultSpend } = require(R + '/src/vault/covenant/transitions.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { withSetupSigners } = require(R + '/src/vault/signer/setup_signer.js');
const { parseTx } = require(R + '/src/vault/tx_parser/parse.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch('http://127.0.0.1:18443/' + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault7'; fs.rmSync(dir, { recursive: true, force: true });
  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.5 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const spk = hex.encode(btc.OutScript.encode(btc.Address(net).decode(address)));
    const v = d.vout.find(o => o.scriptPubKey.hex === spk);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };
  const V = await withSetupSigners(3, ss => createVault({ dir, netKey: NET, level: 'TEST_FAST',
    mainPub: main.pub, pultPub: pult.pub, revault, signers: ss, fund,
    feeSats: 3000n, cancelFee: 3000n, chainDepth: 2 }));
  const U = V.unvault;
  await rpc('sendrawtransaction', [V.funding.raw]); await mine(1);
  await rpc('sendrawtransaction', [V.transition.raw]); await mine(Number(U.N));

  const utxo = { txid: V.transition.txid, vout: 0, amount: BigInt(V.transition.carried), confirmations: Number(U.N) };
  const spend = buildUnvaultSpend({ unvaultState: U, path: 'normal', utxo,
    toAddress: btc.p2tr(K().pub, undefined, net, true).address,
    sendAmount: 10_000_000n, feeSats: 3000n, keys: { main, pult }, network: net });   // ЧАСТИЧНАЯ трата
  const txid = await rpc('sendrawtransaction', [spend.raw]); await mine(1);
  const p = parseTx(spend.raw, [utxo.amount]);

  console.log('частичная трата: отправлено', spend.send.toString(), 'сдача', spend.change.toString(), 'сат');
  const changeIdx = p.outputs.findIndex(o => o.script === hex.encode(U.p.script));
  console.log('сдача лежит на адресе UNVAULT:', changeIdx >= 0, '| новый outpoint:', txid.slice(0, 16) + '…:' + changeIdx);
  console.log('подтверждений у сдачи: 1 — отсчёт CSV начался заново\n');

  const chain = V.bundle.presigned.chain;
  const refs = chain.levels.filter(L => L.cancel).map(L => {
    const c = parseTx(L.cancel.raw, [BigInt(L.transition.carried)]);
    return c.inputs[0].txid + ':' + c.inputs[0].vout;
  });
  console.log('предподписанные отмены в bundle ссылаются на outpoint:');
  refs.forEach(r => console.log('   ', r.slice(0, 16) + '…:' + r.split(':')[1]));
  console.log('outpoint сдачи:', txid.slice(0, 16) + '…:' + changeIdx);
  console.log('есть ли среди отмен ссылка на сдачу:', refs.includes(txid + ':' + changeIdx) ? 'ДА' : 'НЕТ');
  console.log('\nзначит для сдачи отмену может подписать только живой ключ revault');
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
