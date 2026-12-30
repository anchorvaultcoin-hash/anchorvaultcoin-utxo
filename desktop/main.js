// Главный процесс настольного пульта AnchorVaultCoin (Electron 45; Linux, Windows, macOS).
//
// Отличие от браузерной версии: генерация ключей есть ТОЛЬКО здесь. Ключ
// создаётся и хранится в главном процессе, страница его не видит — она
// получает адрес и готовую подпись. Каждая подпись и каждое уничтожение
// ключа подтверждаются нативным окном, которое страница подделать не может.
//
// Вся логика IPC — в lib/handlers.js (проверяется тестами без electron);
// здесь только окно, CSP и связка с ipcMain.

'use strict';
require('./lib/webcrypto.js');                                    // первой строкой: до любых библиотек подписи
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
const T = require('./lib/texts.js');
const { createTeller } = require('./lib/vault_notes.js');
const { CSP, pageCsp } = require('./lib/csp.js');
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
const TRAINING_CONTRACT = '0xbE5546e9BB99C4f9769d1Ae38F6E56FA56dE5BFB';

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

/* ── Язык окон ────────────────────────────────────────────────────────────
   Окно с деньгами обязано быть на языке человека: вопрос на чужом языке — это согласие вслепую. Язык
   сообщает страница, а в неё мог попасть чужой код и переключить его как раз перед своим вопросом.
   Поэтому язык, сменившийся по ходу работы, не вытесняет прежний: до перезапуска приложения окна
   показывают вопрос на обоих. Пока страница не назвала язык — язык системы. */
const uiLangs = [];                                  // первым — язык пульта сейчас
function setUiLang(l) {
  if (!T.LANGS.includes(l)) return false;
  const i = uiLangs.indexOf(l);
  if (i >= 0) uiLangs.splice(i, 1);
  uiLangs.unshift(l);
  return true;
}
function systemLang() {
  let l = '';
  try { l = String(app.getLocale() || ''); } catch (_) { /* язык неизвестен */ }
  return /^zh/i.test(l) ? 'zh' : /^en/i.test(l) || (l && !/^(ru|uk|be|kk)/i.test(l)) ? 'en' : 'ru';
}
const eachLang = (fn, sep) => [...new Set((uiLangs.length ? uiLangs : [systemLang()]).map(fn))].join(sep);
const trLine = (s) => (s ? eachLang((l) => T.trWindow(s, l), ' / ') : s);
const trText = (s) => (s ? eachLang((l) => T.trWindow(s, l), '\n\n') : s);
const errText = (e) => eachLang((l) => T.trError((e && e.message) || e, e && e.code, l), '\n\n');
// Ошибка для страницы — на языке пульта; наружу уходит только текст.
const forPage = (e) => new Error(T.trError((e && e.message) || e, e && e.code, uiLangs[0] || systemLang()));

/* Нативное окно подтверждения. Главная защита: интерфейс живёт в WebView и
   при его компрометации может запросить подпись молча. Это окно рисует
   главный процесс — подделать его из страницы нельзя. */
