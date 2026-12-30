// Загружает собранный движок телефона (mobile/dist) в Node как в WebView:
// Web Worker — через worker_threads, остальное — из самого пакета.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const { Worker: TW } = require('worker_threads');
const DIST = path.join(__dirname, '..', 'dist');
class Worker {
  constructor() {
    const boot = `const { parentPort } = require('worker_threads');
      globalThis.self = globalThis;
      if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;
      self.postMessage = (m) => parentPort.postMessage(m);
      self.close = () => process.exit(0);
      parentPort.on('message', (d) => { if (self.onmessage) self.onmessage({ data: d }); });
      require('vm').runInThisContext(require('fs').readFileSync(${JSON.stringify(path.join(DIST, 'setup_signer_worker.js'))}, 'utf8'));`;
    this.t = new TW(boot, { eval: true });
    this.t.on('message', (m) => this.onmessage && this.onmessage({ data: m }));
    this.t.on('error', (e) => this.onerror && this.onerror({ message: e.message }));
  }
  postMessage(m) { this.t.postMessage(m); }
  terminate() { this.t.terminate(); }
}
globalThis.Worker = Worker;
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;   // в WebView он есть всегда, в Node 18 — нет
vm.runInThisContext(fs.readFileSync(path.join(DIST, 'vault_mobile.js'), 'utf8'));
module.exports = globalThis.AVM;
