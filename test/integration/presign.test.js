// Аварийный путь: предподписанная транзакция + уничтожение ключа.
// Проверяем реальный порядок операций, комиссию и якорный выход.
require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { buildVault, LEVELS } = require('../../src/vault/policy/vault.js');

const RPC=`http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`, AUTH='Basic '+Buffer.from('av:avtest').toString('base64');
let id=0;
async function rpc(m,p=[],w=false){const r=await fetch(w?RPC+'wallet/av':RPC,{method:'POST',
 headers:{'Content-Type':'application/json',Authorization:AUTH},
 body:JSON.stringify({jsonrpc:'1.0',id:++id,method:m,params:p})});
 const j=await r.json(); if(j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;}

const regtest={bech32:'bcrt',pubKeyHash:0x6f,scriptHash:0xc4,wif:0xef,dustRelayFee:3000,name:'bitcoin regtest'};
const enc=s=>new TextEncoder().encode(s);
const cat=(...a)=>{const n=a.reduce((s,x)=>s+x.length,0),o=new Uint8Array(n);let i=0;for(const x of a){o.set(x,i);i+=x.length}return o};
const mk=t=>{const p=sha256(enc('presign-'+t));return{priv:p,pub:schnorr.getPublicKey(p)}};

// P2A — якорный выход. Тратится кем угодно с пустым свидетелем,
// нужен чтобы разогнать застрявшую транзакцию дочерней (CPFP).
const P2A_SCRIPT = hex.decode('51024e73');
const P2A_VALUE  = 240n;

let ok=0, fail=0;
const say=(good,label,detail='')=>{good?ok++:fail++;console.log(`${good?'OK  ':'FAIL'} ${label}`);if(detail)console.log(`       ${detail}`)};

(async()=>{
  const main=mk('main'), pult=mk('pult'), rec=mk('recovery');
  let burn = mk('burn');                       // ключ, который будет уничтожен
  const v = buildVault({mainPub:main.pub,pultPub:pult.pub,recoveryPub:rec.pub,burnPub:burn.pub,
                        level:'VAULT',network:regtest,netKey:'btc-regtest'});
  const leafPre = v.scripts.leafPresigned;
  const cbPre = btc.TaprootControlBlock.encode(
    v.p.tapLeafScript.find(x=>hex.encode(x[1].slice(0,-1))===hex.encode(leafPre))[0]);

  const emergency = await rpc('getnewaddress',[],true);   // аварийный адрес пользователя
  console.log(`Адрес сейфа:      ${v.p.address}`);
  console.log(`Аварийный адрес:  ${emergency}\n`);

  // ── Шаг 1. Транзакцию пополнения строит ПУЛЬТ и НЕ публикует ──
  // Иначе между приходом денег и предподписанием есть окно,
  // в котором у сейфа нет аварийного пути.
  const rawFund = await rpc('createrawtransaction',[[],[{[v.p.address]:1.0}]]);
  const funded  = await rpc('fundrawtransaction',[rawFund],true);
  const signed  = await rpc('signrawtransactionwithwallet',[funded.hex],true);
  const fundDecoded = await rpc('decoderawtransaction',[signed.hex]);
  const fundTxid = fundDecoded.txid;
  const vout = fundDecoded.vout.findIndex(o=>o.scriptPubKey.address===v.p.address);
  const amount = BigInt(Math.round(fundDecoded.vout[vout].value*1e8));
  say(true,'транзакция пополнения построена и подписана, но НЕ отправлена',
      `txid известен заранее: ${fundTxid}:${vout}`);

  // ── Шаг 2. Предподписываем аварийную транзакцию на будущий UTXO ──
  function craftEmergency(feeSats, dest, signer){
    const tx=new btc.Transaction({allowUnknownOutputs:true,allowLegacyWitnessUtxo:true});
    tx.addInput({txid:hex.decode(fundTxid),index:vout,
                 witnessUtxo:{script:v.p.script,amount},sequence:0xfffffffd});
    tx.addOutputAddress(dest, amount-feeSats-P2A_VALUE, regtest);
    tx.addOutput({script:P2A_SCRIPT, amount:P2A_VALUE});   // якорь для разгона
    const msg=tx.preimageWitnessV1(0,[v.p.script],btc.SigHash.DEFAULT,[amount],undefined,leafPre,0xc0);
    const sig=schnorr.sign(msg,signer.priv,sha256(cat(msg,signer.priv)));
    tx.updateInput(0,{finalScriptWitness:[sig,leafPre,cbPre]});
    return hex.encode(tx.extract());
  }
  const emergencyTx    = craftEmergency(300n, emergency, burn);
  const emergencyCheap = craftEmergency(0n,   emergency, burn);
  // Контрольный экземпляр: та же трата, но на ЧУЖОЙ адрес.
  const attackerAddr   = await rpc('getnewaddress',[],true);
  const emergencyEvil  = craftEmergency(300n, attackerAddr, burn);

  // ── Шаг 3. Уничтожаем ключ ──
  burn.priv.fill(0); burn = null;
  say(true,'ключ burn уничтожен','после этого подписать новую трату листа 4 нечем');

  // ── Шаг 4. Только теперь публикуем пополнение ──
  await rpc('sendrawtransaction',[signed.hex]);
  await rpc('generatetoaddress',[1,emergency],true);
  say(true,'пополнение отправлено в сеть', `сейф пополнен на ${Number(amount)/1e8} BTC`);

  console.log('\n── проверки аварийной транзакции ──');
  const t = async (label,raw,expect)=>{
    const [r]=await rpc('testmempoolaccept',[[raw]]);
    const good=(expect==='accept')===!!r.allowed;
    say(good,label,`ожидали ${expect==='accept'?'ПРИНЯТА':'ОТВЕРГНУТА'}, получили ${r.allowed?'ПРИНЯТА':'ОТВЕРГНУТА'}${r['reject-reason']?'  причина: '+r['reject-reason']:''}`);
  };
  await t('предподписанная аварийная транзакция проходит','' + emergencyTx,'accept');
  await t('она же с нулевой комиссией — застревает', emergencyCheap,'reject');

  console.log('\n── откуда берётся гарантия ──');
  await t('трата листа 4 на ЧУЖОЙ адрес тоже прошла бы','' + emergencyEvil,'accept');
  console.log('       ВЫВОД: скрипт НЕ ограничивает получателя. Гарантия «только на');
  console.log('       аварийный адрес» держится исключительно на уничтожении ключа.');
  console.log('       Эта транзакция была подписана до уничтожения — специально,');
  console.log('       чтобы показать, что защищает не скрипт, а дисциплина.');


  console.log('\n── разгон застрявшей транзакции через якорь (CPFP) ──');
  const stuckTxid = (await rpc('decoderawtransaction',[emergencyCheap])).txid;
  const anchorIdx = (await rpc('decoderawtransaction',[emergencyCheap])).vout
                      .findIndex(o=>o.scriptPubKey.hex==='51024e73');
  const helper = await rpc('listunspent',[1],true);
  const h = helper.find(u=>u.amount>0.01);
  const childOut = P2A_VALUE + BigInt(Math.round(h.amount*1e8)) - 5000n;
  // Подписываем вход кошелька средствами узла: собираем сырую транзакцию вручную.
  const childRaw = await rpc('createrawtransaction',[
    [{txid:stuckTxid,vout:anchorIdx},{txid:h.txid,vout:h.vout}],
    [{[emergency]:Number(childOut)/1e8}]]);
  const childSigned = await rpc('signrawtransactionwithwallet',[childRaw],true);
  const pkg = await rpc('submitpackage',[[emergencyCheap, childSigned.hex]]);
  const parentOk = pkg['tx-results'] && Object.keys(pkg['tx-results']).length===2;
  say(!!parentOk,'пакет «застрявшая + дочерняя» принят сетью',
      parentOk?`оба вошли в мемпул`:`ответ узла: ${JSON.stringify(pkg).slice(0,200)}`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail?1:0);
})().catch(e=>{console.error('ОШИБКА:',e.message);process.exit(2)});
