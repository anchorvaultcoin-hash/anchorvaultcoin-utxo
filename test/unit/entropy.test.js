// U-12 (REPORT_23): страховка от Coldcard-класса отказа — генератор
// случайности деградировал, а код этого не заметил. Здесь генератор ЛОМАЕТСЯ
// намеренно, и ожидается отказ создавать ключ, а не тихий слабый ключ.

const crypto = require('crypto');
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const fails = (label, fn, code) => { try { fn(); say(false, label, 'ошибки не было'); } catch (e) { say(e.code === code, label, `${e.code}: ${e.message}`); } };

const real = crypto.randomBytes;
function withRng(impl, fn) {
  crypto.randomBytes = impl;
  // модуль читает randomBytes при загрузке — перезагружаем его под подменой
  delete require.cache[require.resolve('../../src/vault/keys/entropy.js')];
  try { return fn(require('../../src/vault/keys/entropy.js')); }
  finally { crypto.randomBytes = real; delete require.cache[require.resolve('../../src/vault/keys/entropy.js')]; }
}

console.log('── исправный генератор ──');
withRng(real, ({ secureRandom, selfTest }) => {
  say(selfTest() === true, 'самопроверка проходит на системном CSPRNG');
  const a = secureRandom(32), b = secureRandom(32);
  say(a.length === 32 && Buffer.compare(Buffer.from(a), Buffer.from(b)) !== 0, 'два вызова дают разные 32 байта');
});

console.log('\n── сломанные генераторы (класс Coldcard) ──');
withRng(n => Buffer.alloc(n, 0), ({ secureRandom }) =>
  fails('нули отвергнуты', () => secureRandom(32), 'DEGENERATE'));
withRng(n => Buffer.alloc(n, 0x5a), ({ secureRandom }) =>
  fails('константа отвергнута', () => secureRandom(32), 'DEGENERATE'));
withRng(n => Buffer.from(Array.from({ length: n }, (_, i) => i & 0xff)), ({ secureRandom }) =>
  fails('счётчик 0,1,2,… отвергнут', () => secureRandom(32), 'DEGENERATE'));
withRng(n => Buffer.from('a3f1c9e277b40d5e8c6f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d', 'hex').subarray(0, n), ({ secureRandom }) =>
  fails('генератор, повторяющий выдачу, отвергнут на втором вызове', () => { secureRandom(32); secureRandom(32); }, 'REPEAT'));
withRng(n => Buffer.alloc(16, 0x11), ({ secureRandom }) =>
  fails('короткая выдача отвергнута', () => secureRandom(32), 'SHORT'));

console.log('\n── ключи не создаются на сломанном генераторе ──');
withRng(n => Buffer.alloc(n, 0), () => {
  delete require.cache[require.resolve('../../src/vault/keys/keys.js')];
  delete require.cache[require.resolve('../../src/vault/keys/domains.js')];
  const { newMnemonic, generateBurnKey } = require('../../src/vault/keys/keys.js');
  const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
  fails('seed-фраза не создаётся', () => newMnemonic(24), 'DEGENERATE');
  fails('эфемерный ключ не создаётся', () => generateBurnKey(), 'DEGENERATE');
  fails('revault не создаётся', () => generateRevaultKey(), 'DEGENERATE');
});
delete require.cache[require.resolve('../../src/vault/keys/keys.js')];
delete require.cache[require.resolve('../../src/vault/keys/domains.js')];

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad ? 1 : 0);