async function confirmNative(title, message, detail, okLabel) {
  // Пока открыто окно фраз, вопрос задаётся поверх него, а не под ним.
  const r = await dialog.showMessageBox(seedWin || win, {
    type: 'warning',
    buttons: [trLine(okLabel || 'Подтвердить'), trLine('Отмена')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: trLine(title), message: trText(message), detail: trText(detail),
  });
  return r.response === 0;
}
// Окно «Сохранить как»: заголовок, кнопка и названия видов файлов — тоже на языке человека.
function saveDialog(opts) {
  const o = { ...opts, title: trLine(opts.title), buttonLabel: trLine(opts.buttonLabel) };
  if (o.filters) o.filters = o.filters.map((f) => ({ ...f, name: trLine(f.name) }));
  return dialog.showSaveDialog(seedWin || win, o);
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
  // Страница несёт политику и сама, тегом (его ставит prepare.js из той же lib/csp.js); заголовок — та же политика для
  // всего остального. Electron ставит его и файлам с диска, поэтому окно фраз исключено: у него в странице своя
  // политика, строже этой, а под чужой его скрипты не запускались и окно оставалось пустым.
  let policy = CSP;
  try { policy = pageCsp(fs.readFileSync(PAGE, 'utf8')); } catch (e) { console.error('[csp]', e && e.message); }
  // С диска окнам отдаются только файлы самой программы: вторая преграда к политике страницы и единственная — для
  // чтения чужих файлов. На Windows адрес file://чужой-сервер/… заодно отправил бы туда пароль входа в систему.
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^file:/i.test(d.url) && !isOwnFile(d.url) }));
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = isSeedPage(details.url) ? { ...details.responseHeaders } : { ...details.responseHeaders, 'Content-Security-Policy': [policy] };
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
const plainPath = (p) => (process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));
function filePath(url) {
  try { return plainPath(fileURLToPath(String(url).split(/[?#]/)[0])); } catch (_) { return null; }
}
function isFile(url, file) { return filePath(url) === plainPath(file); }
// Файл самой программы: всё, что окна берут с диска, лежит внутри её папки.
function isOwnFile(url) { const p = filePath(url); return p !== null && p.startsWith(plainPath(__dirname + path.sep)); }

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
      devTools: !app.isPackaged,   // в выпуске инструментов разработчика нет: «вставьте этот код» — приём мошенников
    },
  });
  hardenNavigation(win.webContents);
  win.setMenuBarVisibility(false);
  win.on('closed', () => { win = null; });
  win.on('focus', () => win.flashFrame(false));    // macOS: значок в Dock прыгает, пока не сказать «хватит»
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
   (U-16: украденные ключи дают «законный» вывод — его видит только владелец).
   Уведомление можно пропустить: режим «Не беспокоить», система без уведомлений. Поэтому
   тревога, при которой деньги под угрозой, показывается ещё и окном — по одному за раз. */
/* Аварийный адрес Ethereum: за его сменой следит страница (сеть Ethereum читает она), но свёрнутое окно человек не видит.
   Страница называет только вид тревоги, слова — здесь; чаще раза в минуту уведомление не повторяется. */
const ETH_ALARM = {
  plan: ['Меняют аварийный адрес вашего сейфа Ethereum', 'Самое большее через 7 дней деньги сейфа можно будет вывести на новый адрес без ключей сейфа. Если это не вы, кошелёк взломан: сразу откройте приложение и выведите деньги.'],
  done: ['Аварийный адрес вашего сейфа Ethereum сменили', 'Деньги сейфа уже можно вывести на новый адрес без ключей сейфа. Если это не вы, кошелёк взломан: сразу откройте приложение и выведите деньги.'],
};
let ethAlarm = () => false;
function startVaultWatcher(vault) {
  const tell = createTeller();
  const alarms = [], notes = new Set();
  let showing = false;
  const front = () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } };
  function notify(title, body, urgent) {
    try {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title, body, ...(urgent ? { urgency: 'critical', timeoutType: 'never' } : {}) });
      notes.add(n);                                  // без ссылки сборщик мусора унёс бы уведомление вместе с нажатием
      n.on('click', front); n.on('close', () => notes.delete(n));
      // Система вправе отказать и после show() (macOS — программе без подписи Apple): о срочном тогда говорит само окно.
      n.on('failed', () => { notes.delete(n); if (urgent) front(); });
      n.show();
    } catch (_) { /* без уведомлений */ }
  }
  async function showAlarms() {
    if (showing) return;
    showing = true;
    try {
      while (alarms.length) {
        const a = alarms.shift();
        await dialog.showMessageBox({ type: 'warning', noLink: true, buttons: ['OK'], title: 'AnchorVaultCoin', message: a.title, detail: a.body });
      }
    } catch (_) { /* окно не открылось — уведомление уже показано */ }
    finally { showing = false; }
  }
  const tick = async () => {
    let r;
    try { r = await vault.watchAll(); } catch (e) { r = { events: [{ id: '*', kind: 'ALERT_UNPROTECTED', error: String((e && e.message) || e) }] }; }
    for (const m of tell(r && r.events)) {
      const title = eachLang(m.title, ' / '), body = eachLang(m.body, '\n\n');
      notify(title, body, m.urgent);
      if (m.urgent && m.first) alarms.push({ title, body });
    }
    showAlarms();
  };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 180_000).unref();
  let rang = 0;
  ethAlarm = (kind) => {
    const m = typeof kind === 'string' && Object.hasOwn(ETH_ALARM, kind) ? ETH_ALARM[kind] : null;
    if (!m || Date.now() - rang < 60_000) return false;
    rang = Date.now();
    notify(trLine(m[0]), trText(m[1]), true);
    try { if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true); } catch (_) { /* значок не мигает — уведомление уже показано */ }
    return true;
  };
}

