// Главный процесс настольного пульта AnchorVaultCoin (Electron 28, Ubuntu).
//
// Отличие от браузерной версии: генерация ключей есть ТОЛЬКО здесь. Ключ
// создаётся и хранится в главном процессе, страница его не видит — она
// получает адрес и готовую подпись. Каждая подпись и каждое уничтожение
// ключа подтверждаются нативным окном, которое страница подделать не может.
//
// Вся логика IPC — в lib/handlers.js (проверяется тестами без electron);
// здесь только окно, CSP и связка с ipcMain.

'use strict';
const { app, BrowserWindow, ipcMain, session, dialog, shell, safeStorage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { fileURLToPath } = require('url');
const { createWalletStore } = require('./lib/wallet_store.js');
const { createHandlers, CHANNELS, SEED_CHANNELS } = require('./lib/handlers.js');
const { createUtxoService } = require('./lib/utxo_service.js');
const { createVaultService } = require('./lib/vault_service.js');
const { explorerRpcs } = require('./lib/utxo_rpc.js');
const TXD = require('./lib/tx_decode.js');
const { createChain } = require('./lib/utxo_chain.js');
const { NETWORKS } = require('./lib/vendor/networks.js');
const seeds = require('./lib/seeds.js');
const { CSP } = require('./lib/csp.js');
const { WC_RELAY_PATTERNS, relayRequestHeaders } = require('./lib/wc_relay.js');
const { execFile, spawn } = require('child_process');

/* Сеть и контракт сборки. Показываются в окне подтверждения, чтобы подпись
   нельзя было увести в чужую сеть незаметно; транзакция в другую сеть
   отвергается. */
const EXPECTED_CHAIN = 1;                                          // Ethereum Mainnet
const EXPECTED_CONTRACT = '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929';
// Режим тренировки: контракт сейфов в Sepolia. Монеты там
// ничего не стоят; приложение подписывает только для этих двух пар.
const TRAINING_CHAIN = 11155111;
const TRAINING_CONTRACT = '0x8E1F46fC913c4928303BbCEB92ccb7c54cD95BA4';

const PAGE = path.join(__dirname, 'www', 'pulse_test_utxo.html');

/* Внешние ссылки — только на эти сайты (и их www.). Раньше в системный
   браузер уходил любой https-адрес: внедрённый в страницу код открыл бы
   https://чужой/?m=<фраза>, и фраза ушла бы мимо CSP — connect-src переходы
   не ограничивает. */
const EXTERNAL_HOSTS = ['etherscan.io', 'sepolia.etherscan.io', 'mempool.space',
                        'litecoinspace.org', 'github.com', 'anchorvaultcoin.com'];

// Мост UTXO (scripts/pult_bridge.js) — на этой машине, порт по умолчанию
const BRIDGE = 'http://127.0.0.1:8777';

let win = null;

/* Нативное окно подтверждения. Главная защита: интерфейс живёт в WebView и
   при его компрометации может запросить подпись молча. Это окно рисует
   главный процесс — подделать его из страницы нельзя. */
async function confirmNative(title, message, detail, okLabel) {
  // Пока открыто окно фраз, вопрос задаётся поверх него, а не под ним.
  const r = await dialog.showMessageBox(seedWin || win, {
    type: 'warning',
    buttons: [okLabel || 'Подтвердить', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title, message, detail,
  });
  return r.response === 0;
}

// Номер webContents окна пульта; null — окна нет или оно уже уничтожено.
function pultId() {
  try { return win ? win.webContents.id : null; } catch (_) { return null; }
}

// Запрос окна пульта к мосту. Только по номеру webContents окна: другое
// окно (его и не бывает — новые окна запрещены) и сам главный процесс мимо.
function isPultToBridge(d) {
  try { return !!win && d.webContentsId === win.webContents.id && String(d.url).startsWith(BRIDGE + '/'); }
  catch (_) { return false; }        // окно уже уничтожено, а 'closed' ещё не пришёл
}

/* Мост пускает только свою страницу: Origin — его же адрес (или нет совсем),
   Sec-Fetch-Site — same-origin (или нет совсем). Страница настольной версии
   загружена с file://, и Chromium шлёт Origin null и cross-site — мост
   отвечает 403 на всё. Окно пульта и есть «своя страница» моста, поэтому для
   его запросов (и только для них) заголовки ставятся такими, какими их
   прислала бы страница с самого моста. Мост не ослаблен: чужой вкладке
   браузера он по-прежнему отказывает. */
function bridgeRequestHeaders(details) {
  if (!isPultToBridge(details)) return null;
  const h = {};
  for (const [k, v] of Object.entries(details.requestHeaders || {}))
    if (!/^(origin|sec-fetch-site)$/i.test(k)) h[k] = v;
  h.Origin = BRIDGE;
  h['Sec-Fetch-Site'] = 'same-origin';
  return h;
}

/* Ответ моста своей странице несёт Access-Control-Allow-Origin с адресом
   моста. Chromium сверяет его с настоящим происхождением окна (file://), а не
   с подменённым заголовком, и ответ страница бы не прочла. Разрешение,
   которое мост выдал своему адресу, переводится на окно пульта — и только
   если мост его выдал. */
function bridgeResponseHeaders(details, headers) {
  if (!isPultToBridge(details)) return headers;
  const key = Object.keys(headers).find(k => /^access-control-allow-origin$/i.test(k));
  const v = key && [].concat(headers[key]);
  if (!v || v.length !== 1 || v[0] !== BRIDGE) return headers;
  const out = { ...headers };
  delete out[key];
  out['Access-Control-Allow-Origin'] = ['*'];
  return out;
}

function applyCsp() {
  // Для file:// действует тег в странице (его ставит prepare.js из той же
  // lib/csp.js); заголовок — для всего, что загрузится не с диска.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders, 'Content-Security-Policy': [CSP] };
    callback({ responseHeaders: bridgeResponseHeaders(details, headers) });
  });
  // Обработчик на сессию один (второй вызов заменил бы первый): здесь и мост,
  // и ретранслятор WalletConnect (lib/wc_relay.js).
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [BRIDGE + '/*', ...WC_RELAY_PATTERNS] }, (details, callback) => {
    const h = bridgeRequestHeaders(details) || relayRequestHeaders(details, pultId());
    callback(h ? { requestHeaders: h } : {});
  });
  // Камера, микрофон, геолокация и прочее пульту не нужны. Оставлена только
  // запись в буфер обмена — кнопки «копировать адрес».
  const allowed = new Set(['clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
}

// Тот ли это файл пульта. Сравниваются пути, а не строки URL: «#раздел» и
// кодирование символов не должны ни пропускать чужое, ни блокировать своё.
function isPage(url) { return isFile(url, PAGE); }

// Тот ли файл по адресу file://. На Windows пути не различают регистр букв
// (C:\ и c:\ — один диск), поэтому сравнение там — без учёта регистра.
function isFile(url, file) {
  let p;
  try { p = path.normalize(fileURLToPath(String(url).split(/[?#]/)[0])); } catch (_) { return false; }
  const want = path.normalize(file);
  return process.platform === 'win32' ? p.toLowerCase() === want.toLowerCase() : p === want;
}

// Разбор адреса, а не регулярка по строке: «https://etherscan.io.evil.com»
// и «https://etherscan.io@evil.com» начинаются как свои, а ведут на чужой.
function isAllowedExternal(url) {
  let u;
  try { u = new URL(String(url)); } catch (_) { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  return EXTERNAL_HOSTS.some(x => h === x || h === 'www.' + x);
}

function openExternal(url) {
  if (isAllowedExternal(url)) shell.openExternal(url);
}

function hardenNavigation(contents) {
  // Внешние ссылки уходят в системный браузер, а не открывают окно
  // приложения на чужом сайте с доступом к preload-мосту.
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (isPage(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: 'AnchorVaultCoin-UTXO',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,           // секретная фраза не уходит в проверку орфографии
    },
  });
  hardenNavigation(win.webContents);
  win.setMenuBarVisibility(false);
  win.on('closed', () => { win = null; });
  win.loadFile(PAGE);
}

/* ── Окно фраз ────────────────────────────────────────────────────────────
   Секретные фразы показываются и вводятся только здесь, а не в странице
   пульта: страница большая, тянет данные из сети и блокчейна, и чужой код в
   ней — реальный риск. Это окно — маленькая статическая страница без сети
   (CSP: connect-src 'none'), без внешних скриптов, с собственным preload.
   Каналы 'seedui-*' главный процесс принимает только от него. */
const SEED_PAGE = path.join(__dirname, 'seed_window.html');
let seedWin = null;

function isSeedPage(url) { return isFile(url, SEED_PAGE); }

const seedWindow = {
  // onClosed зовётся ровно один раз, когда окно закрыто — кем бы то ни было.
  open(onClosed) {
    if (seedWin) throw new Error('Окно фраз уже открыто');
    seedWin = new BrowserWindow({
      parent: win || undefined,
      modal: !!win,
      width: 660,
      height: 760,
      minWidth: 560,
      minHeight: 600,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: 'AnchorVaultCoin — секретная фраза',
      backgroundColor: '#0f1318',
      webPreferences: {
        preload: path.join(__dirname, 'seed_preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        spellcheck: false,         // слова фразы не уходят в проверку орфографии
        devTools: false,           // инструменты разработчика показали бы фразу
      },
    });
    const w = seedWin, wc = w.webContents;
    w.setMenuBarVisibility(false);
    w.setContentProtection(true);  // Windows и macOS: окно не попадает в запись экрана
    // Из этого окна никуда нельзя уйти и ничего нельзя открыть.
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    w.once('ready-to-show', () => w.show());
    w.on('closed', () => { if (seedWin === w) seedWin = null; onClosed(); });
    w.loadFile(SEED_PAGE);
  },
  close() { if (seedWin && !seedWin.isDestroyed()) seedWin.close(); },
};

/* ── IPC ──────────────────────────────────────────────────────────────── */

/* Сторож сейфов: обход каждые 3 минуты, первый — через полминуты после запуска.
   Чужой вывод отменяется сам; о любом выводе человек узнаёт уведомлением системы
   (U-16: украденные ключи дают «законный» вывод — его видит только владелец). */
function startVaultWatcher(vault) {
  const told = new Set();
  const say = (title, body) => { try { if (Notification.isSupported()) new Notification({ title, body }).show(); } catch (_) { /* без уведомлений */ } };
  const tick = async () => {
    let r;
    try { r = await vault.watchAll(); } catch (_) { return; }
    for (const e of (r && r.events) || []) {
      const key = `${e.id}|${e.kind}|${e.level}|${e.cancelTxid || ''}`;
      if (told.has(key)) continue;
      told.add(key);
      if (e.kind === 'owner-unvault') say('Сейф: начат вывод', `Из сейфа ${String(e.address).slice(0, 14)}… начат вывод. Если это не вы — откройте приложение и нажмите «Отменить».`);
      else if (/cancel/.test(e.kind)) say('Сейф: чужой вывод отменён', `Сторож отменил вывод без разрешения из сейфа ${String(e.address).slice(0, 14)}…`);
      else if (/^ALERT/.test(e.kind)) say('Сейф: нужна проверка', `${e.kind}: ${e.error || 'откройте приложение'}`);
    }
  };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 180_000).unref();
}

/* ── Обновления по кнопке ────────────────────────────────────────────────
   Раз в 6 часов (первый раз — через 20 секунд) читается подписанный список
   выпуска (lib/updater.js). Вопрос, скачивание, сверка и установка — только
   здесь, нативными окнами; странице пульта этот путь закрыт. Нет ключа выпуска
   или вид установки не поддержан — проверка не запускается. */
function askUpdate(opts) {
  const o = Object.assign({ type: 'info', noLink: true, title: 'Обновление AnchorVaultCoin' }, opts);
  return (win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o)).then(r => r.response);
}

// .deb ставит системный apt; пароль администратора спрашивает окно системы
// (pkexec), приложение пароля не видит. Без таймаута: убить корневой apt
// посреди установки нельзя (и не нужно), а «не установлено», пока он ещё
// работает, было бы неправдой.
function installDeb(file) {
  return new Promise((resolve) => {
    execFile('pkexec', ['/usr/bin/apt-get', 'install', '-y', file], { maxBuffer: 16 * 1024 * 1024 }, (err, _out, errOut) => {
      resolve({ ok: !err, code: err && err.code, msg: String(errOut || '').trim().split('\n').slice(-2).join(' ') });
    });
  });
}

// Версия пакета, которая стоит в системе сейчас (могли поставить мимо кнопки,
// не перезапустив приложение). null — узнать не удалось.
function installedDebVersion() {
  return new Promise((resolve) => {
    execFile('dpkg-query', ['-W', '-f=${Version}', 'anchorvaultcoin-utxo'], { timeout: 10_000 }, (err, out) => {
      const v = String(out || '').trim();
      resolve(!err && /^\d+\.\d+\.\d+$/.test(v) ? v : null);
    });
  });
}

const DOWNLOADS_PAGE = 'https://github.com/anchorvaultcoin-hash/anchor-vault-frontend/tree/desktop-downloads';
const SIGNED_NOTE = 'Список файлов выпуска подписан ключом Creator — подпись проверена. Файл скачается с GitHub и перед установкой будет сверен по контрольной сумме из подписанного списка. Ключи и фразы при обновлении не затрагиваются.';
// Что произойдёт после «Обновить» — по виду установки.
const HOW = {
  deb: 'Система спросит пароль администратора.',
  appimage: 'Файл AppImage будет заменён новой версией.',
  win: 'Приложение закроется, установщик обновит его без вопросов и запустит снова.',
  'mac-arm64': 'Новая версия заменит приложение в той же папке.',
  'mac-x64': 'Новая версия заменит приложение в той же папке.',
};
const AI_WHY = {
  NO_TARGET: 'Файл AppImage переименован или перемещён — скачайте новую версию со страницы загрузки.',
  NO_WRITE: 'Нет прав на запись в папку с AppImage — скачайте новую версию со страницы загрузки.',
};
const MAC_WHY = {
  TRANSLOCATED: 'macOS запустила приложение из временной копии только для чтения: перетащите AnchorVaultCoin-UTXO в «Программы», запустите оттуда — и обновление встанет само.',
  FROM_DMG: 'Приложение запущено прямо из образа .dmg: перетащите его в «Программы» и запустите оттуда.',
  NO_WRITE: 'Нет прав на запись в папку приложения — скачайте новую версию со страницы загрузки.',
  NO_TARGET: 'Не удалось определить папку приложения — скачайте новую версию со страницы загрузки.',
};

function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5 * 60_000 }, (err, out, errOut) => (err ? reject(new Error(`${cmd}: ${String(errOut || err.message).trim().split('\n').pop()}`)) : resolve(out)));
  });
}

