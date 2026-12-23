// process внутри Web Worker подписанта: send → postMessage, on('message') → onmessage.
const ls = { message: [], disconnect: [] };
self.onmessage = (e) => { for (const f of ls.message) f(e.data); };
globalThis.process = { env: {}, pid: 1, platform: 'browser', versions: {}, argv: [],
  send(m) { self.postMessage(m); return true; },
  on(ev, fn) { (ls[ev] || (ls[ev] = [])).push(fn); return this; },
  exit(code) { self.postMessage({ __exit: code || 0 }); self.close(); },
  kill() { return true; } };
