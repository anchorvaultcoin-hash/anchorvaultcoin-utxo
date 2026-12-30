// PoC 5. Утверждение 7 (bundle) и проверка цепочки отмен (утверждение 10).
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'), path = require('path');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { createVault, loadVault, checksumOf } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { withSetupSigners } = require(R + '/src/vault/signer/setup_signer.js');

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
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const tryLoad = (dir, what) => { try { loadVault(dir); console.log('  ' + what + ': ПРИНЯТ'); }
                                 catch (e) { console.log('  ' + what + ': отвергнут -> ' + e.code); } };

(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault2'; fs.rmSync(dir, { recursive: true, force: true });

  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.4 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const v = d.vout.find(o => o.scriptPubKey.address === address);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };

  const V = await withSetupSigners(3, signers => createVault({
    dir, netKey: NET, level: 'TEST_FAST', mainPub: main.pub, pultPub: pult.pub,
    revault, signers, fund, feeSats: 3000n, cancelFee: 3000n, chainDepth: 2 }));
  console.log('сейф создан, цепочка отмен глубиной', V.bundle.presigned.chain.depth);

  const bundlePath = path.join(dir, 'bundle.json'), readyPath = path.join(dir, 'READY');
  const good = fs.readFileSync(bundlePath, 'utf8');
  const goodReady = fs.readFileSync(readyPath, 'utf8');
  const restore = () => { fs.writeFileSync(bundlePath, good); fs.writeFileSync(readyPath, goodReady); };

  console.log('\n=== Утверждение 7: повреждённый / обрезанный / отсутствующий bundle ===');
  tryLoad(dir, 'целый bundle                 ');
  fs.writeFileSync(bundlePath, good.slice(0, Math.floor(good.length / 2)));
  tryLoad(dir, 'обрезанный на половине       '); restore();
  { const b = JSON.parse(good); b.N = 21; fs.writeFileSync(bundlePath, JSON.stringify(b)); }
  tryLoad(dir, 'подменён N без пересчёта суммы'); restore();
  fs.rmSync(readyPath);
  tryLoad(dir, 'нет отметки READY            '); restore();
  fs.rmSync(bundlePath);
  tryLoad(dir, 'bundle отсутствует           '); restore();

  console.log('\n=== Подпись отмены: проверяется ли она при загрузке ===');
  const b = JSON.parse(good);
  const L0 = b.presigned.chain.levels[0];
  const rawTx = btc.RawTx.decode(hex.decode(L0.cancel.raw));
  const before = hex.encode(rawTx.witnesses[0][0]).slice(0, 24);
  rawTx.witnesses[0][0][10] ^= 0xff;                       // портим ОДИН байт подписи
  const badRaw = hex.encode(btc.RawTx.encode(rawTx));
  L0.cancel.raw = badRaw;
  const { checksum, ...body } = b;
  b.checksum = checksumOf(body);                           // контрольная сумма пересчитана
  fs.writeFileSync(bundlePath, JSON.stringify(b, null, 2));
  fs.writeFileSync(readyPath, JSON.stringify({ readyAt: new Date().toISOString(), checksum: b.checksum }));
  console.log('  подпись отмены была', before + '…, стала', hex.encode(rawTx.witnesses[0][0]).slice(0, 24) + '…');
  console.log('  txid отмены не изменился:', btc.Transaction.fromRaw(hex.decode(badRaw), { allowUnknownOutputs: true }).id === L0.cancel.txid);
  tryLoad(dir, 'bundle с нерабочей отменой   ');

  console.log('\n=== Что скажет сеть, когда отмена реально понадобится ===');
  await send(V.funding.raw); await mine(1);
  await send(V.bundle.presigned.unvault.raw); await mine(1);
  console.log('  испорченная отмена -> узел:', (await send(badRaw)).err);
  const okRaw = JSON.parse(good).presigned.chain.levels[0].cancel.raw;
  const r = await send(okRaw);
  console.log('  исходная отмена    -> узел:', r.ok ? 'ПРИНЯТА ' + r.txid : r.err);
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e); process.exit(1); });
