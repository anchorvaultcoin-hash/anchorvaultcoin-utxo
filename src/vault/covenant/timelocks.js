// Политика таймлоков pseudo-covenant.
//
// H-01 (BTC-значения попадали в LTC) и H-03 (вызывающий код мог переопределить
// лимиты) закрываются здесь КОНСТРУКТИВНО: наружу не выставлен ни один параметр,
// которым можно подменить N или P. На вход идёт только идентификатор сети и имя
// уровня, всё остальное вычисляется внутри.
//
//   network + level  →  внутренняя политика  →  N, P
//
// Никакого `levels = DEFAULT` в сигнатуре. Забыть передать нечего.

const { NETWORKS, requireFullSupport } = require('../network_rules/networks.js');

class PolicyError extends Error {
  constructor(code, msg) { super(msg); this.name = 'PolicyError'; this.code = code; }
}

// ── HARD INVARIANTS (§13). Отключить нельзя, сузить нельзя, расширить нельзя. ──
const HARD = {
  CSV_MIN_BLOCKS: 1,        // ниже — CSV теряет смысл
  CSV_MAX_BLOCKS: 65535,    // предел BIP-68 для отсчёта в блоках
  MIN_GAP_BLOCKS: 1,        // P обязан быть строго больше N
};

// Уровни задаются в СУТКАХ, а не в блоках: одно и то же обещание пользователю
// во всех сетях. Пересчёт в блоки — по скорости блока конкретной сети.
const LEVEL_DAYS = {
  SAFE:     { normalDays: 1, deviceLossDays: 3  },
  VAULT:    { normalDays: 3, deviceLossDays: 7  },
  FORTRESS: { normalDays: 7, deviceLossDays: 14 },
};

// Отдельный уровень только для regtest: настоящие сутки в тесте не ждут.
// Доступен ИСКЛЮЧИТЕЛЬНО в regtest-сетях — на mainnet его просто нет в таблице.
const REGTEST_ONLY = {
  TEST_FAST: { N: 20, P: 40 },
};

function isRegtest(netKey) {
  const net = NETWORKS[netKey];
  return !!net && net.chain === 'regtest';
}

function blocksForDays(net, days) {
  const perDay = Math.round(86400 / net.blockSeconds);
  return Math.round(days * perDay);
}

// Полная таблица уровней для сети. Всё, что вернулось отсюда, уже проверено.
function covenantLevels(netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new PolicyError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  requireFullSupport(netKey);           // не-full сети сейф не получают вовсе

  const out = {};
  for (const [lvl, d] of Object.entries(LEVEL_DAYS)) {
    out[lvl] = checkPair(netKey, lvl,
      blocksForDays(net, d.normalDays),
      blocksForDays(net, d.deviceLossDays));
  }
  if (isRegtest(netKey)) {
    for (const [lvl, v] of Object.entries(REGTEST_ONLY)) {
      out[lvl] = checkPair(netKey, lvl, v.N, v.P);
    }
  }
  return out;
}

// Флаги nSequence по BIP-68. Бит 22 переключает единицу измерения на 512
// секунд, бит 31 отключает относительный таймлок целиком. Ни того, ни другого
// в таблице уровней быть не должно: мы считаем в блоках и рассчитываем на то,
// что правило работает.
// Записаны числами, а не сдвигами: 1 << 31 в JavaScript даёт ОТРИЦАТЕЛЬНОЕ
// значение, и побитовая проверка с ним работает не так, как ожидается.
const CSV_TYPE_FLAG = 0x400000;         // 4 194 304
const CSV_DISABLE_FLAG = 0x80000000;    // 2 147 483 648

