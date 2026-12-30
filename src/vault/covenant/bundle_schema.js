// A-2 (REPORT_24, внешний аудит): форма bundle проверяется ДО любой логики.
//
// Что было: verifyBundle доверял типам полей с диска. 22 из 33 повреждений
// (amount="1e5", netKey="__proto__", keys.main=123, raw="", levels[0]=null…)
// роняли загрузчик необработанным TypeError/SyntaxError вместо VaultInvalid.
// Ни одно не принималось — но сторож, обходящий десятки сейфов по таймеру,
// падал на первом битом файле и переставал защищать остальные. Отдельно:
// NETWORKS['__proto__'] возвращает Object.prototype, и проверка «неизвестная
// сеть» проходила.
//
// Здесь — только форма. Смысл (подписи, скрипты, суммы) проверяет verifyBundle.

const { NETWORKS } = require('../network_rules/networks.js');

// Настоящий VaultInvalid, а не одноимённый: вызывающий код проверяет instanceof.
// Класс передаётся при инициализации (lifecycle.js), чтобы не было цикла require.
let VaultInvalidClass = null;
function useErrorClass(cls) { VaultInvalidClass = cls; }
function SchemaError(where, msg) {
  const E = VaultInvalidClass || Error;
  const e = new E('BUNDLE_SCHEMA', `${where}: ${msg}`);
  if (!VaultInvalidClass) { e.code = 'BUNDLE_SCHEMA'; e.message = `${where}: ${msg}`; }
  return e;
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const HEX = /^[0-9a-f]*$/;
const DEC = /^(0|[1-9][0-9]*)$/;

// AV-06 (второе мнение): у hex-полей без фиксированной длины — жёсткий потолок
// ДО декодирования. Иначе bundle с raw в сотни мегабайт проходил схему, а
// parseTx/JSON.parse съедали память сторожа — локальный DoS с диска.
// Потолки — из реальных границ: наши переходы/отмены ~150–300 байт, пополнение
// из кошелька может быть большим, но стандартная транзакция ≤ 100 000 вБ.
const MAX = { tx: 4_000, fundingTx: 100_000, script: 10_000, file: 4 * 1024 * 1024 };
function hexStr(v, where, bytes = null, maxBytes = MAX.script) {
  if (typeof v !== 'string') throw new SchemaError(where, 'ожидалась hex-строка');
  if (v.length > 2 * (bytes !== null ? bytes : maxBytes)) throw new SchemaError(where, `длиннее ${bytes !== null ? bytes : maxBytes} байт`);
  if (v.length % 2 !== 0 || !HEX.test(v)) throw new SchemaError(where, 'ожидалась hex-строка чётной длины');
  if (bytes !== null && v.length !== bytes * 2) throw new SchemaError(where, `ожидалось ${bytes} байт`);
  return v;
}
function satStr(v, where) {
  if (typeof v !== 'string' || !DEC.test(v)) throw new SchemaError(where, 'ожидалась сумма в сатоши как десятичная строка без знака');
  if (v.length > 16) throw new SchemaError(where, 'сумма больше, чем существует монет');
  return v;
}
function uint(v, where, max = 0x7fffffff) {
  if (!Number.isInteger(v) || v < 0 || v > max) throw new SchemaError(where, `ожидалось целое 0..${max}`);
  return v;
}
function str(v, where, max = 200) {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new SchemaError(where, 'ожидалась непустая строка');
  return v;
}
// Ключ словаря из внешней строки: только СОБСТВЕННЫЕ свойства, никаких __proto__/constructor.
function ownKey(dict, key, where) {
  if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(dict, key))
    throw new SchemaError(where, `неизвестное значение «${String(key).slice(0, 40)}»`);
  return key;
}

