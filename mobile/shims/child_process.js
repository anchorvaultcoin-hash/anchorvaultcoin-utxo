'use strict';
// fork() → Web Worker: одноразовый подписант переходов живёт в отдельном потоке,
// его ключ не попадает в память страницы и стирается при завершении.
function fork() {
  const w = new Worker(globalThis.AV_SIGNER_URL || 'setup_signer_worker.js');
  const L = { message: [], exit: [], error: [] }; let dead = false;
  const emit = (ev, x) => { const ls = L[ev].slice(); L[ev] = L[ev].filter(f => !f.once); for (const f of ls) f.fn(x); };
  const die = (code) => { if (dead) return; dead = true; try { w.terminate(); } catch (_) {} setTimeout(() => emit('exit', code), 0); };
  w.onmessage = (e) => { const m = e.data; if (m && m.__exit !== undefined) return die(m.__exit); emit('message', m); };
  w.onerror = (e) => { emit('error', new Error(e.message || 'worker error')); die(1); };
  return {
    on(ev, fn) { (L[ev] || (L[ev] = [])).push({ fn }); return this; },
    once(ev, fn) { (L[ev] || (L[ev] = [])).push({ fn, once: true }); return this; },
    send(m) { if (dead) throw new Error('подписант завершён'); w.postMessage(m); return true; },
    kill() { die(null); return true; },
    stderr: null,
  };
}
module.exports = { fork };
