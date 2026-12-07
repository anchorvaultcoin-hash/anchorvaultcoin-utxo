#!/usr/bin/env node
// ПОДПИСЬ РЕЛИЗОВ НАСТОЛЬНОГО ПУЛЬТА (Ed25519).
//
// Пара к scripts/release_verify.js. Владелец один раз создаёт ключ, хранит его
// офлайн и подписывает им desktop/dist/SHA256SUMS каждого релиза. Подпись над
// списком сумм, а не над каждым файлом: один .sig закрывает и .deb, и AppImage,
// а sha256 уже посчитан сборкой.
//
//   node scripts/release_sign.js keygen [--out путь]
//   node scripts/release_sign.js sign --key путь --file desktop/dist/SHA256SUMS
//
// Секрет — 32 байта из src/vault/keys/entropy.js (тот же единственный вход
// случайности, что у ключей сейфа). Файл ключа 0600, перезапись запрещена:
// затёртый ключ — и все, кто знает старый открытый ключ, перестают верить
// новым релизам, а владелец не может доказать, что это он.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ed25519 } = require('@noble/curves/ed25519.js');
const { secureRandom } = require('../src/vault/keys/entropy.js');
const { KINDS } = require('../desktop/lib/updater.js');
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
    if (cmd === 'sign') {
      const key = arg('key'), file = arg('file');
      if (!key || !file) { console.error(`нужны --key и --file\n\n${USAGE}`); return 1; }
      const { sigPath, pub } = sign(key, file, arg('pubkey-file') || DEFAULT_PUBKEY_FILE);
      console.log(`подпись записана: ${sigPath}`);
      console.log(`открытый ключ: ${hex(pub)}`);
      console.log('Публикуйте вместе: .deb, .AppImage, SHA256SUMS, SHA256SUMS.sig.');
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
module.exports = { keygen, sign, readSecret, DEFAULT_KEY };
