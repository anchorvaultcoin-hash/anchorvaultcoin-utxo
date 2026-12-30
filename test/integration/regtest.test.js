// Проверка сейфа на живом узле Bitcoin Core (regtest).
// Отвечает на вопрос, который нельзя проверить библиотекой:
// принимает ли СЕТЬ наши транзакции и отвергает ли то, что должна отвергать.
require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { buildVault, LEVELS } = require('../../src/vault/policy/vault.js');

const RPC = `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let rpcId = 0;
async function rpc(method, params = [], wallet = false) {
  const url = wallet ? RPC + 'wallet/av' : RPC;
  const r = await fetch(url, { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:AUTH },
    body: JSON.stringify({ jsonrpc:'1.0', id:++rpcId, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

const regtest = { bech32:'bcrt', pubKeyHash:0x6f, scriptHash:0xc4, wif:0xef };
const enc = s => new TextEncoder().encode(s);
const cat = (...a) => { const n=a.reduce((s,x)=>s+x.length,0), o=new Uint8Array(n); let i=0; for(const x of a){o.set(x,i);i+=x.length;} return o; };
const mk  = t => { const p = sha256(enc('anchorvault-test-'+t)); return { priv:p, pub:schnorr.getPublicKey(p) }; };

const main = mk('main'), pult = mk('pult'), rec = mk('recovery'), burn = mk('burn');
const LEVEL = process.env.LEVEL || 'VAULT';
const { N, M } = LEVELS[LEVEL];
// netKey стал обязательным, и этот файл с тех пор не запускался ни одним
// скриптом — поломка лежала незамеченной. Теперь он в наборе, см.
// test/unit/suite_coverage.test.js.
const v = buildVault({ mainPub:main.pub, pultPub:pult.pub, recoveryPub:rec.pub, burnPub:burn.pub, level:LEVEL, network:regtest, netKey:'btc-regtest' });

const leafOf = (script) => {
  const want = hex.encode(script);
  const l = v.p.tapLeafScript.find(x => hex.encode(x[1].slice(0,-1)) === want);
  if (!l) throw new Error('лист не найден');
  return btc.TaprootControlBlock.encode(l[0]);
};

// Собирает готовую к отправке транзакцию по указанному листу.
function craft({ script, sequence, signers, utxo, dest, fee = 1000n }) {
  const tx = new btc.Transaction({ allowUnknownOutputs:true, allowLegacyWitnessUtxo:true });
  tx.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
                witnessUtxo: { script: v.p.script, amount: utxo.amount }, sequence });
  tx.addOutputAddress(dest, utxo.amount - fee, regtest);
  const msg = tx.preimageWitnessV1(0, [v.p.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, script, 0xc0);
  const sigs = signers.map(s => schnorr.sign(msg, s.priv, sha256(cat(msg, s.priv))));
  // Порядок обратный: последний элемент свидетеля лежит на вершине стека
  // и потребляется первой инструкцией CHECKSIG в скрипте.
  tx.updateInput(0, { finalScriptWitness: [...sigs.slice().reverse(), script, leafOf(script)] });
  return hex.encode(tx.extract());
}

async function check(label, rawtx, expect) {
  const [res] = await rpc('testmempoolaccept', [[rawtx]]);
  const got = res.allowed ? 'ПРИНЯТА' : 'ОТВЕРГНУТА';
  const ok = (expect === 'accept') === !!res.allowed;
  const why = res['reject-reason'] ? `  причина: ${res['reject-reason']}` : '';
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}`);
  console.log(`       ожидали: ${expect === 'accept' ? 'ПРИНЯТА' : 'ОТВЕРГНУТА'}   получили: ${got}${why}`);
  return ok;
}

