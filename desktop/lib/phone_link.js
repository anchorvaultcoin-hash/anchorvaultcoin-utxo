// СВЯЗЬ КОМПЬЮТЕРА И ТЕЛЕФОНА ЧЕРЕЗ ЭКРАН. Посылка сжимается и режется на несколько QR-кодов, окно показывает их по
// кругу, телефон собирает камерой в любом порядке. Ни сети, ни серверов, ни буфера обмена.
'use strict';
const crypto = require('crypto');
const zlib = require('zlib');

const HEAD = 'AVP1', B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PART = 480, MAX_PARTS = 40, MAX_BYTES = 400_000;
const LINE = /^AVP1:([A-Z2-7]{10}):(\d{1,2}):(\d{1,2}):([A-Z2-7]{1,600})$/;

function b32(buf) {
  let out = '', acc = 0, n = 0;
  for (const x of buf) { acc = (acc << 8) | x; n += 8; while (n >= 5) { n -= 5; out += B32[(acc >>> n) & 31]; } acc &= (1 << n) - 1; }
  return n ? out + B32[(acc << (5 - n)) & 31] : out;
}
function unb32(s) {
  const out = []; let acc = 0, n = 0;
  for (const c of s) { acc = (acc << 5) | B32.indexOf(c); n += 5; if (n >= 8) { n -= 8; out.push((acc >>> n) & 255); } acc &= (1 << n) - 1; }
  return Buffer.from(out);
}
const tagOf = (body) => b32(crypto.createHash('sha256').update(body).digest()).slice(0, 10);

/** Посылка → строки для QR-кодов. */
function frames(obj) {
  const body = b32(zlib.deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 9 })), tag = tagOf(body), n = Math.ceil(body.length / PART);
  if (n > MAX_PARTS) throw new Error('посылка для телефона слишком велика');
  return Array.from({ length: n }, (_, i) => `${HEAD}:${tag}:${i + 1}:${n}:${body.slice(i * PART, (i + 1) * PART)}`);
}
const isFrame = (text) => typeof text === 'string' && LINE.test(text.trim());

/** Сборщик на телефоне: add(строка) → { have, total }, а с последней частью ещё и { obj }. */
function collector() {
  let tag = null, total = 0, parts = new Map();
  return {
    add(text) {
      const m = LINE.exec(String(text === null || text === undefined ? '' : text).trim());
      if (!m) throw new Error('это не код с компьютера AnchorVaultCoin');
      const i = Number(m[2]), n = Number(m[3]);
      if (n < 1 || n > MAX_PARTS || i < 1 || i > n) throw new Error('это не код с компьютера AnchorVaultCoin');
      if (m[1] !== tag || n !== total) { tag = m[1]; total = n; parts = new Map(); }       // показали другую посылку
      parts.set(i, m[4]);
      if (parts.size < total) return { have: parts.size, total };
      const body = Array.from({ length: total }, (_, k) => parts.get(k + 1)).join('');
      tag = null; parts = new Map();
      if (tagOf(body) !== m[1]) throw new Error('код прочитан с ошибкой — наведите камеру ещё раз');
      let obj;
      try { obj = JSON.parse(zlib.inflateRawSync(unb32(body), { maxOutputLength: MAX_BYTES }).toString('utf8')); }
      catch { throw new Error('код прочитан с ошибкой — наведите камеру ещё раз'); }
      return { have: n, total: n, obj };
    },
  };
}

// Шесть цифр, которые знает только тот, кто собрал посылку целиком: телефон показывает их, человек вводит на компьютере.
const codeOf = (secret, checksum) => String(parseInt(crypto.createHash('sha256').update(`anchorvault:phone:v1|${secret}|${checksum}`).digest('hex').slice(0, 12), 16) % 1000000).padStart(6, '0');

module.exports = { frames, isFrame, collector, codeOf };
