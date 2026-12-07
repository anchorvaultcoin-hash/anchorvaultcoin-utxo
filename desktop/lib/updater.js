// Обновление настольного пульта по кнопке — без своего сервера и без доверия
// GitHub/сайту.
//
// Источник — ветка desktop-downloads: SHA256SUMS (список файлов выпуска и их
// sha256) и SHA256SUMS.sig (подпись Ed25519 ключом выпуска Creator). Открытый
// ключ зашит в приложение (lib/vendor/release_pubkey.txt, копия
// docs/RELEASE_PUBKEY.txt). Порядок:
//   1. подпись над точными байтами SHA256SUMS — пока не сошлась, список ничего
//      не значит, обновление не предлагается вовсе;
//   2. версия берётся только из подписанного списка и должна быть СТРОГО новее
//      установленной (старый подписанный список откатить приложение не может);
//   3. скачанный файл сверяется по sha256 из подписанного списка; не сошлось —
//      файл удаляется, установка не запускается.
// Взлом аккаунта GitHub или сайта даёт подменить файлы, но не подписать их.
// Страница пульта в этом не участвует: проверку, вопрос и установку ведёт
// главный процесс, нативными окнами.

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Ed25519 — встроенный в Node (OpenSSL). @noble/curves v2 — только ES-модуль:
// require() его в Electron 28 (Node 18) роняет главный процесс при запуске.

const BASE = 'https://raw.githubusercontent.com/anchorvaultcoin-hash/anchor-vault-frontend/desktop-downloads/';
const MAX_LIST = 64 * 1024;            // SHA256SUMS — сотни байт; больше — не наш файл
const MAX_FILE = 400 * 1024 * 1024;    // установщик — до ~100 МБ
const IDLE_MS = 2 * 60_000;            // нет данных 2 минуты — обрыв
const HARD_MS = 5 * 3600_000;          // и не дольше 5 часов (проверка — раз в 6 часов)
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');   // заголовок DER открытого ключа Ed25519

function keyObject(pk) { return crypto.createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(pk)]), format: 'der', type: 'spki' }); }

// Имя установочного файла для каждого вида установки (как их называет electron-builder).
const KINDS = {
  deb: /^anchorvaultcoin-utxo_(\d+\.\d+\.\d+)_amd64\.deb$/,
  appimage: /^AnchorVaultCoin-UTXO-(\d+\.\d+\.\d+)\.AppImage$/,
  win: /^AnchorVaultCoin-UTXO-(\d+\.\d+\.\d+)-win-x64\.exe$/,
  'mac-arm64': /^AnchorVaultCoin-UTXO-(\d+\.\d+\.\d+)-mac-arm64\.dmg$/,
  'mac-x64': /^AnchorVaultCoin-UTXO-(\d+\.\d+\.\d+)-mac-x64\.dmg$/,
  'win-zip': /^AnchorVaultCoin-UTXO-(\d+\.\d+\.\d+)-win-x64\.zip$/,   // переносная: только сообщить
  android: /^AnchorVaultCoin-Android-(\d+\.\d+\.\d+)\.apk$/,           // приложение для телефона (свой проверщик)
};

class UpdateError extends Error {
  constructor(code, msg) { super(msg); this.name = 'UpdateError'; this.code = code; }
}

// null — ключа выпуска ещё нет: проверять нечем, обновления выключены.
function readPubkey(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (lines.length !== 1 || !/^[0-9a-f]{64}$/i.test(lines[0])) throw new UpdateError('BAD_PUBKEY', 'файл ключа выпуска испорчен');
  const pk = Uint8Array.from(Buffer.from(lines[0], 'hex'));
  try { keyObject(pk); } catch (_) { throw new UpdateError('BAD_PUBKEY', 'ключ выпуска — не ключ Ed25519'); }
  return pk;
}

