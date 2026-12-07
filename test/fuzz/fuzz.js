// Фаззинг построителя. Задача не «проверить, что работает», а найти вход,
// на котором построитель ВЫДАСТ транзакцию, нарушающую инвариант.
// Любая собранная транзакция обязана держать инварианты 6, 7, 10 —
// независимо от того, какой мусор пришёл на вход.
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { buildVault } = require('../../src/vault/policy/vault.js');
const { buildSpend, BuildError, DEFAULT_LIMITS, DUST_P2TR } = require('../../src/vault/tx_builder/builder.js');
const { NETWORKS, levelsFor } = require('../../src/vault/network_rules/networks.js');

const regtest = NETWORKS['btc-regtest'];
const LEVELS_BTC = levelsFor('btc-regtest');
const enc = s => new TextEncoder().encode(s);
const mk  = t => { const p = sha256(enc('fuzz-'+t)); return { priv:p, pub:schnorr.getPublicKey(p) }; };
const keys = { main:mk('main'), pult:mk('pult'), recovery:mk('recovery'),
               burn:Object.assign(mk('burn'),{ephemeral:true}) };
const vault = buildVault({ mainPub:keys.main.pub, pultPub:keys.pult.pub,
  recoveryPub:keys.recovery.pub, burnPub:keys.burn.pub, level:'VAULT', network:regtest });
const DEST = btc.p2tr(mk('dest').pub, undefined, regtest).address;
const DEST_MAIN = btc.p2tr(mk('dest').pub, undefined, NETWORKS['btc-mainnet']).address;

// ── генератор мусора ──
let seed = 0x2b7e1516;
const rnd = () => { seed ^= seed<<13; seed ^= seed>>>17; seed ^= seed<<5; return (seed>>>0)/4294967296; };
const pick = a => a[Math.floor(rnd()*a.length)];
const bigRand = () => {
  const shape = pick(['tiny','normal','huge','edge','negative']);
  if (shape==='tiny')     return BigInt(Math.floor(rnd()*1000));
  if (shape==='normal')   return BigInt(Math.floor(rnd()*1e8));
  if (shape==='huge')     return BigInt(Math.floor(rnd()*1e15)) * 1000000n;
  if (shape==='negative') return -BigInt(Math.floor(rnd()*1e8));
  return pick([0n, 1n, DUST_P2TR, DUST_P2TR-1n, DEFAULT_LIMITS.maxFeeSats,
               DEFAULT_LIMITS.maxFeeSats+1n, 2n**63n, 2n**64n, 21000000n*100000000n]);
};
const weirdAddr = () => pick([DEST, DEST_MAIN, '', 'x', 'bcrt1q'+'0'.repeat(38),
  'bc1p'+'q'.repeat(58), null, undefined, 123, {}, 'BCRT1Q'+'A'.repeat(38), DEST.slice(0,-1)+'x']);

// Мусорный вход почти всегда отвергается на первой же проверке и до
// интересного места не доходит. Настоящие дефекты живут на «почти правильных»
// входах: валидная форма, но пограничные величины.
function saneArgs() {
  const level = pick(['SAFE','VAULT','FORTRESS']);
  const path  = pick(['normal','solo','recovery','presigned']);
  const need  = { solo:'N', recovery:'M' }[path];
  const amount = pick([
    BigInt(Math.floor(rnd()*1e8)+10000),
    100_000_000n, 1_000_000n, 546n*2n, DUST_P2TR*3n,
    BigInt(Math.floor(rnd()*1e12)+1e6),
  ]);
  const maxFee = amount * DEFAULT_LIMITS.maxFeeShareBps / 10000n;
  const fee = pick([1000n, 330n, 1n, maxFee, maxFee+1n, maxFee-1n,
                    DEFAULT_LIMITS.maxFeeSats, BigInt(Math.floor(rnd()*5000)+1)]);
  // Суммы вокруг границ: ровно на пыль, на единицу мимо, вся сумма без остатка.
  const send = pick(['all', amount-fee, amount-fee-DUST_P2TR, amount-fee-DUST_P2TR+1n,
                     amount-fee-DUST_P2TR-1n, amount/2n, amount-fee+1n, DUST_P2TR]);
  const conf = need
    ? pick([LEVELS_BTC[level][need], LEVELS_BTC[level][need]-1, LEVELS_BTC[level][need]+1, 100000])
    : pick([0,1,10]);
  return { vault, level, levels:LEVELS_BTC, network:regtest, keys, path,
           utxo:{ txid:'a'.repeat(64), vout:0, amount, confirmations:conf },
           toAddress: DEST, sendAmount: send, feeSats: fee };
}