// Ключи и скрипты: у прежнего вида (версия 1) ключи x-only и скрипт VAULT зовётся leafU, у нынешнего (версия 2) ключи
// сжатые, скрипт один — ws, и у каждого уровня свои ключи и свой UNVAULT.
const pubKey = (v, where) => { hexStr(v, where, 33); if (!/^0[23]/.test(v)) throw new SchemaError(where, 'ожидался сжатый открытый ключ'); };
const NAMES_W = ['main', 'pult', 'late', 'revault'];
function checkLevel(L, i, isLast, wsh) {
  const w = `presigned.chain.levels[${i}]`;
  if (!isObj(L)) throw new SchemaError(w, 'ожидался объект');
  uint(L.index, `${w}.index`, 1000);
  if (!isObj(L.vault)) throw new SchemaError(`${w}.vault`, 'ожидался объект');
  str(L.vault.address, `${w}.vault.address`); hexStr(L.vault.script, `${w}.vault.script`); 
  if (wsh) {
    hexStr(L.vault.ws, `${w}.vault.ws`); pubKey(L.vault.authPub, `${w}.vault.authPub`);
    if (!isObj(L.unvault)) throw new SchemaError(`${w}.unvault`, 'ожидался объект');
    str(L.unvault.address, `${w}.unvault.address`); hexStr(L.unvault.script, `${w}.unvault.script`); hexStr(L.unvault.ws, `${w}.unvault.ws`);
    if (!isObj(L.keys)) throw new SchemaError(`${w}.keys`, 'ожидался объект');
    for (const k of NAMES_W) pubKey(L.keys[k], `${w}.keys.${k}`);
  } else { hexStr(L.vault.leafU, `${w}.vault.leafU`); hexStr(L.vault.authPub, `${w}.vault.authPub`, 32); }
  if (!isObj(L.from)) throw new SchemaError(`${w}.from`, 'ожидался объект');
  hexStr(L.from.txid, `${w}.from.txid`, 32); uint(L.from.vout, `${w}.from.vout`); satStr(L.from.amount, `${w}.from.amount`);
  if (!isObj(L.transition)) throw new SchemaError(`${w}.transition`, 'ожидался объект');
  hexStr(L.transition.raw, `${w}.transition.raw`, null, MAX.tx); hexStr(L.transition.txid, `${w}.transition.txid`, 32);
  satStr(L.transition.carried, `${w}.transition.carried`); satStr(L.transition.fee, `${w}.transition.fee`);
  if (L.transition.anchor !== undefined) satStr(L.transition.anchor, `${w}.transition.anchor`);
  if (L.transition.anchorVout !== undefined && L.transition.anchorVout !== null) uint(L.transition.anchorVout, `${w}.transition.anchorVout`, 10);
  if (isLast) { if (L.cancel !== null) throw new SchemaError(`${w}.cancel`, 'у последнего уровня отмены быть не должно'); return; }
  if (!isObj(L.cancel)) throw new SchemaError(`${w}.cancel`, 'ожидался объект');
  hexStr(L.cancel.raw, `${w}.cancel.raw`, null, MAX.tx); hexStr(L.cancel.txid, `${w}.cancel.txid`, 32); str(L.cancel.to, `${w}.cancel.to`);
  satStr(L.cancel.amount, `${w}.cancel.amount`); satStr(L.cancel.fee, `${w}.cancel.fee`);
  if (L.cancel.anchor !== undefined) satStr(L.cancel.anchor, `${w}.cancel.anchor`);
  if (L.cancel.anchorVout !== undefined && L.cancel.anchorVout !== null) uint(L.cancel.anchorVout, `${w}.cancel.anchorVout`, 10);
}

