#!/usr/bin/env node
// ПОДПИСЬ РЕЛИЗОВ НАСТОЛЬНОГО ПУЛЬТА (Ed25519).
//
// Пара к scripts/release_verify.js. Владелец один раз создаёт ключ, хранит его
// офлайн и подписывает им desktop/dist/SHA256SUMS каждого релиза. Подпись над
// списком сумм, а не над каждым файлом: один .sig закрывает и .deb, и AppImage,
// а sha256 уже посчитан сборкой.
//
//   node scripts/release_sign.js keygen [--out путь]
//   node scripts/release_sign.js min --file desktop/dist/SHA256SUMS --desktop x.y.z [--android x.y.z]
//   node scripts/release_sign.js sign --key путь --file desktop/dist/SHA256SUMS
//
// min — наименьшая версия, в которой ещё открывают новые сейфы: строка того же
// подписанного списка. Более старая программа говорит «версия неактуальна,
// обновите» и новых сейфов не открывает; вывод, отмена, резерв и сторож в ней
// работают как раньше.
//
// Секрет — 32 байта из src/vault/keys/entropy.js (тот же единственный вход
// случайности, что у ключей сейфа). Файл ключа 0600, перезапись запрещена:
// затёртый ключ — и все, кто знает старый открытый ключ, перестают верить
// новым релизам, а владелец не может доказать, что это он.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ed25519 } = require('@noble/curves/ed25519.js');
const { secureRandom } = require('../src/vault/keys/entropy.js');
const { KINDS, MIN_RE, familyOf, cmpVer } = require('../desktop/lib/updater.js');
const { parseSums, readPubkeyFile, hexBytes, sha256File, verifySignature, ReleaseError, DEFAULT_PUBKEY_FILE } = require('./release_verify.js');

const DEFAULT_KEY = path.join(os.homedir(), '.anchorvaultcoin-release.key');
const hex = (b) => Buffer.from(b).toString('hex');

