// НАСТОЛЬНЫЙ ПУЛЬТ: сценарий «Обновить» целиком, в главном процессе (desktop/main.js).
//
// main.js запускается с подделками electron, child_process (pkexec, dpkg-query),
// сети и таймеров; ключ выпуска — тестовый. Проверяется то, что увидит и получит
// человек: какие окна показаны, что передано в pkexec (проверенный файл), когда
// приложение молчит (чужая подпись, откат, открыто окно фраз), перезапуск.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const { tr, total } = require('./desktop_update_i18n.js');   // AV_TEST_LANG=en — подписи по-английски
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${tr(l)}`); if (d) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
const DESK = path.join(ROOT, 'desktop');
const MAIN = path.join(DESK, 'main.js');
const PAGE_URL = pathToFileURL(path.join(DESK, 'www', 'pulse_test_utxo.html')).href;
const U = require(path.join(DESK, 'lib', 'updater.js'));
const RUNNING = require(path.join(DESK, 'package.json')).version;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bump = (v, n) => { const p = v.split('.').map(Number); p[2] += n; return p.join('.'); };

const key = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { k: privateKey, hex: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex') }; };
const K = key(), OTHER = key();
const debName = (v) => `anchorvaultcoin-utxo_${v}_amd64.deb`;
function release(v, k, debBytes) {
  const deb = Buffer.from('deb ' + v + ' '.repeat(3000));
  const sums = Buffer.from(`${sha(deb)}  ${debName(v)}\n`);
  return { SHA256SUMS: sums, 'SHA256SUMS.sig': crypto.sign(null, sums, k.k).toString('hex') + '\n', [debName(v)]: debBytes || deb, _hash: sha(deb) };
}

// ── состояние подделок ──
const S = { files: {}, installed: null, pkexecCode: 0, answers: [], dialogs: [], pkexec: [], relaunch: 0, exit: null, fetches: 0, sent: [], notes: [] };

function fakeElectron(tmp) {
  const rec = { handles: {}, windows: [] };
  class WebContents { constructor() { this.ev = {}; } setWindowOpenHandler(fn) { this.openHandler = fn; } on(e, fn) { this.ev[e] = fn; } send(ch, d) { S.sent.push([ch, d]); } }
  class BrowserWindow {
    constructor(opts) { this.opts = opts; this.webContents = new WebContents(); this.ev = {}; rec.windows.push(this); }
    static getAllWindows() { return rec.windows; }
    setMenuBarVisibility() {} setContentProtection() {} loadFile(p) { this.loaded = p; }
    on(e, fn) { this.ev[e] = fn; } once(e, fn) { this.ev[e] = fn; } show() {}
    setProgressBar(p) { this.progress = p; }
    isMinimized() { return false; } restore() {} focus() { S.focused = (S.focused || 0) + 1; }
    isDestroyed() { return !!this.destroyed; }
    close() { if (this.destroyed) return; this.destroyed = true; if (this.ev.closed) this.ev.closed(); }
  }
  const electron = {
    app: {
      isPackaged: true,
      paths: { appData: path.join(tmp, 'appData'), home: path.join(tmp, 'home') },
      setPath(n, v) { this.paths[n] = v; },
      getPath(n) { return this.paths[n] || path.join(tmp, n); },
      requestSingleInstanceLock: () => true, enableSandbox: () => {}, whenReady: () => Promise.resolve(),
      on: () => {}, quit: () => {},
      relaunch: () => { S.relaunch++; }, exit: (c) => { S.exit = c; },
    },
    BrowserWindow,
    ipcMain: { handle: (ch, fn) => { rec.handles[ch] = fn; } },
    session: { defaultSession: { webRequest: { onHeadersReceived: () => {}, onBeforeSendHeaders: () => {} }, setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} } },
    dialog: {
      showMessageBox: async (a, b) => { const o = b || a; S.dialogs.push({ type: o.type, message: o.message, detail: o.detail, buttons: o.buttons, defaultId: o.defaultId, parent: b ? a : null }); return { response: S.answers.length ? S.answers.shift() : 1 }; },
      showSaveDialog: async () => ({ canceled: true }),
      showErrorBox: (t, m) => { rec.fatal = m; },
    },
    shell: { openExternal: () => {}, showItemInFolder: (p) => { rec.shownFolder = p; } },
    Notification: class { static isSupported() { return true; } constructor(o) { this.o = o; this.h = {}; } on(e, f) { this.h[e] = f; } show() { S.notes.push(this); } },
    safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
  };
  return { electron, rec };
}

const realCP = require('child_process');
const fakeCP = Object.assign({}, realCP, {
  execFile(cmd, args, opts, cb) {
    if (typeof opts === 'function') cb = opts;
    if (cmd === 'dpkg-query') { setImmediate(() => cb(S.installed ? null : new Error('нет пакета'), S.installed || '', '')); return; }
    if (cmd === 'pkexec') {
      const f = args[args.length - 1];
      S.pkexec.push({ args, sha: fs.existsSync(f) ? sha(fs.readFileSync(f)) : null });
      setImmediate(() => cb(S.pkexecCode ? Object.assign(new Error('pkexec'), { code: S.pkexecCode }) : null, '', S.pkexecCode ? 'E: тестовый отказ apt' : ''));
      return;
    }
    return realCP.execFile(cmd, args, opts, cb);
  },
});

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-updflow-'));
  const restore = [];
  try {
    const { electron, rec } = fakeElectron(tmp);
    // Ключ выпуска — тестовый: подменяется только чтение release_pubkey.txt.
    const realRead = fs.readFileSync;
    fs.readFileSync = function (p, ...a) { return String(p).endsWith(path.join('lib', 'vendor', 'release_pubkey.txt')) ? `# тест\n${K.hex}\n` : realRead.call(this, p, ...a); };
    restore.push(() => { fs.readFileSync = realRead; });
    // Сеть: только «ветка desktop-downloads» из S.files.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      S.fetches++;
      if (!opts || opts.redirect !== 'error') throw new Error('запрос без redirect:error');
      const name = decodeURIComponent(String(url).slice(U.BASE.length));
      if (!String(url).startsWith(U.BASE) || !(name in S.files) || name.startsWith('_')) return { ok: false, status: 404, headers: { get: () => null } };
      const b = Buffer.from(S.files[name]);
      return { ok: true, status: 200, headers: { get: (h) => (h === 'content-length' ? String(b.length) : null) }, arrayBuffer: async () => b,
        body: (async function* () { for (let i = 0; i < b.length; i += 1024) yield b.subarray(i, i + 1024); })() };
    };
    restore.push(() => { globalThis.fetch = realFetch; });
    // Таймеры обновления (20 с и 6 ч) перехватываются — проверку зовём сами.
    let tick = null, interval = null;
    const rST = global.setTimeout, rSI = global.setInterval;
    global.setTimeout = function (fn, ms, ...a) { if (ms === 20_000) { tick = fn; return { unref() {}, ref() {} }; } return rST.call(this, fn, ms, ...a); };
    global.setInterval = function (fn, ms, ...a) { if (ms === 6 * 3600_000) { interval = fn; return { unref() {}, ref() {} }; } return rSI.call(this, fn, ms, ...a); };
    restore.push(() => { global.setTimeout = rST; global.setInterval = rSI; });
    // Установка из .deb: приложение лежит в /opt.
    const realExec = process.execPath;
    Object.defineProperty(process, 'execPath', { value: '/opt/AnchorVaultCoin-UTXO/anchorvaultcoin-utxo', configurable: true, writable: true });
    restore.push(() => { Object.defineProperty(process, 'execPath', { value: realExec, configurable: true, writable: true }); });

    const orig = Module._load;
    Module._load = function (req, ...rest) { return req === 'electron' ? electron : req === 'child_process' ? fakeCP : orig.call(this, req, ...rest); };
    try { delete require.cache[require.resolve(MAIN)]; require(MAIN); } finally { Module._load = orig; }
    for (let i = 0; i < 200 && !tick; i++) await new Promise(r => rST(r, 25));
    restore.pop()();                       // execPath — обратно
    say(!rec.fatal && typeof tick === 'function' && typeof interval === 'function', 'main.js запустился, проверка обновлений запланирована (20 с, затем раз в 6 ч)', rec.fatal || '');
    say(tick === interval, 'по расписанию — та же проверка');
    const win = rec.windows[0];
    const updDir = path.join(electron.app.getPath('userData'), 'updates');
    const goodEv = { sender: win.webContents, senderFrame: { parent: null, url: PAGE_URL } };
    // run: плановая проверка (плашка) и нажатие на плашку (вопрос «Обновить?»).
    const run = async (answers) => { S.dialogs = []; S.pkexec = []; S.answers = answers || []; await tick(); await rec.handles['upd-offer'](goodEv); };
    const tickOnly = async () => { S.dialogs = []; S.pkexec = []; S.sent = []; S.notes = []; await tick(); };
    const lastState = () => { const m = S.sent.filter(([ch]) => ch === 'upd-available').pop(); return m && m[1]; };
    const v = (n) => bump(RUNNING, n);

    console.log(tr('══ 1. чужая подпись и подмена ══\n'));
    S.files = release(v(1), OTHER);
    await run([0]);
    say(S.dialogs.length === 0 && S.pkexec.length === 0, 'список подписан чужим ключом → ни окна, ни установки');
    S.files = release(v(1), K, Buffer.from('злой deb'));
    await run([0, 0]);
    say(S.dialogs.length === 2 && /Доступна версия/.test(S.dialogs[0].message) && /не скачано/.test(S.dialogs[1].message), 'файл подменён на сервере → «не скачано»', S.dialogs.map(d => d.message).join(' | '));
    say(S.dialogs[0].parent === win, 'вопрос — нативное окно поверх пульта');
    say(S.pkexec.length === 0 && !fs.readdirSync(updDir).some(n => n.startsWith('u-')), 'pkexec не вызван, подменённый файл не остался на диске');

    console.log(tr('\n══ 2. установка ══\n'));
    S.files = release(v(1), K); S.pkexecCode = 126;
    await run([0, 0]);
    say(S.pkexec.length === 1 && S.dialogs.length === 2 && /отменён/.test(S.dialogs[1].detail), 'пароль отменён → «не установлено, ввод пароля отменён»', S.dialogs.map(d => d.detail).join(' | ').slice(0, 160));
    await tickOnly();
    const st1 = await rec.handles['upd-state'](goodEv);
    say(S.dialogs.length === 0 && st1.version === v(1), 'после отмены пароля плашка остаётся, а плановая проверка сама окон не открывает', JSON.stringify(st1));
    S.files = release(v(3), K); S.pkexecCode = 0;
    await run([0, 1]);
    const call = S.pkexec[0] || { args: [] };
    say(S.dialogs[0] && S.dialogs[0].message === `Доступна версия ${v(3)} (у вас ${RUNNING}).`, 'в вопросе — версия из подписанного списка и установленная', S.dialogs[0] && S.dialogs[0].message);
    say(call.args[0] === '/usr/bin/apt-get' && call.args[1] === 'install' && call.args[2] === '-y' && call.args.length === 4, 'pkexec /usr/bin/apt-get install -y <файл>', call.args.join(' '));
    say(path.basename(call.args[3] || '') === debName(v(3)) && call.sha === S.files._hash, 'в apt уходит файл с sha256 из подписанного списка');
    say(String(call.args[3]).startsWith(updDir + path.sep), 'файл — в закрытой папке приложения');
    say(S.dialogs[1] && S.dialogs[1].message === `Версия ${v(3)} установлена.` && S.relaunch === 0, 'после установки — вопрос о перезапуске; «Позже» не перезапускает');
    say(!fs.readdirSync(updDir).some(n => n.startsWith('u-')), 'после установки скачанный файл удалён');

    console.log(tr('\n══ 3. откат не предлагается ══\n'));
    S.files = release(v(2), K);
    await run([0]);
    say(S.dialogs.length === 0 && S.pkexec.length === 0, `поставлена ${v(3)} без перезапуска → подписанный ${v(2)} (новее запущенной ${RUNNING}) не предлагается`);
    S.installed = v(6); S.files = release(v(5), K);
    await run([0]);
    say(S.dialogs.length === 0, `в системе уже ${v(6)} (поставили мимо кнопки) → ${v(5)} не предлагается`);

    console.log(tr('\n══ 3а. файл изменился на диске после проверки ══\n'));
    // Подмена между скачиванием (sha256 сошёлся) и установкой: сразу после
    // переименования .part → итоговое имя файл переписывается.
    const realRename = fs.renameSync;
    fs.renameSync = function (a, b) { realRename.call(this, a, b); if (String(b).endsWith('.deb')) fs.writeFileSync(b, 'подмена на диске'); };
    S.files = release(v(7), K);
    try { await run([0, 0]); } finally { fs.renameSync = realRename; }
    say(S.pkexec.length === 0 && S.dialogs.length === 2 && /изменился на диске/.test(S.dialogs[1].message), 'файл подменён после проверки → повторная сверка, установка отменена', S.dialogs.map(d => d.message).join(' | '));
    say(!fs.readdirSync(updDir).some(n => n.startsWith('u-')), 'подменённый файл удалён');

    console.log(tr('\n══ 4. окно фраз, «Позже», перезапуск ══\n'));
    S.files = release(v(8), K);
    const good = { sender: win.webContents, senderFrame: { parent: null, url: PAGE_URL } };
    const pending = rec.handles['seed-checkUtxo'](good, { lang: 'ru' }); pending.catch(() => {});
    await new Promise(r => rST(r, 20));
    const sw = rec.windows[rec.windows.length - 1];
    await run([0]);
    say(sw !== win && S.dialogs.length === 0, 'открыто окно фраз → обновление не отвлекает');
    sw.close();
    await run([1]);
    say(S.dialogs.length === 1 && S.pkexec.length === 0, 'окно фраз закрыто → спрашивает; «Позже» → ничего не ставит');
    await tickOnly();
    say(S.dialogs.length === 0 && S.notes.length === 0, '«Позже» → окно закрыто, повторная проверка той же версии не открывает окон и не шлёт уведомлений');
    S.files = release(v(9), K);
    await run([0, 0]);
    say(S.pkexec.length === 1 && S.relaunch === 1 && S.exit === 0, '«Обновить» → установка → «Перезапустить» → app.relaunch() и выход');
    console.log(tr('\n══ 5. плашка, уведомление системы, кнопка «Проверить» ══\n'));
    S.files = release(v(10), K);
    await tickOnly();
    const ls = lastState();
    say(S.dialogs.length === 0 && ls && ls.version === v(10) && ls.enabled === true, 'новая версия → в пульт уходит только номер для плашки, окно само не открывается', JSON.stringify(ls));
    say(S.notes.length === 1 && /Доступно обновление/.test(S.notes[0].o.title) && S.notes[0].o.body.includes(v(10)), 'и одно уведомление системы с номером версии');
    await tickOnly();
    say(S.notes.length === 0 && S.sent.length === 0, 'та же версия при следующей проверке — повторных уведомлений нет');
    S.dialogs = []; S.answers = [1];
    const nz = (await (async () => { S.notes = []; S.files = release(v(11), K); await tick(); return S.notes[0]; })());
    nz && nz.h.click && await nz.h.click();
    await new Promise(r => rST(r, 30));
    say(nz && S.dialogs.length === 1 && S.dialogs[0].message.includes(v(11)), 'нажатие на уведомление → вопрос «Обновить?»', S.dialogs.map(d => d.message).join(' | '));
    S.dialogs = []; S.answers = [1];
    let rc = await rec.handles['upd-check'](goodEv);
    say(S.dialogs.length === 1 && S.dialogs[0].message.includes(v(11)) && rc.version === v(11), 'кнопка «Проверить» при новой версии → сразу вопрос «Обновить?»');
    S.dialogs = [];
    rc = await rec.handles['upd-check'](goodEv);
    say(rc.tooOften === true && S.dialogs.length === 0, 'повторное нажатие в течение 10 с → «только что проверяли», без лишних запросов');
    S.files = release(v(11), K);
    S.installed = v(11);
    const realNow = Date.now; Date.now = () => realNow() + 60_000;
    try { S.dialogs = []; rc = await rec.handles['upd-check'](goodEv); } finally { Date.now = realNow; }
    say(rc.latest === true && S.dialogs.length === 1 && S.dialogs[0].message === `У вас последняя версия: ${v(11)}.`, 'нет новее → «У вас последняя версия»', S.dialogs.map(d => d.message).join(' | '));
    say((lastState() || {}).version === null, 'и плашка убирается');
    S.files = { SHA256SUMS: 'мусор', 'SHA256SUMS.sig': 'zz' };
    Date.now = () => realNow() + 120_000;
    try { S.dialogs = []; rc = await rec.handles['upd-check'](goodEv); } finally { Date.now = realNow; }
    say(rc.error === true && S.dialogs.length === 1 && /не удалось/.test(S.dialogs[0].message), 'испорченный список при ручной проверке → «Проверить не удалось» с причиной');

    console.log(tr('\n══ 6. защита от навязывания ══\n'));
    S.files = release(v(12), K); S.installed = null;
    await tickOnly();
    const note12 = S.notes[0];
    S.dialogs = []; S.answers = [1];
    await rec.handles['upd-offer'](goodEv);
    say(S.dialogs.length === 1 && S.dialogs[0].defaultId === 1, 'в вопросе «Обновить?» по умолчанию — «Позже» (нечаянный Enter не ставит)');
    S.dialogs = [];
    for (let i = 0; i < 20; i++) await rec.handles['upd-offer'](goodEv);
    say(S.dialogs.length === 0, 'после «Позже» страница не может снова и снова открывать вопрос (20 вызовов → 0 окон)');
    const pend = await rec.handles['upd-state'](goodEv);
    say(pend.version === v(12), 'плашка при этом остаётся — человек может обновиться, когда захочет');
    S.dialogs = []; S.answers = [1];
    if (note12 && note12.h.click) { note12.h.click(); await new Promise(r => rST(r, 30)); }
    say(note12 && S.dialogs.length === 1, 'нажатие на уведомление системы (не от страницы) открывает вопрос и после «Позже»');
    const sw2p = rec.handles['seed-checkUtxo'](goodEv, { lang: 'ru' }); sw2p.catch(() => {});
    await new Promise(r => rST(r, 20));
    const sw2 = rec.windows[rec.windows.length - 1];
    const realNow2 = Date.now; Date.now = () => realNow2() + 3_600_000;
    let rcs; try { S.dialogs = []; rcs = await rec.handles['upd-check'](goodEv); } finally { Date.now = realNow2; }
    say(rcs && rcs.busy === true && S.dialogs.length === 0, 'пока открыто окно фраз, ручная проверка окон не открывает');
    sw2.close();

    const f0 = S.fetches; S.files = {};
    await run([0]);
    say(S.dialogs.length === 0 && S.fetches > f0, 'список недоступен (404) → молча, без окон');
  } catch (e) {
    say(false, 'тест упал: ' + (e && e.stack || e));
  } finally {
    while (restore.length) restore.pop()();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  FINISHED = true;
  console.log(total(ok, fail) || `\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
