// НАСТОЛЬНЫЙ ПУЛЬТ: главный процесс и мост (desktop/main.js, desktop/preload.js).
//
// Окно Electron здесь не открывается: main.js и preload.js запускаются с
// подделкой модуля electron, которая запоминает, что с ней делали. Так
// проверяется не текст файла, а то, что реально уйдёт в Electron:
//   * CSP: нет eval, нет «https:»/«wss:» целиком, есть каждый нужный узел —
//     и каждый узел из RPC_LISTS пульта (иначе узел тихо отрезан в сборке);
//   * окно: sandbox, contextIsolation, без nodeIntegration, без проверки орфографии;
//   * IPC отвечает только окну пульта; навигация на чужое запрещена;
//   * наружу (в системный браузер) — только сайты из белого списка;
//   * запросы окна пульта к мосту UTXO проходят проверку моста, чужие — нет;
//   * preload выставляет ровно SecureWallet, SecureSeed и __ELECTRON__;
//   * нигде нет --no-sandbox, keytar в зависимости не попал.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const http = require('http');
const { pathToFileURL } = require('url');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
const DESK = path.join(ROOT, 'desktop');
const MAIN = path.join(DESK, 'main.js');
const PRELOAD = path.join(DESK, 'preload.js');
const PAGE_FILE = path.join(DESK, 'www', 'pulse_test_utxo.html');
const PAGE_URL = pathToFileURL(PAGE_FILE).href;

const REQUIRED_CONNECT = [
  'http://127.0.0.1:8777',
  'https://ethereum-rpc.publicnode.com', 'https://1rpc.io', 'https://rpc.mevblocker.io', 'https://eth.drpc.org',
  'https://public-eth.nownodes.io', 'https://eth.rpc.blxrbdn.com', 'https://virginia.rpc.blxrbdn.com',
  'https://singapore.rpc.blxrbdn.com', 'https://eth.blockrazor.xyz', 'https://eth-mainnet.public.blastapi.io',
  'https://gateway.tenderly.co', 'https://ethereum-json-rpc.stakely.io', 'https://ethereum-sepolia-rpc.publicnode.com',
  'https://sepolia.gateway.tenderly.co', 'https://eth-sepolia.api.onfinality.io', 'https://11155111.rpc.thirdweb.com',
  'https://ethereum-sepolia-public.nodies.app',
  'https://api.binance.com', 'https://data-api.binance.vision', 'wss://data-stream.binance.vision',
  'wss://stream.binance.com:9443', 'https://api.geckoterminal.com', 'https://api.dexscreener.com',
  // WalletConnect («Кошелёк телефона»): ретранслятор и проверка подлинности — конкретные узлы, не «wss:» целиком
  'wss://relay.walletconnect.org', 'wss://relay.walletconnect.com', 'https://verify.walletconnect.org', 'https://verify.walletconnect.com',
];

// Подделка electron: только то, чем пользуются main.js и preload.js
function fakeElectron(tmp) {
  const rec = { handles: {}, windows: [], external: [], exposed: {}, invokes: [], appEvents: {}, notes: [], sandboxAll: false };
  let wcId = 0;
  class WebContents {
    constructor() { this.id = ++wcId; this.ev = {}; this.mainFrame = { parent: null, url: PAGE_URL }; }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    on(e, fn) { this.ev[e] = fn; }
  }
  class BrowserWindow {
    constructor(opts) { this.opts = opts; this.webContents = new WebContents(); this.ev = {}; rec.windows.push(this); }
    static getAllWindows() { return rec.windows; }
    setMenuBarVisibility(v) { this.menu = v; }
    setContentProtection(v) { this.protectedContent = v; }
    loadFile(p) { this.loaded = p; }
    on(e, fn) { this.ev[e] = fn; }
    once(e, fn) { this.ev[e] = fn; }
    show() { this.shown = true; }
    isDestroyed() { return !!this.destroyed; }
    close() { if (this.destroyed) return; this.destroyed = true; if (this.ev.closed) this.ev.closed(); }
  }
  const electron = {
    app: {
      paths: { appData: path.join(tmp, 'appData'), home: path.join(tmp, 'home') },
      setPath(n, v) { if (rec.lockAsked) rec.lateSetPath = true; this.paths[n] = v; },
      requestSingleInstanceLock: () => { rec.lockAsked = true; return true; },
      enableSandbox: () => { rec.sandboxAll = true; },
      whenReady: () => Promise.resolve(),
      on: (e, fn) => { rec.appEvents[e] = fn; },
      getPath(n) { return this.paths[n] || path.join(tmp, n); },
      quit: () => { rec.quit = true; },
    },
    BrowserWindow,
    ipcMain: { handle: (ch, fn) => { rec.handles[ch] = fn; } },
    session: { defaultSession: {
      webRequest: {
        onBeforeRequest: (fn) => { rec.before = fn; },
        onHeadersReceived: (fn) => { rec.headers = fn; },
        onBeforeSendHeaders: (filter, fn) => { rec.beforeSend = { filter, fn }; },
      },
      setPermissionRequestHandler: (fn) => { rec.permReq = fn; },
      setPermissionCheckHandler: (fn) => { rec.permCheck = fn; },
    } },
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showSaveDialog: async () => ({ canceled: true }),
      showErrorBox: (t, m) => { rec.fatal = m; },
    },
    shell: { openExternal: (u) => { rec.external.push(u); } },
    Notification: class { static isSupported() { return true; } constructor(o) { this.o = o; this.h = {}; } on(e, f) { this.h[e] = f; } show() { rec.notes.push(this); } },
    safeStorage: {
      isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString(),
    },
    contextBridge: { exposeInMainWorld: (k, v) => { rec.exposed[k] = v; } },
    ipcRenderer: { invoke: (ch, a) => { rec.invokes.push([ch, a]); return Promise.resolve(); }, on: (ch, fn) => { (rec.ons = rec.ons || []).push([ch, fn]); } },
  };
  return { electron, rec };
}

