// Фаззинг против живого узла. Инварианты — наша проверка; здесь проверяет сеть.
// Берём один UTXO и гоняем по нему сотни случайных корректных построений.
require('../finish.js');
const btc=require('@scure/btc-signer'); const {hex}=require('@scure/base');
const {schnorr}=require('@noble/curves/secp256k1.js'); const {sha256}=require('@noble/hashes/sha2.js');
const {buildVault}=require('../../src/vault/policy/vault.js'); const {buildSpend,BuildError,DUST_P2TR}=require('../../src/vault/tx_builder/builder.js');
const {NETWORKS,levelsFor}=require('../../src/vault/network_rules/networks.js');
const RPC=`http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`,AUTH='Basic '+Buffer.from('av:avtest').toString('base64');let id=0;
async function rpc(m,p=[],w=false){const r=await fetch(w?RPC+'wallet/av':RPC,{method:'POST',
 headers:{'Content-Type':'application/json',Authorization:AUTH},body:JSON.stringify({jsonrpc:'1.0',id:++id,method:m,params:p})});
 const j=await r.json(); if(j.error)throw new Error(`${m}: ${j.error.message}`); return j.result;}

const net=NETWORKS['btc-regtest'], L=levelsFor('btc-regtest');
const enc=s=>new TextEncoder().encode(s);
const mk=t=>{const p=sha256(enc('fzrt-'+t));return{priv:p,pub:schnorr.getPublicKey(p)}};
const keys={main:mk('main'),pult:mk('pult'),recovery:mk('recovery'),burn:Object.assign(mk('burn'),{ephemeral:true})};
const LEVEL='SAFE';
// netKey стал обязательным (без него не проверяется пригодность сети), и этот
// файл с тех пор просто НЕ ЗАПУСКАЛСЯ: ни npm test, ни preflight его не звали,
// поэтому поломка лежала незамеченной. Теперь он в наборе — см.
// test/unit/suite_coverage.test.js.
const NETKEY='btc-regtest';
const vault=buildVault({mainPub:keys.main.pub,pultPub:keys.pult.pub,recoveryPub:keys.recovery.pub,
  burnPub:keys.burn.pub,level:LEVEL,network:net,levels:L,netKey:NETKEY});

let seed=0x9e3779b9;
const rnd=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296};
const pick=a=>a[Math.floor(rnd()*a.length)];

(async()=>{
  const dest=await rpc('getnewaddress',[],true);
  const txid=await rpc('sendtoaddress',[vault.p.address,2.0],true);
  await rpc('generatetoaddress',[L[LEVEL].M+1,dest],true);
  const raw=await rpc('getrawtransaction',[txid,true]);
  const vout=raw.vout.findIndex(o=>o.scriptPubKey.address===vault.p.address);
  const utxo={txid,vout,amount:BigInt(Math.round(raw.vout[vout].value*1e8)),confirmations:L[LEVEL].M+1};

  const N=Number(process.env.N||400);
  let checked=0, mismatch=[];
  for(let i=0;i<N;i++){
    const path=pick(['normal','solo','recovery','presigned']);
    const maxFee=utxo.amount*500n/10000n;
    const fee=pick([1000n,330n,500n,maxFee,maxFee-1n,BigInt(Math.floor(rnd()*20000)+300)]);
    const send=pick(['all',utxo.amount-fee,utxo.amount-fee-DUST_P2TR,
                     utxo.amount/2n,utxo.amount/3n,DUST_P2TR*2n,
                     utxo.amount-fee-DUST_P2TR+1n]);
    let b; try{ b=buildSpend({vault,level:LEVEL,levels:L,path,utxo,toAddress:dest,
                              sendAmount:send,feeSats:fee,network:net,keys}); }
    catch(e){ if(e instanceof BuildError) continue; throw e; }
    const [r]=await rpc('testmempoolaccept',[[b.hex]]);
    checked++;
    // Построитель собрал — значит НАШИ проверки пройдены. Сеть обязана принять.
    // Расхождение означает, что наши правила не совпадают с правилами сети.
    if(!r.allowed) mismatch.push({path,fee:String(fee),send:String(send),
      change:String(b.change),reason:r['reject-reason']});
  }
  console.log(`Построено и проверено сетью: ${checked}`);
  console.log(`Расхождений «мы собрали, сеть отвергла»: ${mismatch.length}`);
  if(mismatch.length){
    console.log('\nПервые расхождения:');
    for(const m of mismatch.slice(0,8))
      console.log(`  ${m.path.padEnd(10)} комиссия ${m.fee.padStart(8)} перевод ${m.send.padStart(10)} сдача ${m.change.padStart(10)}  →  ${m.reason}`);
  }
  console.log(mismatch.length?'\nИТОГ: наши правила расходятся с правилами сети.'
                             :'\nИТОГ: всё, что собрал построитель, сеть приняла.');
  process.exit(mismatch.length?1:0);
})().catch(e=>{console.error('ОШИБКА:',e.message);process.exit(2)});
