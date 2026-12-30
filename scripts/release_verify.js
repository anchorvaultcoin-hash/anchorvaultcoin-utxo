#!/usr/bin/env node
// ПРОВЕРКА РЕЛИЗА НАСТОЛЬНОГО ПУЛЬТА — установочный файл от владельца, а не подделка.
//
// Зачем. Код открыт: любой может собрать «тот же» пульт с добавкой, которая
// отправляет секретные фразы на чужой сервер, и раздавать его со своего сайта.
// `sha256sum -c SHA256SUMS` от этого не спасает: подделыватель кладёт рядом свои
// суммы. Спасает подпись: SHA256SUMS подписан ключом владельца (Ed25519), а
// открытый ключ опубликован в нескольких независимых местах.
//
// Порядок проверки важен:
//   1. подпись над ТОЧНЫМИ байтами SHA256SUMS — пока она не сошлась, суммы внутри
//      ничего не значат, и файлы по ним не сверяются;
//   2. sha256 каждого перечисленного файла, который лежит в каталоге;
//   3. всё остальное в каталоге, чего нет в подписанном списке, — НЕТ, каким бы
//      ни было имя: «всё сошлось» не должно звучать рядом с непроверенным файлом
//      (подделку назвали бы «….appimage», «….AppImаge» с русской «а» или
//      положили в подкаталог). Поэтому скачивать нужно в отдельную пустую папку.
//
// Имена файлов печатаются только безопасными знаками: имя выбирает тот, кто
// раздаёт файлы, и управляющие знаки терминала в нём нарисовали бы поддельный
// итог «сошлось» поверх настоящего «не пройдена».
//
// Запуск:
//   node scripts/release_verify.js --dir ~/Загрузки/anchorvaultcoin
//   node scripts/release_verify.js --dir … --pubkey <64 hex>
//
// Код выхода: 0 — всё сошлось; 1 — любая ошибка; 2 — открытого ключа ещё нет
// (владелец не создал ключ), проверять нечем.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ed25519 } = require('@noble/curves/ed25519.js');

const ROOT = path.join(__dirname, '..');
const DEFAULT_PUBKEY_FILE = path.join(ROOT, 'docs', 'RELEASE_PUBKEY.txt');
const SUMS = 'SHA256SUMS';
const SIG = 'SHA256SUMS.sig';

// Имя для показа: всё, кроме печатных знаков ASCII, заменяется кодом. Заодно
// видны буквы-двойники из других алфавитов.
const shown = (s) => String(s).replace(/[^\x20-\x7e]|\\/gu, (c) => '\\u{' + c.codePointAt(0).toString(16) + '}');
// Номера версий из имён файлов релиза — напомнить сверить с последней.
const versionsOf = (names) => [...new Set(names.filter(n => !/^MIN-VERSION-/.test(n)).map(n => (n.match(/[_-](\d+\.\d+\.\d+)[_.]/) || [])[1]).filter(Boolean))];

class ReleaseError extends Error {
  constructor(code, msg) { super(msg); this.name = 'ReleaseError'; this.code = code; }
}

// Buffer.from(s, 'hex') молча обрезает строку на первом не-hex символе —
// поэтому длина и алфавит проверяются явно, до разбора.
function hexBytes(s, len, what) {
  if (typeof s !== 'string' || !new RegExp(`^[0-9a-fA-F]{${len * 2}}$`).test(s))
    throw new ReleaseError('BAD_HEX', `${what}: ожидается ${len * 2} hex-символов`);
  return Uint8Array.from(Buffer.from(s, 'hex'));
}

function parsePubkey(s, what = 'открытый ключ') {
  const pk = hexBytes(s, 32, what);
  if (!ed25519.utils.isValidPublicKey(pk, false))
    throw new ReleaseError('BAD_PUBKEY', `${what}: не точка Ed25519`);
  return pk;
}

// null — файла нет (владелец ещё не создал ключ). Строки с # и пустые
// пропускаются: рядом с ключом можно оставить пояснение.
function readPubkeyFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (lines.length !== 1)
    throw new ReleaseError('BAD_PUBKEY', `${file}: нужна ровно одна строка с ключом, найдено ${lines.length}`);
  return parsePubkey(lines[0], file);
}

// Имя — только имя файла. Путь или «..» в списке заставили бы проверку (и
// человека с `sha256sum -c`) читать файлы вне каталога загрузки.
function safeName(n) {
  return n.length > 0 && n.length <= 255 && !/[\/\\\x00-\x1f\x7f]/.test(n) && !n.includes('..');
}

// Формат sha256sum: «<64 hex>␠␠<имя>\n». Всё прочее — отказ, а не догадка.
function parseSums(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) throw new ReleaseError('BAD_SUMS', `${SUMS} пуст`);
  const out = [], seen = new Set();
  lines.forEach((line, i) => {
    const m = /^([0-9a-fA-F]{64}) {2}(.+)$/.exec(line);
    if (!m) throw new ReleaseError('BAD_SUMS', `${SUMS}, строка ${i + 1}: не формат sha256sum`);
    const name = m[2];
    if (!safeName(name)) throw new ReleaseError('BAD_NAME', `${SUMS}, строка ${i + 1}: недопустимое имя файла (путь, «..» или управляющий символ)`);
    // Два разных хеша под одним именем — какой из них «настоящий», решать нельзя.
    if (seen.has(name)) throw new ReleaseError('DUP_NAME', `${SUMS}: имя ${name} встречается дважды`);
    seen.add(name);
    out.push({ hash: m[1].toLowerCase(), name });
  });
  return out;
}

