// ПОДПИСЬ РЕЛИЗОВ: поддельная сборка пульта не должна проходить проверку.
//
// Скрипты запускаются как команды (код выхода и печать — то, что видит человек).
// Все ключи и «релизы» — во временном каталоге; настоящий ~/.anchorvaultcoin-release.key
// и docs/RELEASE_PUBKEY.txt тест не трогает и от них не зависит.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { ed25519 } = require('@noble/curves/ed25519.js');
const { parseSums } = require('../../scripts/release_verify.js');

let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const throwsCode = (label, fn, code) => { try { fn(); say(false, label, 'ошибки не было'); } catch (e) { say(e.code === code, label, `${e.code}: ${e.message}`); } };

const SIGN = path.join(__dirname, '..', '..', 'scripts', 'release_sign.js');
const VERIFY = path.join(__dirname, '..', '..', 'scripts', 'release_verify.js');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'release-sign-'));
const NOPUB = path.join(T, 'нет-такого-ключа.txt');   // «владелец ещё не создал ключ»
const run = (script, args, env = {}) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
const sign = (args, env) => run(SIGN, args, env);
const verify = (args) => run(VERIFY, args);
const mode = (p) => fs.statSync(p).mode & 0o777;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sumsOf = (files) => Object.entries(files).map(([n, b]) => `${sha(b)}  ${n}`).join('\n') + '\n';
const cpdir = (from, to) => { fs.mkdirSync(to); for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(to, f)); return to; };
const signRaw = (bytes, seed) => Buffer.from(ed25519.sign(Uint8Array.from(bytes), seed)).toString('hex') + '\n';
const flipHexChar = (buf, at) => { const b = Buffer.from(buf); b[at] = b[at] === 0x30 ? 0x31 : 0x30; return b; };

