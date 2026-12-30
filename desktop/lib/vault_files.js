// ФАЙЛЫ СЕЙФА НА ДИСКЕ — ПОД ШИФРОМ.
//
// В паспорте сейфа и в файле аварийного вывода лежат ГОТОВЫЕ подписанные транзакции: переход,
// отмены, перевод на аварийный адрес. Ключей там нет, украсть по ним нельзя, но любая программа,
// прочитавшая файл, могла бы опубликовать их сама: закрыть сейф и списать комиссию резервного
// вывода или за минуту израсходовать весь запас отмен. Поэтому на компьютере оба файла шифруются.
//
// Ключ шифра выводится из ФРАЗЫ СЕЙФА. Она есть в хранилище ключей и у человека на бумаге, так что
// шифр ничего не запирает: потерялось хранилище — файл открывается фразой
// (node scripts/vault_unseal.js <каталог сейфа>).
//
// AES-256-GCM: правка файла не проходит проверку. Имя файла и сейф входят в проверяемые данные —
// подставить файл другого сейфа вместо этого нельзя.
'use strict';
const crypto = require('crypto');

// На телефоне файлы целиком шифрует нативный VaultBox (ключ в Android Keystore), второго слоя нет.
const available = () => typeof crypto.createCipheriv === 'function' && typeof crypto.hkdfSync === 'function';
const normal = (phrase) => String(phrase).normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');

// locked — ключ файлов сейфа под паролем. Он другой: файлы, записанные до пароля, содержат подписи переходов, и
// их старую копию (снятую вирусом, оставшуюся в облаке) не должен открывать ключ, который лежит в хранилище.
function keyFor(phrase, netKey, id, locked = false) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(normal(phrase), 'utf8'), locked ? 'anchorvault:files:locked:v1' : 'anchorvault:files:v1', `${netKey}|${id}`, 32));
}
const aad = (netKey, id, name) => Buffer.from(`anchorvault:file:v1|${netKey}|${id}|${name}`, 'utf8');

function isSealed(text) {
  if (typeof text !== 'string' || !/^\s*\{\s*"sealed"/.test(text.slice(0, 40))) return false;
  try { return JSON.parse(text).sealed === 1; } catch { return false; }
}
function seal(key, netKey, id, name, text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(netKey, id, name));
  const data = Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final()]);
  return JSON.stringify({ sealed: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }) + '\n';
}
function unseal(key, netKey, id, name, text) {
  const o = JSON.parse(text), tag = Buffer.from(String(o.tag), 'base64');
  if (tag.length !== 16) throw new Error('файл сейфа повреждён');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(o.iv), 'base64'), { authTagLength: 16 });
  d.setAAD(aad(netKey, id, name)); d.setAuthTag(tag);
  try { return Buffer.concat([d.update(Buffer.from(String(o.data), 'base64')), d.final()]).toString('utf8'); }
  catch { throw new Error('файл сейфа изменён или повреждён'); }
}
// Пара «зашифровать / расшифровать» для движка (lifecycle.js, параметр io). Открытый файл прежней
// версии читается как есть — его зашифрует сервис при первой загрузке.
const ioFor = (phrase, netKey, id) => ioForKey(keyFor(phrase, netKey, id), netKey, id);
function ioForKey(key, netKey, id) {
  return { wrap: (name, text) => seal(key, netKey, id, name, text),
           unwrap: (name, text) => (isSealed(text) ? unseal(key, netKey, id, name, text) : text) };
}

// ── ПОД ПАРОЛЕМ ЧЕЛОВЕКА ──────────────────────────────────────────────────
// Шифр выше открывается хранилищем ключей системы, а его прочтёт любая программа, запущенная под тем же
// пользователем. Поэтому всё, чем можно двинуть деньги, — основная фраза сейфа, подписи переходов и переводы на
// аварийный адрес — лежит отдельно и открывается только тем, что знает человек: паролем или, если пароль
// забыт, основной фразой сейфа с бумаги. Пароль нигде не хранится; подбор замедлен (scrypt, 128 МиБ на попытку).
const KDF = Object.freeze({ N: 1 << 17, r: 8, p: 1 }), KDF_N = Object.freeze([1 << 16, 1 << 17, 1 << 18]);
const PASSWORD_MIN = 10;
const cleanPassword = (s) => String(s === null || s === undefined ? '' : s).normalize('NFKC').trim();
// null — пароль годится; иначе причина для окна ввода
function passwordProblem(s) {
  const p = cleanPassword(s), chars = [...p.toLowerCase()];
  if (chars.length < PASSWORD_MIN) return 'short';
  if (/^\d+$/.test(p) || new Set(chars).size < 5 || /^(qwerty|password|parol|йцукен|пароль)/i.test(p)) return 'weak';
  return null;
}
const slowKey = (password, salt, k) => new Promise((ok, no) => crypto.scrypt(Buffer.from(cleanPassword(password), 'utf8'), salt, 32,
  { N: k.N, r: k.r, p: k.p, maxmem: 512 * 1024 * 1024 }, (e, key) => (e ? no(e) : ok(key))));