// Вид установки — по тому, откуда запущено приложение.
//   deb       — /opt/AnchorVaultCoin-UTXO/ (пакет);
//   appimage  — запущено ИЗ AppImage: APPDIR указывает на смонтированный образ,
//               и сам процесс — его anchorvaultcoin-utxo. Одной переменной
//               APPIMAGE мало: она наследуется от родителя (запустили из другой
//               AppImage), и тогда «обновление» перезаписало бы чужой файл;
//   win       — рядом с exe деинсталлятор NSIS и установка «для себя»
//               (%LOCALAPPDATA%\Programs): в другие папки
//               могут писать посторонние, и тихий установщик запустил бы
//               подложенный ими деинсталлятор — там только сообщаем;
//   win-zip   — переносная версия или нестандартная папка: только сообщить;
//   mac-arm64 / mac-x64 — запуск из …/X.app/Contents/MacOS/.
function detectKind({ platform, env, execPath, isPackaged, arch, exists = fs.existsSync, realpath = fs.realpathSync }) {
  if (!isPackaged) return null;                      // запуск из исходников — не обновлять
  const ep = String(execPath || '');
  if (platform === 'linux') {
    const A = env && env.APPIMAGE, D = env && env.APPDIR;
    if (A && D && path.isAbsolute(A) && path.isAbsolute(D)) {
      let dir = D;
      try { dir = realpath(D); } catch (_) { /* как есть */ }
      if (ep === path.join(dir, 'anchorvaultcoin-utxo') || ep === path.join(D, 'anchorvaultcoin-utxo')) return 'appimage';
    }
    return ep.startsWith('/opt/AnchorVaultCoin-UTXO/') ? 'deb' : null;
  }
  if (platform === 'win32') {
    if (!/\\AnchorVaultCoin-UTXO\.exe$/i.test(ep)) return null;
    const dir = path.win32.dirname(ep);
    if (!exists(path.win32.join(dir, 'Uninstall AnchorVaultCoin-UTXO.exe'))) return 'win-zip';
    // Тихо ставим только установку «для себя». «Для всех» (Program Files) —
    // установщик с правами администратора запустил бы деинсталлятор по пути из
    // настроек пользователя (HKCU): пользовательская программа подменила бы его
    // и получила права администратора. Там — только сообщение.
    return winScope(ep, env) === 'user' ? 'win' : 'win-zip';
  }
  if (platform === 'darwin') {
    if (!/\.app\/Contents\/MacOS\/[^/]+$/.test(ep)) return null;
    return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : null;
  }
  return null;
}

// Установка Windows «для себя» (%LOCALAPPDATA%\Programs) или «для всех»
// (Program Files). null — папка нестандартная.
function winScope(execPath, env) {
  const dir = path.win32.dirname(String(execPath)).toLowerCase().replace(/\\+$/, '');
  const inside = (base) => {
    if (!base) return false;
    const b = path.win32.normalize(String(base)).toLowerCase().replace(/\\+$/, '');
    return dir.startsWith(b + '\\');
  };
  const e = env || {};
  if (inside(e.LOCALAPPDATA && path.win32.join(e.LOCALAPPDATA, 'Programs'))) return 'user';
  if (inside(e.ProgramFiles) || inside(e.ProgramW6432) || inside(e['ProgramFiles(x86)'])) return 'machine';
  return null;
}

function cmpVer(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

function safeName(n) { return n.length > 0 && n.length <= 255 && !/[\/\\\x00-\x1f\x7f]/.test(n) && !n.includes('..'); }

function parseSums(buf) {
  const lines = buf.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) throw new UpdateError('BAD_SUMS', 'список выпуска пуст');
  const out = [], seen = new Set();
  for (const line of lines) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m || !safeName(m[2]) || seen.has(m[2])) throw new UpdateError('BAD_SUMS', 'список выпуска не в формате sha256sum');
    seen.add(m[2]);
    out.push({ hash: m[1], name: m[2] });
  }
  return out;
}

async function getBytes(fetch, url, max) {
  const r = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new UpdateError('HTTP', `${url}: HTTP ${r.status}`);
  const len = Number(r.headers && r.headers.get && r.headers.get('content-length'));
  if (len > max) throw new UpdateError('TOO_BIG', `${url}: слишком большой ответ`);
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length > max) throw new UpdateError('TOO_BIG', `${url}: слишком большой ответ`);
  return b;
}

