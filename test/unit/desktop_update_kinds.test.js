// НАСТОЛЬНЫЙ ПУЛЬТ: «Обновить» для AppImage, Windows (установщик и .zip) и macOS
// — сценарий в главном процессе (desktop/main.js), как desktop_update_flow для .deb.
//
// main.js загружается заново для каждого вида установки: подменяются
// process.platform / arch / execPath / APPIMAGE, electron, child_process (spawn,
// execFile для hdiutil и ditto), сеть и таймеры. Ключ выпуска — тестовый.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const EventEmitter = require('events');
const { tr, total } = require('./desktop_update_i18n.js');   // AV_TEST_LANG=en — подписи по-английски

let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${tr(l)}`); if (d) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
const DESK = path.join(ROOT, 'desktop');
const MAIN = path.join(DESK, 'main.js');
const U = require(path.join(DESK, 'lib', 'updater.js'));
const RUNNING = require(path.join(DESK, 'package.json')).version;
const NEXT = (() => { const p = RUNNING.split('.').map(Number); p[2] += 1; return p.join('.'); })();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const KEYHEX = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
const DL_PAGE = 'https://github.com/anchorvaultcoin-hash/anchor-vault-frontend/tree/desktop-downloads';

function release(entries) {   // entries: { имя: байты }
  const sums = Buffer.from(Object.entries(entries).map(([n, b]) => `${sha(Buffer.from(b))}  ${n}\n`).join(''));
  return Object.assign({ SHA256SUMS: sums, 'SHA256SUMS.sig': crypto.sign(null, sums, privateKey).toString('hex') + '\n' }, entries);
}

// Один запуск main.js в заданной «системе». Возвращает tick и записи подделок.
async function boot(tmp, sys) {
  const S = { files: {}, answers: [], dialogs: [], spawned: [], cmds: [], external: [], relaunch: [], exit: null, fetched: [] };
  const rec = { windows: [], handles: {} };
  class WC { constructor() { this.ev = {}; } setWindowOpenHandler() {} on(e, f) { this.ev[e] = f; } send() {} }
  class BW {
    constructor(o) { this.opts = o; this.webContents = new WC(); this.ev = {}; rec.windows.push(this); }
    static getAllWindows() { return rec.windows; }
    setMenuBarVisibility() {} setContentProtection() {} loadFile() {} on(e, f) { this.ev[e] = f; } once(e, f) { this.ev[e] = f; } show() {}
    isDestroyed() { return false; } close() {} isMinimized() { return false; } restore() {} focus() {}
  }
  const appData = path.join(tmp, 'appData-' + sys.name);
  const electron = {
    app: {
      isPackaged: true, paths: { appData, home: path.join(tmp, 'home') },
      setPath(n, v) { this.paths[n] = v; }, getPath(n) { return this.paths[n] || path.join(tmp, n); },
      requestSingleInstanceLock: () => true, enableSandbox: () => {}, whenReady: () => Promise.resolve(), on: () => {}, quit: () => {},
      relaunch: (o) => { S.relaunch.push(o); }, exit: (c) => { S.exit = c; },
    },
    BrowserWindow: BW,
    ipcMain: { handle: (ch, fn) => { rec.handles[ch] = fn; } },
    session: { defaultSession: { webRequest: { onBeforeRequest: () => {}, onHeadersReceived: () => {}, onBeforeSendHeaders: () => {} }, setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} } },
    dialog: {
      showMessageBox: async (a, b) => { const o = b || a; S.dialogs.push({ type: o.type, message: o.message, detail: o.detail, buttons: o.buttons }); return { response: S.answers.length ? S.answers.shift() : 1 }; },
      showSaveDialog: async () => ({ canceled: true }), showErrorBox: (t, m) => { rec.fatal = m; },
    },
    shell: { openExternal: (u) => { S.external.push(u); }, showItemInFolder: () => {} },
    Notification: class { static isSupported() { return false; } show() {} },
    safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
  };
  const realCP = require('child_process');
  const fakeCP = Object.assign({}, realCP, {
    spawn(f, a, o) { const c = new EventEmitter(); c.unref = () => {}; S.spawned.push({ f, a, o, sha: fs.existsSync(f) ? sha(fs.readFileSync(f)) : null }); setImmediate(() => (S.spawnFail ? c.emit('error', new Error('заблокировано антивирусом')) : c.emit('spawn'))); return c; },
    execFile(cmd, args, opts, cb) {
      if (typeof opts === 'function') cb = opts;
      S.cmds.push(cmd + ' ' + (args[0] || ''));
      const done = (e, out) => setImmediate(() => cb(e, out || '', ''));
      if (cmd === 'dpkg-query') return done(new Error('нет пакета'));
      if (cmd === 'hdiutil' && args[0] === 'attach') {
        S.attachArgs = args.slice();
        const mnt = args[args.indexOf('-mountpoint') + 1];
        const appDir = path.join(mnt, 'AnchorVaultCoin-UTXO.app', 'Contents');
        fs.mkdirSync(path.join(appDir, 'MacOS'), { recursive: true });
        fs.writeFileSync(path.join(appDir, 'Info.plist'), 'ver ' + NEXT);
        return done(null);
      }
      if (cmd === 'hdiutil' && args[0] === 'detach') { fs.rmSync(args[1], { recursive: true, force: true }); return done(null); }
      if (cmd === 'ditto') { fs.cpSync(args[0], args[1], { recursive: true }); return done(null); }
      return done(new Error('неожиданная команда ' + cmd));
    },
  });
  // окружение «системы»
  const saved = { platform: process.platform, arch: process.arch, execPath: process.execPath, APPIMAGE: process.env.APPIMAGE, read: fs.readFileSync, exists: fs.existsSync, fetch: globalThis.fetch, st: global.setTimeout, si: global.setInterval };
  const def = (k, v) => Object.defineProperty(process, k, { value: v, configurable: true, writable: true });
  def('platform', sys.platform); def('arch', sys.arch || 'x64'); def('execPath', sys.execPath);
  const savedAppdir = process.env.APPDIR;
  if (sys.appimage) process.env.APPIMAGE = sys.appimage; else delete process.env.APPIMAGE;
  if (sys.appdir) process.env.APPDIR = sys.appdir; else delete process.env.APPDIR;
  const savedEnvW = { LOCALAPPDATA: process.env.LOCALAPPDATA, ProgramFiles: process.env.ProgramFiles };
  if (sys.platform === 'win32') { process.env.LOCALAPPDATA = 'C:\\Users\\u\\AppData\\Local'; process.env.ProgramFiles = 'C:\\Program Files'; }
  fs.readFileSync = function (p, ...a) { return String(p).endsWith(path.join('lib', 'vendor', 'release_pubkey.txt')) ? `# тест\n${KEYHEX}\n` : saved.read.call(this, p, ...a); };
  fs.existsSync = function (p) { return (sys.existsTrue || []).includes(String(p)) || saved.exists.call(this, p); };
  globalThis.fetch = async (url, opts) => {
    if (!opts || opts.redirect !== 'error') throw new Error('без redirect:error');
    const name = decodeURIComponent(String(url).slice(U.BASE.length)); S.fetched.push(name);
    if (!(name in S.files)) return { ok: false, status: 404, headers: { get: () => null } };
    const b = Buffer.from(S.files[name]);
    return { ok: true, status: 200, headers: { get: (h) => (h === 'content-length' ? String(b.length) : null) }, arrayBuffer: async () => b,
      body: (async function* () { for (let i = 0; i < b.length; i += 1024) yield b.subarray(i, i + 1024); })() };
  };
  let tick = null;
  global.setTimeout = function (fn, ms, ...a) { if (ms === 20_000) { tick = fn; return { unref() {}, ref() {} }; } return saved.st.call(this, fn, ms, ...a); };
  global.setInterval = function (fn, ms, ...a) { if (ms === 6 * 3600_000) return { unref() {}, ref() {} }; return saved.si.call(this, fn, ms, ...a); };
  const orig = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? electron : req === 'child_process' ? fakeCP : orig.call(this, req, ...rest); };
  try { delete require.cache[require.resolve(MAIN)]; require(MAIN); } finally { Module._load = orig; }
  for (let i = 0; i < 200 && !tick; i++) await new Promise(r => saved.st(r, 25));
  const restore = () => {
    def('platform', saved.platform); def('arch', saved.arch); def('execPath', saved.execPath);
    if (saved.APPIMAGE === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = saved.APPIMAGE;
    if (savedAppdir === undefined) delete process.env.APPDIR; else process.env.APPDIR = savedAppdir;
    for (const [k, v] of Object.entries(savedEnvW)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.readFileSync = saved.read; fs.existsSync = saved.exists; globalThis.fetch = saved.fetch;
    global.setTimeout = saved.st; global.setInterval = saved.si;
  };
  const PAGE_URL = require('url').pathToFileURL(path.join(DESK, 'www', 'pulse_test_utxo.html')).href;
  // Плановая проверка ставит плашку; нажатие на неё открывает вопрос «Обновить?».
  const run = async (answers) => { S.dialogs = []; S.answers = answers || []; await tick();
    await rec.handles['upd-offer']({ sender: rec.windows[0].webContents, senderFrame: { parent: null, url: PAGE_URL } }); };
  return { S, rec, tick, run, restore, updDir: path.join(appData, 'AnchorVaultCoin-UTXO', 'updates') };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-kinds-'));
  let cur = null;
  try {
    console.log(tr('══ 1. AppImage ══\n'));
    const apDir = path.join(tmp, 'Apps'); fs.mkdirSync(apDir);
    const ap = path.join(apDir, `AnchorVaultCoin-UTXO-${RUNNING}.AppImage`); fs.writeFileSync(ap, 'старый AppImage'); fs.chmodSync(ap, 0o755);
    cur = await boot(tmp, { name: 'appimage', platform: 'linux', execPath: '/tmp/.mount_av/anchorvaultcoin-utxo', appimage: ap, appdir: '/tmp/.mount_av' });
    say(typeof cur.tick === 'function' && !cur.rec.fatal, 'main.js запустился как AppImage, проверка запланирована', cur.rec.fatal || '');
    const newAp = `новый AppImage ${NEXT}`;
    cur.S.files = release({ [`AnchorVaultCoin-UTXO-${NEXT}.AppImage`]: newAp, [`anchorvaultcoin-utxo_${NEXT}_amd64.deb`]: 'deb' });
    await cur.run([0, 0]);
    say(/AppImage будет заменён/.test(cur.S.dialogs[0] && cur.S.dialogs[0].detail || ''), 'в вопросе сказано, что AppImage будет заменён');
    say(fs.readFileSync(ap, 'utf8') === newAp && (fs.statSync(ap).mode & 0o111) !== 0, 'AppImage на том же месте заменён новой версией, исполняемый');
    say(!cur.S.fetched.some(n => /\.deb$/.test(n)), 'скачан файл своего вида (AppImage), не .deb');
    say(cur.S.relaunch.length === 1 && cur.S.relaunch[0] && cur.S.relaunch[0].execPath === ap && cur.S.exit === 0, 'перезапуск — из нового AppImage');
    cur.restore();
    // AppImage в папке без права записи → понятный отказ и ссылка на загрузку
    const roDir = path.join(tmp, 'RO'); fs.mkdirSync(roDir); const ro = path.join(roDir, 'AnchorVaultCoin-UTXO-x.AppImage'); fs.writeFileSync(ro, 'x'); fs.chmodSync(roDir, 0o555);
    const roDenied = (() => { try { fs.writeFileSync(path.join(roDir, 'p'), 'x'); fs.unlinkSync(path.join(roDir, 'p')); return false; } catch (_) { return true; } })();
    cur = await boot(tmp, { name: 'appimage-ro', platform: 'linux', execPath: '/tmp/.mount_av/anchorvaultcoin-utxo', appimage: ro, appdir: '/tmp/.mount_av' });
    cur.S.files = release({ [`AnchorVaultCoin-UTXO-${NEXT}.AppImage`]: newAp });
    await cur.run([0, 0]);
    if (roDenied) say(cur.S.dialogs.length === 1 && /Нет прав на запись/.test(cur.S.dialogs[0].detail) && cur.S.external[0] === DL_PAGE && fs.readFileSync(ro, 'utf8') === 'x'
        && !cur.S.fetched.some(n => /\.AppImage$/.test(n)),
        'папка AppImage без права записи → объяснение ДО скачивания, страница загрузки, файл цел');
    cur.restore(); fs.chmodSync(roDir, 0o755);

    console.log(tr('\n══ 2. Windows ══\n'));
    const WEXE = 'C:\\Users\\u\\AppData\\Local\\Programs\\AnchorVaultCoin-UTXO\\AnchorVaultCoin-UTXO.exe';
    cur = await boot(tmp, { name: 'win', platform: 'win32', execPath: WEXE, existsTrue: ['C:\\Users\\u\\AppData\\Local\\Programs\\AnchorVaultCoin-UTXO\\Uninstall AnchorVaultCoin-UTXO.exe'] });
    const exeName = `AnchorVaultCoin-UTXO-${NEXT}-win-x64.exe`, zipName = `AnchorVaultCoin-UTXO-${NEXT}-win-x64.zip`;
    cur.S.files = release({ [exeName]: 'MZ установщик', [zipName]: 'PK zip' });
    await cur.run([0]);
    const sp = cur.S.spawned[0] || {};
    say(/установщик обновит/.test(cur.S.dialogs[0] && cur.S.dialogs[0].detail || ''), 'в вопросе сказано: приложение закроется, установщик обновит и запустит');
    say(cur.S.spawned.length === 1 && path.basename(sp.f || '') === exeName && sp.sha === sha(Buffer.from('MZ установщик')), 'запущен проверенный установщик (sha256 из подписанного списка)');
    say((sp.a || []).join(' ') === '--updated /S --force-run /currentuser' && sp.o && sp.o.detached === true, 'установщик без окон, отдельно от приложения: --updated /S --force-run /currentuser');
    say(cur.S.exit === 0 && cur.S.dialogs.length === 1, 'после запуска установщика приложение выходит само, без лишних вопросов');
    cur.restore();
    cur = await boot(tmp, { name: 'win-fail', platform: 'win32', execPath: WEXE, existsTrue: ['C:\\Users\\u\\AppData\\Local\\Programs\\AnchorVaultCoin-UTXO\\Uninstall AnchorVaultCoin-UTXO.exe'] });
    cur.S.files = release({ [exeName]: 'MZ установщик' }); cur.S.spawnFail = true;
    await cur.run([0, 1]);
    say(cur.S.exit === null && cur.S.dialogs[1] && /не установлено/.test(cur.S.dialogs[1].message) && /не запустился/.test(cur.S.dialogs[1].detail),
        'установщик не запустился → приложение НЕ закрывается, «не установлено»', cur.S.dialogs.map(d => d.message).join(' | '));
    cur.restore();
    cur = await boot(tmp, { name: 'winzip', platform: 'win32', execPath: 'D:\\portable\\AnchorVaultCoin-UTXO.exe' });
    cur.S.files = release({ [exeName]: 'MZ установщик', [zipName]: 'PK zip' });
    await cur.run([0]);
    say(cur.S.dialogs.length === 1 && /вручную/.test(cur.S.dialogs[0].detail) && cur.S.external[0] === DL_PAGE, 'переносная версия (.zip) → сообщение и страница загрузки');
    say(cur.S.spawned.length === 0 && !cur.S.fetched.includes(zipName) && !cur.S.fetched.includes(exeName), 'переносная: ничего не скачивается и не запускается');
    cur.S.dialogs = []; await cur.tick();
    say(cur.S.dialogs.length === 0, 'переносная: плановая проверка сама окон не открывает');
    cur.restore();

    console.log(tr('\n══ 3. macOS ══\n'));
    const macApps = path.join(tmp, 'Applications');
    const appDir = path.join(macApps, 'AnchorVaultCoin-UTXO.app');
    fs.mkdirSync(path.join(appDir, 'Contents', 'MacOS'), { recursive: true }); fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'ver ' + RUNNING);
    cur = await boot(tmp, { name: 'mac', platform: 'darwin', arch: 'arm64', execPath: path.join(appDir, 'Contents', 'MacOS', 'AnchorVaultCoin-UTXO') });
    cur.S.files = release({ [`AnchorVaultCoin-UTXO-${NEXT}-mac-arm64.dmg`]: 'dmg arm', [`AnchorVaultCoin-UTXO-${NEXT}-mac-x64.dmg`]: 'dmg intel' });
    await cur.run([0, 1]);
    say(cur.S.fetched.includes(`AnchorVaultCoin-UTXO-${NEXT}-mac-arm64.dmg`) && !cur.S.fetched.includes(`AnchorVaultCoin-UTXO-${NEXT}-mac-x64.dmg`), 'Apple Silicon → скачан образ arm64, не Intel');
    say(fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8') === 'ver ' + NEXT && fs.readdirSync(macApps).length === 1, '.app заменён новой версией, лишних копий нет');
    const aa = cur.S.attachArgs || [];
    say(cur.S.cmds.join(' | ') === 'hdiutil attach | ditto ' + path.join(cur.updDir, 'mnt', 'AnchorVaultCoin-UTXO.app') + ' | hdiutil detach'
        && aa.includes('-readonly') && aa.includes('-nobrowse') && aa.includes('-noautoopen') && path.basename(aa[aa.length - 1]) === `AnchorVaultCoin-UTXO-${NEXT}-mac-arm64.dmg`,
        'образ подключён только для чтения, скопирован ditto, отключён', cur.S.cmds.join(' | '));
    say(cur.S.dialogs[1] && /установлена/.test(cur.S.dialogs[1].message) && cur.S.relaunch.length === 0, 'после установки — вопрос о перезапуске; «Позже» не перезапускает');
    cur.restore();
    const trPath = '/private/var/folders/zz/T/AppTranslocation/ABCD/d/AnchorVaultCoin-UTXO.app/Contents/MacOS/AnchorVaultCoin-UTXO';
    cur = await boot(tmp, { name: 'mac-tr', platform: 'darwin', arch: 'arm64', execPath: trPath });
    cur.S.files = release({ [`AnchorVaultCoin-UTXO-${NEXT}-mac-arm64.dmg`]: 'dmg arm' });
    await cur.run([0]);
    say(cur.S.dialogs.length === 1 && /временной копии/.test(cur.S.dialogs[0].detail) && !cur.S.fetched.some(n => /\.dmg$/.test(n)) && cur.S.external[0] === DL_PAGE,
        'macOS: приложение не перемещено в «Программы» → объяснение ДО скачивания, 100 МБ впустую не качаются', cur.S.dialogs.map(d => d.detail).join(' | ').slice(0, 120));
    cur.restore(); cur = null;
  } catch (e) {
    say(false, 'тест упал: ' + (e && e.stack || e));
  } finally {
    if (cur) cur.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  FINISHED = true;
  console.log(total(ok, fail) || `\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