const phraseKey = (phrase, netKey, id) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(normal(phrase), 'utf8'), 'anchorvault:lock:v1', `${netKey}|${id}`, 32));
const partAad = (netKey, id, part) => Buffer.from(`anchorvault:lock:v1|${netKey}|${id}|${part}`, 'utf8');
function enc(key, aadBytes, data) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aadBytes);
  const out = Buffer.concat([c.update(data), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: out.toString('base64') };
}
function dec(key, aadBytes, o) {
  const tag = Buffer.from(String(o.tag), 'base64');
  if (tag.length !== 16) throw new Error('файл сейфа повреждён');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(o.iv), 'base64'), { authTagLength: 16 });
  d.setAAD(aadBytes); d.setAuthTag(tag);
  return Buffer.concat([d.update(Buffer.from(String(o.data), 'base64')), d.final()]);
}
function parseBox(text) {
  let o = null;
  try { o = JSON.parse(text); } catch { return null; }
  const part = (x) => x && typeof x === 'object' && ['iv', 'tag', 'data'].every((k) => typeof x[k] === 'string' && x[k]);
  const k = o && o.kdf;
  return o && o.locked === 1 && k && KDF_N.includes(k.N) && k.r === 8 && k.p === 1 && typeof k.salt === 'string' && part(o.pw) && part(o.ph) && part(o.body) ? o : null;
}
const isBox = (text) => typeof text === 'string' && parseBox(text) !== null;
async function lockBox(password, phrase, netKey, id, text, at = Date.now()) {
  const dek = crypto.randomBytes(32), salt = crypto.randomBytes(16), byPassword = await slowKey(password, salt, KDF), byPhrase = phraseKey(phrase, netKey, id);
  try {
    return JSON.stringify({ locked: 1, at, kdf: { ...KDF, salt: salt.toString('base64') }, pw: enc(byPassword, partAad(netKey, id, 'pw'), dek),
      ph: enc(byPhrase, partAad(netKey, id, 'ph'), dek), body: enc(dek, partAad(netKey, id, 'body'), Buffer.from(text, 'utf8')) }) + '\n';
  } finally { for (const b of [dek, byPassword, byPhrase]) b.fill(0); }
}
// Открыть паролем или основной фразой сейфа. Не подошло — исключение, без подробностей.
async function openBox(text, { password = null, phrase = null }, netKey, id) {
  const o = parseBox(text);
  if (!o) throw new Error('файл сейфа повреждён');
  const byPhrase = phrase !== null, key = byPhrase ? phraseKey(phrase, netKey, id) : await slowKey(password, Buffer.from(o.kdf.salt, 'base64'), o.kdf);
  let dek = null;
  try { dek = dec(key, partAad(netKey, id, byPhrase ? 'ph' : 'pw'), byPhrase ? o.ph : o.pw); return dec(dek, partAad(netKey, id, 'body'), o.body).toString('utf8'); }
  catch { throw new Error(byPhrase ? 'фраза не подошла' : 'пароль не подошёл'); }
  finally { key.fill(0); if (dek) dek.fill(0); }
}

// Печать на бумажную фразу: закрыть может программа (ей хватает открытого ключа revault), открыть — только человек с
// запасной фразой. secp — кривая из движка сейфов. Знак точки не важен: в ключ входит только её координата x.
const paperKey = (x, eph, netKey, id) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(x), Buffer.from(eph, 'hex'), `anchorvault:paper:v1|${netKey}|${id}`, 32));
const paperAad = (netKey, id) => Buffer.from(`anchorvault:paper:v1|${netKey}|${id}`, 'utf8');
function parsePaper(text) {
  let o = null;
  try { o = JSON.parse(text); } catch { return null; }
  return o && o.paper === 1 && /^0[23][0-9a-f]{64}$/.test(o.eph) && ['iv', 'tag', 'data'].every((k) => o.body && typeof o.body[k] === 'string' && o.body[k]) ? o : null;
}
const isPaper = (text) => typeof text === 'string' && parsePaper(text) !== null;
function sealToPaper(secp, revaultPub, netKey, id, text) {
  const e = crypto.randomBytes(32), eph = Buffer.from(secp.getPublicKey(e, true)).toString('hex');
  const key = paperKey(secp.getSharedSecret(e, Buffer.from('02' + revaultPub.slice(-64), 'hex'), true).slice(1), eph, netKey, id);
  try {
    const body = enc(key, paperAad(netKey, id), Buffer.from(text, 'utf8'));
    if (dec(key, paperAad(netKey, id), body).toString('utf8') !== text) throw new Error('запись под запасную фразу не прошла проверку');
    return JSON.stringify({ paper: 1, eph, body }) + '\n';
  } finally { e.fill(0); key.fill(0); }
}
function openPaper(secp, revaultPriv, text, netKey, id) {
  const o = parsePaper(text);
  if (!o) throw new Error('файл сейфа повреждён');
  const key = paperKey(secp.getSharedSecret(revaultPriv, Buffer.from(o.eph, 'hex'), true).slice(1), o.eph, netKey, id);
  try { return dec(key, paperAad(netKey, id), o.body).toString('utf8'); } finally { key.fill(0); }
}

module.exports = { isPaper, sealToPaper, openPaper, available, isSealed, ioFor, ioForKey, keyFor, cleanPassword, passwordProblem, isBox, lockBox, openBox, PASSWORD_MIN };
