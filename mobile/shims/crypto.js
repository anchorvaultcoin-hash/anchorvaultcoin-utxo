'use strict';
const { Buffer } = require('buffer');
const { sha256 } = require('@noble/hashes/sha2.js');
function randomBytes(n) { const b = new Uint8Array(n); globalThis.crypto.getRandomValues(b); return Buffer.from(b); }
function randomInt(a, b) {
  const lo = b === undefined ? 0 : a, hi = b === undefined ? a : b, range = hi - lo;
  if (!(range > 0 && range <= 0x100000000)) throw new RangeError('randomInt: диапазон');
  const lim = Math.floor(0x100000000 / range) * range, u = new Uint32Array(1);
  for (;;) { globalThis.crypto.getRandomValues(u); if (u[0] < lim) return lo + (u[0] % range); }
}
function createHash(alg) {
  if (String(alg).toLowerCase() !== 'sha256') throw new Error('crypto: только sha256');
  const parts = [];
  return {
    update(d, enc) { parts.push(typeof d === 'string' ? Buffer.from(d, enc || 'utf8') : Buffer.from(d)); return this; },
    digest(enc) { const h = Buffer.from(sha256(Buffer.concat(parts))); return enc ? h.toString(enc) : h; },
  };
}
module.exports = { randomBytes, randomInt, createHash, webcrypto: globalThis.crypto };
