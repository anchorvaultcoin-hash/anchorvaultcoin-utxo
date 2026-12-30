// Кнопка «Обновить» на настоящей системе. Нынешний выпуск скачивается с GitHub тем же кодом, что в приложении, и
// ставится; поверх него — только что собранный, тем же кодом, который зовёт кнопка. Проверяется, что на месте лежит
// именно новая программа и что она запускается. Ставит и заменяет программу, поэтому работает только на машине сборки.
//   CI=true node harness/update_real.js [папка с установщиками]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const U = require('../lib/updater.js');
const I = require('../lib/installers.js');
const { version } = require('../package.json');

const APP = 'AnchorVaultCoin-UTXO';
const DIST = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist'));
const T = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'upd-'));
const say = (s) => console.log('OK  ' + s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = async (cmd, args) => { execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] }); };
async function until(what, ok, sec = 180) {
  for (let i = 0; i < sec; i++) { try { const got = ok(); if (got) return got; } catch (_) { /* файл ещё пишется */ } await sleep(1000); }
  throw new Error(`не дождались: ${what}`);
}
// Программа запущена нами: прожила 12 секунд — открылась; вышла раньше — сломана.
async function lives(cmd, args) {
  const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
  let left = null; p.once('error', (e) => { left = e.message; }); p.once('exit', (c, s) => { left = `код ${c}, сигнал ${s}`; });
  for (let i = 0; i < 12 && left === null; i++) await sleep(1000);
  if (left !== null) throw new Error(`программа закрылась сразу после запуска: ${left}`);
  try { process.kill(-p.pid, 'SIGKILL'); } catch (_) { /* уже закрыта */ }
}

const SYSTEMS = {
  linux: () => {
    const put = (f) => run('sudo', ['apt-get', 'install', '-y', f]);
    return { kind: 'deb', built: 'linux-unpacked/resources/app.asar', asar: () => `/opt/${APP}/resources/app.asar`, first: put, button: put,
      opens: () => lives('xvfb-run', ['-a', `/opt/${APP}/anchorvaultcoin-utxo`]) };
  },
  win32: () => {
    const home = path.join(process.env.LOCALAPPDATA, 'Programs');
    const exe = () => fs.readdirSync(home).map((d) => path.join(home, d, `${APP}.exe`)).find((f) => fs.existsSync(f));
    return { kind: 'win', built: 'win-unpacked/resources/app.asar', asar: () => path.join(path.dirname(exe()), 'resources', 'app.asar'),
      first: async (f) => { await run(f, ['/S', '/currentuser']); await until('первая установка', exe); },
      button: (f, hash) => I.installWinNsis({ file: f, hash, spawn, scope: 'user' }),
      opens: async () => {                                   // после обновления установщик открывает программу сам
        await until('запуск после обновления', () => execFileSync('tasklist', ['/FI', `IMAGENAME eq ${APP}.exe`], { encoding: 'utf8' }).includes(APP));
        await sleep(8000);
        if (!execFileSync('tasklist', ['/FI', `IMAGENAME eq ${APP}.exe`], { encoding: 'utf8' }).includes(APP)) throw new Error('программа закрылась сразу после обновления');
        execFileSync('taskkill', ['/F', '/T', '/IM', `${APP}.exe`], { stdio: 'ignore' });
      } };
  },
  darwin: () => {
    const app = path.join(T, 'Applications', `${APP}.app`), bin = path.join(app, 'Contents', 'MacOS', APP), mnt = path.join(T, 'first');
    return { kind: `mac-${process.arch}`, built: `mac-${process.arch}/${APP}.app/Contents/Resources/app.asar`, asar: () => path.join(app, 'Contents', 'Resources', 'app.asar'),
      first: async (f) => {
        fs.mkdirSync(path.dirname(app)); fs.mkdirSync(mnt);
        await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, f]);
        try { await run('ditto', [path.join(mnt, `${APP}.app`), app]); } finally { await run('hdiutil', ['detach', mnt, '-force']); }
      },
      button: (f, hash) => I.installMac({ file: f, hash, execPath: bin, run, mountDir: path.join(T, 'mnt') }), opens: () => lives(bin, []) };
  },
};

(async () => {
  if (!process.env.CI) throw new Error('только на машине сборки: ставит и заменяет программу');
  const sys = SYSTEMS[process.platform](), built = path.join(DIST, sys.built);
  const pubkey = U.readPubkey(path.join(__dirname, '..', '..', 'docs', 'RELEASE_PUBKEY.txt'));
  const now = await U.checkForUpdate({ fetch, pubkey, currentVersion: '0.0.0', kind: sys.kind });
  const old = await U.downloadVerified({ fetch, update: now, dir: path.join(T, 'old') });
  say(`нынешний выпуск ${now.version} скачан с GitHub и сверен с подписанным списком: ${now.name}`);
  await sys.first(old);
  if (I.sha256(sys.asar()) === I.sha256(built)) throw new Error('на месте уже новая программа — проверять нечего');
  say(`${now.version} установлен`);
  const name = fs.readdirSync(DIST).find((f) => (U.KINDS[sys.kind].exec(f) || [])[1] === version);
  if (!name) throw new Error(`нет установщика ${version} для ${sys.kind}`);
  await sys.button(path.join(DIST, name), I.sha256(path.join(DIST, name)));
  await until('новая программа на месте старой', () => I.sha256(sys.asar()) === I.sha256(built));
  say(`поверх него кнопкой поставлен ${version}: ${name}`);
  await sys.opens();
  say('обновлённая программа запускается');
  console.log('\nИТОГ: кнопка «Обновить» работает.');
  process.exit(0);
})().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack || e)); process.exit(1); });
