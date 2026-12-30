// PoC 10. Утверждение 9 (эфемерный ключ) и утверждение 10 (владение байтами bundle).
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { spawnSetupSigner, withSetupSigners } = require(R + '/src/vault/signer/setup_signer.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch('http://127.0.0.1:18443/' + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const accept = async raw => (await rpc('testmempoolaccept', [[raw]]))[0];
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

(async () => {
  console.log('=== Утверждение 9: эфемерный ключ не покидает свой процесс ===');
  const s = await spawnSetupSigner();
  const seen = [];
  s.child.on('message', m => seen.push(JSON.stringify(m)));
  const pid = s.child.pid;
  const sig = await s.sign(hex.encode(randomBytes(32)));
  console.log('  процесс подписанта pid', pid, '| подпись получена:', sig.length === 128);
  const leaked = seen.some(t => /priv|secret|seed/i.test(t)) ;
  console.log('  сообщения от процесса содержат приватный материал:', leaked ? 'ДА' : 'нет');
  console.log('  поля объекта подписанта у родителя:', Object.keys(s).filter(k => k !== 'child').join(', '));
  const t = await s.terminate();
  await new Promise(r => setTimeout(r, 300));
  console.log('  после terminate: процесс жив:', alive(pid), '| exitCode:', t.exitCode);
  try { await s.sign(hex.encode(randomBytes(32))); console.log('  подпись ПОСЛЕ terminate: получена — плохо'); }
  catch (e) { console.log('  подпись после terminate:', e.code); }

  console.log('\n=== Утверждение 10: что даёт владение одними байтами bundle ===');
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault6'; fs.rmSync(dir, { recursive: true, force: true });
  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.25 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const spk = hex.encode(btc.OutScript.encode(btc.Address(net).decode(address)));
    const v = d.vout.find(o => o.scriptPubKey.hex === spk);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };
  const V = await withSetupSigners(2, ss => createVault({ dir, netKey: NET, level: 'TEST_FAST',
    mainPub: main.pub, pultPub: pult.pub, revault, signers: ss, fund,
    feeSats: 3000n, cancelFee: 3000n, chainDepth: 1 }));
  await rpc('sendrawtransaction', [V.funding.raw]);
  await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], 'av')], 'av');

  const bundle = JSON.parse(fs.readFileSync(dir + '/bundle.json', 'utf8'));
  const L0 = bundle.presigned.chain.levels[0];
  console.log('  в bundle есть приватные ключи:',
              /"priv"|privateKey|xprv/.test(JSON.stringify(bundle)) ? 'ДА' : 'нет');
  // 1. Похититель байтов может опубликовать переход (это шум, не кража).
  const a1 = await accept(bundle.presigned.unvault.raw);
  console.log('  публикация чужого перехода без ключей:', a1.allowed ? 'ВОЗМОЖНА (навязанный анвол)' : a1['reject-reason']);
  await rpc('sendrawtransaction', [bundle.presigned.unvault.raw]);
  await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], 'av')], 'av');
  // 2. Но перенаправить средства он не может: получатель зафиксирован подписью.
  const raw = btc.RawTx.decode(hex.decode(L0.cancel.raw));
  const a2 = await accept(hex.encode(btc.RawTx.encode(raw)));
  console.log('  предподписанная отмена как есть:', a2.allowed ? 'принимается' : a2['reject-reason']);
  raw.outputs[0].script = btc.p2tr(K().pub, undefined, net, true).script;   // адрес вора
  const a3 = await accept(hex.encode(btc.RawTx.encode(raw)));
  console.log('  та же отмена с подменённым получателем:',
              a3.allowed ? 'ПРИНИМАЕТСЯ — кража возможна!' : a3['reject-reason']);
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e.message); process.exit(1); });
