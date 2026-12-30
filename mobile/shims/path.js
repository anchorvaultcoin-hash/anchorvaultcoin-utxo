'use strict';
const norm = (p) => { const abs = p.startsWith('/'); const out = []; for (const s of p.split('/')) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); } return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.'); };
const join = (...a) => norm(a.filter(x => x !== '').join('/'));
const resolve = (...a) => { let r = ''; for (const x of a) r = x.startsWith('/') ? x : r + '/' + x; return norm(r.startsWith('/') ? r : '/' + r); };
const dirname = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i <= 0 ? (n.startsWith('/') ? '/' : '.') : n.slice(0, i); };
const basename = (p, ext) => { let b = norm(p).split('/').pop(); if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length); return b; };
const extname = (p) => { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; };
module.exports = { join, resolve, dirname, basename, extname, isAbsolute: (p) => p.startsWith('/'), sep: '/', normalize: norm };
module.exports.posix = module.exports;