/* Обновление: проверка СООБЩАЕТ (плашка в пульте + уведомление системы), а
   вопрос «Обновить?» открывается только по нажатию — на плашку, уведомление
   или кнопку «Проверить обновления». Пульт может лишь попросить «проверь» или
   «покажи вопрос»: что скачивать, проверку подписи и установку решает только
   главный процесс, нативными окнами. */
const UPD = { ready: false, pending: null, announced: null, current: null, check: null, offer: null };

function updState() {
  return { enabled: UPD.ready, current: UPD.current, version: UPD.pending ? UPD.pending.version : null };
}
function updAnnounce() {
  if (win && !win.isDestroyed()) win.webContents.send('upd-available', updState());
}

function startUpdater() {
  // Модули — лениво и под try: что бы с ними ни случилось, пульт запускается.
  let updater, installers, pubkey;
  try {
    updater = require('./lib/updater.js');
    installers = require('./lib/installers.js');
    pubkey = updater.readPubkey(path.join(__dirname, 'lib', 'vendor', 'release_pubkey.txt'));
  } catch (_) { return; }
  const kind = updater.detectKind({ platform: process.platform, env: process.env, execPath: process.execPath, isPackaged: app.isPackaged, arch: process.arch });
  if (!pubkey || !kind) return;
  const running = require('./package.json').version;
  let floor = running;               // предлагать только СТРОГО новее того, что стоит
  UPD.ready = true; UPD.current = running;
  const updDir = path.join(app.getPath('userData'), 'updates');
  try { fs.rmSync(updDir, { recursive: true, force: true }); } catch (_) { /* нет или занят — и ладно */ }
  let busy = false;

  // Найти подписанную версию новее. Ошибки — наружу (ручная проверка их покажет).
  async function find() {
    const inst = kind === 'deb' ? await installedDebVersion() : null;
    if (inst && updater.cmpVer(inst, floor) > 0) floor = inst;
    UPD.current = floor;
    return updater.checkForUpdate({ fetch: globalThis.fetch, pubkey, currentVersion: floor, kind });
  }

  // Ссылку на уведомление держим: иначе сборщик мусора может унести его вместе
  // с обработчиком нажатия.
  let note = null;
  function notifySystem(u) {
    try {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: 'Доступно обновление AnchorVaultCoin', body: `Версия ${u.version} (у вас ${floor}). Нажмите, чтобы обновить.` });
      // Нажатие на уведомление системы приходит не от страницы — без отсрочки.
      n.on('click', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } UPD.offer({ trusted: true }); });
      n.on('close', () => { if (note === n) note = null; });
      note = n;
      n.show();
    } catch (_) { /* без уведомлений */ }
  }

  // Плановая проверка: только сообщить, окон не открывать.
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      let u = null;
      try { u = await find(); } catch (_) { return; }      // неверная подпись, нет сети — молча
      UPD.pending = u;
      if (!u) { if (UPD.announced) { UPD.announced = null; updAnnounce(); } return; }
      if (UPD.announced !== u.version) { UPD.announced = u.version; updAnnounce(); notifySystem(u); }
    } finally { busy = false; }
  }

  // Ручная проверка по кнопке: результат показывается всегда.
  // busy держится и пока открыто окно результата: окна не копятся, а пока
  // открыто окно фраз, проверка не начинается. Лимит — от закрытия окна.
  let lastManual = 0;
  const seedOpen = () => !!(seedWin && !seedWin.isDestroyed());
  UPD.check = async () => {
    if (busy || seedOpen()) return { busy: true };
    if (Date.now() - lastManual < 10_000) return { tooOften: true };
    busy = true;
    let u = null;
    try {
      try { u = await find(); } catch (e) {
        await askUpdate({ type: 'warning', buttons: ['OK'], message: 'Проверить обновления не удалось.', detail: String(e && e.message || e) });
        return { error: true };
      }
      UPD.pending = u; UPD.announced = u ? u.version : null; updAnnounce();
      if (!u) { await askUpdate({ buttons: ['OK'], message: `У вас последняя версия: ${floor}.`, detail: 'Подписанный список выпуска проверен.' }); return { latest: true }; }
    } finally { busy = false; lastManual = Date.now(); }
    // Человек сам нажал «Проверить» — вопрос без отсрочки (частоту держит лимит выше).
    await UPD.offer({ trusted: true });
    lastManual = Date.now();
    return { version: u.version };
  };

  // Вопрос «Обновить?» и установка — по нажатию. Запрос со страницы (плашка)
  // после «Позже» для той же версии откладывается — 10 мин, затем дольше (до
  // 6 ч): внедрённый в страницу код не может без конца открывать окно, пока
  // человек не согласится. Нажатие на уведомление системы и кнопку «Проверить»
  // (trusted) — без отсрочки.
  let declined = { v: null, at: 0, n: 0 };
  const decline = (v) => { declined = { v, at: Date.now(), n: declined.v === v ? declined.n + 1 : 1 }; };
  UPD.offer = async (opts) => {
    const u = UPD.pending;
    // Пока открыто окно фраз, не отвлекаем: там вводят или переписывают фразу.
    if (!u || busy || seedOpen()) return;
    const trusted = !!(opts && opts.trusted === true);
    if (!trusted && declined.v === u.version && Date.now() - declined.at < Math.min(6 * 3600_000, 10 * 60_000 * 2 ** (declined.n - 1))) return;
    busy = true;
    try {
      const msg = `Доступна версия ${u.version} (у вас ${floor}).`;
      if (kind === 'win-zip') {
        // Переносную версию и нестандартную папку на ходу не меняем — только страница загрузки.
        const r = await askUpdate({ buttons: ['Открыть страницу загрузки', 'Позже'], defaultId: 0, cancelId: 1, message: msg,
          detail: 'Эта копия обновляется вручную: скачайте новую версию и поставьте её вместо старой. Ключи хранятся отдельно от папки программы и не потеряются.' });
        if (r === 0) openExternal(DOWNLOADS_PAGE); else decline(u.version);
        return;
      }
      // До скачивания: можно ли вообще заменить приложение на месте.
      const why = kind.startsWith('mac-') ? installers.macPreflight(process.execPath)
        : kind === 'appimage' ? installers.appImagePreflight(process.env.APPIMAGE) : null;
      if (why) {
        const r = await askUpdate({ buttons: ['Открыть страницу загрузки', 'Позже'], defaultId: 1, cancelId: 1, message: msg,
          detail: (kind === 'appimage' ? AI_WHY[why] : MAC_WHY[why]) || MAC_WHY.NO_WRITE });
        if (r === 0) openExternal(DOWNLOADS_PAGE); else decline(u.version);
        return;
      }
      // По умолчанию — «Позже»: нечаянный Enter не запускает установку.
      const go = await askUpdate({ buttons: ['Обновить', 'Позже'], defaultId: 1, cancelId: 1, message: msg,
        detail: `${SIGNED_NOTE} ${HOW[kind] || ''}`.trim() });
      if (go !== 0) { decline(u.version); return; }
      let file;
      try {
        file = await updater.downloadVerified({ fetch: globalThis.fetch, update: u, dir: updDir,
          onProgress: (p) => { if (win && !win.isDestroyed()) win.setProgressBar(p); } });
      } catch (e) {
        await askUpdate({ type: 'error', buttons: ['OK'], message: 'Обновление не скачано.', detail: String(e && e.message || e) });
        return;
      } finally { if (win && !win.isDestroyed()) win.setProgressBar(-1); }
      const drop = () => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch (_) { /* занят — уберётся при следующем запуске */ } };
      if (updater.hashFile(file) !== u.hash) {
        drop();
        await askUpdate({ type: 'error', buttons: ['OK'], message: 'Файл обновления изменился на диске — установка отменена.' });
        return;
      }
      let relaunchOpts;
      if (kind === 'deb') {
        const r = await installDeb(file);
        drop();
        if (!r.ok) {
          await askUpdate({ type: 'warning', buttons: ['OK'], message: 'Обновление не установлено.',
            detail: r.code === 126 ? 'Ввод пароля отменён. Обновить можно позже — плашка останется в пульте.' : (r.msg || ('код ' + r.code)) });
          return;
        }
      } else {
        try {
          if (kind === 'win') {
            // Установщику нужен его файл — папку не удаляем (уберётся при следующем запуске).
            await installers.installWinNsis({ file, hash: u.hash, spawn, scope: 'user' });
            app.exit(0);
            return;
          }
          if (kind === 'appimage') relaunchOpts = { execPath: installers.installAppImage({ file, target: process.env.APPIMAGE, hash: u.hash }).relaunchExec };
          else await installers.installMac({ file, hash: u.hash, execPath: process.execPath, run: runCmd, mountDir: path.join(updDir, 'mnt') });
        } catch (e) {
          drop();
          const x = await askUpdate({ type: 'warning', buttons: ['Открыть страницу загрузки', 'OK'], defaultId: 1, cancelId: 1, message: 'Обновление не установлено.',
            detail: String(e && e.message || e) });
          if (x === 0) openExternal(DOWNLOADS_PAGE);
          return;
        }
        drop();
      }
      floor = u.version; UPD.current = floor; UPD.pending = null; UPD.announced = null; updAnnounce();
      const again = await askUpdate({ buttons: ['Перезапустить', 'Позже'], defaultId: 0, cancelId: 1,
        message: `Версия ${u.version} установлена.`, detail: 'Новая версия заработает после перезапуска приложения.' });
      if (again === 0) { app.relaunch(relaunchOpts); app.exit(0); }
    } catch (_) { /* обновление — не повод ронять приложение */ }
    finally { busy = false; }
  };

  setTimeout(tick, 20_000).unref();
  setInterval(tick, 6 * 3600_000).unref();
}

