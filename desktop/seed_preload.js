// Мост окна фраз. Отдельный от моста страницы пульта: у пульта нет ни одного
// из этих каналов, а у окна фраз — ни одного канала пульта.

'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('seedUI', {
  task:      ()     => ipcRenderer.invoke('seedui-task'),
  wordlist:  ()     => ipcRenderer.invoke('seedui-wordlist'),
  challenge: ()     => ipcRenderer.invoke('seedui-challenge'),
  verify:    (opts) => ipcRenderer.invoke('seedui-verify', opts || {}),
  save:      ()     => ipcRenderer.invoke('seedui-save'),
  done:      ()     => ipcRenderer.invoke('seedui-done'),
  validate:  (opts) => ipcRenderer.invoke('seedui-validate', opts || {}),
  submit:    (opts) => ipcRenderer.invoke('seedui-submit', opts || {}),
  cancel:    ()     => ipcRenderer.invoke('seedui-cancel'),
  password:  (opts) => ipcRenderer.invoke('seedui-password', opts || {}),
  forgot:    ()     => ipcRenderer.invoke('seedui-forgot'),
  phone:     (opts) => ipcRenderer.invoke('seedui-phone', opts || {}),
});
