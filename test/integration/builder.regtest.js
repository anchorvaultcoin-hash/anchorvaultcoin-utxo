// Построитель обязан выдавать транзакции, которые сеть принимает.
// Иначе его защиты бессмысленны: он бы отсекал хорошее и пропускал плохое.
require('../finish.js');
const btc=require('@scure/btc-signer'); const {hex}=require('@scure/base');
const {schnorr}=require('@noble/curves/secp256k1.js'); const {sha256}=require('@noble/hashes/sha2.js');
const {buildVault,LEVELS}=require('../../src/vault/policy/vault.js'); const {buildSpend}=require('../../src/vault/tx_builder/builder.js');
const RPC=`http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`,AUTH='Basic '+Buffer.from('av:avtest').toString('base64');let id=0;
async function rpc(m,p=[],w=false){const r=await fetch(w?RPC+'wallet/av':RPC,{method:'POST',
 headers:{'Content-Type':'application/json',Authorization:AUTH},body:JSON.stringify({jsonrpc:'1.0',id:++id,method:m,params:p})});
 const j=await r.json(); if(j.error)throw new Error(`${m}: ${j.error.message}`); return j.result;}
// dustRelayFee обязателен: порог пыли считается по сети и не угадывается
// (NEW-32). Карточка без него честно отказывает, а не молча берёт биткоиновый.
const regtest={bech32:'bcrt',pubKeyHash:0x6f,scriptHash:0xc4,wif:0xef,dustRelayFee:3000,name:'bitcoin regtest'};
const mk=t=>{const p=sha256(new TextEncoder().encode('builder-rt-'+t));return{priv:p,pub:schnorr.getPublicKey(p)}};
(async()=>{
  const keys={main:mk('main'),pult:mk('pult'),recovery:mk('recovery'),burn:mk('burn')};
  const vault=buildVault({mainPub:keys.main.pub,pultPub:keys.pult.pub,recoveryPub:keys.recovery.pub,
    burnPub:keys.burn.pub,level:'SAFE',network:regtest,netKey:'btc-regtest'});
  const dest=await rpc('getnewaddress',[],true);
  const txid=await rpc('sendtoaddress',[vault.p.address,1.0],true);
  await rpc('generatetoaddress',[LEVELS.SAFE.M+1,dest],true);
  const raw=await rpc('getrawtransaction',[txid,true]);
  const vout=raw.vout.findIndex(o=>o.scriptPubKey.address===vault.p.address);
  const utxo={txid,vout,amount:BigInt(Math.round(raw.vout[vout].value*1e8)),
              confirmations:LEVELS.SAFE.M+1};
  let ok=0,bad=0;
  for(const [label,path,amount] of [
    ['обычный вывод, часть суммы, сдача в сейф','normal',50_000_000n],
    ['обычный вывод, вся сумма','normal','all'],
    ['вывод без ПУЛЬТА после таймлока','solo','all'],
    ['аварийный recovery после таймлока','recovery','all'],
    ['предподписанный путь','presigned','all'],
  ]){
    const b=buildSpend({vault,level:'SAFE',path,utxo,toAddress:dest,sendAmount:amount,feeSats:1000n,network:regtest,keys});
    const [r]=await rpc('testmempoolaccept',[[b.hex]]);
    console.log(`${r.allowed?'OK  ':'FAIL'} ${label}`);
    console.log(`       сеть: ${r.allowed?'ПРИНЯТА':'ОТВЕРГНУТА '+r['reject-reason']}  сдача ${b.change}  ${b.vsize}B`);
    r.allowed?ok++:bad++;
  }
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad?1:0);
})().catch(e=>{console.error('ОШИБКА:',e.message);process.exit(2)});
