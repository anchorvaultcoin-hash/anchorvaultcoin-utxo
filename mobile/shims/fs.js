'use strict';
// Файловая система в памяти для движка сейфа. Содержимое папки сейфа после создания
// приложение сохраняет само (snapshot/restore), на диск телефона движок не пишет.
const { Buffer } = require('buffer');
const files = new Map();   // путь → Buffer
const dirs = new Set(['/']);
let onChange = null;
const changed = () => { if (onChange) try { onChange(); } catch (_) {} };
let fdSeq = 3; const fds = new Map();
const norm = (p) => String(p).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
const err = (code, p) => { const e = new Error(`${code}: ${p}`); e.code = code; return e; };
const parent = (p) => norm(p).replace(/\/[^/]*$/, '') || '/';
function mkdirSync(p, o) {
  p = norm(p);
  if (o && o.recursive) { let cur = ''; for (const part of p.split('/').filter(Boolean)) { cur += '/' + part; dirs.add(cur); } return; }
  if (dirs.has(p)) throw err('EEXIST', p);
  dirs.add(p);
}
function existsSync(p) { p = norm(p); return files.has(p) || dirs.has(p); }
function writeFileSync(p, d, enc) { p = norm(p); files.set(p, typeof d === 'string' ? Buffer.from(d, typeof enc === 'string' ? enc : 'utf8') : Buffer.from(d));  changed(); }
function readFileSync(p, o) {
  p = norm(p); if (!files.has(p)) throw err('ENOENT', p);
  const b = files.get(p), enc = typeof o === 'string' ? o : o && o.encoding;
  return enc ? b.toString(enc) : Buffer.from(b);
}
function statSync(p) {
  p = norm(p);
  if (files.has(p)) return { size: files.get(p).length, isFile: () => true, isDirectory: () => false, mtimeMs: Date.now() };
  if (dirs.has(p)) return { size: 0, isFile: () => false, isDirectory: () => true, mtimeMs: Date.now() };
  throw err('ENOENT', p);
}
function unlinkSync(p) { p = norm(p); if (!files.delete(p)) throw err('ENOENT', p); changed(); }
function renameSync(a, b) { a = norm(a); b = norm(b); if (!files.has(a)) throw err('ENOENT', a); files.set(b, files.get(a)); files.delete(a); changed(); }
function copyFileSync(a, b) { files.set(norm(b), Buffer.from(readFileSync(a))); }
function openSync(p, flags) {
  p = norm(p); flags = flags || 'r';
  if (flags === 'r') { if (!files.has(p) && !dirs.has(p)) throw err('ENOENT', p); }
  else if (flags.includes('x')) { if (files.has(p)) throw err('EEXIST', p); files.set(p, Buffer.alloc(0)); }
  else if (flags.startsWith('w')) files.set(p, Buffer.alloc(0));
  const fd = fdSeq++; fds.set(fd, p); return fd;
}
function writeSync(fd, data, off, len) {
  const p = fds.get(fd); if (!p) throw err('EBADF', String(fd));
  let chunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  if (typeof off === 'number') chunk = chunk.subarray(off, off + (typeof len === 'number' ? len : chunk.length - off));
  files.set(p, Buffer.concat([files.get(p) || Buffer.alloc(0), chunk]));
  return chunk.length;
}
function closeSync(fd) { fds.delete(fd); changed(); }
function fsyncSync() {}
function chmodSync() {}
function fchmodSync() {}
function readdirSync(p) {
  p = norm(p); const pre = p === '/' ? '/' : p + '/'; const out = new Set();
  for (const k of [...files.keys(), ...dirs]) if (k.startsWith(pre) && k !== p) out.add(k.slice(pre.length).split('/')[0]);
  return [...out];
}
function rmSync(p) { p = norm(p); for (const k of [...files.keys()]) if (k === p || k.startsWith(p + '/')) files.delete(k); for (const d of [...dirs]) if (d === p || d.startsWith(p + '/')) dirs.delete(d); changed(); }
// для приложения: снять/вернуть папку сейфа целиком (JSON: путь → base64)
function snapshot(dir) { dir = norm(dir); const o = {}; for (const [k, v] of files) if (k.startsWith(dir + '/')) o[k.slice(dir.length + 1)] = v.toString('base64'); return o; }
function restore(dir, o) { dir = norm(dir); mkdirSync(dir, { recursive: true }); for (const k of Object.keys(o)) files.set(dir + '/' + k, Buffer.from(o[k], 'base64')); }
function setOnChange(f) { onChange = f; }
module.exports = { setOnChange, mkdirSync, existsSync, writeFileSync, readFileSync, statSync, unlinkSync, renameSync, copyFileSync,
  openSync, writeSync, closeSync, fsyncSync, chmodSync, fchmodSync, readdirSync, rmSync, snapshot, restore, constants: {}, promises: {} };