function keygen(out = DEFAULT_KEY) {
  const seed = secureRandom(32);
  try {
    const pub = ed25519.getPublicKey(seed);
    let fd;
    // 'wx' — создать или отказать одной операцией: между «проверил, что нет» и
    // «записал» чужой файл не вклинится.
    try { fd = fs.openSync(out, 'wx', 0o600); }
    catch (e) {
      if (e.code === 'EEXIST') throw new ReleaseError('EXISTS', `${out} уже существует — не перезаписываю (старый ключ потерялся бы навсегда)`);
      throw e;
    }
    try {
      // umask может только убрать биты; fchmod делает права ровно 600 при любом umask.
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, hex(seed) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return { out, pub };
  } finally { seed.fill(0); }
}

function readSecret(keyPath) {
  const st = fs.statSync(keyPath);
  // Ключ, который могли прочитать группа или все, мог уже утечь — подпись им
  // даёт подделывателю тот же статус «от владельца».
  if (st.mode & 0o077)
    throw new ReleaseError('KEY_PERMS', `${keyPath}: права ${(st.mode & 0o777).toString(8)}, нужно 600 — ключ мог быть прочитан другими`);
  return hexBytes(fs.readFileSync(keyPath, 'utf8').trim(), 32, 'ключ подписи');
}

// Наименьшая версия в списке не должна запирать людей: она одна на семейство
// программ и не выше КАЖДОГО установщика этого семейства — иначе у части людей
// новые сейфы закрыты, а обновиться им не на что.
function checkMin(entries) {
  for (const { name } of entries)
    if (/min-?version/i.test(name) && !Object.values(MIN_RE).some(re => re.test(name)))
      throw new ReleaseError('BAD_MIN', `${name}: имя не по образцу MIN-VERSION-desktop-x.y.z.txt — приложения такую строку не заметят`);
  for (const [family, re] of Object.entries(MIN_RE)) {
    const mins = entries.map(e => re.exec(e.name)).filter(Boolean).map(m => m[1]);
    if (!mins.length) continue;
    if (mins.length > 1) throw new ReleaseError('DUP_MIN', `наименьших версий для ${family} — ${mins.length} (${mins.join(', ')}), нужна одна`);
    const files = [];
    for (const [kind, kre] of Object.entries(KINDS)) if (familyOf(kind) === family)
      for (const e of entries) { const m = kre.exec(e.name); if (m) files.push({ name: e.name, version: m[1] }); }
    if (!files.length) throw new ReleaseError('MIN_ALONE', `задана наименьшая версия для ${family}, а установщиков ${family} в списке нет: людям не на что обновиться`);
    const low = files.find(f => cmpVer(mins[0], f.version) > 0);
    if (low) throw new ReleaseError('MIN_TOO_NEW', `наименьшая версия ${mins[0]} выше, чем ${low.name}: даже обновлённая программа считала бы себя неактуальной`);
  }
}

const MIN_TEXT = (family, v) => `AnchorVaultCoin BTC/LTC (${family})
RU: наименьшая версия, в которой открывают новые сейфы, — ${v}. Старее — неактуальна, обновите программу. Вывод, отмена и аварийный перевод работают в любой версии.
EN: the oldest version that still opens new vaults is ${v}. Anything older is outdated, please update. Withdrawal, cancel and emergency transfer work in any version.
ZH: 仍可新建保险库的最低版本为 ${v}。更旧的版本已过时，请更新。取款、取消和紧急转账在任何版本中都可使用。
`;

// Записывает наименьшую версию рядом со списком и строкой в него. Прежняя строка
// того же семейства заменяется, старая подпись убирается: список изменился.
function setMin(file, versions) {
  const dir = path.dirname(file);
  let entries = parseSums(fs.readFileSync(file));
  const written = [], old = [];
  for (const [family, v] of Object.entries(versions)) {
    if (v === null || v === undefined) continue;
    if (!MIN_RE[family]) throw new ReleaseError('BAD_MIN', `неизвестное семейство программ: ${family}`);
    const name = `MIN-VERSION-${family}-${v}.txt`;
    if (!MIN_RE[family].test(name)) throw new ReleaseError('BAD_MIN', `версия ${v}: нужны три числа через точку, например 1.6.0`);
    old.push(...entries.filter(e => MIN_RE[family].test(e.name)).map(e => e.name));
    const text = Buffer.from(MIN_TEXT(family, v), 'utf8');
    entries = entries.filter(e => !MIN_RE[family].test(e.name));
    entries.push({ hash: crypto.createHash('sha256').update(text).digest('hex'), name });
    written.push({ name, text });
  }
  if (!written.length) throw new ReleaseError('BAD_MIN', 'не задана ни одна версия: --desktop x.y.z и/или --android x.y.z');
  checkMin(entries);                       // сначала проверка, потом запись: негодный список не остаётся на диске
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  for (const { name, text } of written) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(file, entries.map(e => `${e.hash}  ${e.name}`).join('\n') + '\n');
  fs.rmSync(file + '.sig', { force: true });
  const kinds = Object.entries(KINDS).filter(([, re]) => !entries.some(e => re.test(e.name))).map(([k]) => k)
    .filter(k => written.some(w => MIN_RE[familyOf(k)].test(w.name)));
  return { names: written.map(w => w.name), without: kinds };
}

function sign(keyPath, file, pubkeyFile = DEFAULT_PUBKEY_FILE) {
  const seed = readSecret(keyPath);
  try {
    const pub = ed25519.getPublicKey(seed);
    // Подпись не тем ключом (тестовым, старым) — у всех пользователей проверка
    // скажет НЕТ, а «исправлять» её придётся публикацией нового ключа.
    const published = readPubkeyFile(pubkeyFile);
    if (published && hex(published) !== hex(pub))
      throw new ReleaseError('KEY_MISMATCH', `ключ ${keyPath} не соответствует опубликованному в ${pubkeyFile} (${hex(published)})`);
    const bytes = fs.readFileSync(file);
    // Подписывается только то, что проверка примет и что совпадает с файлами
    // рядом: устаревший SHA256SUMS после пересборки подписывать нельзя.
    const dir = path.dirname(file);
    const entries = parseSums(bytes);
    // Два установщика одного вида (старый .deb рядом с новым) — кнопка
    // «Обновить» в приложении должна видеть ровно один файл на вид установки.
    for (const [kind, re] of Object.entries(KINDS)) {
      const same = entries.filter(e => re.test(e.name));
      if (same.length > 1) throw new ReleaseError('DUP_KIND', `в ${path.basename(file)} ${same.length} файла вида ${kind} (${same.map(e => e.name).join(', ')}) — оставьте один`);
    }
    checkMin(entries);
    for (const { hash, name } of entries) {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) throw new ReleaseError('MISSING', `${name} перечислен в ${path.basename(file)}, но его нет рядом`);
      if (sha256File(p) !== hash) throw new ReleaseError('STALE', `sha256 ${name} не совпадает с ${path.basename(file)} — пересоберите суммы`);
    }
    const sig = ed25519.sign(Uint8Array.from(bytes), seed);
    if (!verifySignature(bytes, sig, pub)) throw new ReleaseError('SELFCHECK', 'подпись не прошла собственную проверку');
    const sigPath = file + '.sig';
    fs.writeFileSync(sigPath, hex(sig) + '\n');
    return { sigPath, pub };
  } finally { seed.fill(0); }
}

