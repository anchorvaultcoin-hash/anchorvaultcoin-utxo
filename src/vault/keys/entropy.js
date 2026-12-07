// Единственная точка получения случайности для ключей (U-12, REPORT_23).
//
// Урок Coldcard, июль 2026: пять лет прошивка молча брала seed из слабого
// программного генератора (~40 бит вместо 128) — из-за ошибки конфигурации
// сборки, не из-за криптографии. Ключи перебрали без доступа к устройству;
// потери ~$116M. Класс ошибки: «источник случайности деградировал, а код
// этого не заметил».
//
// У нас источник — crypto.randomBytes (CSPRNG ядра ОС). Подмена его на слабый
// возможна только через окружение процесса (моки, инструментирование,
// сломанная сборка). Этот модуль делает две вещи, которых у Coldcard не было:
//   1. один вход: все ключи берут байты ТОЛЬКО отсюда, подменить — одно место;
//   2. самопроверка на каждом вызове: байты не нулевые, не повторяют предыдущий
//      вызов, не выглядят как вырожденные (все одинаковые, монотонные).
// Это не доказательство качества энтропии (его дать нельзя), а страховка от
// самого частого отказа — генератор вернул константу или повтор.

const { randomBytes } = require('crypto');

class EntropyError extends Error {
  constructor(code, msg) { super(msg); this.name = 'EntropyError'; this.code = code; }
}

let last = null;

function looksDegenerate(b) {
  let allSame = true, monotone = true;
  for (let i = 1; i < b.length; i++) {
    if (b[i] !== b[0]) allSame = false;
    if (b[i] !== ((b[i - 1] + 1) & 0xff)) monotone = false;
  }
  return allSame || monotone;
}

// n байт случайности для ключевого материала. Бросает, если источник выглядит
// сломанным — лучше не создать ключ, чем создать перебираемый.
function secureRandom(n = 32) {
  const b = Uint8Array.from(randomBytes(n));
  if (b.length !== n) throw new EntropyError('SHORT', `генератор вернул ${b.length} байт вместо ${n}`);
  if (looksDegenerate(b)) throw new EntropyError('DEGENERATE', 'генератор вернул вырожденные байты');
  if (last && last.length === b.length && last.every((v, i) => v === b[i]))
    throw new EntropyError('REPEAT', 'генератор вернул те же байты, что и в прошлый раз');
  last = b.slice();
  return b;
}

// Проверка при старте: 64 вызова, все различны, ни одного вырожденного.
function selfTest() {
  const seen = new Set();
  for (let i = 0; i < 64; i++) {
    const b = secureRandom(32);
    const k = Buffer.from(b).toString('hex');
    if (seen.has(k)) throw new EntropyError('REPEAT', 'самопроверка: повтор на выборке из 64');
    seen.add(k);
  }
  return true;
}

module.exports = { secureRandom, selfTest, EntropyError };
