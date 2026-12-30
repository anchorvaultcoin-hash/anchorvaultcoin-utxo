// Каждая защита построителя должна срабатывать. Проверяем, что она
// отказывает по ПРАВИЛЬНОЙ причине, а не просто «как-то падает».
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { buildVault, LEVELS } = require('../../src/vault/policy/vault.js');
const { buildSpend, DEFAULT_LIMITS } = require('../../src/vault/tx_builder/builder.js');

// dustRelayFee в карточке ОБЯЗАТЕЛЕН: порог пыли считается по сети, и угадывать
// его нельзя (NEW-32 — вписанный биткоиновый порог пропускал выход, который
// литкоиновый узел отвергал как пыль). Карточка без него теперь честно отказывает.
const regtest = { bech32:'bcrt', pubKeyHash:0x6f, scriptHash:0xc4, wif:0xef, dustRelayFee:3000, name:'bitcoin regtest' };
const mainnet = { bech32:'bc',   pubKeyHash:0x00, scriptHash:0x05, wif:0x80, dustRelayFee:3000, name:'bitcoin' };
// Litecoin держит dustRelayFee вдесятеро выше: порог сдачи там 3300, не 330.
const ltcLike = { ...regtest, dustRelayFee:30000, name:'litecoin regtest' };
const enc = s => new TextEncoder().encode(s);
const mk  = t => { const p = sha256(enc('anchorvault-test-'+t)); return { priv:p, pub:schnorr.getPublicKey(p) }; };

const keys = { main:mk('main'), pult:mk('pult'), recovery:mk('recovery'), burn:mk('burn') };
const vault = buildVault({ mainPub:keys.main.pub, pultPub:keys.pult.pub,
  recoveryPub:keys.recovery.pub, burnPub:keys.burn.pub, level:'VAULT', network:regtest, netKey:'btc-regtest' });

const DEST_RT = btc.p2tr(mk('dest').pub, undefined, regtest).address;
const DEST_MN = btc.p2tr(mk('dest').pub, undefined, mainnet).address;
const utxo = { txid:'a'.repeat(64), vout:0, amount:100_000_000n, confirmations:2100 };  // выше самого длинного таймлока (FORTRESS M=2016)
const base = { vault, level:'VAULT', network:regtest, keys, utxo, toAddress:DEST_RT };

let ok=0, bad=0;
function expectFail(label, args, code) {
  try {
    buildSpend({ ...base, ...args });
    console.log(`FAIL ${label}\n       построитель НЕ отказал, а должен был (${code})`); bad++;
  } catch (e) {
    const good = e.code === code;
    console.log(`${good?'OK  ':'FAIL'} ${label}`);
    console.log(`       ожидали ${code}, получили ${e.code||e.name}: ${e.message}`);
    good?ok++:bad++;
  }
}
function expectOk(label, args, check) {
  try {
    const r = buildSpend({ ...base, ...args });
    const good = !check || check(r);
    console.log(`${good?'OK  ':'FAIL'} ${label}`);
    if (r) console.log(`       перевод ${r.send}  сдача ${r.change}  комиссия ${r.fee}  nSequence ${r.sequence}  ${r.vsize}B`);
    good?ok++:bad++;
  } catch (e) { console.log(`FAIL ${label}\n       неожиданный отказ ${e.code||e.name}: ${e.message}`); bad++; }
}

console.log('── нормальные случаи ──');
expectOk('обычный вывод с частичной суммой и сдачей в сейф',
  { path:'normal', sendAmount:50_000_000n, feeSats:1000n }, r => r.change === 100_000_000n-50_000_000n-1000n);
expectOk('вывод всей суммы, сдачи нет',
  { path:'normal', sendAmount:'all', feeSats:1000n }, r => r.change === 0n);
expectOk('путь без ПУЛЬТА после истечения таймлока',
  { path:'solo', sendAmount:'all', feeSats:1000n }, r => r.sequence === LEVELS.VAULT.N);
expectOk('аварийный путь recovery',
  { path:'recovery', sendAmount:'all', feeSats:1000n }, r => r.sequence === LEVELS.VAULT.M);

console.log('\n── И-4: чужая сеть ──');
expectFail('адрес основной сети при сборке для regtest',
  { path:'normal', sendAmount:'all', feeSats:1000n, toAddress:DEST_MN }, 'WRONG_NETWORK');
expectFail('мусор вместо адреса',
  { path:'normal', sendAmount:'all', feeSats:1000n, toAddress:'bcrt1qнеадрес' }, 'WRONG_NETWORK');

console.log('\n── И-2: незрелый таймлок ──');
expectFail(`путь solo при ${LEVELS.VAULT.N-1} подтверждениях вместо ${LEVELS.VAULT.N}`,
  { path:'solo', sendAmount:'all', feeSats:1000n, utxo:{...utxo, confirmations:LEVELS.VAULT.N-1} }, 'IMMATURE');
expectFail('путь recovery при одном подтверждении',
  { path:'recovery', sendAmount:'all', feeSats:1000n, utxo:{...utxo, confirmations:1} }, 'IMMATURE');
expectFail('число подтверждений не передано вовсе',
  { path:'solo', sendAmount:'all', feeSats:1000n, utxo:{txid:utxo.txid, vout:0, amount:utxo.amount} }, 'NO_CONFIRMATIONS');

console.log('\n── И-7: потолок комиссии ──');
expectFail('комиссия выше абсолютного потолка',
  { path:'normal', sendAmount:1_000_000n, feeSats:DEFAULT_LIMITS.maxFeeSats + 1n }, 'FEE_TOO_HIGH');
