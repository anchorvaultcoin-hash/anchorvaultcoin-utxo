// Замечание 3: таблица уровней обязана отвергать вырожденные значения CSV.
//
// Идиом скрипта — `<n> CSV VERIFY`. Он равносилен классическому `<n> CSV DROP`
// ТОЛЬКО при n != 0: при нуле VERIFY снимает со стека ложь, и лист становится
// непотратимым навсегда. Плюс биты 22 (отсчёт по 512 секунд) и 31 (правило
// отключено) не должны попадать в значения таймлоков ни при каких условиях.

const { checkPair, covenantLevels, requireLevel, HARD,
        CSV_TYPE_FLAG, CSV_DISABLE_FLAG, PolicyError } = require('../../src/vault/covenant/timelocks.js');
const { scriptNum, decodeScriptNum } = require('../../src/vault/covenant/covenant.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectCode = (label, fn, code) => {
  try { fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) { say(e instanceof PolicyError && e.code === code, label,
                  `ожидали ${code}, получили ${e.name}/${e.code || '—'}`); }
};

// ── вырожденные значения отвергаются ──
// Находка B-14: до исправления порядка проверок все четыре случая ниже
// отвергались общим «больше/меньше предела», а специальные диагнозы были
// недостижимы. Само отклонение было и раньше — изменился только диагноз.
expectCode('N = 0 отвергается именно как нулевой таймлок',
  () => checkPair('btc-regtest', 'X', 0, 10), 'TIMELOCK_ZERO');
expectCode('P = 0 отвергается именно как нулевой таймлок',
  () => checkPair('btc-regtest', 'X', 1, 0), 'TIMELOCK_ZERO');
expectCode('отрицательное значение отвергается как слишком малое',
  () => checkPair('btc-regtest', 'X', -1, 10), 'TIMELOCK_TOO_SMALL');
expectCode('N с битом 22 отвергается именно из-за бита 22',
  () => checkPair('btc-regtest', 'X', CSV_TYPE_FLAG, CSV_TYPE_FLAG + 1), 'TIMELOCK_TYPE_FLAG');
expectCode('N с битом 31 отвергается именно из-за бита 31',
  () => checkPair('btc-regtest', 'X', CSV_DISABLE_FLAG, CSV_DISABLE_FLAG + 1), 'TIMELOCK_DISABLED');
expectCode('осмысленное число с примешанным битом 22 отвергается',
  () => checkPair('btc-regtest', 'X', 144 | CSV_TYPE_FLAG, 432 | CSV_TYPE_FLAG), 'TIMELOCK_TYPE_FLAG');
expectCode('N выше предела BIP-68 отвергается', () => checkPair('btc-regtest', 'X', 65536, 65537), 'TIMELOCK_TOO_LARGE');
expectCode('P не больше N отвергается', () => checkPair('btc-regtest', 'X', 100, 100), 'BAD_GAP');
expectCode('дробное значение отвергается', () => checkPair('btc-regtest', 'X', 1.5, 10), 'BAD_TIMELOCK');

// ── ни один реальный уровень ни в одной сети не нарушает границ ──
let bad = [];
for (const netKey of ['btc-mainnet', 'btc-regtest', 'ltc-mainnet', 'ltc-regtest']) {
  for (const [level, { N, P }] of Object.entries(covenantLevels(netKey))) {
    for (const [name, v] of [['N', N], ['P', P]]) {
      if (v < 1 || v > HARD.CSV_MAX_BLOCKS) bad.push(`${netKey}/${level} ${name}=${v} вне границ`);
      if (v & CSV_TYPE_FLAG) bad.push(`${netKey}/${level} ${name}=${v} бит 22`);
      if (v >= CSV_DISABLE_FLAG) bad.push(`${netKey}/${level} ${name}=${v} бит 31`);
    }
    if (!(P > N)) bad.push(`${netKey}/${level}: P=${P} не больше N=${N}`);
  }
}
say(bad.length === 0, 'все уровни всех сетей в жёстких границах, P > N', bad.join('; '));

// ── кодирование числа в скрипт обратимо и не даёт нуля для наших значений ──
let enc = [];
for (const netKey of ['btc-mainnet', 'ltc-mainnet', 'btc-regtest']) {
  for (const { N, P } of Object.values(covenantLevels(netKey))) {
    for (const v of [N, P]) {
      const back = decodeScriptNum(scriptNum(v));
      if (back !== v) enc.push(`${v} → ${back}`);
      if (scriptNum(v).length === 0) enc.push(`${v} кодируется пустым пушем`);
    }
  }
}
say(enc.length === 0, 'кодирование CSV в байты скрипта обратимо и непусто', enc.join('; '));

// ── ноль кодируется пустым пушем: именно поэтому он и запрещён ──
say(scriptNum(0).length === 0, 'ноль кодируется ПУСТЫМ пушем — с VERIFY это ложь на стеке',
    'поэтому политика не должна выдавать ноль ни при каких входных данных');

// ── requireLevel не выдаёт ничего запрещённого ──
say(requireLevel('ltc-mainnet', 'VAULT').N === 1728 && requireLevel('ltc-mainnet', 'VAULT').P === 4032,
    'боевые значения LTC на месте', 'N=1728, P=4032');

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