// Возвращает { version, name, hash, url } — если есть подписанная версия новее;
// null — если нет. Любая неувязка подписи или списка — исключение.
async function checkForUpdate({ fetch, pubkey, currentVersion, kind, base = BASE }) {
  if (!pubkey || !KINDS[kind]) return null;
  const sums = await getBytes(fetch, base + 'SHA256SUMS', MAX_LIST);
  const sigText = (await getBytes(fetch, base + 'SHA256SUMS.sig', 1024)).toString('utf8').trim();
  if (!/^[0-9a-f]{128}$/i.test(sigText)) throw new UpdateError('BAD_SIG', 'подпись выпуска испорчена');
  let good = false;
  try { good = crypto.verify(null, sums, keyObject(pubkey), Buffer.from(sigText, 'hex')) === true; } catch (_) { good = false; }
  if (!good) throw new UpdateError('BAD_SIG', 'подпись выпуска не сходится с ключом Creator — обновление отвергнуто');
  // Версии платформ могут расходиться (исправление только для .deb): каждая
  // платформа берёт свой файл, подпись Creator стоит на всём списке.
  const entries = parseSums(sums);
  // Из нескольких файлов одного вида — самый новый (release_sign такой список
  // не подписывает, но первая строка не должна запирать людей на старой версии).
  let e = null, version = null;
  for (const x of entries) {
    const m = KINDS[kind].exec(x.name);
    if (m && (!version || cmpVer(m[1], version) > 0)) { e = x; version = m[1]; }
  }
  if (!e || cmpVer(version, currentVersion) <= 0) return null;
  return { version, name: e.name, hash: e.hash, url: base + encodeURIComponent(e.name) };
}

// Скачивает файл выпуска в новую закрытую папку и сверяет sha256 с подписанным
// списком. Возвращает путь к проверенному файлу; при несовпадении файла нет.
// Остатки прошлых попыток (обрыв, отказ установки) — удаляются перед новой.
function cleanDir(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const n of names) if (n.startsWith('u-')) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
}

async function downloadVerified({ fetch, update, dir, onProgress, idleMs = IDLE_MS, hardMs = HARD_MS }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  cleanDir(dir);
  const tmp = fs.mkdtempSync(path.join(dir, 'u-'));
  const part = path.join(tmp, update.name + '.part');
  const fin = path.join(tmp, update.name);
  const fd = fs.openSync(part, 'wx', 0o600);
  const h = crypto.createHash('sha256');
  let n = 0, ok = false, why = null, idle = null;
  // Обрыв по простою, а не по общему времени: медленная, но идущая загрузка
  // доходит до конца; зависшая — обрывается через idleMs.
  const ac = new AbortController();
  const stop = (code, msg) => { if (!why) { why = new UpdateError(code, msg); ac.abort(); } };
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => stop('STALL', 'скачивание остановилось — нет данных'), idleMs); };
  const hard = setTimeout(() => stop('TIMEOUT', 'скачивание идёт слишком долго'), hardMs);
  try {
    arm();
    const r = await fetch(update.url, { redirect: 'error', cache: 'no-store', signal: ac.signal });
    if (!r.ok) throw new UpdateError('HTTP', `HTTP ${r.status}`);
    const total = Number(r.headers && r.headers.get && r.headers.get('content-length')) || 0;
    if (total > MAX_FILE) throw new UpdateError('TOO_BIG', 'файл обновления слишком большой');
    for await (const chunk of r.body) {
      arm();
      const b = Buffer.from(chunk);
      n += b.length;
      if (n > MAX_FILE) throw new UpdateError('TOO_BIG', 'файл обновления слишком большой');
      h.update(b); fs.writeSync(fd, b);
      if (onProgress && total) onProgress(n / total);
    }
    fs.fsyncSync(fd);
    if (h.digest('hex') !== update.hash) throw new UpdateError('BAD_HASH', 'скачанный файл не совпадает с подписанным списком — подмена или обрыв, установка отменена');
    ok = true;
  } catch (e) {
    throw why || e;
  } finally {
    clearTimeout(idle); clearTimeout(hard);
    fs.closeSync(fd);
    if (!ok) fs.rmSync(tmp, { recursive: true, force: true });
  }
  fs.renameSync(part, fin);
  return fin;
}

// Повторная сверка прямо перед установкой: файл лежал на диске, пока человек
// читал вопрос.
function hashFile(p) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(p, 'r'), buf = Buffer.alloc(1 << 20);
  try { for (let k; (k = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, k)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

module.exports = { BASE, KINDS, UpdateError, readPubkey, detectKind, winScope, cmpVer, parseSums, checkForUpdate, downloadVerified, cleanDir, hashFile };