expectFail('комиссия выше 5% от суммы',
  { path:'normal', sendAmount:'all', feeSats:1000n, utxo:{...utxo, amount:10_000n} }, 'FEE_TOO_HIGH');
expectFail('нулевая комиссия',
  { path:'normal', sendAmount:'all', feeSats:0n }, 'BAD_FEE');

console.log('\n── И-10 и И-6: баланс и сдача ──');
expectFail('перевод больше, чем есть в сейфе',
  { path:'normal', sendAmount:200_000_000n, feeSats:1000n }, 'INSUFFICIENT');
expectFail('сдача ниже порога пыли',
  { path:'normal', sendAmount:100_000_000n-1000n-100n, feeSats:1000n }, 'DUST_CHANGE');
expectFail('нулевая сумма перевода',
  { path:'normal', sendAmount:0n, feeSats:1000n }, 'BAD_AMOUNT');

console.log('\n── прочее ──');
expectFail('путь normal без ключа ПУЛЬТА',
  { path:'normal', sendAmount:'all', feeSats:1000n, keys:{ main:keys.main } }, 'NO_KEY');
expectFail('несуществующий путь расхода',
  { path:'backdoor', sendAmount:'all', feeSats:1000n }, 'UNKNOWN_PATH');

// ── потолок комиссии построителя — ТОТ ЖЕ, что общий инвариант ──
// Класс «избыточность»: пока числа совпадают, всё хорошо, а ужесточишь инвариант
// в transitions.js — этот построитель молча останется мягче. Он экспортируется
// пакетом наружу, то есть мягче он станет для внешнего интегратора.
{
  const { DEFAULT_LIMITS } = require('../../src/vault/tx_builder/builder.js');
  const { HARD } = require('../../src/vault/covenant/transitions.js');
  const good = DEFAULT_LIMITS.maxFeeSats === HARD.MAX_FEE_SATS
            && DEFAULT_LIMITS.maxFeeShareBps === HARD.MAX_FEE_BPS;
  console.log(`${good?'OK  ':'FAIL'} потолок комиссии построителя взят из общего инварианта, а не скопирован`);
  console.log(`       построитель ${DEFAULT_LIMITS.maxFeeSats}/${DEFAULT_LIMITS.maxFeeShareBps}bps, инвариант ${HARD.MAX_FEE_SATS}/${HARD.MAX_FEE_BPS}bps`);
  good?ok++:bad++;
}

// ── таймлоки берутся ИЗ СЕТИ, а не из вписанной биткоиновой таблицы ──
// Значением по умолчанию была биткоиновая таблица: для Litecoin вписанные 144
// блока — это шесть часов вместо суток, то есть окно, в которое сторож обязан
// успеть отменить вывод, короче ВЧЕТВЕРО, и владелец об этом не узнаёт.
{
  const { buildVault: bv } = require('../../src/vault/policy/vault.js');
  const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
  const ks = { mainPub:keys.main.pub, pultPub:keys.pult.pub, recoveryPub:keys.recovery.pub, burnPub:keys.burn.pub };
  const nOf = (netKey) => { const v = bv({ ...ks, level:'SAFE', network:NETWORKS[netKey], netKey }); return { N: v.N, M: v.M }; };
  const b = nOf('btc-regtest'), l = nOf('ltc-regtest');
  const good = b.N === 144 && b.M === 432 && l.N === 576 && l.M === 1728;
  console.log(`${good?'OK  ':'FAIL'} таймлоки выводятся из сети: те же сутки — другое число блоков`);
  console.log(`       bitcoin N=${b.N} M=${b.M}; litecoin N=${l.N} M=${l.M} (блок вчетверо быстрее)`);
  good?ok++:bad++;
}

// ── порог пыли сдачи зависит от СЕТИ, а не вписан числом ──
// Сдача в 1000 сат: на Bitcoin это законно (порог 330), на Litecoin — пыль
// (порог 3300), и узел отверг бы всю транзакцию. Раньше здесь стояло 330n для
// любой сети, и на Litecoin такая транзакция собиралась.
{
  const { dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
  const need = (card) => dustThresholdFor(vault.p.script, card);
  const dBtc = need(regtest), dLtc = need(ltcLike);
  const good1 = dBtc === 330n && dLtc === 3300n;
  console.log(`${good1?'OK  ':'FAIL'} порог пыли сдачи берётся из сети`);
  console.log(`       bitcoin ${dBtc}, litecoin ${dLtc}`);
  good1?ok++:bad++;
  // Сумма подобрана так, чтобы сдача вышла ровно 1000 сат.
  const sendAmount = utxo.amount - 1000n - 1000n;   // минус сдача, минус комиссия
  expectOk('сдача 1000 сат на Bitcoin проходит', { path:'normal', sendAmount, feeSats:1000n }, r => r.change === 1000n);
  expectFail('та же сдача на Litecoin отвергнута как пыль',
             { path:'normal', sendAmount, feeSats:1000n, network: ltcLike }, 'DUST_CHANGE');
  // Карточка без dustRelayFee не должна молча давать биткоиновый порог.
  let guessed = null;
  try { need({ bech32:'bcrt', pubKeyHash:0x6f, scriptHash:0xc4, wif:0xef }); }
  catch (e) { guessed = e.code; }
  const good2 = guessed === 'UNKNOWN_NETWORK';
  console.log(`${good2?'OK  ':'FAIL'} порог пыли не угадывается для карточки без dustRelayFee`);
  console.log(`       ${guessed}`);
  good2?ok++:bad++;
}

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad?1:0);
