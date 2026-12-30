'use strict';
// ЗАПЕЧАТАННАЯ СТРОКА ВОССТАНОВЛЕНИЯ.
//
// В строке лежат готовые подписи начала вывода. Денег они не отдают, но чужой человек с открытой строкой мог бы раз
// за разом начинать вывод, пока не кончатся отмены. Поэтому наружу строка выходит запечатанной: открывает её основная
// фраза сейфа или запасная, каждая сама по себе. Без фразы видны только сеть и последние знаки адреса.
//
// Закрыть её может любой, у кого есть паспорт сейфа: хватает открытых ключей человека, фраза для этого не нужна.
// Случайности нет: ключ берётся из самого содержимого, а в нём подписи, которых никто посторонний не знает. Поэтому
// один и тот же сейф даёт одну и ту же строку.
//
// Из инструментов — только SHA-256 (HMAC, HKDF) и умножение точки secp256k1: прочитать строку можно на любом языке,
// без нашего кода. Устройство описано в docs/VAULT_P2WSH.md, там же программа чтения.
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { hmac } = require('@noble/hashes/hmac.js');
const { hkdf } = require('@noble/hashes/hkdf.js');
const { hex } = require('@scure/base');

const TAIL = 8, POINT = 33, KEY = 32, TAG = 16;
const NAME = 'AnchorVaultCoin recovery string v3: ';
const ascii = (s) => new TextEncoder().encode(s);
function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const xor = (a, b) => a.map((x, i) => x ^ b[i]);
const same = (a, b) => a.length === b.length && a.reduce((d, x, i) => d | (x ^ b[i]), 0) === 0;
const digest = (what, data) => sha256(join(ascii(NAME + what), data));
const derive = (key, salt, what) => hkdf(sha256, key, salt, ascii(NAME + what), KEY);
const sharedKey = (priv, pub) => secp256k1.getSharedSecret(priv, pub, true).slice(1);          // только x: чётность точки не важна
function cover(key, salt, data) {
  const k = derive(key, salt, 'body'), out = new Uint8Array(data.length);
  for (let i = 0, n = 0; n < data.length; i++) {
    const block = hmac(sha256, k, Uint8Array.of(i >>> 24, i >>> 16, i >>> 8, i));
    for (let j = 0; j < KEY && n < data.length; j++, n++) out[n] = data[n] ^ block[j];
  }
  return out;
}
const tagOf = (key, salt, data) => hmac(sha256, derive(key, salt, 'tag'), data).slice(0, TAG);

// inner — содержимое; v — версия паспорта; to — два открытых ключа: основной и запасной.
function seal(inner, { v, net, tail, to }) {
  if (tail.length !== TAIL || to.length !== 2) throw new Error('запечатать строку нечем: не те ключи или адрес');
  const key = digest('key', inner), eph = digest('ephemeral', inner), R = secp256k1.getPublicKey(eph, true), name = ascii(net);
  const slots = to.map((p, i) => xor(key, derive(sharedKey(eph, hex.decode(p.length === 64 ? '02' + p : p)), R, `slot ${i + 1}`)));
  const open = join(Uint8Array.of(v, name.length), name, ascii(tail), R, ...slots, cover(key, R, inner));
  return join(open, tagOf(key, R, open));
}

function parse(data) {
  const n = data[1], from = 2 + n + TAIL, body = from + POINT + 2 * KEY;
  if (!(n > 0) || data.length <= body + TAG) throw new Error('данных меньше, чем должно быть');
  const text = (a, b) => String.fromCharCode(...data.subarray(a, b)), R = data.slice(from, from + POINT), end = data.length - TAG;
  return { v: data[0], net: text(2, 2 + n), tail: text(2 + n, from),
    // Содержимое или null, если ключ не подошёл. place — чьё место: 0 — основной фразы, 1 — запасной. Обе фразы выводят
    // свой ключ одним путём, поэтому без места запасная фраза сошла бы за основную.
    open(priv, place) {
      const at = from + POINT + place * KEY, key = xor(data.slice(at, at + KEY), derive(sharedKey(priv, R), R, `slot ${place + 1}`));
      if (!same(tagOf(key, R, data.subarray(0, end)), data.subarray(end))) return null;
      const inner = cover(key, R, data.subarray(body, end));
      return same(digest('key', inner), key) ? inner : null;
    } };
}

module.exports = { seal, parse, TAIL };
