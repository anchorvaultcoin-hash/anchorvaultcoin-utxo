// КЛЮЧИ ЧЕЛОВЕКА ДЛЯ СЕЙФА ЛЮБОГО ВИДА — одно место для приложения, команд и проверок.
//
// У прежнего вида (Taproot, tr) ключи одни на все уровни цепочки. У нынешнего (P2WSH, wsh) — свои у каждого:
// отмена показывает сети ключи своего уровня, и дальше деньги держат ключи следующего, которых ещё никто не видел.
const { hex } = require('@scure/base');
const { deriveAuthKey, deriveVaultKeys } = require('./keys.js');
const { revaultFromMnemonic, revaultKeysFromMnemonic } = require('./domains.js');
const K = require('../covenant/kinds.js');

// Из основной фразы: [{ main, pult[, late] }] — по набору на уровень, у прежнего вида один на все.
const ownerKeys = (kind, phrase, netKey, levels) => (kind === 'wsh' ? deriveVaultKeys(phrase, netKey, levels)
  : [{ main: deriveAuthKey(phrase, netKey, { index: 0 }), pult: deriveAuthKey(phrase, netKey, { index: 1 }) }]);
// Из запасной фразы: [{ priv, pub, … }] — так же.
const revaultKeys = (kind, phrase, netKey, levels) => (kind === 'wsh' ? revaultKeysFromMnemonic(phrase, netKey, levels) : [revaultFromMnemonic(phrase)]);
const ofLevel = (list, i) => list[list.length === 1 ? 0 : i];

// Чего ждать от паспорта: ключи нулевого уровня, а у нынешнего вида ещё и отпечаток ключей всех уровней.
function expectedKeys(kind, owner, revault) {
  const sets = owner.map((set, i) => Object.fromEntries(Object.entries({ ...set, revault: ofLevel(revault, i) }).map(([n, k]) => [n, hex.encode(k.pub)])));
  return kind === 'wsh' ? K.expectedOf(sets) : sets[0];
}
// Основная фраза — от этого сейфа? Сверяется нулевой уровень: остальные выводятся из неё же.
const isOwner = (owner, bundle) => hex.encode(owner[0].main.pub) === bundle.keys.main && hex.encode(owner[0].pult.pub) === bundle.keys.pult;
// Те же ключи в том виде, в каком их ждёт createVault.
const forCreate = (kind, owner, revault) => (kind === 'wsh' ? { keys: owner.map((set, i) => ({ ...set, revault: ofLevel(revault, i) })) }
  : { mainPub: owner[0].main.pub, pultPub: owner[0].pult.pub, revault: revault[0] });
// Запечатанную строку восстановления (recovery/sealed.js) открывает любая из двух фраз. → ядро или null: фраза не та.
function openString(z, { owner = null, backup = null }) {
  const list = owner !== null ? Object.values(ownerKeys(z.kind, owner, z.net, 1)[0]) : revaultKeys(z.kind, backup, z.net, 1);
  try { return z.open(list[0].priv, owner !== null ? 0 : 1); } finally { wipe(list); }
}
function wipe(list) { for (const k of list || []) if (k && k.priv) { k.priv.fill(0); k.priv = null; } }

module.exports = { ownerKeys, revaultKeys, ofLevel, expectedKeys, isOwner, forCreate, openString, wipe };
