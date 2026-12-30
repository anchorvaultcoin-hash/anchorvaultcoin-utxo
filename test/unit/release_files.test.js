// ФАЙЛЫ ВЫПУСКА БОЛЬШЕ 100 МИБ (scripts/release_files.js): части складываются байт в байт, а на страницу выпусков
// попадает только то, что подписал Creator и что по этому адресу попросит пульт.
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const R = require('../../scripts/release_files.js'), U = require('../../desktop/lib/updater.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const why = async (fn) => { try { await fn(); return ''; } catch (e) { return e.message; } };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const T = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-relf-'));
const dir = (n) => { const d = path.join(T, n); fs.mkdirSync(d, { recursive: true }); return d; };
const put = (d, files) => { for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(d, n), b); return d; };
const pair = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { k: privateKey, hex: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex') }; };
const signed = (name, files, key) => { const sums = Buffer.from(Object.entries(files).map(([n, b]) => `${sha(b)}  ${n}\n`).join('')); return put(dir(name), { SHA256SUMS: sums, 'SHA256SUMS.sig': crypto.sign(null, sums, key.k).toString('hex') + '\n' }); };

(async () => {
  try {
    console.log('══ 1. части ══\n');
    const big = crypto.randomBytes(2_500_001), exact = crypto.randomBytes(2_000_000), small = Buffer.from('маленький');
    const d = put(dir('dist'), { 'x-1.0.0.AppImage': big, 'ровно.bin': exact, 'a.deb': small });
    const done = R.split(d, 1_000_000), names = fs.readdirSync(d).sort();
    say(done.length === 2 && names.join() === ['a.deb', 'x-1.0.0.AppImage.part-1-of-3', 'x-1.0.0.AppImage.part-2-of-3', 'x-1.0.0.AppImage.part-3-of-3', 'ровно.bin.part-1-of-2', 'ровно.bin.part-2-of-2'].sort().join(), 'режутся только большие; маленький файл не тронут', names.join(' '));
    say(names.every((n) => fs.statSync(path.join(d, n)).size <= 1_000_000) && R.split(d, 1_000_000).length === 0, 'каждая часть не больше предела; повторно ничего не режется');
    say(R.MAX < 100 * 1024 * 1024, 'предел по умолчанию меньше, чем принимает GitHub (100 МиБ)');
    const copy = dir('copy'); for (const n of names) fs.copyFileSync(path.join(d, n), path.join(copy, n));
    say(R.join(d).length === 2 && fs.readFileSync(path.join(d, 'x-1.0.0.AppImage')).equals(big) && fs.readFileSync(path.join(d, 'ровно.bin')).equals(exact) && fs.readdirSync(d).length === 3, 'собранное совпадает байт в байт, частей не осталось');
    fs.rmSync(path.join(copy, 'x-1.0.0.AppImage.part-2-of-3'));
    say(/частей 2, а нужны все 3/.test(await why(() => R.join(copy))) && !fs.existsSync(path.join(copy, 'x-1.0.0.AppImage')), 'части не хватает → отказ, половинка вместо файла не остаётся');
    const twin = put(dir('twin'), { 'y.dmg': 'целый', 'y.dmg.part-1-of-1': 'другой' });
    say(/уже лежит целый файл/.test(await why(() => R.join(twin))) && fs.readFileSync(path.join(twin, 'y.dmg'), 'utf8') === 'целый', 'целый файл частями не затирается');

    console.log('\n══ 2. на страницу выпусков — только подписанное ══\n');
    const K = pair(), other = pair(), pubkeyFile = path.join(T, 'pub.txt'); fs.writeFileSync(pubkeyFile, `# тест\n${K.hex}\n`);
    const files = { 'anchorvaultcoin-utxo_1.6.0_amd64.deb': small, 'AnchorVaultCoin-UTXO-1.6.0.AppImage': big, 'AnchorVaultCoin-UTXO-1.6.0-mac-arm64.dmg': exact, 'AnchorVaultCoin-UTXO-1.5.9-win-x64.exe': Buffer.from('прежний'),
      'AnchorVaultCoin-Android-1.4.0.apk': Buffer.from('apk'), 'MIN-VERSION-desktop-1.6.0.txt': Buffer.from('x') };
    const S = signed('signed', files, K), linux = put(dir('linux'), { 'anchorvaultcoin-utxo_1.6.0_amd64.deb': small, 'AnchorVaultCoin-UTXO-1.6.0.AppImage': big, 'лишний.sh': 'rm' }), mac = put(dir('mac'), { 'AnchorVaultCoin-UTXO-1.6.0-mac-arm64.dmg': exact });
    R.split(linux, 1_000_000); R.split(mac, 1_000_000);
    const base = { tag: 'desktop-v1.6.0', signed: S, from: [linux, mac], pubkeyFile };
    const got = await R.collect({ ...base, out: path.join(T, 'out') }), out = fs.readdirSync(path.join(T, 'out')).sort();
    say(got.length === 3 && out.join() === ['AnchorVaultCoin-UTXO-1.6.0-mac-arm64.dmg', 'AnchorVaultCoin-UTXO-1.6.0.AppImage', 'SHA256SUMS', 'SHA256SUMS.sig', 'anchorvaultcoin-utxo_1.6.0_amd64.deb'].join(), 'в выпуск идут установщики этой версии, список и подпись; чужая версия и посторонний файл — нет', out.join(' '));
    say(fs.readFileSync(path.join(T, 'out', 'AnchorVaultCoin-UTXO-1.6.0.AppImage')).equals(big), 'разрезанный файл в выпуске целый');
    // Пульт спросит ровно эти адреса: каждый файл выпуска лежит там, где его будет искать обновление.
    const pub = U.readPubkey(pubkeyFile), fetch = async (n) => ({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => fs.readFileSync(path.join(S, n)) });
    const asked = []; for (const kind of ['deb', 'appimage', 'mac-arm64']) asked.push((await U.checkRelease({ fetch, pubkey: pub, currentVersion: '1.5.0', kind, base: '' })).update.spare);
    say(asked.every((a) => got.some((n) => a === `${U.FILES}desktop-v1.6.0/${encodeURIComponent(n)}`)), 'адреса выпуска — те самые, по которым придёт пульт', asked.join(' '));
    const no = async (o) => { const p = path.join(T, 'no' + Math.random()); return why(() => R.collect({ ...base, out: p, ...o })); };
    say(/подпись выпуска не сходится/.test(await no({ signed: signed('чужой', files, other) })), 'список подписан чужим ключом → выпуска нет');
    say(/сначала подпись/.test(await no({ signed: put(dir('без'), { SHA256SUMS: fs.readFileSync(path.join(S, 'SHA256SUMS')) }) })), 'подписи нет → выпуска нет');
    say(/сумма не та/.test(await no({ from: [put(dir('подмена'), { 'anchorvaultcoin-utxo_1.6.0_amd64.deb': 'злой' }), linux, mac] })), 'собранный файл не тот, что подписан → выпуска нет');
    say(/среди собранных файлов его нет/.test(await no({ from: [linux] })), 'подписанного файла среди собранных нет → выпуска нет');
    say(/нет установщиков для метки desktop-v1\.7\.0/.test(await no({ tag: 'desktop-v1.7.0' })) && /нет установщиков для метки/.test(await no({ tag: '../desktop-v1.6.0' })), 'метка другой версии → выпуска нет');
    say(/нет — проверять нечем/.test(await no({ pubkeyFile: path.join(T, 'нет.txt') })), 'открытого ключа нет → выпуска нет');

    console.log('\n══ 3. команда и работа на GitHub ══\n');
    const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, '../../scripts/release_files.js'), ...a], { encoding: 'utf8' });
    const cli = put(dir('cli'), { 'z.exe': big }), cut = run('split', '--dir', cli, '--max', '1000000'), back = run('join', '--dir', cli), bad = run('collect', '--tag', 'desktop-v1.6.0', '--signed', S, '--from', linux, '--out', path.join(T, 'cli-out'));
    say(cut.status === 0 && /z\.exe: 2500001 байт — частей 3/.test(cut.stdout) && back.status === 0 && fs.readFileSync(path.join(cli, 'z.exe')).equals(big), 'split и join работают из командной строки', cut.stderr + back.stderr);
    say(bad.status === 1 && /ОТКАЗ/.test(bad.stderr) && run('split', '--dir', cli, '--max', '0').status === 1 && run('join').status === 1, 'отказ — кодом 1: работа на GitHub на нём остановится', bad.stdout + bad.stderr);
    const wf = (n) => fs.readFileSync(path.join(__dirname, '../../.github/workflows', n), 'utf8'), rel = wf('desktop-release.yml');
    say(rel.indexOf('release_files.js collect') > 0 && rel.indexOf('release_files.js collect') < rel.indexOf('gh release create') && /set -euo pipefail\n\s+from=/.test(rel) && !/npm |npx /.test(rel), 'выпуск создаётся только после проверки подписи; чужих модулей в этой работе нет');
    say(/release_files\.js split --dir/.test(wf('desktop.yml')) && !/TOO-BIG/.test(wf('desktop.yml')), 'сборка больше не теряет файлы от 100 МиБ');
  } catch (e) { say(false, 'тест упал: ' + (e && e.stack || e)); }
  finally { fs.rmSync(T, { recursive: true, force: true }); }
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
