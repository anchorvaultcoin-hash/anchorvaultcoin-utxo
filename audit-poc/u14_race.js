// ГРУППА, нить 2: два процесса createVault в ОДИН каталог одновременно.
const fs=require('fs'),path=require('path'),os=require('os');
const { withSetupSigner } = require(process.env.AV_ROOT + '/src/vault/signer/setup_signer.js');
const { createVault, loadVault } = require(process.env.AV_ROOT + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(process.env.AV_ROOT + '/src/vault/keys/domains.js');
const { schnorr, secp256k1 } = require(process.env.AV_ROOT + '/node_modules/@noble/curves/secp256k1.js'); const { randomBytes } = require('crypto'); const { hex } = require(process.env.AV_ROOT + '/node_modules/@scure/base');
const K=()=>{const p=Uint8Array.from(randomBytes(32));return {priv:p,pub:schnorr.getPublicKey(p)}};
const A=secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)),true);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'av-race-'));
const fundWith=(txid)=>async(addr)=>({ txid, vout:0, amount: 50_000_000n, raw:null });
(async()=>{
  const main=K(),pult=K();
  const mk=(txid)=>withSetupSigner(s=>createVault({ dir, netKey:'btc-regtest', level:'TEST_FAST', mainPub:main.pub, pultPub:pult.pub, revault:Object.assign(generateRevaultKey(), { keepPriv: true }), signer:s, fund:fundWith(txid), anchorPub:A }));
  const r=await Promise.allSettled([mk('aa'.repeat(32)), mk('bb'.repeat(32))]);
  console.log(r.map(x=>x.status==='fulfilled'?'OK':x.reason.code));
  const b=JSON.parse(fs.readFileSync(path.join(dir,'bundle.json')));
  const ready=JSON.parse(fs.readFileSync(path.join(dir,'READY')));
  console.log('bundle funding:', b.funding.txid.slice(0,4), '| READY.checksum==bundle:', ready.checksum===b.checksum);
  try { loadVault(dir); console.log('loadVault: READY'); } catch(e){ console.log('loadVault:', e.code); }
})();
