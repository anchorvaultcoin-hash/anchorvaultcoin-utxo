// Вид сейфа: чем строятся его состояния и какие ключи стоят на каждом уровне цепочки отмен.
//   'tr'  — паспорт версии 1 (Taproot): одни и те же ключи на всех уровнях, x-only, 32 байта;
//   'wsh' — паспорт версии 2 (P2WSH): у каждого уровня свои ключи, сжатые, 33 байта (почему — см. covenant.js).
const { hex } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const C = require('./covenant.js');

const KINDS = Object.freeze({
  tr:  Object.freeze({ version: 1, names: Object.freeze(['main', 'pult', 'revault']), keyBytes: 32, vaultScript: 'leafU' }),
  wsh: Object.freeze({ version: 2, names: Object.freeze(['main', 'pult', 'late', 'revault']), keyBytes: 33, vaultScript: 'ws' }),
});
const kindOf = (b) => (b && b.version === 2 ? 'wsh' : 'tr');

const vaultOf = (kind, authHex, netKey) => (kind === 'wsh' ? C.buildVaultStateW : C.buildVaultState)({ unvaultAuthPub: hex.decode(authHex), netKey });
function unvaultOf(kind, keys, { netKey, level, anchorPub = null, anchorKind = null }) {
  const pubs = Object.fromEntries(KINDS[kind].names.map((n) => [`${n}Pub`, hex.decode(keys[n])]));
  const U = (kind === 'wsh' ? C.buildUnvaultStateW : C.buildUnvaultState)({ ...pubs, netKey, level, anchorPub });
  if (anchorKind) U.anchorKind = anchorKind;
  return U;
}
// Открытый ключ подписанта: прежнему виду — x-only, нынешнему — сжатый.
const authOf = (kind, signer) => (kind === 'wsh' ? signer.pub33 : signer.pub);
// Как состояние нынешнего вида записано в паспорте.
const placeOf = (st) => ({ address: st.p.address, script: hex.encode(st.p.script), ws: hex.encode(st.scripts.ws) });
const pick = (kind, o) => Object.fromEntries(KINDS[kind].names.map((n) => [n, o[n]]));
// Ключи уровня i. У прежнего вида они общие для всего паспорта.
function levelKeys(b, i) {
  const kind = kindOf(b), chain = b.presigned && b.presigned.chain;
  return pick(kind, kind === 'wsh' && chain ? chain.levels[i].keys : b.keys);
}
const allKeys = (b) => (b.presigned && b.presigned.chain ? b.presigned.chain.levels.map((_, i) => levelKeys(b, i)) : [levelKeys(b, 0)]);
// Отпечаток ключей ВСЕХ уровней: по одному нулевому уровню нельзя сказать, что и дальше ключи — человека.
const keysMark = (sets) => hex.encode(sha256(new TextEncoder().encode(`anchorvault:keys:v2:${sets.map((k) => KINDS.wsh.names.map((n) => k[n]).join(',')).join(';')}`)));
// Ключи сравниваются по x-координате: у ключа и у его «зеркала» закрытый ключ один.
const xOnly = (h) => (h.length === 66 ? h.slice(2) : h);
// Ожидаемые ключи человека по спискам его ключей (hex) — для loadVault, restoreVault и сторожа.
const expectedOf = (sets) => ({ main: sets[0].main, pult: sets[0].pult, revault: sets[0].revault, all: keysMark(sets) });
// Свой ли это паспорт: main, pult и revault нулевого уровня, а у нового вида — и отпечаток всех уровней.
function sameOwner(expected, b) {
  if (['main', 'pult', 'revault'].some((n) => expected[n] !== b.keys[n])) return false;
  return kindOf(b) === 'tr' || expected.all === keysMark(allKeys(b));
}

module.exports = { KINDS, kindOf, vaultOf, unvaultOf, authOf, placeOf, levelKeys, allKeys, keysMark, expectedOf, xOnly, sameOwner, pick };
