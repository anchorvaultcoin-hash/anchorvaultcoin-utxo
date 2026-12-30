'use strict';
// Источник случайных чисел для библиотек подписи.
//
// Node внутри старого Electron 28 (18.18) не давал программе глобальный crypto: он там ещё
// за ключом запуска. Библиотеки @noble берут случайность только оттуда и без неё
// отказываются работать: перевод с адреса bc1p… падал бы с «crypto.getRandomValues
// must be defined», хотя монеты и ключ на месте. Отдаём им тот же системный
// генератор, которым пользуется сама программа. Подключать ДО библиотек.
const { webcrypto } = require('crypto');

if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, enumerable: true, writable: true });
}

module.exports = globalThis.crypto;