(async () => {
  console.log(`Bitcoin Core: ${(await rpc('getnetworkinfo')).subversion}`);
  console.log(`Уровень ${LEVEL}   N=${N}   M=${M}`);
  console.log(`Адрес сейфа: ${v.p.address}\n`);

  const dest = await rpc('getnewaddress', [], true);

  // Кладём деньги в сейф обычной транзакцией из кошелька узла.
  const fundTxid = await rpc('sendtoaddress', [v.p.address, 1.0], true);
  await rpc('generatetoaddress', [1, dest], true);
  const raw = await rpc('getrawtransaction', [fundTxid, true]);
  const vout = raw.vout.findIndex(o => o.scriptPubKey.address === v.p.address);
  const utxo = { txid: fundTxid, vout, amount: BigInt(Math.round(raw.vout[vout].value * 1e8)) };
  console.log(`Сейф пополнен: ${fundTxid}:${vout}  ${Number(utxo.amount)/1e8} BTC  подтверждений: 1\n`);

  const results = [];
  const T = (s, seq, sg) => craft({ script:s, sequence:seq, signers:sg, utxo, dest });

  console.log('── 1 подтверждение ──');
  results.push(await check('лист 1 · main + ПУЛЬТ → должен пройти сразу',
    T(v.scripts.leafNormal, 0xfffffffd, [main, pult]), 'accept'));
  results.push(await check('лист 4 · предподписанная → должна пройти сразу',
    T(v.scripts.leafPresigned, 0xfffffffd, [burn]), 'accept'));
  results.push(await check(`лист 2 · main+CSV до истечения ${N} блоков → сеть обязана отвергнуть`,
    T(v.scripts.leafSolo, N, [main]), 'reject'));
  results.push(await check(`лист 3 · recovery+CSV до истечения ${M} блоков → сеть обязана отвергнуть`,
    T(v.scripts.leafRecovery, M, [rec]), 'reject'));

  console.log('\n── проверки авторизации ──');
  results.push(await check('лист 1 одной подписью main (без ПУЛЬТА) → отказ',
    T(v.scripts.leafNormal, 0xfffffffd, [main]), 'reject'));
  results.push(await check(`лист 2 с заниженным nSequence (${N-1} < ${N}) → отказ`,
    T(v.scripts.leafSolo, N-1, [main]), 'reject'));

  await rpc('generatetoaddress', [N - 1, dest], true);
  console.log(`\n── ${N} подтверждений ──`);
  results.push(await check(`лист 2 · main+CSV после ${N} блоков → должен пройти`,
    T(v.scripts.leafSolo, N, [main]), 'accept'));
  results.push(await check(`лист 3 · recovery+CSV, до ${M} ещё далеко → отказ`,
    T(v.scripts.leafRecovery, M, [rec]), 'reject'));
  // Эти два теста намеренно перенесены сюда: до истечения таймлока сеть
  // отвергала их по non-BIP68-final и до проверки подписи дело не доходило,
  // то есть тест ничего не доказывал.
  results.push(await check('лист 2 подписью ПУЛЬТА вместо main (таймлок уже истёк) → отказ по подписи',
    T(v.scripts.leafSolo, N, [pult]), 'reject'));
  results.push(await check('лист 2 подписью recovery вместо main (таймлок уже истёк) → отказ по подписи',
    T(v.scripts.leafSolo, N, [rec]), 'reject'));

  await rpc('generatetoaddress', [M - N, dest], true);
  console.log(`\n── ${M} подтверждений ──`);
  results.push(await check(`лист 3 · recovery+CSV после ${M} блоков → должен пройти`,
    T(v.scripts.leafRecovery, M, [rec]), 'accept'));

  console.log('\n── реальная отправка (не просто проверка мемпула) ──');
  const finalTx = T(v.scripts.leafNormal, 0xfffffffd, [main, pult]);
  const txid = await rpc('sendrawtransaction', [finalTx]);
  await rpc('generatetoaddress', [1, dest], true);
  const conf = await rpc('getrawtransaction', [txid, true]);
  const mined = conf.confirmations >= 1;
  console.log(`${mined ? 'OK  ' : 'FAIL'} транзакция принята сетью и попала в блок`);
  console.log(`       txid: ${txid}  подтверждений: ${conf.confirmations}`);
  results.push(mined);

  const bad = results.filter(x => !x).length;
  console.log(`\nИТОГ: ${results.length - bad} из ${results.length} проверок пройдено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.message); process.exit(2); });