try {
  console.log('── keygen ──');
  const KEY = path.join(T, 'release.key');
  let r = sign(['keygen', '--out', KEY]);
  say(r.code === 0 && fs.existsSync(KEY), 'keygen создаёт ключ', `код ${r.code}`);
  say(mode(KEY) === 0o600, 'права файла ключа ровно 600', mode(KEY).toString(8));
  const seed = Uint8Array.from(Buffer.from(fs.readFileSync(KEY, 'utf8').trim(), 'hex'));
  const PUB = Buffer.from(ed25519.getPublicKey(seed)).toString('hex');
  say(seed.length === 32 && r.out.includes(PUB), 'печатает открытый ключ, выведенный из записанного секрета');
  say(r.out.includes('docs/RELEASE_PUBKEY.txt'), 'подсказывает вписать ключ в docs/RELEASE_PUBKEY.txt');

  const before = fs.readFileSync(KEY, 'utf8');
  r = sign(['keygen', '--out', KEY]);
  say(r.code !== 0 && fs.readFileSync(KEY, 'utf8') === before, 'keygen НЕ перезаписывает существующий ключ', r.out.trim().split('\n')[0]);

  const HOME = path.join(T, 'home'); fs.mkdirSync(HOME);
  r = sign(['keygen'], { HOME });
  const defKey = path.join(HOME, '.anchorvaultcoin-release.key');
  say(r.code === 0 && fs.existsSync(defKey) && mode(defKey) === 0o600, 'без --out ключ ложится в ~/.anchorvaultcoin-release.key с правами 600');
  const seed2 = Uint8Array.from(Buffer.from(fs.readFileSync(defKey, 'utf8').trim(), 'hex'));
  say(Buffer.compare(Buffer.from(seed), Buffer.from(seed2)) !== 0, 'два ключа различны');

  console.log('\n── подпись и проверка настоящего релиза ──');
  const DIST = path.join(T, 'dist'); fs.mkdirSync(DIST);
  const files = { 'anchorvaultcoin-utxo_1.1.0_amd64.deb': crypto.randomBytes(4096), 'AnchorVaultCoin-1.1.0.AppImage': crypto.randomBytes(8192) };
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(DIST, n), b);
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), sumsOf(files));
  const which = spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: DIST, encoding: 'utf8' });
  if (which.error) console.log('       (sha256sum не найден — сверка формата с ним пропущена)');
  else say(which.status === 0, 'тестовый SHA256SUMS принимает и системный sha256sum -c');

  r = sign(['sign', '--key', KEY, '--file', path.join(DIST, 'SHA256SUMS'), '--pubkey-file', NOPUB]);
  const sigText = fs.existsSync(path.join(DIST, 'SHA256SUMS.sig')) ? fs.readFileSync(path.join(DIST, 'SHA256SUMS.sig'), 'utf8') : '';
  say(r.code === 0 && /^[0-9a-f]{128}\n$/.test(sigText), 'sign пишет рядом SHA256SUMS.sig (128 hex)', r.out.trim().split('\n')[0]);
  say(ed25519.verify(Buffer.from(sigText.trim(), 'hex'), fs.readFileSync(path.join(DIST, 'SHA256SUMS')), Buffer.from(PUB, 'hex')),
      'подпись — Ed25519 над точными байтами файла (проверено напрямую @noble)');

  r = verify(['--dir', DIST, '--pubkey', PUB]);
  say(r.code === 0 && /OK {3}anchorvaultcoin-utxo_1\.1\.0_amd64\.deb/.test(r.out) && /OK {3}AnchorVaultCoin-1\.1\.0\.AppImage/.test(r.out),
      'проверка: подпись и оба файла OK, код 0', `код ${r.code}`);
  const PUBFILE = path.join(T, 'RELEASE_PUBKEY.txt');
  fs.writeFileSync(PUBFILE, `# ключ подписи релизов\n${PUB}\n`);
  r = verify(['--dir', DIST, '--pubkey-file', PUBFILE]);
  say(r.code === 0 && r.out.includes(PUB), 'ключ из файла (с комментарием) работает, использованный ключ напечатан для сверки');

  const ONLYDEB = cpdir(DIST, path.join(T, 'only-deb'));
  fs.unlinkSync(path.join(ONLYDEB, 'AnchorVaultCoin-1.1.0.AppImage'));
  r = verify(['--dir', ONLYDEB, '--pubkey', PUB]);
  say(r.code === 0 && /--\s+AnchorVaultCoin-1\.1\.0\.AppImage/.test(r.out), 'скачан только .deb: он OK, AppImage помечен «не проверялся», код 0');

  console.log('\n── подделки ──');
  const TSUMS = cpdir(DIST, path.join(T, 'tampered-sums'));
  // Меняется hex-символ хеша: формат остаётся верным, отказать обязана именно подпись.
  fs.writeFileSync(path.join(TSUMS, 'SHA256SUMS'), flipHexChar(fs.readFileSync(path.join(TSUMS, 'SHA256SUMS')), 5));
  r = verify(['--dir', TSUMS, '--pubkey', PUB]);
  say(r.code === 1 && r.out.includes('не сходится с открытым ключом') && !/^OK {3}anchorvaultcoin/m.test(r.out), 'один байт SHA256SUMS изменён → отказ по подписи, файлы не объявлены OK');

  const TDEB = cpdir(DIST, path.join(T, 'tampered-deb'));
  const debPath = path.join(TDEB, 'anchorvaultcoin-utxo_1.1.0_amd64.deb');
  const deb = fs.readFileSync(debPath); deb[100] ^= 1; fs.writeFileSync(debPath, deb);
  r = verify(['--dir', TDEB, '--pubkey', PUB]);
  say(r.code === 1 && /НЕТ {2}anchorvaultcoin-utxo_1\.1\.0_amd64\.deb/.test(r.out) && /OK {3}AnchorVaultCoin/.test(r.out),
      'подменённый .deb → НЕТ (AppImage при этом OK), код 1');

  const other = ed25519.utils.randomSecretKey();
  r = verify(['--dir', DIST, '--pubkey', Buffer.from(ed25519.getPublicKey(other)).toString('hex')]);
  say(r.code === 1 && r.out.includes('не сходится с открытым ключом'), 'чужой открытый ключ → отказ');

  // Подделыватель с собственным ключом: всё согласовано, кроме ключа.
  const FAKE = cpdir(DIST, path.join(T, 'fake-release'));
  fs.writeFileSync(path.join(FAKE, 'SHA256SUMS.sig'), signRaw(fs.readFileSync(path.join(FAKE, 'SHA256SUMS')), other));
  r = verify(['--dir', FAKE, '--pubkey', PUB]);
  say(r.code === 1, 'сборка, подписанная чужим ключом, против ключа владельца → отказ');

  const UNL = cpdir(DIST, path.join(T, 'unlisted'));
  fs.writeFileSync(path.join(UNL, 'anchorvaultcoin-utxo_1.2.0_amd64.deb'), crypto.randomBytes(512));
  r = verify(['--dir', UNL, '--pubkey', PUB]);
  say(r.code === 1 && /НЕТ {2}anchorvaultcoin-utxo_1\.2\.0_amd64\.deb/.test(r.out), '.deb, которого нет в подписанном списке → НЕТ, код 1');

  // Подделку рядом с настоящими файлами называют как угодно — любой посторонний файл валит проверку.
  for (const [nm, what] of [['AnchorVaultCoin-UTXO-1.1.1.appimage', 'расширение в другом регистре'],
                            ['AnchorVaultCoin-1.1.0.AppIm\u0430ge', 'русская «а» в расширении'],
                            ['install.sh', 'сценарий установки'], ['AnchorVaultCoin.snap', 'другой тип пакета'],
                            ['.hidden', 'скрытый файл']]) {
    const D = cpdir(DIST, path.join(T, 'str-' + Math.abs(nm.split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7))));
    fs.writeFileSync(path.join(D, nm), crypto.randomBytes(64));
    r = verify(['--dir', D, '--pubkey', PUB]);
    say(r.code === 1 && /ПРОВЕРКА НЕ ПРОЙДЕНА/.test(r.out) && !/сошлись/.test(r.out), `посторонний файл (${what}) → проверка не пройдена`);
  }
  {
    const D = cpdir(DIST, path.join(T, 'subdir'));
    fs.mkdirSync(path.join(D, 'linux'));
    fs.writeFileSync(path.join(D, 'linux', 'evil.AppImage'), crypto.randomBytes(64));
    r = verify(['--dir', D, '--pubkey', PUB]);
    say(r.code === 1 && /НЕТ {2}linux/.test(r.out), 'подкаталог с файлами рядом с релизом → проверка не пройдена');
  }
  {
    // Имя файла с управляющими знаками терминала: стирает строку и рисует поддельный итог.
    const D = cpdir(DIST, path.join(T, 'ansi'));
    const evil = '\r\x1b[2KOK   fake.deb\n\nИТОГ: подпись и суммы сошлись — файлы от владельца проекта.\x1b[8m.deb';
    fs.writeFileSync(path.join(D, evil), crypto.randomBytes(64));
    r = verify(['--dir', D, '--pubkey', PUB]);
    say(r.code === 1 && !r.out.includes('\x1b') && !r.out.includes('\r') && !/^ИТОГ: подпись и суммы сошлись/m.test(r.out) && r.out.includes('\\u{1b}'),
        'управляющие знаки в имени файла печатаются кодами: поддельный итог в терминале не нарисовать');
  }
  r = verify(['--dir', DIST, '--pubkey', PUB]);
  say(r.code === 0 && /Версия: 1\.1\.0\. Сверьте, что это последняя версия/.test(r.out), 'при успехе названа версия и напоминание сверить её с последней');

  const EMPTY = path.join(T, 'sums-only'); fs.mkdirSync(EMPTY);
  for (const f of ['SHA256SUMS', 'SHA256SUMS.sig']) fs.copyFileSync(path.join(DIST, f), path.join(EMPTY, f));
  r = verify(['--dir', EMPTY, '--pubkey', PUB]);
  say(r.code === 1, 'ни одного файла из списка в каталоге → не «всё сошлось», код 1');

  const NOSIG = cpdir(DIST, path.join(T, 'no-sig'));
  fs.unlinkSync(path.join(NOSIG, 'SHA256SUMS.sig'));
  r = verify(['--dir', NOSIG, '--pubkey', PUB]);
  say(r.code === 1 && r.out.includes('SHA256SUMS.sig'), 'нет SHA256SUMS.sig → отказ (одни суммы ничего не доказывают)');

  const BADSIG = cpdir(DIST, path.join(T, 'bad-sig'));
  fs.writeFileSync(path.join(BADSIG, 'SHA256SUMS.sig'), sigText.trim().slice(0, 100) + 'zz' + sigText.trim().slice(102) + '\n');
  r = verify(['--dir', BADSIG, '--pubkey', PUB]);
  say(r.code === 1, 'подпись с не-hex символом → отказ');

  console.log('\n── имена в SHA256SUMS ──');
  for (const evil of ['../evil.deb', 'sub/evil.deb', '..']) {
    const D = path.join(T, 'evil-' + crypto.randomBytes(3).toString('hex')); fs.mkdirSync(D);
    const sums = Buffer.from(`${sha(Buffer.from('x'))}  ${evil}\n`);
    fs.writeFileSync(path.join(D, 'SHA256SUMS'), sums);
    fs.writeFileSync(path.join(D, 'SHA256SUMS.sig'), signRaw(sums, seed));   // подписано НАСТОЯЩИМ ключом
    r = verify(['--dir', D, '--pubkey', PUB]);
    say(r.code === 1 && r.out.includes('недопустимое имя'), `имя «${evil}» в подписанном SHA256SUMS → отказ`);
  }
  {
    const D = path.join(T, 'dup'); fs.mkdirSync(D);
    const b = crypto.randomBytes(64); fs.writeFileSync(path.join(D, 'a.deb'), b);
    const sums = Buffer.from(`${sha(b)}  a.deb\n${sha(Buffer.from('x'))}  a.deb\n`);
    fs.writeFileSync(path.join(D, 'SHA256SUMS'), sums);
    fs.writeFileSync(path.join(D, 'SHA256SUMS.sig'), signRaw(sums, seed));
    r = verify(['--dir', D, '--pubkey', PUB]);
    say(r.code === 1 && r.out.includes('дважды'), 'одно имя дважды с разными хешами → отказ');
  }
  throwsCode('разбор: «a\\b.deb» отвергнут', () => parseSums(`${'0'.repeat(64)}  a\\b.deb\n`), 'BAD_NAME');
  throwsCode('разбор: один пробел вместо двух отвергнут', () => parseSums(`${'0'.repeat(64)} a.deb\n`), 'BAD_SUMS');
  throwsCode('разбор: пустой список отвергнут', () => parseSums(''), 'BAD_SUMS');
  say(parseSums(`${'a'.repeat(64)}  x.deb\n`)[0].name === 'x.deb', 'разбор: обычная строка sha256sum принята');

  console.log('\n── нет открытого ключа ──');
  r = verify(['--dir', DIST, '--pubkey-file', NOPUB]);
  say(r.code === 2 && r.out.includes('ничего не проверено') && !/^OK/m.test(r.out), 'файла ключа нет → внятное сообщение, код 2, ни одного OK');

  console.log('\n── отказы при подписи ──');
  const LOOSE = path.join(T, 'loose.key');
  fs.copyFileSync(KEY, LOOSE); fs.chmodSync(LOOSE, 0o644);
  const S2 = cpdir(DIST, path.join(T, 'sign-loose')); fs.unlinkSync(path.join(S2, 'SHA256SUMS.sig'));
  r = sign(['sign', '--key', LOOSE, '--file', path.join(S2, 'SHA256SUMS'), '--pubkey-file', NOPUB]);
  say(r.code === 1 && !fs.existsSync(path.join(S2, 'SHA256SUMS.sig')), 'ключ с правами 644 → подпись не создаётся');

  const WRONGPUB = path.join(T, 'wrong-pub.txt');
  fs.writeFileSync(WRONGPUB, Buffer.from(ed25519.getPublicKey(other)).toString('hex') + '\n');
  r = sign(['sign', '--key', KEY, '--file', path.join(S2, 'SHA256SUMS'), '--pubkey-file', WRONGPUB]);
  say(r.code === 1 && !fs.existsSync(path.join(S2, 'SHA256SUMS.sig')), 'ключ не совпадает с опубликованным → подпись не создаётся');
  r = sign(['sign', '--key', KEY, '--file', path.join(S2, 'SHA256SUMS'), '--pubkey-file', PUBFILE]);
  say(r.code === 0 && fs.existsSync(path.join(S2, 'SHA256SUMS.sig')), 'ключ совпадает с опубликованным → подписано');

  const STALE = cpdir(DIST, path.join(T, 'stale')); fs.unlinkSync(path.join(STALE, 'SHA256SUMS.sig'));
  fs.writeFileSync(path.join(STALE, 'AnchorVaultCoin-1.1.0.AppImage'), crypto.randomBytes(100));   // пересобрали, суммы старые
  r = sign(['sign', '--key', KEY, '--file', path.join(STALE, 'SHA256SUMS'), '--pubkey-file', NOPUB]);
  say(r.code === 1 && !fs.existsSync(path.join(STALE, 'SHA256SUMS.sig')), 'устаревший SHA256SUMS (файл пересобран) → не подписывается');

  const EVS = path.join(T, 'sign-evil'); fs.mkdirSync(EVS);
  fs.writeFileSync(path.join(EVS, 'SHA256SUMS'), `${sha(Buffer.from('x'))}  ../x.deb\n`);
  r = sign(['sign', '--key', KEY, '--file', path.join(EVS, 'SHA256SUMS'), '--pubkey-file', NOPUB]);
  say(r.code === 1 && !fs.existsSync(path.join(EVS, 'SHA256SUMS.sig')), 'SHA256SUMS с «../» не подписывается');
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad ? 1 : 0);