/* ── Обновления по кнопке ────────────────────────────────────────────────
   Раз в 6 часов (первый раз — через 20 секунд) читается подписанный список
   выпуска (lib/updater.js). Вопрос, скачивание, сверка и установка — только
   здесь, нативными окнами; странице пульта этот путь закрыт. Нет ключа выпуска
   или вид установки не поддержан — проверка не запускается. */
function askUpdate(opts) {
  const o = Object.assign({ type: 'info', noLink: true, title: 'Обновление AnchorVaultCoin' }, opts);
  o.title = trLine(o.title); o.message = trText(o.message);
  o.detail = o.error !== undefined ? errText(o.error) : trText(o.detail);
  delete o.error;
  o.buttons = o.buttons.map(trLine);
  return (win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o)).then(r => r.response);
}

// .deb ставит системный apt; пароль администратора спрашивает окно системы
// (pkexec), приложение пароля не видит. Без таймаута: убить корневой apt
// посреди установки нельзя (и не нужно), а «не установлено», пока он ещё
// работает, было бы неправдой.
//
// Скачанный файл лежит в папке пользователя: между сверкой и вводом пароля его могла бы подменить любая
// его программа, и подмену поставил бы корень. Поэтому корень сначала копирует файл в свою закрытую
// папку, сверяет сумму КОПИИ с подписанным списком и ставит только её.
const DEB_SCRIPT = 'set -eu; umask 022; d=$(mktemp -d /var/tmp/avc-update.XXXXXXXX); chmod 755 "$d"; ' +
  'trap \'rm -f -- "$d/update.deb"; rmdir -- "$d"\' EXIT; cp -- "$1" "$d/update.deb"; ' +
  'printf "%s  %s\\n" "$2" "$d/update.deb" | sha256sum -c --quiet --strict - >&2; /usr/bin/apt-get install -y "$d/update.deb"';
