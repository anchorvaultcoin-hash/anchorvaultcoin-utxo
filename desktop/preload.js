// Мост между страницей пульта и главным процессом.
//
// Наружу — только перечисленные функции; ipcRenderer целиком странице не
// отдаётся: с ним внедрённый код мог бы звать любой канал главного процесса.
// Каждый вызов, который подписывает, заменяет или удаляет ключ, главный
// процесс подтверждает нативным окном.

'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Имена и форма — как в мобильном плагине SecureWallet (Capacitor):
// страница пульта работает с ними одинаково на телефоне и на компьютере.
contextBridge.exposeInMainWorld('SecureWallet', {
  getAddress:      (opts) => ipcRenderer.invoke('sw-getAddress', opts || {}),
  createWallet:    (opts) => ipcRenderer.invoke('sw-createWallet', opts || {}),
  importWallet:    (opts) => ipcRenderer.invoke('sw-importWallet', opts || {}),
  listWallets:     ()     => ipcRenderer.invoke('sw-listWallets'),
  signTypedData:   (opts) => ipcRenderer.invoke('sw-signTypedData', opts || {}),
  signTransaction: (opts) => ipcRenderer.invoke('sw-signTransaction', opts || {}),
  deleteWallet:    (opts) => ipcRenderer.invoke('sw-deleteWallet', opts || {}),
});

// Фраза владельца UTXO-сейфа (BTC/LTC). Создание и проверка идут в отдельном
// окне фраз приложения; страница получает только отпечаток фразы.
contextBridge.exposeInMainWorld('SecureSeed', {
  createUtxoSeed: (opts) => ipcRenderer.invoke('seed-createUtxo', opts || {}),
  checkUtxoSeed:  (opts) => ipcRenderer.invoke('seed-checkUtxo', opts || {}),
  // Кошелёк BTC/LTC для приёма: страница получает только адреса
  createWalletSeed: (opts) => ipcRenderer.invoke('seed-createWallet', opts || {}),
  checkWalletSeed:  (opts) => ipcRenderer.invoke('seed-checkWallet', opts || {}),
  // Единое восстановление: одна фраза → Owner wallet (ETH) и кошелёк BTC/LTC
  restoreAll:       (opts) => ipcRenderer.invoke('seed-restoreAll', opts || {}),
});

// Свой кошелёк BTC/LTC: вход по фразе (ввод — только в окне фраз приложения),
// баланс, перевод. Странице — отпечаток, адреса, суммы и txid; подпись и сид —
// в главном процессе, отправку подтверждает нативное окно.
contextBridge.exposeInMainWorld('SecureUtxo', {
  status:  ()     => ipcRenderer.invoke('utxo-status', {}),
  login:   (opts) => ipcRenderer.invoke('utxo-login', opts || {}),
  logout:  ()     => ipcRenderer.invoke('utxo-logout', {}),
  balance: (opts) => ipcRenderer.invoke('utxo-balance', opts || {}),
  receive: (opts) => ipcRenderer.invoke('utxo-receive', opts || {}),
  health:  (opts) => ipcRenderer.invoke('utxo-health', opts || {}),
  history: (opts) => ipcRenderer.invoke('utxo-history', opts || {}),
  prepare: (opts) => ipcRenderer.invoke('utxo-prepare', opts || {}),
  send:    (opts) => ipcRenderer.invoke('utxo-send', opts || {}),
});

// Сейфы BTC/LTC: создание, вывод, отмена, резервная строка. Ключи и паспорта —
// в главном процессе; каждое действие с деньгами подтверждает нативное окно.
contextBridge.exposeInMainWorld('SecureVault', {
  list:   (opts) => ipcRenderer.invoke('vault-list', opts || {}),
  create: (opts) => ipcRenderer.invoke('vault-create', opts || {}),
  start:  (opts) => ipcRenderer.invoke('vault-start', opts || {}),
  finish: (opts) => ipcRenderer.invoke('vault-finish', opts || {}),
  cancel: (opts) => ipcRenderer.invoke('vault-cancel', opts || {}),
  reservePreview: (opts) => ipcRenderer.invoke('vault-reserve-preview', opts || {}),
  reserveAddress: (opts) => ipcRenderer.invoke('vault-reserve-address', opts || {}),
  setReserveAddress: (opts) => ipcRenderer.invoke('vault-reserve-address-set', opts || {}),
  cancelReserveAddress: (opts) => ipcRenderer.invoke('vault-reserve-address-cancel', opts || {}),
  reserve: (opts) => ipcRenderer.invoke('vault-reserve', opts || {}),
  core:   (opts) => ipcRenderer.invoke('vault-core', opts || {}),
  watchPlan: (opts) => ipcRenderer.invoke('vault-watchplan', opts || {}),
});

// Обновления: состояние, ручная проверка, открыть вопрос «Обновить?». Решение,
// скачивание и проверку подписи ведёт главный процесс; странице — только номер
// версии для плашки.
contextBridge.exposeInMainWorld('SecureUpdate', {
  state:  () => ipcRenderer.invoke('upd-state'),
  check:  () => ipcRenderer.invoke('upd-check'),
  offer:  () => ipcRenderer.invoke('upd-offer'),
  onState: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('upd-available', (_e, d) => {
      const v = (x) => (typeof x === 'string' && /^\d+\.\d+\.\d+$/.test(x) ? x : null);
      cb({ enabled: !!(d && d.enabled), current: v(d && d.current), version: v(d && d.version) });
    });
  },
});

// Пульт узнаёт, что работает в Electron (не Capacitor и не браузер)
contextBridge.exposeInMainWorld('__ELECTRON__', true);
