// Чтение и запись файлов сейфа настольного приложения в тестах: на диске они под шифром,
// ключ выводится из фразы сейфа (desktop/lib/vault_files.js).
'use strict';
const fs = require('fs'), path = require('path');
const VF = require('../desktop/lib/vault_files.js');
module.exports = (vaults, keyStore) => {
  const secrets = (id) => JSON.parse(Buffer.from(keyStore.getKey('v' + id).slice(2), 'hex').toString('utf8'));
  // У сейфа под паролем фразы в хранилище нет, там лежит ключ файлов сторожа.
  const io = (nk, id) => { const s = secrets(id); return s.l === 1 ? VF.ioForKey(Buffer.from(s.k, 'hex'), nk, id) : VF.ioFor(s.p, nk, id); };
  return {
    read: (nk, id, name, sub = '') => JSON.parse(io(nk, id).unwrap(name, fs.readFileSync(path.join(vaults, nk, id, sub, name), 'utf8'))),
    write: (nk, id, name, text, sub = '') => fs.writeFileSync(path.join(vaults, nk, id, sub, name), io(nk, id).wrap(name, text)),
  };
};