function installDeb(file, hash) {
  if (!/^[0-9a-f]{64}$/.test(String(hash))) return Promise.resolve({ ok: false, msg: 'нет контрольной суммы файла' });
  return new Promise((resolve) => {
    execFile('pkexec', ['/bin/sh', '-c', DEB_SCRIPT, 'avc-update', file, hash], { maxBuffer: 16 * 1024 * 1024 }, (err, _out, errOut) => {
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
  return { enabled: UPD.ready, current: UPD.current || RUNNING, version: UPD.pending ? UPD.pending.version : null, outdated: isOutdated() };
}

/* Неактуальная версия. Если в подписанном списке выпуска названа наименьшая действующая версия, а эта —
   старше, новые сейфы в ней не открываются. Вывод, отмена, аварийный вывод и сторож работают в любой
   версии: устаревшая программа не вправе запирать деньги. Узнанное хранится на диске и только растёт —
   старый список (тоже подписанный) неактуальную версию снова действующей не сделает. */
const RUNNING = require('./package.json').version;
const VER = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const OLD = { min: null };
const cmpVersions = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const minFile = () => path.join(app.getPath('userData'), 'min-version.json');
function loadMin() {
  try { const v = JSON.parse(fs.readFileSync(minFile(), 'utf8')).min; if (VER.test(v)) OLD.min = v; } catch (_) { /* ещё не узнавали */ }
}
function rememberMin(v) {
  if (!v || !VER.test(v) || (OLD.min && cmpVersions(v, OLD.min) <= 0)) return;
  OLD.min = v;
  try { const f = minFile(), t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify({ min: v }), { mode: 0o600 }); fs.renameSync(t, f); } catch (_) { /* не записалось — узнаем при следующей проверке */ }
}
function isOutdated() { return !!OLD.min && cmpVersions(RUNNING, OLD.min) < 0; }
// Для сервисов: номер неактуальной версии или null.
const outdatedVersion = () => (isOutdated() ? RUNNING : null);
const OLD_NOTE = 'Открывать новые сейфы в ней нельзя. Вывод, отмена, аварийный вывод и сторож работают — деньги в сейфах доступны.';
const oldMessage = (v) => `Ваша версия ${RUNNING} неактуальна и больше не работает. Вышла новая версия ${v ? v + ' ' : ''}— обновите приложение.`;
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
  let floor = RUNNING;               // предлагать только СТРОГО новее того, что стоит
  UPD.ready = true; UPD.current = RUNNING;
  const updDir = path.join(app.getPath('userData'), 'updates');
  try { fs.rmSync(updDir, { recursive: true, force: true }); } catch (_) { /* нет или занят — и ладно */ }
  let busy = false;

  // Найти подписанную версию новее. Ошибки — наружу (ручная проверка их покажет).
  async function find() {
    const inst = kind === 'deb' ? await installedDebVersion() : null;
    if (inst && updater.cmpVer(inst, floor) > 0) floor = inst;
    UPD.current = floor;
    const r = await updater.checkRelease({ fetch: globalThis.fetch, pubkey, currentVersion: floor, kind });
    rememberMin(r.min);
    return r.update;
  }

  // Ссылку на уведомление держим: иначе сборщик мусора может унести его вместе
  // с обработчиком нажатия.
  let note = null;
  function notifySystem(u) {
    try {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: trLine('Доступно обновление AnchorVaultCoin'), body: trText(`Версия ${u.version} (у вас ${floor}). Нажмите, чтобы обновить.`) });
      // Нажатие на уведомление системы приходит не от страницы — без отсрочки.
      n.on('click', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } UPD.offer({ trusted: true }); });
      n.on('close', () => { if (note === n) note = null; });
      note = n;
      n.show();
    } catch (_) { /* без уведомлений */ }
  }

  // Плановая проверка: только сообщить, окон не открывать. Исключение — версия стала неактуальной:
  // об этом говорит окно, один раз за запуск.
  let toldOld = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      let u = null, was = isOutdated();
      try { u = await find(); } catch (_) { u = undefined; }      // неверная подпись, нет сети — молча
      if (u !== undefined) {
        UPD.pending = u;
        if (!u) { if (UPD.announced) { UPD.announced = null; updAnnounce(); } }
        else if (UPD.announced !== u.version) { UPD.announced = u.version; updAnnounce(); if (!isOutdated() || toldOld) notifySystem(u); }
        if (isOutdated() !== was) updAnnounce();
      }
    } finally { busy = false; }
    if (!isOutdated() || toldOld || seedOpen()) return;
    toldOld = true;
    if (UPD.pending) { await UPD.offer({ trusted: true }); return; }
    // Новой версии для этого вида установки не видно (или нет сети) — путь один: страница загрузки.
    busy = true;
    try {
      const r = await askUpdate({ type: 'warning', buttons: ['Открыть страницу загрузки', 'Позже'], defaultId: 0, cancelId: 1, message: oldMessage(null), detail: OLD_NOTE });
      if (r === 0) openExternal(DOWNLOADS_PAGE);
    } catch (_) { /* окно — не повод ронять приложение */ }
    finally { busy = false; }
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
        // Нет связи или списка — это не беда: значок спокойный. Предупреждение — только если список не прошёл проверку.
        await askUpdate({ type: e && (e.code === 'NET' || e.code === 'HTTP') ? 'info' : 'warning', buttons: ['OK'], message: 'Проверить обновления не удалось.', error: e });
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
      const old = isOutdated(), msg = old ? oldMessage(u.version) : `Доступна версия ${u.version} (у вас ${floor}).`;
      const note = (s) => (old ? `${OLD_NOTE}\n${s}` : s);
      if (kind === 'win-zip') {
        // Переносную версию и нестандартную папку на ходу не меняем — только страница загрузки.
        const r = await askUpdate({ buttons: ['Открыть страницу загрузки', 'Позже'], defaultId: 0, cancelId: 1, message: msg,
          detail: note('Эта копия обновляется вручную: скачайте новую версию и поставьте её вместо старой. Ключи хранятся отдельно от папки приложения и не потеряются.') });
        if (r === 0) openExternal(DOWNLOADS_PAGE); else decline(u.version);
        return;
      }
      // До скачивания: можно ли вообще заменить приложение на месте.
      const why = kind.startsWith('mac-') ? installers.macPreflight(process.execPath)
        : kind === 'appimage' ? installers.appImagePreflight(process.env.APPIMAGE) : null;
      if (why) {
        const r = await askUpdate({ buttons: ['Открыть страницу загрузки', 'Позже'], defaultId: 1, cancelId: 1, message: msg,
          detail: note((kind === 'appimage' ? AI_WHY[why] : MAC_WHY[why]) || MAC_WHY.NO_WRITE) });
        if (r === 0) openExternal(DOWNLOADS_PAGE); else decline(u.version);
        return;
      }
      // По умолчанию — «Позже»: нечаянный Enter не запускает установку.
      const go = await askUpdate({ buttons: ['Обновить', 'Позже'], defaultId: 1, cancelId: 1, message: msg,
        detail: note(`${SIGNED_NOTE} ${HOW[kind] || ''}`.trim()) });
      if (go !== 0) { decline(u.version); return; }
      let file;
      // Полоска на значке — украшение: на Linux новый движок её убрал, и обновление на ней обрывалось бы.
      const bar = (p) => { if (win && !win.isDestroyed() && win.setProgressBar) win.setProgressBar(p); };
      try {
        file = await updater.downloadVerified({ fetch: globalThis.fetch, update: u, dir: updDir,
          onProgress: bar });
      } catch (e) {
        await askUpdate({ type: 'error', buttons: ['OK'], message: 'Обновление не скачано.', error: e });
        return;
      } finally { bar(-1); }
      const drop = () => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch (_) { /* занят — уберётся при следующем запуске */ } };
      if (updater.hashFile(file) !== u.hash) {
        drop();
        await askUpdate({ type: 'error', buttons: ['OK'], message: 'Файл обновления изменился на диске — установка отменена.' });
        return;
      }
      let relaunchOpts;
      if (kind === 'deb') {
        const r = await installDeb(file, u.hash);
        drop();
        if (!r.ok) {
          await askUpdate({ type: 'warning', buttons: ['OK'], message: 'Обновление не установлено.',
            ...(r.code === 126 ? { detail: 'Ввод пароля отменён. Обновить можно позже — плашка останется в пульте.' } : { error: r.msg || ('код ' + r.code) }) });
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
            error: e });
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
  loadMin();
  const store = createWalletStore({ dir: app.getPath('userData'), backend: safeStorage, keep: true });
  // Кошелёк BTC/LTC: сид (64 байта) — отдельным файлом, тем же шифрованием.
  const utxoStore = createWalletStore({
    dir: app.getPath('userData'), backend: safeStorage, keep: true, fileName: 'utxo_wallet.json',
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
  let vaultRef = null;                                // сервис сейфов создаётся ниже: ему самому нужен кошелёк
  const utxo = createUtxoService({ store: utxoStore, chainFor, confirm: confirmNative, vaultAddresses: () => (vaultRef ? vaultRef.ownAddresses() : new Set()),
    coinsFile: path.join(app.getPath('userData'), 'utxo_coins.json') });

  // Сейфы BTC/LTC: секреты сейфа (основная фраза сейфа, ключ якоря, открытый revault) —
  // отдельным файлом того же хранилища; паспорта — в каталоге приложения.
  const vaultKeys = createWalletStore({
    dir: app.getPath('userData'), backend: safeStorage, keep: true, fileName: 'vault_keys.json',
    addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/,
    addressHint: 'адрес сейфа', keyHint: 'ключи сейфа',
  });
  const rpcCache = new Map();
  const rpcsFor = (netKey) => { if (!rpcCache.has(netKey)) rpcCache.set(netKey, explorerRpcs(netKey, { fetch: globalThis.fetch })); return rpcCache.get(netKey); };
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
    rpcsFor, confirm: confirmNative, showPhrases: (x) => handlersRef.showVaultPhrases(x),
    askRevault: (x) => handlersRef.askVaultRevault(x),
    askOwner: (x) => handlersRef.askVaultOwner(x),
    askPassword: (x) => handlersRef.askVaultPassword(x),
    linkPhone: (x) => handlersRef.showPhoneCode(x),
    outdated: outdatedVersion,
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
  vaultRef = vault;
  startVaultWatcher(vault);
  const handlers = createHandlers({
    store, seeds, utxo, vault, outdated: outdatedVersion,
    confirm: confirmNative,
    saveDialog,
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
  // Ошибка уходит странице уже на языке пульта и без служебных полей.
  const handle = (ch, fn) => ipcMain.handle(ch, async (event, args) => { try { return await fn(event, args); } catch (e) { throw forPage(e); } });
  // Отвечаем только окну пульта и только его главному кадру с нашим
  // файлом: ни другое окно, ни встроенный кадр ключом не распоряжаются.
  const fromPult = (event) => {
    const f = event.senderFrame;
    if (!win || event.sender !== win.webContents || !f || f.parent || !isPage(f.url)) throw new Error('Запрос не из окна пульта');
  };
  for (const ch of CHANNELS) handle(ch, async (event, args) => {
    fromPult(event);
    const r = await handlers[ch](args);
    // Причины сбоев в карточках сейфов — поля ответа, а не исключения: их тоже переводим.
    return ch === 'vault-list' ? { ...r, vaults: r.vaults.map((v) => T.trVault(v, uiLangs[0] || systemLang())) } : r;
  });
  // Язык окон: одно из трёх слов, больше ничего (см. setUiLang).
  handle('ui-lang', (event, l) => { fromPult(event); return { ok: setUiLang(l) }; });
  // Тревога аварийного адреса: одно из двух слов, больше ничего (см. ethAlarm).
  handle('ui-alarm', (event, kind) => { fromPult(event); return { ok: ethAlarm(kind) }; });
  // Обновления: пульт может только спросить состояние, попросить проверку или
  // открыть нативный вопрос. Аргументы не принимаются вовсе.
  const UPD_CHANNELS = {
    'upd-state': () => updState(),
    'upd-check': () => (UPD.check ? UPD.check() : { disabled: true }),
    'upd-offer': async () => { if (UPD.offer) await UPD.offer(); return updState(); },
  };
  for (const [ch, fn] of Object.entries(UPD_CHANNELS)) handle(ch, (event) => { fromPult(event); return fn(); });
  for (const ch of SEED_CHANNELS) {
    handle(ch, (event, args) => {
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
    dialog.showErrorBox('AnchorVaultCoin-UTXO', trLine('Не удалось запустить:') + ' ' + errText(e));
    app.quit();
  });

  app.on('window-all-closed', () => { app.quit(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}