function checkBundleShape(b) {
  if (!isObj(b)) throw new SchemaError('bundle', 'ожидался объект');
  if (b.version !== 1 && b.version !== 2) throw new SchemaError('version', `неизвестная версия ${String(b.version)}`);
  const wsh = b.version === 2;
  if (wsh ? b.kind !== 'wsh' : b.kind !== undefined) throw new SchemaError('kind', 'вид сейфа не соответствует версии паспорта');
  ownKey(NETWORKS, b.netKey, 'netKey');
  if (b.anchorKind !== undefined && b.anchorKind !== null && !['p2a', 'p2wsh-true', 'p2wsh-key'].includes(b.anchorKind)) throw new SchemaError('anchorKind', 'неизвестный вид якоря');
  str(b.level, 'level', 32);
  uint(b.N, 'N', 65535); uint(b.P, 'P', 65535);
  if (typeof b.domainVerified !== 'boolean') throw new SchemaError('domainVerified', 'ожидался boolean');
  if (!isObj(b.keys)) throw new SchemaError('keys', 'ожидался объект');
  if (wsh) for (const k of [...NAMES_W, 'unvaultAuth']) pubKey(b.keys[k], `keys.${k}`);
  else for (const k of ['main', 'pult', 'revault', 'unvaultAuth']) hexStr(b.keys[k], `keys.${k}`, 32);
  if (b.keys.anchor !== null && b.keys.anchor !== undefined) hexStr(b.keys.anchor, 'keys.anchor', 33);
  if (!isObj(b.vault)) throw new SchemaError('vault', 'ожидался объект');
  str(b.vault.address, 'vault.address'); hexStr(b.vault.script, 'vault.script');
  if (!isObj(b.vault.scripts)) throw new SchemaError('vault.scripts', 'ожидался объект');
  if (wsh) hexStr(b.vault.scripts.ws, 'vault.scripts.ws'); else hexStr(b.vault.scripts.leafU, 'vault.scripts.leafU');
  if (!isObj(b.unvault)) throw new SchemaError('unvault', 'ожидался объект');
  str(b.unvault.address, 'unvault.address'); hexStr(b.unvault.script, 'unvault.script');
  if (!isObj(b.unvault.scripts)) throw new SchemaError('unvault.scripts', 'ожидался объект');
  for (const [k, v] of Object.entries(b.unvault.scripts)) hexStr(v, `unvault.scripts.${k}`);
  // Дескрипторы нынешнего вида — путь восстановления без нашего кода: их отсутствие не «старая версия», а порча.
  if (wsh) { hexStr(b.unvault.scripts.ws, 'unvault.scripts.ws'); str(b.vault.descriptor, 'vault.descriptor', 1000); str(b.unvault.descriptor, 'unvault.descriptor', 1000); }
  if (!isObj(b.funding)) throw new SchemaError('funding', 'ожидался объект');
  hexStr(b.funding.txid, 'funding.txid', 32); uint(b.funding.vout, 'funding.vout'); satStr(b.funding.amount, 'funding.amount');
  if (b.funding.raw !== null) hexStr(b.funding.raw, 'funding.raw', null, MAX.fundingTx);
  if (!isObj(b.presigned) || !isObj(b.presigned.unvault)) throw new SchemaError('presigned.unvault', 'ожидался объект');
  const u = b.presigned.unvault;
  hexStr(u.raw, 'presigned.unvault.raw', null, MAX.tx); hexStr(u.txid, 'presigned.unvault.txid', 32);
  satStr(u.carried, 'presigned.unvault.carried'); satStr(u.fee, 'presigned.unvault.fee'); satStr(u.anchor, 'presigned.unvault.anchor');
  if (b.presigned.chain !== null && b.presigned.chain !== undefined) {
    const c = b.presigned.chain;
    if (!isObj(c)) throw new SchemaError('presigned.chain', 'ожидался объект');
    uint(c.depth, 'presigned.chain.depth', 100);
    if (!Array.isArray(c.levels) || c.levels.length !== c.depth + 1) throw new SchemaError('presigned.chain.levels', `ожидался массив из ${c.depth + 1}`);
    c.levels.forEach((L, i) => checkLevel(L, i, i === c.depth, wsh));
  }
  if (typeof b.checksum !== 'string' || b.checksum.length !== 64 || !HEX.test(b.checksum)) throw new SchemaError('checksum', 'ожидался sha256 hex');
  return true;
}

module.exports = { checkBundleShape, ownKey, useErrorClass, MAX };
