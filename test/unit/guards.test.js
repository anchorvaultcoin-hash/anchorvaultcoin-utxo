// ЗАЩИТЫ, КОТОРЫЕ НИКТО НЕ ПРОВЕРЯЛ.
//
// Появился после мутационного прогона (scripts/mutate.js): мутанты M08, M09 и
// M13 выживали — то есть эти три защиты можно было СНЯТЬ ЦЕЛИКОМ, и весь набор
// тестов оставался зелёным. Защита, которую не проверяет ни один тест, — это
// не защита, а комментарий.

const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildVaultState, buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultTransition, HARD, TxError } = require('../../src/vault/covenant/transitions.js');

let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectCode = (label, fn, code) => {
  try { fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) { say(e.code === code, label, `ожидали ${code}, получили ${e.name}/${e.code || '—'}`); }
};
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

const NET = 'btc-regtest';
const eph = mk(), main = mk(), pult = mk(), revault = mk();
const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NET });
const anchorPub = require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(Uint8Array.from(require('crypto').randomBytes(32)), true);
const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                              netKey: NET, level: 'TEST_FAST', anchorPub });
const TXID = 'ab'.repeat(32);
const transition = (amount, feeSats) => buildUnvaultTransition({
  vaultState: V, unvaultState: U, utxo: { txid: TXID, vout: 0, amount },
  feeSats, ephemeralPriv: eph.priv });

console.log('защиты, выявленные мутационным прогоном\n');

// ── M08: абсолютный потолок комиссии ──
console.log('── потолок комиссии в сатоши ──');
say(HARD.MAX_FEE_SATS === 100_000n, `жёсткий потолок = ${HARD.MAX_FEE_SATS} сат`);
// 0,1 BTC при комиссии 150 000 сат: это 1,5 % — процентный лимит НЕ срабатывает,
// значит проверить можно ровно абсолютный потолок и ничего кроме него.
expectCode('комиссия выше абсолютного потолка отвергнута',
  () => transition(10_000_000n, 150_000n), 'FEE_TOO_HIGH');
let okAtCap = false;
try { transition(10_000_000n, HARD.MAX_FEE_SATS); okAtCap = true; } catch (e) { okAtCap = e.message; }
say(okAtCap === true, 'комиссия ровно на потолке разрешена (граница включительно)', String(okAtCap));
expectCode('комиссия на один сат выше потолка отвергнута',
  () => transition(10_000_000n, HARD.MAX_FEE_SATS + 1n), 'FEE_TOO_HIGH');

// ── M09: потолок комиссии в процентах ──
console.log('\n── потолок комиссии в процентах от суммы ──');
say(HARD.MAX_FEE_BPS === 500n, `жёсткий потолок = ${Number(HARD.MAX_FEE_BPS) / 100} % от суммы`);
// 0,01 BTC при комиссии 60 000 сат: 6 % — абсолютный потолок НЕ срабатывает
// (60 000 < 100 000), значит проверяется ровно процентный лимит.
expectCode('комиссия выше 5 % от суммы отвергнута',
  () => transition(1_000_000n, 60_000n), 'FEE_TOO_HIGH');
let okPct = false;
try { transition(1_000_000n, 50_000n); okPct = true; } catch (e) { okPct = e.message; }
say(okPct === true, 'комиссия ровно 5 % разрешена (граница включительно)', String(okPct));
expectCode('нулевая комиссия отвергнута', () => transition(1_000_000n, 0n), 'BAD_FEE');
// Отрицательную ловит преобразование в сатоши, ещё до проверки комиссии.
expectCode('отрицательная комиссия отвергнута', () => transition(1_000_000n, -1n), 'BAD_NUMBER');

// ── M13: совпадающие ключи схлопывают ветви дерева ──
console.log('\n── ключи сейфа обязаны быть различны ──');
const dup = (a, b, c) => () => buildUnvaultState({ mainPub: a, pultPub: b, revaultPub: c,
                                                   netKey: NET, level: 'TEST_FAST' });
expectCode('main = pult отвергнут', dup(main.pub, main.pub, revault.pub), 'DUPLICATE_KEY');
expectCode('main = revault отвергнут', dup(main.pub, pult.pub, main.pub), 'DUPLICATE_KEY');
expectCode('pult = revault отвергнут', dup(main.pub, pult.pub, pult.pub), 'DUPLICATE_KEY');
expectCode('все три совпадают — отвергнуто', dup(main.pub, main.pub, main.pub), 'DUPLICATE_KEY');
// Почему это важно: при main = revault компрометация main даёт и обычный вывод,
// и немедленную отмену — владелец теряет единственный рычаг против взломщика.
say(!!buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                          netKey: NET, level: 'TEST_FAST' }), 'три различных ключа принимаются');

// ── заодно: выход депозита не может быть ниже пыли ──
console.log('\n── пыль на переходе ──');
// 500 сат минус комиссия 10 минус якорь 462 < 0 → порог пыли P2TR (330) не достигнут.
expectCode('перенос ниже порога пыли отвергнут', () => transition(500n, 10n), 'DUST');

