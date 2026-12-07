const fs=require('fs'),path=require('path'),os=require('os');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { createVault, loadVault } = require('../src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require('../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const btc=require('@scure/btc-signer');const {hex}=require('@scure/base');
const NETKEY=process.env.AV_NETKEY||'btc-regtest';
const AUTH='Basic '+Buffer.from('av:avtest').toString('base64');let id=0;
async function rpc(m,p=[],w=false){const r=await fetch(`http://127.0.0.1:${NETKEY.startsWith('ltc')?19443:18443}/`+(w?'wallet/av':''),{method:'POST',headers:{'Content-Type':'application/json',Authorization:AUTH},body:JSON.stringify({jsonrpc:'1.0',id:++id,method:m,params:p})});const j=await r.json();if(j.error)throw new Error(j.error.message);return j.result;}
(async()=>{
 const phrase=generateMnemonic(wordlist,256);
 const main=deriveAuthKey(phrase,NETKEY,{index:0}), pult=deriveAuthKey(phrase,NETKEY,{index:1});
 const common={netKey:NETKEY,level:'TEST_FAST',mainPub:main.pub,pultPub:pult.pub,
   revault:generateRevaultKey(),mnemonics:[phrase],domainScan:{netKeys:[NETKEY],scanDepth:2}};
 const userAddr=await rpc('getnewaddress',[],true);
 const fund=async(addr)=>{const t=await rpc('sendtoaddress',[addr,0.5],true);
   const d=await rpc('getrawtransaction',[t,true]);
   const v=d.vout.findIndex(o=>(o.scriptPubKey.address||(o.scriptPubKey.addresses||[])[0])===addr);
   const raw=await rpc('getrawtransaction',[t]);
   return {txid:t,vout:v,amount:BigInt(Math.round(d.vout[v].value*1e8)),raw};};
 console.log('глубина | размер bundle | на уровень');
 for(const depth of [1,3,5,10]){
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'av-sz-'));
   await withSetupSigners(depth+1, ss=>createVault({...common,dir,signers:ss,chainDepth:depth,fund}));
   const sz=fs.statSync(path.join(dir,'bundle.json')).size;
   console.log(`${String(depth).padStart(7)} | ${String(sz).padStart(13)} | ${Math.round(sz/depth)}`);
 }
})().catch(e=>{console.error('ОШИБКА:',e.message);process.exit(2)});