// Единственное место, где пара (N, P) объявляется допустимой.
function checkPair(netKey, level, N, P) {
  const where = `сеть ${netKey}, уровень ${level}`;
  for (const [name, v] of [['N', N], ['P', P]]) {
    if (!Number.isInteger(v))
      throw new PolicyError('BAD_TIMELOCK', `${where}: ${name} не целое число`);
    // НАХОДКА B-14 (мутационный прогон, мутанты M05/M06).
    // Раньше проверка диапазона стояла ПЕРВОЙ, и три ветки ниже были
    // недостижимы: любое значение с битом 22 или 31 больше 65535, а ноль
    // меньше минимума — до специальных сообщений дело не доходило никогда.
    // Защита от этого не слабела (значение всё равно отвергалось), но
    // диагностика врала: тому, кто вручную собрал nSequence с флагом BIP-68,
    // сообщали «больше предела», а не «включён отсчёт по 512 секунд».
    // Порядок исправлен: сначала вырожденные и флаговые случаи, потом диапазон.
    //
    // Ноль отдельно: скрипт использует идиом `<n> CSV VERIFY`, и он равносилен
    // `<n> CSV DROP` только при n != 0. При нуле VERIFY снимет со стека ложь,
    // и трата станет невозможной — сейф запрётся навсегда.
    if (v === 0)
      throw new PolicyError('TIMELOCK_ZERO',
        `${where}: ${name}=0 недопустим — с идиомом CSV VERIFY трата станет невозможной`);
    // Отрицательные ловим здесь: в дополнительном коде у них выставлены все
    // старшие биты, и флаговые проверки дали бы неверный диагноз.
    if (v < HARD.CSV_MIN_BLOCKS)
      throw new PolicyError('TIMELOCK_TOO_SMALL',
        `${where}: ${name}=${v} меньше жёсткого минимума ${HARD.CSV_MIN_BLOCKS}`);
    if (v & CSV_TYPE_FLAG)
      throw new PolicyError('TIMELOCK_TYPE_FLAG',
        `${where}: ${name}=${v} содержит бит 22 — это отсчёт по 512 секунд, а не по блокам`);
    if (v >= CSV_DISABLE_FLAG)
      throw new PolicyError('TIMELOCK_DISABLED',
        `${where}: ${name}=${v} содержит бит 31 — относительный таймлок был бы отключён`);
    if (v > HARD.CSV_MAX_BLOCKS)
      throw new PolicyError('TIMELOCK_TOO_LARGE',
        `${where}: ${name}=${v} больше предела BIP-68 ${HARD.CSV_MAX_BLOCKS}`);
  }
  // P > N — не пожелание, а несущее свойство Leaf C: путь «только main»
  // обязан ждать заметно дольше обычного, чтобы CANCEL успел сработать.
  if (P - N < HARD.MIN_GAP_BLOCKS)
    throw new PolicyError('BAD_GAP',
      `${where}: P=${P} должно быть строго больше N=${N} минимум на ${HARD.MIN_GAP_BLOCKS}`);
  return { N, P };
}

// Единственная точка входа для построителя сейфа.
function requireLevel(netKey, level) {
  const table = covenantLevels(netKey);
  const lv = table[level];
  if (!lv) {
    const avail = Object.keys(table).join(', ');
    throw new PolicyError('UNKNOWN_LEVEL',
      `уровень «${level}» недоступен в сети ${netKey}. Доступны: ${avail}`);
  }
  return { ...lv };
}


// ── ИСПРАВЛЕНИЕ B-5 (аудит REPORT_15) ──────────────────────────────────────
// Экспортируемые таблицы замораживаются НАВСЕГДА. Без этого любой код в том же
// процессе — зависимость, плагин, будущая сборка внутри ПУЛЬТа — двумя
// присваиваниями поднимает потолок комиссии или сжимает окно отмены до одного
// блока. Проверено на живом узле: комиссия 90 % от суммы и N=1 вместо 432.
function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}
deepFreeze(HARD);
deepFreeze(LEVEL_DAYS);
deepFreeze(REGTEST_ONLY);

module.exports = { covenantLevels, requireLevel, checkPair, HARD, LEVEL_DAYS, REGTEST_ONLY,
                   CSV_TYPE_FLAG, CSV_DISABLE_FLAG, PolicyError, isRegtest };