function wireIpc() {
  const store = createWalletStore({ dir: app.getPath('userData'), backend: safeStorage });
  // Кошелёк BTC/LTC: сид (64 байта) — отдельным файлом, тем же шифрованием.
  const utxoStore = createWalletStore({
    dir: app.getPath('userData'), backend: safeStorage, fileName: 'utxo_wallet.json',
    addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/,
    addressHint: 'отпечаток кошелька — 8 hex-символов', keyHint: 'сид кошелька — 0x и 128 hex-символов',
  });
  // Обозреватели — запросы из главного процесса (не со страницы): их адреса
  // зашиты в utxo_chain.js, страница их не выбирает и ответов сама не видит.
  const chains = new Map();
  const chainFor = (netKey) => {
    if (!chains.has(netKey)) chains.set(netKey, createChain({ netKey, genesis: NETWORKS[netKey] && NETWORKS[netKey].genesis, fetch: globalThis.fetch }));
    return chains.get(netKey);
  };
  const utxo = createUtxoService({ store: utxoStore, chainFor, confirm: confirmNative });

  // Сейфы BTC/LTC: секреты сейфа (фраза сейфа, ключ якоря, открытый revault) —
  // отдельным файлом того же хранилища; паспорта — в каталоге приложения.
  const vaultKeys = createWalletStore({
    dir: app.getPath('userData'), backend: safeStorage, fileName: 'vault_keys.json',
    addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/,
    addressHint: 'адрес сейфа', keyHint: 'ключи сейфа',
  });
  const rpcCache = new Map();
  const rpcsFor = (netKey) => { if (!rpcCache.has(netKey)) rpcCache.set(netKey, explorerRpcs(netKey, { fetch: globalThis.fetch })); return rpcCache.get(netKey); };
  // Узел Ethereum — только чтобы прочитать переключатель комиссии Creator (монета ⇄ ANCR).
  const ETH_RPC = { 1: 'https://ethereum-rpc.publicnode.com', 11155111: 'https://ethereum-sepolia-rpc.publicnode.com' };
  const ethRpcFor = (netKey) => {
    const E = require('./lib/vendor/vault_engine.js');
    const p = E.fee.FEE_POLICY[netKey]; const url = p && ETH_RPC[p.ethChainId];
    if (!url) return null;
    let id = 0;
    return async (method, params = []) => {
      const r = await globalThis.fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const j = await r.json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    };
  };
  // Подписанты переходов — отдельные процессы этим же бинарником в режиме node.
  // Файл подписанта распакован из asar (asarUnpack), иначе процесс его не запустит.
  {
    const E = require('./lib/vendor/vault_engine.js');
    let child = path.join(__dirname, 'lib', 'vendor', 'setup_signer_child.js');
    const unpacked = child.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    if (unpacked !== child && fs.existsSync(unpacked)) child = unpacked;
    E.setupSigner.configureSpawn({ script: child, env: { ELECTRON_RUN_AS_NODE: '1' } });
  }
  let handlersRef = null;
  const vault = createVaultService({
    dir: path.join(app.getPath('userData'), 'utxo-vaults'), keyStore: vaultKeys, wallet: utxo,
    rpcsFor, ethRpcFor, confirm: confirmNative, showPhrases: (x) => handlersRef.showVaultPhrases(x),
    askRevault: (x) => handlersRef.askVaultRevault(x),
    // Монеты на адресе сейфа — объединение ответов обозревателей (для поиска
    // посторонних выходов; ошибка источника лишь скрывает предупреждение).
    addressUtxos: async (netKey, addr) => {
      const per = await chainFor(netKey).utxos(addr);
      const good = per.filter(r => r.ok);
      if (!good.length) throw new Error('обозреватели не отвечают');
      const m = new Map();
      for (const r of good) for (const u of r.value) m.set(`${u.txid}:${u.vout}`, { txid: u.txid, vout: u.vout, amount: u.value });
      return [...m.values()];
    },
  });
  startVaultWatcher(vault);
  const handlers = createHandlers({
    store, seeds, utxo, vault,
    confirm: confirmNative,
    saveDialog: (opts) => dialog.showSaveDialog(seedWin || win, opts),
    seedWindow,
    ethers: () => require('ethers').ethers,
    homedir: app.getPath('home'),
    expectedChain: EXPECTED_CHAIN,
    expectedContract: EXPECTED_CONTRACT,
    networks: [
      { chain: EXPECTED_CHAIN, contract: EXPECTED_CONTRACT, name: 'Ethereum', tokens: TXD.TOKENS },
      { chain: TRAINING_CHAIN, contract: TRAINING_CONTRACT, name: 'Sepolia (тренировка)', tokens: TXD.SEPOLIA_TOKENS },
    ],
  });
  handlersRef = handlers;
  for (const ch of CHANNELS) {
    ipcMain.handle(ch, (event, args) => {
      // Отвечаем только окну пульта и только его главному кадру с нашим
      // файлом: ни другое окно, ни встроенный кадр ключом не распоряжаются.
      const f = event.senderFrame;
      if (!win || event.sender !== win.webContents || !f || f.parent || !isPage(f.url))
        throw new Error('Запрос не из окна пульта');
      return handlers[ch](args);
    });
  }
  // Обновления: пульт может только спросить состояние, попросить проверку или
  // открыть нативный вопрос. Аргументы не принимаются вовсе.
  const UPD_CHANNELS = {
    'upd-state': () => updState(),
    'upd-check': () => (UPD.check ? UPD.check() : { disabled: true }),
    'upd-offer': async () => { if (UPD.offer) await UPD.offer(); return updState(); },
  };
  for (const [ch, fn] of Object.entries(UPD_CHANNELS)) {
    ipcMain.handle(ch, (event) => {
      const f = event.senderFrame;
      if (!win || event.sender !== win.webContents || !f || f.parent || !isPage(f.url))
        throw new Error('Запрос не из окна пульта');
      return fn();
    });
  }
  for (const ch of SEED_CHANNELS) {
    ipcMain.handle(ch, (event, args) => {
      // Фразой распоряжается только окно фраз: его главный кадр с его файлом.
      // Странице пульта эти каналы закрыты, даже если она угадает их имена.
      const f = event.senderFrame;
      if (!seedWin || event.sender !== seedWin.webContents || !f || f.parent || !isSeedPage(f.url))
        throw new Error('Запрос не из окна фраз');
      return handlers[ch](args);
    });
  }
}

// Свой каталог данных (~/.config/AnchorVaultCoin-UTXO). Старое настольное
// приложение (пакет anchorvaultcoin, productName AnchorVaultCoin) пишет в
// ~/.config/AnchorVaultCoin: делить с ним localStorage (кэши токенов и сканов
// под другой контракт) и замок одного экземпляра нельзя. До ready и до замка.
app.setPath('userData', path.join(app.getPath('appData'), 'AnchorVaultCoin-UTXO'));

// Второй экземпляр писал бы тот же wallets.json и мог затереть ключ,
// созданный в первом. Вместо второго окна — фокус на первое.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  // Песочница для каждого процесса отрисовки, а не только для нашего окна
  app.enableSandbox();

  app.whenReady().then(async () => {
    applyCsp();
    await seeds.init();
    wireIpc();
    createWindow();
    startUpdater();
  }).catch((e) => {
    dialog.showErrorBox('AnchorVaultCoin-UTXO', 'Не удалось запустить: ' + (e && e.message || e));
    app.quit();
  });

  app.on('window-all-closed', () => { app.quit(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}