// U-10 (REPORT_23): 32 байта ≠ ключ. Точка вне кривой не проходит ни в один лист.
console.log('\n── U-10: ключ вне кривой ──');
{
  const { schnorr } = require('@noble/curves/secp256k1.js');
  const { hex } = require('@scure/base');
  let off; for (let i = 0; i < 300 && !off; i++) { const x = Uint8Array.from(require('crypto').randomBytes(32)); try { schnorr.utils.lift_x(BigInt('0x' + hex.encode(x))); } catch { off = x; } }
  expectCode('revault вне кривой отвергнут', () => buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: off, netKey: NET, level: 'TEST_FAST', anchorPub }), 'KEY_NOT_ON_CURVE');
  expectCode('main вне кривой отвергнут', () => buildUnvaultState({ mainPub: off, pultPub: pult.pub, revaultPub: revault.pub, netKey: NET, level: 'TEST_FAST', anchorPub }), 'KEY_NOT_ON_CURVE');
  expectCode('эфемерный ключ VAULT вне кривой отвергнут', () => buildVaultState({ unvaultAuthPub: off, netKey: NET }), 'KEY_NOT_ON_CURVE');
  const offAnchor = new Uint8Array(33); offAnchor[0] = 2; offAnchor.set(off, 1);
  expectCode('ключ якоря вне кривой отвергнут', () => buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey: NET, level: 'TEST_FAST', anchorPub: offAnchor }), 'BAD_ANCHOR_KEY');
}

// ── R4-07 (раунд 4): перевод депозита в сейф — без потолка комиссии ──
// Единственный денежный путь модуля, который не звал checkFee. Отозвать такой
// перевод нечем: он подписывается без RBF (U-5), иначе смена txid обесточила бы
// предподписанный переход. Значит опечатка в feeSats = сожжённый депозит.
console.log('\n── R4-07: потолок комиссии на переводе депозита в сейф ──');
{
  const { fundFromDeposit } = require('../../src/vault/deposit/deposit_layer.js');
  const dep = { txid: 'ab'.repeat(32), vout: 0, amount: 10_000_000n,
                script: Uint8Array.from([0x51, 0x20, ...randomBytes(32)]), priv: mk().priv };
  expectCode('R4-07: комиссия выше жёсткого потолка отвергается',
    () => fundFromDeposit({ deposit: dep, netKey: 'btc-regtest', feeSats: HARD.MAX_FEE_SATS + 1n }), 'FEE_TOO_HIGH');
  expectCode('R4-07: комиссия выше 5 % от депозита отвергается',
    () => fundFromDeposit({ deposit: { ...dep, amount: 1_000_000n }, netKey: 'btc-regtest', feeSats: 60_000n }), 'FEE_TOO_HIGH');
  let atCap = null;
  try { atCap = typeof fundFromDeposit({ deposit: dep, netKey: 'btc-regtest', feeSats: 500n }) === 'function'; } catch (e) { atCap = e; }
  say(atCap === true, 'R4-07: обычная комиссия (500 сат) по-прежнему проходит', String(atCap && atCap.code ? atCap.code : atCap));
}

// ── ПРЕДФИНАЛЬНЫЙ ПРОХОД: защиты, которые были только в комментарии ──
console.log('\n── P-01: сеть без всех четырёх путей не получает даже VAULT ──');
{
  const { buildVaultState } = require('../../src/vault/covenant/covenant.js');
  const { NetworkError } = require('../../src/vault/network_rules/networks.js');
  const K = mk().pub;
  for (const bad of ['bch-mainnet', 'dash-mainnet', 'doge-mainnet']) {
    let e = null;
    try { buildVaultState({ unvaultAuthPub: K, netKey: bad }); } catch (x) { e = x; }
    say(e instanceof NetworkError && e.code === 'NETWORK_REJECTED',
        `P-01: ${bad} — отказ политики, а не сбой чужой библиотеки`, e ? `${e.name}/${e.code}` : 'СОБРАЛСЯ');
  }
  say(!!buildVaultState({ unvaultAuthPub: K, netKey: 'btc-mainnet' }).p.address, 'P-01: btc-mainnet по-прежнему собирается');
}

console.log('\n── P-04: легаси-построитель нельзя ослабить снаружи ──');
{
  const { tightenLimits, DEFAULT_LIMITS } = require('../../src/vault/tx_builder/builder.js');
  const loose = tightenLimits({ maxFeeSats: 10_000_000n, maxFeeShareBps: 9000n });
  say(loose.maxFeeSats === DEFAULT_LIMITS.maxFeeSats && loose.maxFeeShareBps === DEFAULT_LIMITS.maxFeeShareBps,
      'P-04: попытка ПОДНЯТЬ потолки игнорируется', JSON.stringify({ ...loose, maxFeeSats: String(loose.maxFeeSats), maxFeeShareBps: String(loose.maxFeeShareBps) }));
  const tight = tightenLimits({ maxFeeSats: 1000n, maxFeeShareBps: 100n });
  say(tight.maxFeeSats === 1000n && tight.maxFeeShareBps === 100n, 'P-04: УЖЕСТОЧИТЬ по-прежнему можно');
  const { buildVault } = require('../../src/vault/policy/vault.js');
  let noNet = null;
  try { buildVault({ mainPub: mk().pub, pultPub: mk().pub, recoveryPub: mk().pub, burnPub: mk().pub, level: 'SAFE' }); } catch (e) { noNet = e; }
  say(!!noNet && /netKey/.test(noNet.message), 'P-04: легаси-buildVault без netKey отказывает — гейт сети не опционален', noNet && noNet.message.slice(0, 40));
}

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad ? 1 : 0);