const ITERS = Number(process.env.ITERS || 200000);
let built = 0, refused = 0;
const violations = [], unexpected = new Map();

for (let i = 0; i < ITERS; i++) {
  const args = (rnd() < 0.6) ? saneArgs() : {
    vault, level: pick(['SAFE','VAULT','FORTRESS','','BUNKER',null]),
    levels: LEVELS_BTC, network: regtest, keys,
    path: pick(['normal','solo','recovery','presigned','backdoor','']),
    utxo: { txid: 'a'.repeat(64), vout: Math.floor(rnd()*3),
            amount: bigRand(),
            confirmations: pick([0,1,143,144,431,432,1007,1008,2015,2016,5000,-1,undefined,NaN]) },
    toAddress: weirdAddr(),
    sendAmount: pick([bigRand(), 'all', 'ALL', 0n, null]),
    feeSats: bigRand(),
  };

  let r;
  try { r = buildSpend(args); }
  catch (e) {
    if (e instanceof BuildError) { refused++; continue; }
    // Любая ошибка НЕ нашего типа — дефект: построитель упал вместо отказа.
    const k = `${e.name}: ${e.message}`.slice(0,90);
    unexpected.set(k, (unexpected.get(k)||0)+1);
    continue;
  }

  // Транзакция собрана. Теперь она ОБЯЗАНА держать инварианты.
  built++;
  const tx = btc.Transaction.fromRaw(hex.decode(r.hex), { allowUnknownOutputs:true, allowLegacyWitnessUtxo:true });
  let outSum = 0n, changeOuts = 0;
  for (let j = 0; j < tx.outputsLength; j++) {
    const o = tx.getOutput(j);
    outSum += o.amount;
    if (hex.encode(o.script) === hex.encode(vault.p.script)) { changeOuts++;
      if (o.amount < DUST_P2TR) violations.push({ i, why:'сдача ниже порога пыли', args });
    }
    if (o.amount <= 0n) violations.push({ i, why:'выход с неположительной суммой', args });
  }
  const total = BigInt(args.utxo.amount);
  if (outSum + r.fee !== total) violations.push({ i, why:`баланс не сходится: ${outSum}+${r.fee}!=${total}`, args });
  if (changeOuts > 1)          violations.push({ i, why:'больше одного выхода сдачи', args });
  if (r.fee > DEFAULT_LIMITS.maxFeeSats) violations.push({ i, why:'комиссия выше потолка', args });
  if (r.fee * 10000n > total * DEFAULT_LIMITS.maxFeeShareBps) violations.push({ i, why:'комиссия выше доли', args });
  if (r.fee <= 0n)             violations.push({ i, why:'неположительная комиссия', args });
  const need = { solo:'N', recovery:'M' }[args.path];
  if (need && r.sequence !== LEVELS_BTC[args.level][need])
    violations.push({ i, why:'nSequence не равен требуемому CSV', args });
  if (need && args.utxo.confirmations < LEVELS_BTC[args.level][need])
    violations.push({ i, why:'собрана трата по незрелому таймлоку', args });
}

console.log(`Прогонов: ${ITERS}`);
console.log(`  собрано транзакций: ${built}`);
console.log(`  отказано штатно:    ${refused}`);
console.log(`  нарушений инвариантов: ${violations.length}`);
console.log(`  падений вместо отказа: ${[...unexpected.values()].reduce((a,b)=>a+b,0)}`);
if (unexpected.size) { console.log('\nПадения:'); for (const [k,v] of unexpected) console.log(`  ×${v}  ${k}`); }
if (violations.length) {
  console.log('\nНарушения (первые 5):');
  for (const v of violations.slice(0,5))
    console.log(`  #${v.i} ${v.why}\n     path=${v.args.path} level=${v.args.level} amount=${v.args.utxo.amount} fee=${v.args.feeSats} send=${v.args.sendAmount} conf=${v.args.utxo.confirmations}`);
}
const bad = violations.length + unexpected.size;
console.log(bad ? '\nИТОГ: есть дефекты.' : '\nИТОГ: инварианты держатся на всех собранных транзакциях.');
process.exit(bad?1:0);
