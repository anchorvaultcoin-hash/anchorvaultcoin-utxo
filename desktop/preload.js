// Мост между страницей пульта и главным процессом.
//
// Наружу — только перечисленные функции; ipcRenderer целиком странице не
// отдаётся: с ним внедрённый код мог бы звать любой канал главного процесса.
// Каждый вызов, который подписывает, заменяет или удаляет ключ, главный
// процесс подтверждает нативным окном.

'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Electron приписывает к ошибке главного процесса служебное начало («Error invoking remote method …») —
// человеку оно ни к чему, до страницы доходит только сам текст.
const call = async (ch, args) => {
  try { return await ipcRenderer.invoke(ch, args); }
  catch (e) { throw new Error(String((e && e.message) || e).replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '')); }
};

// Имена и форма — как в мобильном плагине SecureWallet (Capacitor):
// страница пульта работает с ними одинаково на телефоне и на компьютере.
contextBridge.exposeInMainWorld('SecureWallet', {
  getAddress:      (opts) => call('sw-getAddress', opts || {}),
  createWallet:    (opts) => call('sw-createWallet', opts || {}),
  importWallet:    (opts) => call('sw-importWallet', opts || {}),
  listWallets:     ()     => call('sw-listWallets'),
  signTypedData:   (opts) => call('sw-signTypedData', opts || {}),
  signTransaction: (opts) => call('sw-signTransaction', opts || {}),
  deleteWallet:    (opts) => call('sw-deleteWallet', opts || {}),
});

// Основная фраза сейфа (BTC/LTC). Создание и проверка идут в отдельном
// окне фраз приложения; страница получает только отпечаток фразы.
contextBridge.exposeInMainWorld('SecureSeed', {
  createUtxoSeed: (opts) => call('seed-createUtxo', opts || {}),
  checkUtxoSeed:  (opts) => call('seed-checkUtxo', opts || {}),
  // Кошелёк BTC/LTC для приёма: страница получает только адреса
  createWalletSeed: (opts) => call('seed-createWallet', opts || {}),
  checkWalletSeed:  (opts) => call('seed-checkWallet', opts || {}),
  // Единое восстановление: одна фраза → кошелёк Ethereum и кошелёк BTC/LTC
  restoreAll:       (opts) => call('seed-restoreAll', opts || {}),
});

// Свой кошелёк BTC/LTC: вход по фразе (ввод — только в окне фраз приложения),
// баланс, перевод. Странице — отпечаток, адреса, суммы и txid; подпись и сид —
// в главном процессе, отправку подтверждает нативное окно.
contextBridge.exposeInMainWorld('SecureUtxo', {
  status:  ()     => call('utxo-status', {}),
  login:   (opts) => call('utxo-login', opts || {}),
  logout:  ()     => call('utxo-logout', {}),
  balance: (opts) => call('utxo-balance', opts || {}),
  receive: (opts) => call('utxo-receive', opts || {}),
  health:  (opts) => call('utxo-health', opts || {}),
  history: (opts) => call('utxo-history', opts || {}),
  prepare: (opts) => call('utxo-prepare', opts || {}),
  send:    (opts) => call('utxo-send', opts || {}),
});

// Сейфы BTC/LTC: создание, вывод, отмена, строка восстановления. Ключи и паспорта —
// в главном процессе; каждое действие с деньгами подтверждает нативное окно.
contextBridge.exposeInMainWorld('SecureVault', {
  list:   (opts) => call('vault-list', opts || {}),
  create: (opts) => call('vault-create', opts || {}),
  start:  (opts) => call('vault-start', opts || {}),
  finish: (opts) => call('vault-finish', opts || {}),
  cancel: (opts) => call('vault-cancel', opts || {}),
  reservePreview: (opts) => call('vault-reserve-preview', opts || {}),
  reserveAddress: (opts) => call('vault-reserve-address', opts || {}),
  setReserveAddress: (opts) => call('vault-reserve-address-set', opts || {}),
  cancelReserveAddress: (opts) => call('vault-reserve-address-cancel', opts || {}),
  reserve: (opts) => call('vault-reserve', opts || {}),
  core:   (opts) => call('vault-core', opts || {}),
  saveCore: (opts) => call('vault-core-save', opts || {}),
  restore: (opts) => call('vault-restore', opts || {}),
  protect: (opts) => call('vault-protect', opts || {}),
  changePassword: (opts) => call('vault-password', opts || {}),
  phoneGive: (opts) => call('vault-phone', opts || {}),
  phoneLost: (opts) => call('vault-phone-lost', opts || {}),
  watchPlan: (opts) => call('vault-watchplan', opts || {}),
});

// Обновления: состояние, ручная проверка, открыть вопрос «Обновить?». Решение,
// скачивание и проверку подписи ведёт главный процесс; странице — только номер
// версии для плашки.
contextBridge.exposeInMainWorld('SecureUpdate', {
  state:  () => call('upd-state'),
  check:  () => call('upd-check'),
  offer:  () => call('upd-offer'),
  onState: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('upd-available', (_e, d) => {
      const v = (x) => (typeof x === 'string' && /^\d+\.\d+\.\d+$/.test(x) ? x : null);
      cb({ enabled: !!(d && d.enabled), current: v(d && d.current), version: v(d && d.version), outdated: !!(d && d.outdated === true) });
    });
  },
});

// Язык пульта — для нативных окон, уведомлений и ошибок.
contextBridge.exposeInMainWorld('SecureUi', { lang: (l) => call('ui-lang', l), alarm: (kind) => call('ui-alarm', kind) });

// Пульт узнаёт, что работает в Electron (не Capacitor и не браузер)
contextBridge.exposeInMainWorld('__ELECTRON__', true);