const USAGE = `подпись релизов настольного пульта AnchorVaultCoin

  keygen [--out <путь>]           создать ключ (по умолчанию ~/.anchorvaultcoin-release.key)
  min --file <SHA256SUMS> [--desktop x.y.z] [--android x.y.z]
                                  наименьшая версия, в которой открывают новые сейфы (до подписи)
  sign --key <путь> --file <SHA256SUMS> [--pubkey-file <путь>]
                                  подписать список сумм, рядом появится SHA256SUMS.sig`;

function main(argv) {
  const arg = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const cmd = argv[0];
  try {
    if (cmd === 'keygen') {
      const { out, pub } = keygen(arg('out') || DEFAULT_KEY);
      console.log(`ключ подписи релизов создан: ${out} (права 600)`);
      console.log(`открытый ключ: ${hex(pub)}\n`);
      console.log('Дальше:');
      console.log('  1. впишите открытый ключ одной строкой в docs/RELEASE_PUBKEY.txt и закоммитьте;');
      console.log('  2. опубликуйте его там же, где ссылки на скачивание: сайт, README, соцсети —');
      console.log('     в нескольких независимых местах, чтобы подмену в одном было видно по остальным;');
      console.log(`  3. перенесите ${out} на офлайн-носитель и сделайте копию; на машине сборки он нужен только на время подписи.`);
      return 0;
    }
    if (cmd === 'min') {
      const file = arg('file');
      if (!file) { console.error(`нужен --file\n\n${USAGE}`); return 1; }
      const { names, without } = setMin(file, { desktop: arg('desktop'), android: arg('android') });
      for (const n of names) console.log(`добавлено в список: ${n}`);
      if (without.length) console.log(`ВНИМАНИЕ: в списке нет установщиков ${without.join(', ')} — у этих людей новые сейфы закроются, а обновления для них нет.`);
      console.log('Теперь подпишите список: старая подпись убрана. Публикуйте эти файлы вместе с установщиками, списком и подписью,');
      console.log('и только когда новая версия уже доступна везде, откуда её берут.');
      return 0;
    }
    if (cmd === 'sign') {
      const key = arg('key'), file = arg('file');
      if (!key || !file) { console.error(`нужны --key и --file\n\n${USAGE}`); return 1; }
      const { sigPath, pub } = sign(key, file, arg('pubkey-file') || DEFAULT_PUBKEY_FILE);
      console.log(`подпись записана: ${sigPath}`);
      console.log(`открытый ключ: ${hex(pub)}`);
      console.log('Публикуйте вместе: все файлы из списка, SHA256SUMS, SHA256SUMS.sig.');
      return 0;
    }
    console.log(USAGE);
    return cmd === undefined || cmd === '--help' ? 0 : 1;
  } catch (e) {
    console.error(`ОТКАЗ: ${e.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { keygen, sign, setMin, checkMin, readSecret, DEFAULT_KEY };