// Чтение кусками: AppImage — сотня мегабайт, держать её целиком в памяти незачем.
function sha256File(p) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(p, 'r'), buf = Buffer.alloc(1 << 20);
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// zip215:false — строгая проверка RFC 8032, без снисходительных кодировок.
// Битая точка или подпись бросают исключение — для нас это то же «не сошлось».
function verifySignature(bytes, sig, pubkey) {
  try { return ed25519.verify(sig, Uint8Array.from(bytes), pubkey, { zip215: false }) === true; }
  catch { return false; }
}

// Возвращает строки отчёта; бросает ReleaseError, когда сверять файлы нельзя вовсе.
function verifyDir(dir, pubkey) {
  const sumsPath = path.join(dir, SUMS), sigPath = path.join(dir, SIG);
  if (!fs.existsSync(sumsPath)) throw new ReleaseError('NO_SUMS', `в каталоге нет ${SUMS}`);
  if (!fs.existsSync(sigPath)) throw new ReleaseError('NO_SIG', `в каталоге нет ${SIG} — без подписи суммы ничего не доказывают`);
  const sums = fs.readFileSync(sumsPath);
  const sig = hexBytes(fs.readFileSync(sigPath, 'utf8').trim(), 64, SIG);
  if (!verifySignature(sums, sig, pubkey))
    throw new ReleaseError('BAD_SIG', `подпись ${SUMS} не сходится с открытым ключом — файлы не от владельца или испорчены`);
  const entries = parseSums(sums);

  const rows = [];
  let present = 0;
  for (const { hash, name } of entries) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { rows.push({ name, ok: null, note: 'нет в каталоге — не проверялся' }); continue; }
    present++;
    if (!st.isFile()) { rows.push({ name, ok: false, note: 'не обычный файл' }); continue; }
    const same = sha256File(p) === hash;
    rows.push({ name, ok: same, note: same ? '' : 'sha256 не совпадает — файл подменён или испорчен' });
  }
  const listed = new Set(entries.map(e => e.name));
  for (const f of fs.readdirSync(dir).sort())
    if (f !== SUMS && f !== SIG && !listed.has(f))
      rows.push({ name: f, ok: false, note: 'нет в подписанном списке — посторонний файл: не открывать и не ставить' });
  // Ни одного файла из списка рядом — «проверено» было бы пустым словом.
  if (!present) rows.push({ name: '(каталог)', ok: false, note: 'ни одного файла из SHA256SUMS нет в каталоге — проверять нечего' });
  return { rows, ok: rows.every(r => r.ok !== false), versions: versionsOf(entries.map(e => e.name)) };
}

const USAGE = `проверка релиза настольного пульта AnchorVaultCoin

  --dir <каталог>         где лежат скачанные .deb/.AppImage, SHA256SUMS, SHA256SUMS.sig
  --pubkey <64 hex>       открытый ключ владельца (по умолчанию из docs/RELEASE_PUBKEY.txt)
  --pubkey-file <путь>    взять ключ из другого файла

код выхода: 0 — всё сошлось, 1 — ошибка, 2 — открытого ключа ещё нет`;

function main(argv) {
  const arg = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const has = (name) => argv.includes('--' + name);
  if (has('help')) { console.log(USAGE); return 0; }
  const dir = arg('dir');
  if (!dir) { console.error(`нужен --dir <каталог со скачанными файлами>\n\n${USAGE}`); return 1; }

  let pubkey, source;
  try {
    if (has('pubkey')) {
      if (!arg('pubkey')) throw new ReleaseError('BAD_PUBKEY', '--pubkey без значения');
      pubkey = parsePubkey(arg('pubkey'));
      source = '--pubkey';
    } else {
      const file = arg('pubkey-file') || DEFAULT_PUBKEY_FILE;
      pubkey = readPubkeyFile(file);
      if (pubkey === null) {
        console.log(`открытого ключа релизов нет: ${file} не найден.`);
        console.log('Владелец проекта ещё не создал ключ подписи — проверять подпись нечем, ничего не проверено.');
        console.log('Если ключ опубликован в другом месте, передайте его: --pubkey <64 hex>.');
        return 2;
      }
      source = file;
    }
  } catch (e) {
    console.log(`НЕТ  ${e.message}`);
    return 1;
  }

  console.log(`открытый ключ: ${Buffer.from(pubkey).toString('hex')}  (${source})`);
  console.log('сверьте его с ключом, опубликованным владельцем (сайт, README, соцсети), — хотя бы в двух местах\n');

  let res;
  try { res = verifyDir(dir, pubkey); }
  catch (e) {
    console.log(`НЕТ  ${e.message}`);
    console.log('\nИТОГ: ПРОВЕРКА НЕ ПРОЙДЕНА — не ставьте эти файлы.');
    return 1;
  }
  console.log(`OK   подпись ${SUMS}`);
  for (const r of res.rows)
    console.log(r.ok === true ? `OK   ${shown(r.name)}` : r.ok === false ? `НЕТ  ${shown(r.name)} — ${r.note}` : `--   ${shown(r.name)} — ${r.note}`);
  if (res.ok) {
    console.log('\nИТОГ: подпись и суммы сошлись — файлы от владельца проекта.');
    // Подпись не знает, какая версия последняя: старый подписанный релиз тоже сходится.
    if (res.versions.length) console.log(`Версия: ${res.versions.join(', ')}. Сверьте, что это последняя версия, названная владельцем, — старый релиз тоже проходит проверку.`);
  } else console.log('\nИТОГ: ПРОВЕРКА НЕ ПРОЙДЕНА — не ставьте эти файлы.');
  return res.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { shown, versionsOf, parseSums, safeName, readPubkeyFile, parsePubkey, hexBytes, sha256File, verifySignature, verifyDir, ReleaseError, DEFAULT_PUBKEY_FILE, SUMS, SIG };
