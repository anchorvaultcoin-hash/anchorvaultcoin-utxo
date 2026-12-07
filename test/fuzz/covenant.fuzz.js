// Фаззер с АРТЕФАКТНЫМ оракулом (§11).
//
// Оракул не получает ни одного значения от построителя. Всё ожидаемое он
// добывает сам: CSV — разбором байтов тапскрипта, комиссию — вычитанием сумм
// выходов из суммы входов, порог пыли — по типу выхода, таблицу таймлоков —
// из СВОЕЙ независимой константы, а не из модуля политики.
//
// Запуск: node test/fuzz/covenant.fuzz.js [итераций]

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildUnvaultState, CovenantError } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultSpend, TxError, HARD } = require('../../src/vault/covenant/transitions.js');
const { parseLeaf, parseTx } = require('../../src/vault/tx_parser/parse.js');
const { PolicyError } = require('../../src/vault/covenant/timelocks.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const ITER = Number(process.argv[2] || 3000);

// ── НЕЗАВИСИМАЯ таблица ожиданий. Записана вручную из «сутки × скорость блока»,
//    модуль политики её не видит. Расхождение = H-01. ──
const EXPECT = {
  'btc-mainnet': { SAFE: [144, 432], VAULT: [432, 1008], FORTRESS: [1008, 2016] },
  'btc-regtest': { SAFE: [144, 432], VAULT: [432, 1008], FORTRESS: [1008, 2016], TEST_FAST: [20, 40] },
  'ltc-mainnet': { SAFE: [576, 1728], VAULT: [1728, 4032], FORTRESS: [4032, 8064] },
  'ltc-regtest': { SAFE: [576, 1728], VAULT: [1728, 4032], FORTRESS: [4032, 8064], TEST_FAST: [20, 40] },
};
// Границы комиссии — СВОЯ константа. Брать их из проверяемого модуля значит
// проверять модуль им же самим: поднятая граница тогда не ловится вовсе.
const ORACLE_FEE = { MAX_SATS: 100_000n, MAX_BPS: 500n };
// Пороги пыли — тоже независимые константы оракула, ВМЕСТЕ с сетевым
// множителем: Litecoin держит dustRelayFee вдесятеро выше биткоиновского.
const DUST = { tr: 330n, wsh: 330n, wpkh: 294n, pkh: 546n, sh: 540n, p2a: 0n, unknown: 0n };
const DUST_SCALE = { 'btc-mainnet': 1n, 'btc-regtest': 1n, 'ltc-mainnet': 10n, 'ltc-regtest': 10n };

// Жёсткие границы CSV (замечание 3). Значение 0 недопустимо: идиом
// `<n> CSV VERIFY` равносилен `<n> CSV DROP` только при n != 0 — при нуле
// VERIFY снимет со стека ложь и трата провалится. Бит 22 переключает единицу
// измерения на 512 секунд, бит 31 отключает правило целиком: в таблице уровней
// не должно быть ни того, ни другого.
const CSV_MIN = 1, CSV_MAX = 65535;
const CSV_TYPE_FLAG = 0x400000;
const CSV_DISABLE_FLAG = 0x80000000;   // числом: 1<<31 в JS отрицательное

const rnd = n => Math.floor(Math.random() * n);
// CSV нужного листа — снова из БАЙТОВ, а не из параметров состояния.
const leafCsvFor = (U, path) => parseLeaf(U.scripts[U.paths[path].leaf]).csv;
const pick = a => a[rnd(a.length)];
const mkKey = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

const problems = [];
const note = (kind, detail) => problems.push({ kind, detail });

// Случайный адрес получателя нужного типа — строится независимо от построителя.
function randomDest(net) {
  const type = pick(['tr', 'wpkh', 'pkh', 'wsh', 'sh']);
  let out;
  if (type === 'tr') out = { type: 'tr', pubkey: mkKey().pub };
  else if (type === 'wsh') out = { type: 'wsh', hash: Uint8Array.from(randomBytes(32)) };
  else out = { type, hash: Uint8Array.from(randomBytes(20)) };
  const script = btc.OutScript.encode(out);
  return { address: btc.Address(net).encode(btc.OutScript.decode(script)), script, type };
}

// Прямая сверка: сами жёсткие границы модуля должны совпадать с ожиданием.
if (HARD.MAX_FEE_SATS !== ORACLE_FEE.MAX_SATS)
  note('H-03: изменён жёсткий потолок комиссии', `в модуле ${HARD.MAX_FEE_SATS}, ожидалось ${ORACLE_FEE.MAX_SATS}`);
if (HARD.MAX_FEE_BPS !== ORACLE_FEE.MAX_BPS)
  note('H-03: изменена жёсткая доля комиссии', `в модуле ${HARD.MAX_FEE_BPS}, ожидалось ${ORACLE_FEE.MAX_BPS}`);

let built = 0, refused = 0, crashed = 0;
const refusalCodes = new Map();

for (let i = 0; i < ITER; i++) {
  const netKey = pick(Object.keys(EXPECT));
  const net = NETWORKS[netKey];
  const level = pick(Object.keys(EXPECT[netKey]));
  const path = pick(['normal', 'cancel', 'deviceLoss']);

  const main = mkKey(), pult = mkKey(), revault = mkKey();
  let U;
  try { U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey, level, anchorPub: ANCHOR_KEY.pub }); }
  catch (e) { note('состояние не собралось', `${netKey}/${level}: ${e.message}`); continue; }

  // ── Оракул 1: таймлоки в БАЙТАХ против независимой таблицы ──
  const [expN, expP] = EXPECT[netKey][level];
  const csvA = parseLeaf(U.scripts.leafA).csv, csvC = parseLeaf(U.scripts.leafC).csv;
  if (csvA !== expN) note('H-01: CSV Leaf A', `${netKey}/${level}: в скрипте ${csvA}, ожидалось ${expN}`);
  if (csvC !== expP) note('H-01: CSV Leaf C', `${netKey}/${level}: в скрипте ${csvC}, ожидалось ${expP}`);
  if (parseLeaf(U.scripts.leafB).csv !== null) note('Leaf B получил CSV', `${netKey}/${level}`);
  if (!(csvC > csvA)) note('нарушено P > N', `${netKey}/${level}: N=${csvA}, P=${csvC}`);

  // Замечание 3: границы CSV проверяются по БАЙТАМ скрипта.
  for (const [name, v] of [['Leaf A', csvA], ['Leaf C', csvC]]) {
    if (v === 0) note('CSV равен нулю', `${netKey}/${level}, ${name}: с VERIFY это неработающая трата`);
    if (v < CSV_MIN || v > CSV_MAX) note('CSV вне жёстких границ', `${netKey}/${level}, ${name}: ${v}`);
    if (v & CSV_TYPE_FLAG) note('CSV с битом 22 (отсчёт в секундах)', `${netKey}/${level}, ${name}: ${v}`);
    if (v >= CSV_DISABLE_FLAG) note('CSV с битом 31 (правило отключено)', `${netKey}/${level}, ${name}: ${v}`);
  }

  // ── случайные параметры траты ──
  // Мусор подмешивается НАМЕРЕННО, но меньшинством: иначе построитель отказывает
  // почти всегда, и оракулы успешного пути не проверяются вовсе.
  const chance = pct => rnd(100) < pct;

  const total = chance(10)
    ? pick([BigInt(rnd(2000)), HARD.MAX_MONEY, HARD.MAX_MONEY + 1n, 0n])   // край и мусор
    : BigInt(200_000 + rnd(200_000_000));                                   // рабочий диапазон

  // Комиссия внутри жёстких границ: <= 100 000 сат и <= 5 % суммы.
  const feeCap = (v => v > ORACLE_FEE.MAX_SATS ? ORACLE_FEE.MAX_SATS : v)(total * ORACLE_FEE.MAX_BPS / 10000n);
  const feeSats = chance(20)
    ? pick([0n, -1n, 'мусор', null, ORACLE_FEE.MAX_SATS + 1n, ORACLE_FEE.MAX_SATS * 50n, total])
    : (feeCap > 1n ? BigInt(1 + rnd(Number(feeCap > 50_000n ? 50_000n : feeCap))) : 1n);

  const dest = randomDest(net);

  const sendAmount = chance(20)
    ? pick(['ALL', -5n, null, total + 1n, BigInt(100 + rnd(500)), 1n])
    : (chance(50) ? 'all'
       : (total > 400_000n ? BigInt(100_000 + rnd(Number(total / 2n))) : 'all'));

  // Подтверждения: чаще достаточные, иногда нет — обе ветки нужны.
  const need = leafCsvFor(U, path);
  const conf = chance(15)
    ? pick([-1, 'много', null])
    : (chance(70) ? (need === null ? rnd(100) : need + rnd(50)) : rnd(need === null ? 5 : need + 1));

  const utxo = chance(12)
    ? pick([{ txid: 'нет', vout: 0, amount: total, confirmations: conf },
            { txid: hex.encode(randomBytes(32)), vout: -1, amount: total, confirmations: conf },
            null])
    : { txid: hex.encode(randomBytes(32)), vout: rnd(4), amount: total, confirmations: conf };

  const keys = { main, pult, revault };

  let res;
  try {
    res = buildUnvaultSpend({ unvaultState: U, path, utxo, toAddress: dest.address,
                              sendAmount, feeSats, keys, network: net });
  } catch (e) {
    if (e instanceof TxError || e instanceof CovenantError || e instanceof PolicyError) {
      refused++; refusalCodes.set(e.code, (refusalCodes.get(e.code) || 0) + 1);
    } else {
      crashed++; note('НЕОЖИДАННОЕ ИСКЛЮЧЕНИЕ', `${e.name}: ${e.message}`);
    }
    continue;
  }
  built++;

  // ══ Оракулы по фактическим байтам собранной транзакции ══
  const p = parseTx(res.raw, [total]);

  if (p.version !== 2) note('версия транзакции', `получено ${p.version}`);

  // Оракул 2: nSequence против CSV, прочитанного из скрипта листа.
  const leafName = U.paths[path].leaf;
  const leafShape = parseLeaf(U.scripts[leafName]);
  const seq = p.inputs[0].sequence;
  if (leafShape.csv === null) {
    if ((seq & 0x80000000) === 0) note('sequence без CSV', `лист без задержки, но бит 31 сброшен: 0x${seq.toString(16)}`);
  } else if (seq !== leafShape.csv) {
    note('H-02: sequence != CSV из байтов', `лист ${leafName}: в скрипте ${leafShape.csv}, в транзакции ${seq}`);
  }

  // Оракул 3: комиссия вычислена, а не принята на веру.
  if (p.fee !== res.fee) note('комиссия не сходится', `по байтам ${p.fee}, построитель вернул ${res.fee}`);
  if (p.fee <= 0n) note('неположительная комиссия', `${p.fee}`);
  if (p.fee > ORACLE_FEE.MAX_SATS) note('H-03: превышен жёсткий потолок комиссии', `${p.fee} > ${ORACLE_FEE.MAX_SATS}`);
  if (p.fee * 10000n > total * ORACLE_FEE.MAX_BPS) note('H-03: превышена доля комиссии', `${p.fee} от ${total}`);

  // Оракул 4: выходы разобраны независимо.
  const unvaultScriptHex = hex.encode(U.p.script);
  let changeOuts = 0, destOuts = 0;
  for (const o of p.outputs) {
    let type = 'unknown';
    try { type = btc.OutScript.decode(hex.decode(o.script)).type; } catch {}
    const scale = DUST_SCALE[netKey] !== undefined ? DUST_SCALE[netKey] : 1n;
    const threshold = (DUST[type] !== undefined ? DUST[type] : 546n) * scale;
    if (o.amount < threshold) note('пыль на выходе', `тип ${type}, сумма ${o.amount}, порог ${threshold}`);
    if (o.script === unvaultScriptHex) changeOuts++;
    else if (o.script === hex.encode(dest.script)) destOuts++;
    else note('посторонний выход', `скрипт ${o.script.slice(0, 20)}…`);
  }
  if (changeOuts > 1) note('несколько выходов сдачи', `${changeOuts}`);
  if (destOuts !== 1) note('выход получателя не единственный', `${destOuts}`);

  // Оракул 5: свидетель.
  const w = p.inputs[0].witness;
  if (w.length !== leafShape.sigCount + 2)
    note('размер свидетеля', `ожидалось ${leafShape.sigCount + 2}, получено ${w.length}`);
  else {
    if (w[w.length - 2] !== hex.encode(U.scripts[leafName]))
      note('в свидетеле не тот тапскрипт', `лист ${leafName}`);
    const cb = hex.decode(w[w.length - 1]);
    if ((cb.length - 33) % 32 !== 0) note('длина control block', `${cb.length}`);
    for (let s = 0; s < leafShape.sigCount; s++)
      if (hex.decode(w[s]).length !== 64) note('длина подписи', `${hex.decode(w[s]).length}`);
  }

  // Оракул 6: зрелость. Транзакция с CSV не должна собираться при нехватке подтверждений.
  if (leafShape.csv !== null && Number.isInteger(conf) && conf < leafShape.csv)
    note('собрана незрелая трата', `нужно ${leafShape.csv}, подтверждений ${conf}`);
}

console.log(`итераций: ${ITER}   собрано: ${built}   штатных отказов: ${refused}   падений: ${crashed}`);
console.log('коды отказов:', [...refusalCodes.entries()].sort((a, b) => b[1] - a[1])
  .map(([c, n]) => `${c}×${n}`).join(', ') || '—');

if (problems.length) {
  console.log(`\nНАЙДЕНО ПРОБЛЕМ: ${problems.length}`);
  const byKind = new Map();
  for (const p of problems) byKind.set(p.kind, (byKind.get(p.kind) || []).concat(p.detail));
  for (const [k, list] of byKind)
    console.log(`  ${k} ×${list.length}\n    примеры: ${list.slice(0, 3).join('\n             ')}`);
  process.exit(1);
}
console.log('\nПроблем не найдено.');
process.exit(0);
