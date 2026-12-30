// Ключевая гипотеза. BIP-68 применяется к ЛЮБОМУ входу транзакции версии 2 —
// независимо от того, есть ли в скрипте CSV. А подпись BIP-341 фиксирует и
// nSequence, и nVersion. Значит в ПРЕДПОДПИСАННОЙ транзакции задержку можно
// хранить не в скрипте, а в самой подписи, и понизить её никто не сможет.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS } = require(R + '/src/vault/covenant/covenant.js');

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
const P_DELAY = 10;

(async () => {
  const auth = K(), cold = K();
  // Лист БЕЗ всякого CSV — просто один ключ.
  const leaf = btc.Script.encode([auth.pub, 'CHECKSIG']);
  const pay = btc.p2tr(NUMS, [{ script: leaf, leafVersion: 0xc0 }], net, true);
  const cb = btc.TaprootControlBlock.encode(pay.tapLeafScript[0][0]);
  console.log('лист:', '<auth> CHECKSIG  — CSV в скрипте НЕТ');
  console.log('адрес:', pay.address);

  const txid = await rpc('sendtoaddress', [pay.address, 0.2], 'av');
  await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const spk = hex.encode(pay.script);
  const vo = d.vout.find(o => o.scriptPubKey.hex === spk);
  const amount = BigInt(Math.round(vo.value * 1e8));

  // Предподписываем трату с nSequence = P_DELAY.
  const mkTx = (seq, version) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, version });
    t.addInput({ txid: hex.decode(txid), index: vo.n, witnessUtxo: { script: pay.script, amount }, sequence: seq });
    t.addOutput({ script: btc.p2tr(cold.pub, undefined, net, true).script, amount: amount - 3000n });
    return t;
  };
  const t = mkTx(P_DELAY, 2);
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [amount], undefined, leaf, 0xc0);
  t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, auth.priv, randomBytes(32)), leaf, cb] });
  const signed = hex.encode(t.extract());
  auth.priv.fill(0);                                   // ключ уничтожен

  console.log(`\nпредподписано: nSequence = ${P_DELAY}, версия 2, ключ затёрт`);
  console.log('подтверждений входа: 1');
  console.log('  публикация ->', await accept(signed));

  // Попытка понизить задержку, не имея ключа.
  const raw = btc.RawTx.decode(hex.decode(signed));
  raw.inputs[0].sequence = 0xfffffffd;
  console.log('  та же транзакция с nSequence=0xfffffffd ->', await accept(hex.encode(btc.RawTx.encode(raw))));
  const raw2 = btc.RawTx.decode(hex.decode(signed));
  raw2.version = 1;                                    // BIP-68 не применяется к версии 1
  console.log('  та же транзакция с версией 1           ->', await accept(hex.encode(btc.RawTx.encode(raw2))));

  await mine(P_DELAY - 1);
  console.log(`\nподтверждений входа: ${P_DELAY}`);
  console.log('  публикация ->', await accept(signed));
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