function loadWithFakeElectron(file, electron) {
  const orig = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? electron : orig.call(this, req, ...rest); };
  try { delete require.cache[require.resolve(file)]; return require(file); }
  finally { Module._load = orig; }
}

const tick = () => new Promise(r => setTimeout(r, 50));
const until = async (ready, ms = 15000) => { for (const t0 = Date.now(); !ready() && Date.now() - t0 < ms;) await tick(); };

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-main-'));
  try {
    const { electron, rec } = fakeElectron(tmp);
    loadWithFakeElectron(MAIN, electron);
    await until(() => rec.windows.length || rec.fatal);          // на занятом компьютере окно открывается не сразу
    say(!rec.fatal && rec.windows.length === 1, 'main.js запускается (seeds.init прошёл, окно создано)', rec.fatal || '');

    console.log('══ 1. CSP ══\n');
    let csp = '';
    rec.headers && rec.headers({ responseHeaders: { 'X-Test': ['1'] } }, (r) => {
      csp = (r.responseHeaders['Content-Security-Policy'] || [])[0] || '';
      say(r.responseHeaders['X-Test'] && r.responseHeaders['X-Test'][0] === '1', 'прочие заголовки ответа сохраняются');
    });
    // У окна фраз политика своя, в его странице. Под политикой пульта его скрипты не запустились бы.
    { let h = null; rec.headers({ url: String(require('url').pathToFileURL(path.join(DESK, 'seed_window.html'))), responseHeaders: { 'X-Test': ['1'] } }, (r) => { h = r.responseHeaders; });
      say(h && h['X-Test'][0] === '1' && !('Content-Security-Policy' in h), 'окну фраз чужая политика не навязывается'); }
    const dir = {};
    for (const part of csp.split(';')) {
      const [name, ...vals] = part.trim().split(/\s+/);
      if (name) dir[name] = vals;
    }
    say(!!csp, 'CSP ставится на каждый ответ', csp.slice(0, 90) + '…');
    say(!/unsafe-eval/.test(csp), "в CSP нет 'unsafe-eval'");
    say(dir['script-src'][0] === "'strict-dynamic'" && dir['script-src'].length > 3 && dir['script-src'].slice(1).every((x) => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(x)),
      'script-src — только встроенные скрипты по отпечаткам: ни файлов с диска, ни «unsafe-inline», ни CDN', (dir['script-src'] || []).join(' '));
    // Для страницы с диска 'self' — это любой файл, на Windows и с чужого сетевого диска.
    say(!/'self'/.test(csp) && JSON.stringify(dir['default-src']) === JSON.stringify(["'none'"]), "слова 'self' в политике нет, по умолчанию — ничего");
    for (const d of ['object-src', 'base-uri', 'frame-src', 'worker-src', 'form-action'])
      say(JSON.stringify(dir[d]) === JSON.stringify(["'none'"]), `${d} 'none'`);
    const connect = dir['connect-src'] || [];
    const missing = REQUIRED_CONNECT.filter(h => !connect.includes(h));
    say(missing.length === 0, 'connect-src содержит каждый узел Ethereum, мост UTXO и курсы', missing.join(', ') || `${connect.length} источников`);
    const extra = connect.filter(h => !REQUIRED_CONNECT.includes(h));
    say(extra.length === 0, 'в connect-src нет лишних источников', extra.join(', '));
    const wild = connect.filter(h => /^(https?|wss?):$/.test(h) || h.includes('*'));
    say(wild.length === 0, 'в connect-src нет «https:», «wss:» и масок', wild.join(', '));
    say(!/fonts\.googleapis|fonts\.gstatic/.test(csp) && JSON.stringify(dir['font-src']) === JSON.stringify(['data:']),
        'шрифты из сети не грузятся');

    // Каждый узел и источник курса, который знает страница пульта, обязан
    // быть в CSP: иначе в настольной версии он молча отрезан.
    const page = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
    const block = (page.match(/const\s+RPC_LISTS\s*=\s*\{([\s\S]*?)\};/) || [])[1] || '';
    const urls = [...block.matchAll(/["'`]((?:https|wss):\/\/[^"'`\s]+)["'`]/g)].map(m => m[1]);
    const dep = (page.match(/RPC:\s*['"`](https:\/\/[^'"`]+)['"`]/) || [])[1];
    if (dep) urls.push(dep);
    const rates = [...page.matchAll(/["'`]((?:https|wss):\/\/[^"'`\s$]*(?:binance|geckoterminal)[^"'`\s$]*)/g)].map(m => m[1]);
    const origin = (u) => { const x = new URL(u); return `${x.protocol}//${x.host}`; };
    say(urls.length >= 10, 'список RPC_LISTS найден в docs/pulse_test_utxo.html', `${urls.length} узлов`);
    const notInCsp = [...new Set([...urls, ...rates].map(origin))].filter(o => !connect.includes(o));
    say(notInCsp.length === 0, 'каждый узел и источник курса страницы разрешён CSP', notInCsp.join(', ') || `узлов ${urls.length}, курсов ${rates.length}`);

    // Для file:// заголовок CSP не применяется — действует тег в странице.
    // prepare.js обязан заменить браузерный тег («https: wss:» целиком) на
    // эту же политику, не трогая остальной страницы.
    {
      const C = require(path.join(DESK, 'lib', 'csp.js'));
      say(csp === C.pageCsp(fs.readFileSync(PAGE_FILE, 'utf8')) && !/script-src[^;]*unsafe-inline/.test(csp), 'заголовок main.js — та же политика, что в странице');
      const tagOf = (h) => h.match(C.META_RE) || [];
      const desk = C.applyCspMeta(page);
      const tags = tagOf(desk);
      say(tags.length === 1 && tags[0] === `<meta http-equiv="Content-Security-Policy" content="${C.pageCsp(page)}">`,
          'копия страницы: ровно один тег CSP, и это политика настольной версии');
      say(desk.indexOf(tags[0]) < desk.search(/<script\b/i), 'тег CSP стоит до первого <script>');
      say(desk.replace(C.META_RE, '') === page.replace(C.META_RE, ''), 'остальная страница не изменена');
      const bare = '<html><head><meta charset="utf-8"><script>1</script></head></html>';
      const ins = C.applyCspMeta(bare);
      say(tagOf(ins).length === 1 && ins.indexOf('Content-Security-Policy') < ins.indexOf('<script>'), 'страница без тега — тег вставлен до скриптов');
      let two = null; try { C.applyCspMeta(page + tagOf(page)[0]); } catch (e) { two = e; }
      say(!!two, 'два тега CSP — сборка останавливается, а не угадывает');
      if (fs.existsSync(PAGE_FILE)) {
        const www = fs.readFileSync(PAGE_FILE, 'utf8');
        say(tagOf(www).length === 1 && tagOf(www)[0].includes(C.pageCsp(www)), 'desktop/www/: в копии стоит политика настольной версии');
        say(!/<script[^>]*\ssrc\s*=/i.test(www) && www.includes(fs.readFileSync(path.join(ROOT, 'docs', 'ethers.min.js'), 'utf8')), 'ethers вшит в страницу целиком, тегов со ссылкой на файл нет');
      }
      const P = require(path.join(DESK, 'prepare.js')), log = console.log; let bad = null;
      try { console.log = () => {}; P.embedScripts('<script src="нет-такого.js"></script>'); } catch (e) { bad = e; } finally { console.log = log; }
      let out = null; try { P.embedScripts('<script src="../src/x.js"></script>'); } catch (e) { out = e; }
      say(!!bad && !!out, 'скрипта нет в docs/ или путь ведёт наружу — сборка останавливается');
    }

    // Окнам доступны только файлы программы — кто бы и как ни попросил.
    {
      const { pathToFileURL } = require('url'), url = (...p) => String(pathToFileURL(path.join(DESK, ...p)));
      const passes = (u) => { let r = null; rec.before({ url: u }, (x) => { r = x; }); return !!r && r.cancel === false; };
      const own = [String(pathToFileURL(PAGE_FILE)), String(pathToFileURL(PAGE_FILE)) + '#em', url('www', 'walletconnect-provider.min.js'), url('seed_window.html'), url('seed_window.js'), url('lib', 'seed_logic.js')];
      say(typeof rec.before === 'function' && own.every(passes), 'свои файлы окна получают', own.filter((u) => !passes(u)).join(' '));
      const alien = ['file:///etc/passwd', 'FILE:///etc/passwd', 'file://evil.example/share/x.js', url('www') + '/../../../x.js', url('www') + '/%2e%2e/%2e%2e/%2e%2e/x.js', url() + '-evil/x.js', url('www') + '/..%2f..%2f..%2fx.js', 'file:x'];
      say(!alien.some(passes), 'остальные файлы, сетевые диски и пути с «..» — нет', alien.filter(passes).join(' '));
      say(passes('https://1rpc.io/eth') && passes('data:text/plain,1'), 'сеть эта преграда не трогает — у неё своя политика');
    }

    console.log('\n══ 2. окно ══\n');
    const win = rec.windows[0];
    const wp = (win && win.opts.webPreferences) || {};
    say(wp.sandbox === true, 'sandbox: true');
    say(wp.contextIsolation === true, 'contextIsolation: true');
    say(wp.nodeIntegration === false, 'nodeIntegration: false');
    say(wp.webviewTag === false, 'webviewTag: false');
    say(wp.spellcheck === false, 'spellcheck: false (фраза не уходит в проверку орфографии)');
    say(wp.preload === PRELOAD, 'preload — desktop/preload.js');
    say(win && win.loaded === PAGE_FILE, 'загружается www/pulse_test_utxo.html', win && win.loaded);
    say(rec.sandboxAll === true, 'app.enableSandbox() — песочница для всех процессов отрисовки');
    say(electron.app.paths.userData === path.join(tmp, 'appData', 'AnchorVaultCoin-UTXO') && !rec.lateSetPath,
        'свой каталог данных AnchorVaultCoin-UTXO (не общий со старым приложением), задан до замка', electron.app.paths.userData);

    console.log('\n══ 3. навигация и разрешения ══\n');
    const nav = (url) => { let prevented = false; win.webContents.ev['will-navigate']({ preventDefault: () => { prevented = true; } }, url); return prevented; };
    say(!nav(PAGE_URL) && !nav(PAGE_URL + '#ops'), 'свой файл (и с #раздел) — можно');
    // Наружу — только сайты из списка: иначе внедрённый код унёс бы фразу
    // переходом https://чужой/?m=<фраза> мимо CSP.
    rec.external.length = 0;
    say(nav('https://evil.example/?m=abandon%20abandon%20about') && rec.external.length === 0,
        'https://evil.example/?m=… — не открывается ни в окне, ни в системном браузере');
    const TX = 'https://etherscan.io/tx/0x' + 'ab'.repeat(32);
    say(nav(TX) && rec.external.length === 1 && rec.external[0] === TX, 'https://etherscan.io/tx/0x… — в системный браузер, не в окно');
    rec.external.length = 0;
    for (const u of ['https://www.etherscan.io/address/0x1', 'https://sepolia.etherscan.io/tx/0x1', 'https://mempool.space/tx/ab',
                     'https://litecoinspace.org/tx/ab', 'https://github.com/x/y', 'https://anchorvaultcoin.com/', 'https://ETHERSCAN.IO/tx/1']) nav(u);
    say(rec.external.length === 7, 'все сайты списка и их www. открываются', rec.external.join(' '));
    rec.external.length = 0;
    for (const u of ['https://etherscan.io.evil.com/tx/1', 'https://etherscan.io@evil.com/', 'https://evil.com/?https://etherscan.io/',
                     'https://api.etherscan.io/', 'https://xetherscan.io/', 'http://etherscan.io/', 'https://etherscan.io:8443/',
                     'https://user:pw@etherscan.io/', 'https://etherscan.io./', 'не адрес']) nav(u);
    say(rec.external.length === 0, 'похожие адреса (etherscan.io.evil.com, @, поддомены, http, порт) — не открываются', rec.external.join(' '));
    rec.external.length = 0;
    say(nav('file:///etc/passwd') && nav('http://127.0.0.1:8777/') && nav('javascript:alert(1)') && rec.external.length === 0,
        'чужой файл, http и javascript: — запрещены и наружу не открываются');
    const r1 = win.webContents.openHandler({ url: 'https://etherscan.io/tx/1' });
    const r2 = win.webContents.openHandler({ url: 'file:///etc/passwd' });
    const r3 = win.webContents.openHandler({ url: 'https://evil.example/?m=secret' });
    say(r1.action === 'deny' && r2.action === 'deny' && r3.action === 'deny' && rec.external.length === 1 && rec.external[0] === 'https://etherscan.io/tx/1',
        'новые окна не открываются; в системный браузер — только сайт из списка');
    let attached = false; win.webContents.ev['will-attach-webview']({ preventDefault: () => { attached = true; } });
    say(attached, '<webview> запрещён');
    const allow = (p) => new Promise(r => rec.permReq(null, p, r));
    say(await allow('clipboard-sanitized-write') === true && await allow('media') === false &&
        await allow('geolocation') === false && rec.permCheck(null, 'notifications') === false,
        'разрешения: только запись в буфер обмена');

    const extBefore = (() => { const k = rec.external.length; return () => k; })();
    console.log('\n══ 4. IPC ══\n');
    const { CHANNELS, SEED_CHANNELS } = require(path.join(DESK, 'lib', 'handlers.js'));
    const UPD_CH = ['upd-check', 'upd-offer', 'upd-state', 'ui-lang', 'ui-alarm'];
    say(JSON.stringify(Object.keys(rec.handles).sort()) === JSON.stringify([...CHANNELS, ...SEED_CHANNELS, ...UPD_CH].sort()), 'ipcMain.handle на каждый канал пульта, окна фраз, обновления и языка — и ни одного лишнего', Object.keys(rec.handles).join(', '));
    {
      // Каналы обновления: только окно пульта и его главный кадр; без аргументов.
      const pw = rec.windows[0];
      const goodEv = { sender: pw.webContents, senderFrame: { parent: null, url: PAGE_URL } };
      const tryU = async (ch, ev) => { try { return await rec.handles[ch](ev, { url: 'https://evil.example/x.deb' }); } catch (e) { return e; } };
      const st = await tryU('upd-state', goodEv);
      say(st && st.enabled === false && st.version === null, 'upd-state из пульта: сборка не из установщика → обновления выключены, версии нет', JSON.stringify(st));
      const frame = await tryU('upd-check', { sender: pw.webContents, senderFrame: { parent: {}, url: PAGE_URL } });
      const other = await tryU('upd-offer', { sender: { id: -1 }, senderFrame: { parent: null, url: PAGE_URL } });
      const url = await tryU('upd-state', { sender: pw.webContents, senderFrame: { parent: null, url: 'https://evil.example/' } });
      say([frame, other, url].every(r => r instanceof Error), 'каналы обновления отвергают встроенный кадр, чужое окно и чужой адрес');
      say(st && st.outdated === false, 'upd-state: пока подписанный список не поднял наименьшую версию, программа не «неактуальна»');
      // Язык окон — одно из трёх слов. Всё прочее не принимается, и чужие окна его не меняют.
      const lang = async (l, ev = goodEv) => { try { return (await rec.handles['ui-lang'](ev, l)).ok; } catch (e) { return e; } };
      const said = async () => { try { return await rec.handles['vault-start'](goodEv, { id: 'нет такого' }); } catch (e) { return e.message; } };
      const bads = []; for (const x of ['de', '', null, undefined, {}, ['en'], '__proto__', 'constructor', 'EN']) bads.push(await lang(x));
      say(await lang('zh') === true && bads.every((x) => x === false), 'ui-lang принимает ru, en и zh — и ничего больше', JSON.stringify(bads));
      const zh = await said(); await lang('en'); const en = await said(); await lang('ru'); const ru = await said();
      say(/[\u4e00-\u9fff]/.test(zh) && !/[А-Яа-я]/.test(zh + en) && /[a-z]/i.test(en) && /[А-Яа-я]/.test(ru), 'ошибки сейфа приходят странице на её языке', JSON.stringify([ru, en, zh]));
      {
        // Аварийный адрес Ethereum меняют: страница называет только вид тревоги, слова выбирает главный процесс.
        const before = rec.notes.length, ring = async (k, ev = goodEv) => { try { return (await rec.handles['ui-alarm'](ev, k)).ok; } catch (e) { return e; } };
        const odd = []; for (const x of ['', 'x', null, undefined, {}, ['plan'], '__proto__', 'constructor', 'toString', '<b>plan</b>']) odd.push(await ring(x));
        const alienRing = await ring('plan', { sender: { id: -1 }, senderFrame: { parent: null, url: PAGE_URL } });
        say(odd.every((x) => x === false) && alienRing instanceof Error && rec.notes.length === before, 'ui-alarm: чужое окно и любые другие слова уведомления не дают', JSON.stringify(odd));
        await lang('ru'); const one = await ring('plan'), again = await ring('done'), n = rec.notes[before] || { o: {} };
        say(one === true && again === false && rec.notes.length === before + 1 && /Меняют аварийный адрес/.test(n.o.title) && /7 дней/.test(n.o.body) && n.o.urgency === 'critical', 'смена аварийного адреса — уведомление системы, не чаще раза в минуту', JSON.stringify(n.o));
        // Система отказала в уведомлении (macOS — программе без подписи Apple): срочное выводит окно вперёд.
        let raised = 0; const keepFocus = win.focus, keepMin = win.isMinimized; win.focus = () => { raised++; }; win.isMinimized = () => false;
        if (n.h.failed) n.h.failed(); win.focus = keepFocus; win.isMinimized = keepMin;
        say(raised === 1, 'уведомление не показано системой — тревога выводит окно программы вперёд');
        let flash = null; win.flashFrame = (x) => { flash = x; }; if (win.ev.focus) win.ev.focus(); say(flash === false, 'окно открыли — значок больше не мигает');
        const T = require(path.join(DESK, 'lib', 'texts.js')), src = fs.readFileSync(path.join(DESK, 'main.js'), 'utf8'), al = src.slice(src.indexOf('const ETH_ALARM = {'), src.indexOf('let ethAlarm'));
        const lines = [...al.matchAll(/'([^']+)'/g)].map((m) => m[1]);
        say(lines.length === 4 && lines.every((s) => !/[А-Яа-я]/.test(T.trWindow(s, 'en') + T.trWindow(s, 'zh'))), 'тексты тревоги переведены на английский и китайский', JSON.stringify(lines.map((s) => T.trWindow(s, 'en'))));
      }
      const alien = await lang('en', { sender: { id: -1 }, senderFrame: { parent: null, url: PAGE_URL } });
      say(alien instanceof Error && await said() === ru, 'чужое окно язык не меняет');
    }
    const NOT_OURS = /пришёл не из окна приложения/;
    const call = async (event) => { try { return await rec.handles['sw-listWallets'](event, {}); } catch (e) { return e; } };
    const good = { sender: win.webContents, senderFrame: { parent: null, url: PAGE_URL } };
    const res = await call(good);
    say(res && Array.isArray(res.wallets), 'окно пульта получает ответ');
    const bad = [
      ['другое окно', { sender: {}, senderFrame: good.senderFrame }],
      ['встроенный кадр', { sender: win.webContents, senderFrame: { parent: {}, url: PAGE_URL } }],
      ['чужой адрес в окне', { sender: win.webContents, senderFrame: { parent: null, url: 'https://evil.example/' } }],
      ['кадр уничтожен', { sender: win.webContents, senderFrame: null }],
    ];
    for (const [label, ev] of bad) {
      const r = await call(ev);
      say(r instanceof Error && NOT_OURS.test(r.message), `${label} — отказ`, String(r && r.message));
    }

    console.log('\n══ 4б. окно фраз ══\n');
    {
      const SEED_FILE = path.join(DESK, 'seed_window.html');
      const SEED_URL = require('url').pathToFileURL(SEED_FILE).href;
      const before = rec.windows.length;
      // Пульт просит проверить фразу UTXO — главный процесс открывает окно фраз.
      const pending = rec.handles['seed-checkUtxo'](good, { lang: 'ru' });
      await new Promise(r => setTimeout(r, 20));
      const sw = rec.windows[rec.windows.length - 1];
      say(rec.windows.length === before + 1 && sw.loaded === SEED_FILE, 'открылось отдельное окно со страницей seed_window.html');
      const wp = (sw.opts || {}).webPreferences || {};
      say(wp.sandbox === true && wp.contextIsolation === true && wp.nodeIntegration === false && wp.webviewTag === false && wp.spellcheck === false && wp.devTools === false,
          'окно фраз: песочница, изоляция, без node, без проверки орфографии, без инструментов разработчика');
      say(wp.preload === path.join(DESK, 'seed_preload.js') && sw.opts.modal === true && sw.opts.parent === win && sw.opts.show === false,
          'у окна фраз свой preload; оно модальное к окну пульта');
      say(sw.protectedContent === true && sw.menu === false, 'содержимое окна защищено от записи экрана, меню нет');
      let nav = false; sw.webContents.ev['will-navigate']({ preventDefault: () => { nav = true; } }, 'https://evil.example/');
      let navSelf = false; sw.webContents.ev['will-navigate']({ preventDefault: () => { navSelf = true; } }, SEED_URL);
      say(nav && navSelf && sw.webContents.openHandler({ url: 'https://etherscan.io/' }).action === 'deny' && rec.external.length === extBefore(),
          'из окна фраз нельзя никуда перейти и ничего открыть — даже сайт из белого списка');
      const seedGood = { sender: sw.webContents, senderFrame: { parent: null, url: SEED_URL } };
      const tryCh = async (ch, ev) => { try { return await rec.handles[ch](ev, {}); } catch (e) { return e; } };
      const t = await tryCh('seedui-task', seedGood);
      say(t && t.kind === 'check-utxo' && t.lang === 'ru', 'окно фраз получает своё задание');
      const fromPult = await tryCh('seedui-task', good);
      const fromFrame = await tryCh('seedui-task', { sender: sw.webContents, senderFrame: { parent: {}, url: SEED_URL } });
      const fromOtherUrl = await tryCh('seedui-task', { sender: sw.webContents, senderFrame: { parent: null, url: PAGE_URL } });
      say([fromPult, fromFrame, fromOtherUrl].every(r => r instanceof Error && NOT_OURS.test(r.message)),
          'каналы окна фраз закрыты для страницы пульта, встроенного кадра и чужой страницы в этом окне');
      const pultFromSeed = await tryCh('sw-listWallets', seedGood);
      say(pultFromSeed instanceof Error && NOT_OURS.test(pultFromSeed.message), 'каналы пульта закрыты для окна фраз');
      const second = await tryCh('seed-checkUtxo', good);
      say(second instanceof Error && /Уже идёт работа/.test(second.message) && rec.windows.length === before + 1, 'второе окно фраз не открывается');
      sw.close();
      const done = await pending;
      say(done && done.checked === false, 'окно закрыто человеком — странице пульта «не проверено»');
      const again = rec.handles['seed-checkUtxo'](good, {});
      await new Promise(r => setTimeout(r, 20));
      say(rec.windows.length === before + 2, 'после закрытия окно фраз можно открыть снова');
      rec.windows[rec.windows.length - 1].close(); await again;
    }

    console.log('\n══ 4а. мост UTXO ══\n');
    {
      const BR = 'http://127.0.0.1:8777';
      const bs = rec.beforeSend || {};
      say(JSON.stringify(bs.filter) === JSON.stringify({ urls: [BR + '/*', 'wss://relay.walletconnect.org/*', 'wss://relay.walletconnect.com/*'] }),
          'onBeforeSendHeaders — только для моста и ретранслятора WalletConnect', JSON.stringify(bs.filter));
      const send = (d) => { let out = null; bs.fn(d, (r) => { out = r; }); return out; };
      const fromFile = { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', Accept: '*/*' };
      const mine = send({ url: BR + '/health', method: 'GET', webContentsId: win.webContents.id, requestHeaders: fromFile });
      const h = (mine && mine.requestHeaders) || {};
      const keys = Object.keys(h).map(k => k.toLowerCase());
      say(h.Origin === BR && h['Sec-Fetch-Site'] === 'same-origin' && h.Accept === '*/*' && h['Sec-Fetch-Mode'] === 'cors' &&
          keys.filter(k => k === 'origin').length === 1 && keys.filter(k => k === 'sec-fetch-site').length === 1,
          'запрос окна пульта: Origin http://127.0.0.1:8777, Sec-Fetch-Site same-origin, прочее как было', JSON.stringify(h));
      const low = send({ url: BR + '/decode', method: 'POST', webContentsId: win.webContents.id, requestHeaders: { origin: 'file://', 'sec-fetch-site': 'cross-site' } });
      say(JSON.stringify(low.requestHeaders) === JSON.stringify({ Origin: BR, 'Sec-Fetch-Site': 'same-origin' }), 'заголовки в нижнем регистре — заменены, без дублей');
      const other = send({ url: BR + '/health', method: 'GET', webContentsId: win.webContents.id + 100, requestHeaders: fromFile });
      const noWc = send({ url: BR + '/health', method: 'GET', requestHeaders: fromFile });
      const elsewhere = send({ url: 'http://127.0.0.1:87770/health', method: 'GET', webContentsId: win.webContents.id, requestHeaders: fromFile });
      say(!!other && !other.requestHeaders && !!noWc && !noWc.requestHeaders && !!elsewhere && !elsewhere.requestHeaders,
          'запрос другого webContents, без webContents и не к мосту — заголовки не трогаются');

      // Ретранслятор WalletConnect: страница с file:// шлёт Origin null —
      // ретранслятор отвечает 403 (так было в 1.4.0). Окну пульта — адрес сайта.
      const RL = 'wss://relay.walletconnect.org/?auth=x&projectId=p&ua=u&useOnCloseEvent=true';
      const wsFile = { Origin: 'file://', 'Sec-WebSocket-Version': '13', 'User-Agent': 'ua' };
      const rl = send({ url: RL, method: 'GET', webContentsId: win.webContents.id, requestHeaders: wsFile });
      const rh = (rl && rl.requestHeaders) || {};
      say(rh.Origin === 'https://anchorvaultcoin.com' && rh['Sec-WebSocket-Version'] === '13' && rh['User-Agent'] === 'ua' &&
          Object.keys(rh).filter(k => /^origin$/i.test(k)).length === 1 && !('Sec-Fetch-Site' in rh),
          'ретранслятор WalletConnect, окно пульта: Origin https://anchorvaultcoin.com, прочее как было', JSON.stringify(rh));
      const rlCom = send({ url: 'wss://relay.walletconnect.com/?x=1', method: 'GET', webContentsId: win.webContents.id, requestHeaders: { origin: 'null' } });
      say(JSON.stringify(rlCom && rlCom.requestHeaders) === JSON.stringify({ Origin: 'https://anchorvaultcoin.com' }), 'второй адрес ретранслятора (.com), нижний регистр — без дублей');
      const rlOther = send({ url: RL, method: 'GET', webContentsId: win.webContents.id + 100, requestHeaders: wsFile });
      const rlNoWc = send({ url: RL, method: 'GET', requestHeaders: wsFile });
      const fakes = ['wss://relay.walletconnect.org.evil.com/', 'wss://relay.walletconnect.org@evil.com/', 'ws://relay.walletconnect.org/',
                     'wss://relay.walletconnect.org:444/', 'https://relay.walletconnect.org/', 'wss://evil.com/?relay.walletconnect.org']
        .map(u => send({ url: u, method: 'GET', webContentsId: win.webContents.id, requestHeaders: wsFile }));
      say([rlOther, rlNoWc, ...fakes].every(r => !!r && !r.requestHeaders),
          'другое окно, без webContents и похожие на ретранслятор чужие адреса — заголовки не трогаются');

      // Проверка — настоящим мостом (scripts/pult_bridge.js): Host как у
      // моста на 8777, заголовки — те, что уйдут из окна пульта.
      const { server } = require(path.join(ROOT, 'scripts', 'pult_bridge.js'));
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const ask = (method, p, headers, body) => new Promise((resolve, reject) => {
        const q = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method,
                                 headers: Object.assign({ Host: '127.0.0.1:8777' }, headers) }, (res) => {
          let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
        });
        q.on('error', reject); if (body) q.write(body); q.end();
      });
      try {
        const before = await ask('GET', '/health', fromFile);
        const after = await ask('GET', '/health', h);
        say(before.status === 403 && /CROSS_ORIGIN/.test(before.body), 'мост: заголовки страницы с file:// — 403 CROSS_ORIGIN (так было)', `${before.status} ${before.body.slice(0, 60)}`);
        say(after.status === 200 && after.headers['access-control-allow-origin'] === BR, 'мост: заголовки окна пульта — 200 и разрешение своему адресу', `${after.status}`);
        const pre = await ask('OPTIONS', '/decode', send({ url: BR + '/decode', method: 'OPTIONS', webContentsId: win.webContents.id,
          requestHeaders: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } }).requestHeaders);
        const post = await ask('POST', '/decode', Object.assign({}, h, { 'Content-Type': 'application/json' }), JSON.stringify({ raw: '00' }));
        say(pre.status === 204 && /CROSS_ORIGIN/.test(post.body) === false && post.status !== 403,
            'мост: предварительный OPTIONS и POST с json из окна пульта — не отвергнуты по происхождению', `${pre.status}, ${post.status} ${post.body.slice(0, 60)}`);
        const foreign = await ask('GET', '/health', Object.assign({}, h, { Origin: 'https://evil.example' }));
        say(foreign.status === 403, 'мост не ослаблен: чужой Origin — 403');

        // Ответ: разрешение моста своему адресу переводится на окно пульта
        let resp = null;
        const recv = (d) => { rec.headers(d, (r) => { resp = r.responseHeaders; }); return resp; };
        const fromBridge = { 'access-control-allow-origin': [after.headers['access-control-allow-origin']], 'content-type': ['application/json'] };
        const ours = recv({ url: BR + '/health', webContentsId: win.webContents.id, responseHeaders: fromBridge });
        say(JSON.stringify(ours['Access-Control-Allow-Origin']) === '["*"]' && !('access-control-allow-origin' in ours) && !!ours['Content-Security-Policy'],
            'ответ моста окну пульта: разрешение читать, CSP на месте');
        const theirs = recv({ url: BR + '/health', webContentsId: win.webContents.id + 100, responseHeaders: fromBridge });
        const denied = recv({ url: BR + '/health', webContentsId: win.webContents.id, responseHeaders: { 'content-type': ['application/json'] } });
        const otherSite = recv({ url: 'https://eth.drpc.org/', webContentsId: win.webContents.id, responseHeaders: { 'access-control-allow-origin': [BR] } });
        say(JSON.stringify(theirs['access-control-allow-origin']) === JSON.stringify([BR]) && !theirs['Access-Control-Allow-Origin'] &&
            !Object.keys(denied).some(k => /allow-origin/i.test(k)) && !otherSite['Access-Control-Allow-Origin'],
            'другой webContents, отказ моста (без разрешения) и не мост — разрешение не добавляется');
      } finally {
        await new Promise(r => server.close(r));
      }
    }

    {
      // Файлы ключей держатся и в памяти: стёртый или подменённый на ходу файл не выключает сторожа.
      const src = fs.readFileSync(MAIN, 'utf8'), all = [...src.matchAll(/createWalletStore\(\{([\s\S]*?)\}\)/g)].map((m) => m[1]);
      say(all.length === 3 && all.every((x) => /keep: true/.test(x)), 'все три хранилища ключей помнят записи и восстанавливают файл сами', String(all.length));
    }

    console.log('\n══ 5. preload ══\n');
    {
      const p = fakeElectron(tmp);
      loadWithFakeElectron(PRELOAD, p.electron);
      const ex = p.rec.exposed;
      say(JSON.stringify(Object.keys(ex).sort()) === JSON.stringify(['SecureSeed', 'SecureUi', 'SecureUpdate', 'SecureUtxo', 'SecureVault', 'SecureWallet', '__ELECTRON__']),
          'наружу ровно SecureWallet, SecureSeed, SecureUtxo, SecureVault, SecureUpdate, SecureUi, __ELECTRON__', Object.keys(ex).join(', '));
      say(JSON.stringify(Object.keys(ex.SecureUpdate || {}).sort()) === JSON.stringify(['check', 'offer', 'onState', 'state']),
          'SecureUpdate — состояние, проверить, показать вопрос, подписка на плашку; ни адресов, ни файлов');
      p.rec.invokes.length = 0;
      ex.SecureUpdate.state('x'); ex.SecureUpdate.check({ url: 'evil' }); ex.SecureUpdate.offer({ file: '/etc/passwd' });
      say(JSON.stringify(p.rec.invokes) === JSON.stringify([['upd-state', undefined], ['upd-check', undefined], ['upd-offer', undefined]]),
          'SecureUpdate не передаёт в главный процесс ничего из страницы', JSON.stringify(p.rec.invokes));
      let got = null; ex.SecureUpdate.onState((d) => { got = d; });
      const on = (p.rec.ons || []).find(([ch]) => ch === 'upd-available');
      on && on[1]({}, { enabled: 1, current: '1.3.2', version: '<img src=x onerror=alert(1)>', url: 'https://evil.example' });
      say(on && got && got.enabled === true && got.current === '1.3.2' && got.version === null && !('url' in got), 'плашка получает только номер версии вида x.y.z; всё прочее отбрасывается', JSON.stringify(got));
      const mark = []; for (const o of [true, 1, 'true', undefined]) { on[1]({}, { enabled: true, outdated: o }); mark.push(got.outdated); }
      say(JSON.stringify(mark) === '[true,false,false,false]', '«неактуальна» — только точное true от главного процесса', JSON.stringify(mark));
      p.rec.invokes.length = 0; ex.SecureUi.lang('zh');
      ex.SecureUi.alarm('plan');
      say(JSON.stringify(Object.keys(ex.SecureUi)) === '["lang","alarm"]' && JSON.stringify(p.rec.invokes) === JSON.stringify([['ui-lang', 'zh'], ['ui-alarm', 'plan']]), 'SecureUi — две функции: язык окон и тревога аварийного адреса');
      p.rec.invokes.length = 0;
      say(JSON.stringify(Object.keys(ex.SecureVault || {}).sort()) === JSON.stringify(['cancel', 'cancelReserveAddress', 'changePassword', 'core', 'create', 'finish', 'list', 'phoneGive', 'phoneLost', 'protect', 'reserve', 'reserveAddress', 'reservePreview', 'restore', 'saveCore', 'setReserveAddress', 'start', 'watchPlan']),
          'SecureVault — список, создание, начать / завершить / отменить вывод, аварийный вывод, строка восстановления (показать, сохранить, вернуть по ней сейф), строка сторожа, просьбы поставить и сменить пароль, доверить сейф телефону и вернуть; ни фраз, ни паролей, ни ключей');
      say(JSON.stringify(Object.keys(ex.SecureUtxo || {}).sort()) === JSON.stringify(['balance', 'health', 'history', 'login', 'logout', 'prepare', 'receive', 'send', 'status']),
          'SecureUtxo — вход, выход, баланс, адрес, связь с сетью, история (чтение), подготовка, отправка, состояние; ни одной функции с фразой или ключом');
      const sw = ['getAddress', 'createWallet', 'importWallet', 'listWallets', 'signTypedData', 'signTransaction', 'deleteWallet'];
      say(JSON.stringify(Object.keys(ex.SecureWallet || {}).sort()) === JSON.stringify([...sw].sort()), 'SecureWallet — семь функций, как в образце');
      say(JSON.stringify(Object.keys(ex.SecureSeed || {}).sort()) === JSON.stringify(['checkUtxoSeed', 'checkWalletSeed', 'createUtxoSeed', 'createWalletSeed', 'restoreAll']), 'SecureSeed — создание и проверка фраз UTXO и кошелька BTC/LTC, единое восстановление; сохранения фразы у страницы нет');
      say(ex.__ELECTRON__ === true, '__ELECTRON__ === true');
      say(Object.values(ex.SecureWallet || {}).concat(Object.values(ex.SecureSeed || {})).every(f => typeof f === 'function'), 'все выставленные значения — функции');
      p.rec.invokes.length = 0;
      for (const k of sw) ex.SecureWallet[k]();
      ex.SecureSeed.createUtxoSeed(); ex.SecureSeed.checkUtxoSeed(); ex.SecureSeed.createWalletSeed(); ex.SecureSeed.checkWalletSeed(); ex.SecureSeed.restoreAll();
      for (const k of Object.keys(ex.SecureUtxo || {})) ex.SecureUtxo[k]();
      for (const k of Object.keys(ex.SecureVault || {})) ex.SecureVault[k]();
      const used = p.rec.invokes.map(i => i[0]);
      say(JSON.stringify([...new Set(used)].sort()) === JSON.stringify([...CHANNELS].sort()), 'preload зовёт ровно каналы main.js', used.join(', '));
      say(p.rec.invokes.every(([ch, a]) => ch === 'sw-listWallets' ? a === undefined : (a && typeof a === 'object')),
          'аргументы по умолчанию — {} (как в образце)');
      const src = fs.readFileSync(PRELOAD, 'utf8');
      say(!/exposeInMainWorld\([^)]*ipcRenderer\s*\)/.test(src) && !/ipcRenderer\.send\b/.test(src)
          && (src.match(/ipcRenderer\.on\(/g) || []).length === 1 && /ipcRenderer\.on\('upd-available'/.test(src), 'ipcRenderer целиком наружу не отдаётся; подписка одна — на состояние обновления');
    }

    console.log('\n══ 6. файлы сборки ══\n');
    {
      const mainSrc = fs.readFileSync(MAIN, 'utf8');
      const pkg = JSON.parse(fs.readFileSync(path.join(DESK, 'package.json'), 'utf8'));
      say(!mainSrc.includes("'unsafe-eval'"), "в main.js нет строки 'unsafe-eval'");
      const all = [mainSrc, fs.readFileSync(PRELOAD, 'utf8'), JSON.stringify(pkg)].join('\n');
      say(!/no-sandbox/.test(all), 'нигде нет --no-sandbox (песочница Chromium включена)');
      say(!((pkg.build || {}).linux || {}).executableArgs, 'linux.executableArgs нет');
      const deps = Object.keys(pkg.dependencies || {});
      say(!deps.some(d => ['keytar', 'bip39', 'ethereumjs-wallet'].includes(d)), 'keytar, bip39, ethereumjs-wallet в зависимости не попали', deps.join(', '));
      say(/EXPECTED_CHAIN = 1;/.test(mainSrc) && mainSrc.includes("EXPECTED_CONTRACT = '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929'"),
          'EXPECTED_CHAIN = 1, EXPECTED_CONTRACT — адрес контракта mainnet');
      const files = (pkg.build || {}).files || [];
      say(['main.js', 'preload.js', 'lib/**/*', 'www/**/*'].every(f => files.includes(f)) && !files.includes('prepare.js'),
          'в сборку идут main.js, preload.js, lib, www; prepare.js — нет');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  FINISHED = true;
  { // Установка .deb: сценарий для корня выполняется по-настоящему, только apt-get — заглушка.
  const os = require('os'), cp = require('child_process'), crypto = require('crypto');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'desktop', 'main.js'), 'utf8');
  const script = new Function(src.match(/const DEB_SCRIPT = [\s\S]*?;\n(?=function installDeb)/)[0] + 'return DEB_SCRIPT;')();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'avdeb-')), apt = path.join(d, 'apt'), out = path.join(d, 'out'), deb = path.join(d, "a b'$(x).deb");
  fs.writeFileSync(apt, `#!/bin/sh\ncp "$3" '${out}'\n`, { mode: 0o755 }); fs.writeFileSync(deb, 'пакет');
  const h = crypto.createHash('sha256').update('пакет').digest('hex');
  const run = (hash) => cp.spawnSync('/bin/sh', ['-c', script.replace('/usr/bin/apt-get', apt).replace('/var/tmp/', d + '/'), 'avc-update', deb, hash], { encoding: 'utf8' });
  const good = run(h), installed = fs.existsSync(out) && fs.readFileSync(out, 'utf8') === 'пакет';
  if (process.platform === 'linux') {
    say(good.status === 0 && installed && !fs.readdirSync(d).some((n) => n.startsWith('avc-update')), 'установка .deb: копия сверена, поставлена, убрана', good.stderr);
    fs.unlinkSync(out); fs.writeFileSync(deb, 'подмена');
    const bad = run(h);
    say(bad.status !== 0 && !fs.existsSync(out), 'файл подменён перед установкой — корень его не ставит', bad.stderr);
  }
}
console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
