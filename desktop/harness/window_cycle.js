'use strict';
// СТЕНД (в установщик не входит): настоящая настольная программа в настоящем окне проходит весь путь сейфа.
//
//   npx electron desktop/harness/window_cycle.js                 (на Linux без экрана — через xvfb-run)
//   AV_COIN=btc|ltc — одна монета, eth — сейф Ethereum (см. eth_cycle.js); AV_LANG=ru|en|zh — язык; AV_STAND_DIR — где хранить данные и снимки;
//   AV_PHASE=2 — второй запуск на тех же данных.
//
// Запускается сам desktop/main.js со своим мостом, политикой страницы, окном фраз и подписантом-процессом.
// Подменено только то, чего у стенда нет: сеть (цепь в памяти), хранилище ключей системы, системные
// вопросы и уведомления. Окна программы «нажимает» фальшивый человек.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const electron = require('electron');

const DESK = path.join(__dirname, '..'), OUT = process.env.AV_STAND_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'av-window-'));
const PHASE = process.env.AV_PHASE || '1', LANG = process.env.AV_LANG || 'ru', KEEP = path.join(OUT, 'stand.json');
// AV_FROM — папка прежнего прогона: из неё «новый компьютер» (фаза 3) берёт только сеть и то, что человек записал сам.
const kept = (() => { try { return JSON.parse(fs.readFileSync(process.env.AV_FROM ? path.join(process.env.AV_FROM, 'stand.json') : KEEP, 'utf8')); } catch (_) { return {}; } })();
const COINS = (process.env.AV_COIN || 'btc,ltc').split(',');
const STICK = path.join(OUT, 'stick');        // сюда человек сохраняет строку восстановления; вор до неё не дотягивается
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (s) => fs.writeSync(1, s + '\n');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; line(`${g ? 'OK  ' : 'FAIL'} ${l}${!g && d ? ` — ${String(d).slice(0, 600)}` : ''}`); };

// ── подмены ────────────────────────────────────────────────────────────────
const human = { asked: [], told: [], screens: [], refused: [], refuse: null, words: null, wallet: kept.wallet || null, vault: null, revault: null, sign: null, bad: [],
  pass: kept.pass || 'тихая гавань 31', passNew: null, forgot: false, wrong: [], about: [] };
const KEY = crypto.createHash('sha256').update('стенд').digest();
const over = {
  safeStorage: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv), b = Buffer.concat([c.update(s, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]); },
    decryptString: (b) => { const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); },
  },
  dialog: {
    showMessageBox: async (...a) => { const o = a[a.length - 1]; human.asked.push(`${o.title} | ${o.message} | ${o.detail || ''} | ${(o.buttons || []).join('/')}`); await wait(20); return { response: human.refuse && human.refuse.test(`${o.title} ${o.message}`) ? o.cancelId ?? 0 : 0 }; },
    showSaveDialog: async (...a) => { const o = a[a.length - 1]; fs.mkdirSync(STICK, { recursive: true }); return { canceled: false, filePath: path.join(STICK, path.basename(o.defaultPath || 'файл')) }; },
    showErrorBox: (t, m) => { human.bad.push(`${t}: ${m}`); },
  },
  shell: { openExternal: async (u) => { human.told.push(`ссылка ${u}`); } },
  Notification: class { constructor(o) { this.o = o; } static isSupported() { return true; } on() {} show() { human.told.push(`${this.o.title} | ${this.o.body}`); } },
};
const seenAs = new Proxy(electron, { get: (t, k) => (k in over ? over[k] : t[k]) });
const load = Module._load;
Module._load = function (id, ...rest) { return id === 'electron' ? seenAs : load.call(this, id, ...rest); };
const { app, BrowserWindow } = electron;
app.setPath('appData', OUT);
if (process.env.AV_NO_LOCK) app.requestSingleInstanceLock = () => true;   // песочница, где сокеты Unix запрещены

const VF = require(path.join(DESK, 'lib', 'vault_files.js')), E = require(path.join(DESK, 'lib', 'vendor', 'vault_engine.js')), { NETWORKS } = require(path.join(DESK, 'lib', 'vendor', 'networks.js'));
const NET = require(path.join(DESK, '..', 'mobile', 'harness', 'fake_net.js'))({ engine: E, networks: NETWORKS, load: () => kept.net, keep: (o) => { kept.net = o; } });
const { net, accept, mine, fund, paid, seen } = NET;
globalThis.fetch = NET.fetch();
const errors = [];
process.on('unhandledRejection', (e) => errors.push(`promise: ${(e && e.message) || e}`));
// Сторож и файлы сейфов — те самые, что создала программа: берём их при создании.
const vs = require(path.join(DESK, 'lib', 'vault_service.js')), make = vs.createVaultService;
let vault = null, elder = null, home = null, pocket = null;
// elder — та же программа, но прежней версии: без пароля сейфов; pocket — «телефон»: тот же сервис сейфов со своей памятью.
const jsQR = require(path.join(DESK, '..', 'docs', 'jsqr.min.js')), { createWalletStore } = require(path.join(DESK, 'lib', 'wallet_store.js'));
const pocketOf = (o) => {
  const dir = path.join(OUT, 'pocket'); fs.mkdirSync(dir, { recursive: true });
  const plain = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('p:' + s), decryptString: (b) => b.toString().slice(2) };
  return make({ ...o, dir: path.join(dir, 'vaults'), keyStore: createWalletStore({ dir, backend: plain, platform: 'test', fileName: 'keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ }),
    sealFiles: false, askPassword: null, linkPhone: null, confirm: async (a, b, d) => { human.asked.push(`телефон: ${a} | ${b} | ${d}`); return true; } });
};
// Камера телефона: настоящий снимок окна программы, без доступа к его внутренностям.
async function camera(w) {
  let img = null; try { img = await w.webContents.capturePage(); } catch (_) { return null; }      // окно ещё не нарисовано — телефон смотрит дальше
  const { width, height } = img.getSize(), b = img.toBitmap(), d = new Uint8ClampedArray(b.length);
  for (let i = 0; i < b.length; i += 4) { d[i] = b[i + 2]; d[i + 1] = b[i + 1]; d[i + 2] = b[i]; d[i + 3] = 255; }
  const r = (jsQR.default || jsQR)(d, width, height); return r ? r.data : null;
}
let pocketNew = null;
vs.createVaultService = (o) => { pocketNew = () => pocketOf(o); pocket = pocketNew(); home = o.dir; elder = make({ ...o, askPassword: null }); return (vault = make(o)); };

// ── человек у окна фраз ────────────────────────────────────────────────────
const HAND = (known) => `(async () => {
  const known = ${JSON.stringify(known)}, q = (s) => [...document.querySelectorAll(s)], T = (window.SeedLogic || {}), h = (q('h1')[0] || {}).textContent || '';
  const shown = q('.cell .w').map((x) => x.textContent), inputs = q('.cell input'), fields = q('.field input'), gold = q('button.gold')[0], all = document.getElementById('app').innerText;
  if (q('canvas.qr').length) {
    if (known.digits) { const i = fields[0]; if (!i.value) { i.value = known.digits; i.dispatchEvent(new Event('input')); } if (!gold.disabled) gold.click(); return { h, all, about: (q('.field .v')[0] || {}).textContent || '', pressed: true }; }
    if (known.sent) { gold.click(); return { h, all, pressed: true }; }
    return { h, all, qr: true };
  }
  if (shown.length) { gold.click(); return { shown, h, all }; }
  if (fields.length) {
    const st = q('.status')[0], row = q('.row button'), about = (q('.field .v')[0] || {}).textContent || '';
    if (/red/.test(st.className)) { if (st.dataset.told) return { h }; st.dataset.told = '1'; setTimeout(() => row[row.length - 1].click(), 150); return { h, all, wrong: st.textContent }; }   // сначала ответ стенду, потом «Отмена»: закрытое окно ответить не успевает
    if (fields.length === 1 && known.forgot) { row[2].click(); return { h, all, about }; }
    if (st.textContent || fields.some((x) => x.disabled)) return { h };
    fields.forEach((x) => { x.value = fields.length === 1 ? known.pass : known.passNew || known.pass; x.dispatchEvent(new Event('input')); });
    if (gold.disabled) return { h, all, wrong: 'кнопка выключена' };
    gold.click(); return { h, all, about, pressed: true };
  }
  if (inputs.length) {
    const nums = q('.cell .n').map((x) => Number(x.textContent.replace(/\\D/g, ''))), words = inputs.length <= 4 ? known.last : /запасн|backup phrase|备用助记词/i.test(h) ? known.revault : known.forgot || /^(Восстановить сейф|Restore a vault|恢复保险库)/.test(h) ? known.vault : known.wallet;
    if (!words) return { h, stuck: 'нет слов для окна' };
    if (inputs.length > 4 && inputs.length !== words.length) { const s = q('select')[0]; s.value = String(words.length); s.dispatchEvent(new Event('change')); return { h }; }
    if (inputs.every((x) => x.value)) { if (gold && !gold.disabled) { gold.click(); return { h, pressed: true }; } return { h, status: (q('.status')[0] || {}).textContent }; }
    inputs.forEach((x, i) => { x.value = words[nums[i] - 1]; x.dispatchEvent(new Event('input')); }); return { h, typed: inputs.length, all };
  }
  const save = q('button').find((b) => /^(Сохранить в файл|Save to a file|保存到文件)$/.test(b.textContent));
  if (save && gold && gold.disabled) { if (!save.dataset.hit) { save.dataset.hit = '1'; save.click(); } return { h, all, status: (q('.status')[0] || {}).textContent }; }
  if (gold && !gold.disabled) { gold.click(); return { h, done: true, all }; }
  return { h, text: document.body.textContent.slice(0, 200) };
})()`;
const shots = new Set();
app.on('browser-window-created', (_e, w) => {
  // отказ «не отправлено», которого стенд добивается сам (замороженный сейф, задержка), — не ошибка программы
  const refusal = /Операция не отправлена, газ не потрачен|Nothing was sent and no gas was spent|操作未发送，未消耗 gas|Вместо этой операции сеть приняла другую|accepted a different operation|网络接受了您钱包的另一笔操作|Связь с телефоном закрыта|The connection to your phone was closed|与手机的连接已关闭/;
  w.webContents.on('console-message', (ev, lv, text) => {   // старый движок даёт уровень числом отдельно, новый — словом в самом событии
    const level = typeof ev.level === 'string' ? { debug: 0, info: 1, warning: 2, error: 3 }[ev.level] : lv, message = String(ev.message || text || '');
    if (!(level < 2) && !refusal.test(message)) errors.push(`консоль: ${message.slice(0, 300)}`);
  });
  w.webContents.once('did-finish-load', async () => {
    if (!/seed_window\.html/.test(w.webContents.getURL())) return;
    let digits = null, sent = false;
    for (let i = 0; i < 400 && !w.isDestroyed(); i++) {
      let r = null;
      if (process.env.AV_SHOTS) { try { const k = await w.webContents.executeJavaScript("[document.querySelectorAll('.field input').length, (document.querySelector('h1') || {}).textContent, (document.querySelector('.field .v') || {}).textContent].join('|')"); if (/^[12]/.test(k) && !shots.has(k)) { shots.add(k); fs.writeFileSync(path.join(OUT, `okno-${shots.size}.png`), (await w.webContents.capturePage()).toPNG()); } } catch (_) { /* окно закрылось */ } }
      try { r = await w.webContents.executeJavaScript(HAND({ last: human.words, wallet: human.wallet, revault: human.sign || human.revault, vault: human.vault, forgot: human.forgot, pass: human.pass, passNew: human.passNew, digits, sent })); } catch (_) { break; }
      if (r && r.shown) { human.words = r.shown; human.asked.push(`фраза: ${r.h}`); if (/запасн|backup phrase|备用助记词/i.test(r.h)) human.revault = r.shown; else if (/кошел|wallet|钱包/i.test(r.h)) human.wallet = r.shown; else human.vault = r.shown; }
      if (r && r.qr) {
        try {
          const text = await camera(w), g = text ? await pocket.scan({ text, lang: LANG }) : null; human.frames = (human.frames || 0) + (text ? 1 : 0);
          if (process.env.AV_SHOTS && text && !shots.has(r.h)) { shots.add(r.h); fs.writeFileSync(path.join(OUT, `okno-kod-${shots.size}.png`), (await w.webContents.capturePage()).toPNG()); }
          if (g && g.kind === 'give') { digits = g.code; human.given = g; } if (g && g.kind === 'start') { sent = true; human.started = g; }
        } catch (e) { human.bad.push(`телефон: ${e.message}`); w.close(); break; }
      }
      if (r && r.pressed) human.asked.push(`введена: ${r.h}`);
      if (r && r.about) human.about.push(r.about);
      if (r && r.wrong) human.wrong.push(r.wrong);
      if (r && r.all) human.screens.push(r.all);
      if (r && r.stuck) { human.bad.push(`${r.h}: ${r.stuck}`); w.close(); break; }
      await wait(60);
    }
    for (let i = 0; i < 60 && !w.isDestroyed(); i++) await wait(50);   // новый движок убирает окно чуть позже, чем отвечает страница
    if (!w.isDestroyed()) human.bad.push('окно фраз не закрылось');
  });
});

// ── путь ───────────────────────────────────────────────────────────────────
let page = null, win = null;
// Без видеокарты (машина сборки) движок иногда отказывает в кадре: просим снова. Окно, которое не рисуется и через 5 секунд, это уже ошибка.
const shot = async (name) => { for (let k = 0; ; k++) try { fs.writeFileSync(path.join(OUT, `${name}.png`), (await win.webContents.capturePage()).toPNG()); return; } catch (e) { if (k >= 9) { errors.push(`снимок: ${e.message}`); return; } await new Promise((r) => setTimeout(r, 500)); } };
const outAddr = (nk) => E.btc.p2wpkh(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true), NETWORKS[nk]).address;
const outTr = (nk) => E.btc.p2tr(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true).slice(1), undefined, NETWORKS[nk]).address;
const rounds = async () => { for (;;) { const r = await vault.watchAll(); if (r.events) return r.events; await wait(100); } };
const code = async (fn) => { try { await fn(); return null; } catch (e) { human.refused.push(e.message); return e.message; } };

async function cycle(coin) {
  const nk = `${coin}-mainnet`, ltc = coin === 'ltc', c = { coin, mainnet: true, lang: LANG }, UNIT = 1e8, AMT = ltc ? '1' : '0.005', MANY = ltc ? 4200 : 1100;
  const U = (m, o) => page(`SecureUtxo.${m}(${JSON.stringify(o || {})})`), V = (m, o) => page(`SecureVault.${m}(${JSON.stringify(o || {})})`);
  const rec = await U('receive', c), adr = rec.receive.address || rec.receive;
  for (let i = 0; i < 6; i++) fund(nk, adr, ltc ? 2.5 * UNIT : 0.02 * UNIT);
  const b = JSON.stringify(await U('balance', c)); say(b.includes(ltc ? '15' : '0.12'), `${nk}: деньги пришли, кошелёк их видит`, b);
  if (!ltc) {
    // Адрес bc1p…: подпись Шнорра. В Node 18 внутри Electron для неё нет глобального генератора.
    const W = require(path.join(DESK, 'lib', 'utxo_wallet.js')), a86 = W.makeWatch(W.seedFromMnemonic(human.wallet.join(' ')), nk).at(86, 0, 0).address;
    fund(nk, a86, 0.4 * UNIT); await U('balance', c);
    const to = outTr(nk), p = await U('prepare', { ...c, to, amount: '0.3' }); await U('send', { id: p.id }); mine(nk);
    say(paid(nk, to) === 0.3 * UNIT, `${nk}: перевод с адреса bc1p… ушёл`, String(paid(nk, to)));
  }
  say(/адрес|address|地址/i.test(await code(() => V('create', { ...c, level: 'SAFE', amount: AMT }))), `${nk}: без аварийного адреса сейф не открыть`);
  const reserve = outAddr(nk); await V('setReserveAddress', { ...c, address: reserve });
  const find = async (id) => (await V('list', c)).vaults.find((v) => v.id === id), inNet = (id) => net(nk).txs.has(id);
  const files = (id) => ({ vdir: path.join(home, nk, id) }), ids = async (id) => { const r = await vault.watchPlan({ id, own: false }); return JSON.parse(typeof r === 'string' ? r : JSON.stringify(r)); };
  const watch = async () => (await rounds()).map((e) => e.kind + (e.error ? ':' + e.error : ''));

  // Сейф, открытый в прежней версии: пульт зовёт поставить пароль, после этого подписи и фраза лежат только под ним.
  const v0 = await elder.create({ ...c, level: 'SAFE', amount: AMT }); mine(nk);
  // Вор: все файлы программы и открытое хранилище ключей; before — что лежало под паролем до передачи на телефон: тогда вор знает и пароль.
  const boxNow = async (id) => JSON.parse(await VF.openBox(fs.readFileSync(path.join(files(id).vdir, 'locked.json'), 'utf8'), { password: human.pass }, nk, id));
  const theft = async (id, before = null) => {
    const secret = before || JSON.parse(await VF.openBox(fs.readFileSync(path.join(files(id).vdir, 'locked.json'), 'utf8'), { password: human.pass }, nk, id));
    const sig = (raw) => E.hex.encode(E.btc.Transaction.fromRaw(E.hex.decode(raw), { allowUnknownInputs: true, allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, disableScriptCheck: true }).getInput(0).finalScriptWitness[0]);
    const need = [...(before ? [] : [secret.p, secret.p.split(' ').slice(0, 5).join(' ')]), ...secret.t.map(sig), ...secret.r.map((x) => sig(x.raw))], sealed = [], seenText = before ? [JSON.stringify(await boxNow(id))] : [];
    const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n), st = fs.lstatSync(f); if (st.isDirectory()) { if (n !== 'pocket' && n !== 'stick') walk(f); } else if (st.isFile() && st.size < 3e7) sealed.push([f, fs.readFileSync(f)]); } };
    walk(OUT); const keys = [];
    for (const [f, b] of sealed) {
      const text = b.toString('latin1'); seenText.push(text, b.toString('utf8'));
      for (const m of text.match(/[A-Za-z0-9+/]{60,}={0,2}/g) || []) { try { const open = over.safeStorage.decryptString(Buffer.from(m, 'base64')); seenText.push(open); if (/^0x[0-9a-f]+$/.test(open)) { const t = Buffer.from(open.slice(2), 'hex').toString('utf8'); seenText.push(t); keys.push(t); } } catch (_) { /* не запись хранилища */ } }
      void f;
    }
    for (const t of keys) { let k = null; try { k = JSON.parse(t); } catch (_) { continue; } if (!k.k) continue;
      for (const [f, b] of sealed) if (f.includes(id)) { try { seenText.push(VF.ioForKey(Buffer.from(k.k, 'hex'), nk, id).unwrap(path.basename(f), b.toString('utf8'))); } catch (_) { /* другой сейф */ } } }
    const all = seenText.join('\n'); return { files: sealed.length, opened: keys.length, need: need.length, found: need.filter((x) => all.includes(x)).length };
  };
  const bar = async () => page(`(async () => { UW.mainnet = true; tokMenuPickCoin('${coin}'); route('ops'); for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 100)); const x = document.getElementById('vl-lock'); if (x && x.innerText.trim()) return x.innerText; } return ''; })()`);
  const press = async (fn) => page(`(async () => { const b = document.querySelector('#vl-lock [data-click="${fn}()"]'); if (!b) return 'нет кнопки'; b.click(); return 'ok'; })()`);
  const until = async (ok2) => { for (let i = 0; i < 150; i++) { if (await ok2()) return true; await wait(100); } return false; };
  const dot = await page(`(async () => { await netDotsUtxo(); const d = document.getElementById('nd-${coin}'); return [d.className, d.title, JSON.stringify(await SecureUtxo.health({ coin: '${coin}', mainnet: true }).catch((e) => String(e.message)))]; })()`);
  say(/\bon\b/.test(dot[0]), `${nk}: пульт показывает, что связь с сетью есть`, dot.join(' | '));
  const say0 = await bar(); await shot(`${PHASE}-${coin}-bez-parolya`);
  say(/\D1\D/.test(say0) && (await find(v0.id)).canLock === true, `${nk}: о сейфе без пароля пульт предупреждает`, say0);
  say(await press('vlLock') === 'ok' && await until(async () => (await find(v0.id)).locked === true), `${nk}: пароль поставлен кнопкой пульта`);
  const got0 = await theft(v0.id); say(got0.found === 0 && got0.need === 7 && got0.opened > 0, `${nk}: в файлах программы и хранилище ключей нет ни фразы, ни подписей сейфа`, JSON.stringify(got0));
  const v1 = await V('create', { ...c, level: 'SAFE', amount: AMT }); mine(nk);
  const was = human.pass, txs = net(nk).txs.size; human.pass = 'совсем не тот 9'; const no1 = await code(() => V('start', { id: v1.id, lang: LANG })); human.pass = was;
  say(/^(Отменено|Cancelled|已取消)/.test(no1 || '') && net(nk).txs.size === txs && human.wrong.length === 1, `${nk}: с неверным паролем вывод не начинается`, `${no1} ${human.wrong.join()}`); human.wrong.length = 0;
  const it = await find(v1.id); say(it && !it.error, `${nk}: сейф открыт, фразы показаны и проверены в окне фраз`, JSON.stringify(it)); void files; void ids;
  const onStick = (a) => { const f = fs.readdirSync(STICK).find((n) => n.endsWith(`-${a.slice(-8)}.txt`)), x = f ? fs.readFileSync(path.join(STICK, f), 'utf8') : ''; return x.includes('…' + a.slice(-8)) && !x.includes(a) && /\nAVCORE1[0-9A-Z]{900,}\n$/.test(x) ? x : null; };
  say(!!onStick(v1.address) && it.toSave.length === 0 && human.asked.filter((x) => /^(Пополнение сейфа|Funding the vault|存入保险库)/.test(x)).every((x) => !/не сохранена|not saved|未保存/.test(x)), `${nk}: строка восстановления сохранена в файл до отправки денег, сейф о ней больше не напоминает`, `${fs.readdirSync(STICK)} ${it.toSave}`);
  say(!(await watch()).some((k) => /ALERT|cancel/.test(k)), `${nk}: сторож спокоен`);
  const before = net(nk).txs.size; await V('start', { id: v1.id, lang: LANG }); say(net(nk).txs.size === before + 1, `${nk}: вывод начат`); mine(nk);
  say(!(await watch()).some((k) => /cancel/.test(k)), `${nk}: свой вывод сторож не отменяет`);
  const to = outAddr(nk); say((await code(() => V('finish', { id: v1.id, to, lang: LANG }))) !== null, `${nk}: раньше срока не завершить`); mine(nk, MANY);
  await V('finish', { id: v1.id, to, lang: LANG }); mine(nk); say(paid(nk, to) > 0.97 * Number(AMT) * UNIT, `${nk}: деньги пришли на указанный адрес`, String(paid(nk, to)));

  const v2 = await V('create', { ...c, level: 'VAULT', amount: AMT }); mine(nk); await V('start', { id: v2.id, lang: LANG }); mine(nk);
  const n2 = net(nk).txs.size; await V('cancel', { id: v2.id }); say(net(nk).txs.size === n2 + 1, `${nk}: свой вывод отменён кнопкой`); mine(nk); await watch();
  const rs = await V('reserve', { id: v2.id, tail: reserve.slice(-4), lang: LANG }); mine(nk); await watch(); mine(nk);
  say(paid(nk, reserve) > 0.85 * Number(AMT) * UNIT, `${nk}: аварийный вывод дошёл до аварийного адреса`, `${paid(nk, reserve)} ${JSON.stringify(rs)}`);

  const v3 = await V('create', { ...c, level: 'FORTRESS', amount: AMT }); human.sign = human.revault; mine(nk);
  human.forgot = true; await V('start', { id: v3.id, lang: LANG }); human.forgot = false; mine(nk); say(!(await watch()).some((k) => /cancel/.test(k)), `${nk}: FORTRESS — пароль заменён основной фразой сейфа, вывод подтверждён фразой с бумаги`);
  mine(nk, MANY); const to3 = outAddr(nk); await V('finish', { id: v3.id, to: to3, lang: LANG }); mine(nk); human.sign = null;
  say(paid(nk, to3) > 0.97 * Number(AMT) * UNIT, `${nk}: FORTRESS завершён`, String(paid(nk, to3)));
  const v4 = await V('create', { ...c, level: 'SAFE', amount: AMT }), paper4 = human.vault; mine(nk);
  await bar(); human.passNew = 'вторая гавань 88'; const old4 = fs.readFileSync(path.join(files(v4.id).vdir, 'locked.json'), 'utf8');
  say(await press('vlPass') === 'ok' && await until(async () => fs.readFileSync(path.join(files(v0.id).vdir, 'locked.json'), 'utf8') !== '' && fs.readFileSync(path.join(files(v4.id).vdir, 'locked.json'), 'utf8') !== old4), `${nk}: пароль сменён кнопкой пульта`);
  await until(async () => { try { await V('list', c); return !human.busy; } catch (_) { return false; } }); await wait(2500); human.pass = human.passNew; human.passNew = null; kept.pass = human.pass;
  const got4 = await theft(v4.id); say(got4.found === 0 && got4.need === 7, `${nk}: и после смены пароля вору ничего не досталось`, JSON.stringify(got4));
  // Второе устройство: коды с настоящего экрана читает «телефон», дальше вывод без него не начать.
  const v5 = await V('create', { ...c, level: 'SAFE', amount: AMT }); mine(nk); await pocket.watchAll(); const old5 = await boxNow(v5.id);
  const card = async (fn) => page(`(async () => { route('ops'); for (let i = 0; i < 80; i++) { await vlRefresh(); const b = document.querySelector(\`[data-click="${fn}('${v5.id}')"]\`); if (b) { b.click(); return 'ok'; } await new Promise((r) => setTimeout(r, 150)); } return 'нет кнопки'; })()`);
  say(await card('vlPhone') === 'ok' && await until(async () => (await find(v5.id)).phone === true) && human.given && human.given.address === v5.address, `${nk}: сейф доверен телефону: код снят камерой с окна программы, цифры подошли`, `${human.frames} ${human.bad.join()}`);
  const got5 = await theft(v5.id, old5); say(got5.found === 0 && got5.need === 5, `${nk}: теперь и с паролем вору не достаётся ни одной подписи`, JSON.stringify(got5));
  say(!!(await code(() => V('reserve', { id: v5.id, tail: reserve.slice(-4), lang: LANG }))), `${nk}: закрыть сейф с компьютера больше нельзя`);
  await wait(400); say(await card('vlStart') === 'ok' && await until(async () => !!human.started) && inNet(human.started.txid), `${nk}: вывод разрешил компьютер, а начал телефон`, human.bad.join());
  mine(nk); const w5 = [...await watch(), ...(await pocket.watchAll()).events.map((e) => e.kind)]; say(!w5.some((k) => /cancel/.test(k)), `${nk}: сторожа обоих устройств своему выводу не мешают`, w5.join());
  if (process.env.AV_SHOTS) { await page(`(async () => { route('ops'); await vlRefresh(); const el = document.getElementById('vl-list'); if (el) el.scrollIntoView(); })()`); await wait(700); await shot(`${PHASE}-${coin}-telefon`); }
  mine(nk, MANY); const to5 = outAddr(nk); await V('finish', { id: v5.id, to: to5, lang: LANG }); mine(nk);
  say(paid(nk, to5) > 0.97 * Number(AMT) * UNIT, `${nk}: и завершил компьютер`, String(paid(nk, to5)));
  if (coin === 'ltc') pocket = pocketNew();      // ответы источников Litecoin держатся до 10 минут — телефон открыли заново
  const f5 = (await pocket.watchAll()).events.filter((e) => e.id === v5.id); say(f5.length === 1 && f5[0].kind === 'finished-elsewhere' && f5[0].to === to5, `${nk}: телефон назвал адрес, куда ушли деньги`, JSON.stringify([f5, ((x) => x && [x.state, x.levelIndex, x.meta, x.error, x.verdict])((await pocket.list({})).find((x) => x.id === v5.id))]));
  say(human.about.length > 5 && human.about.every((x) => x.length > 8) && human.about.some((x) => x.includes(reserve)) && human.about.some((x) => x.includes(to)), `${nk}: окно пароля называло действие, сумму и адрес`, human.about.join(' ⏎ ')); kept.last = { coin, id: v4.id, address: v4.address, text: onStick(v4.address), paper: paper4 };
  say(!!(await find(v4.id)) && !(await watch()).some((k) => /ALERT/.test(k)), `${nk}: четвёртый сейф остаётся под охраной`);
  say(JSON.stringify(await U('history', c)).length > 500, `${nk}: история кошелька читается`);
}

let stop = () => {};
async function run() {
  for (let i = 0; i < 300 && !(win = BrowserWindow.getAllWindows().find((w) => /pulse/.test(w.webContents.getURL()))); i++) await wait(50);
  if (!win) throw new Error(`окно пульта не открылось. ${human.bad.join('; ')}`);
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
  page = async (js) => { const r = await win.webContents.executeJavaScript(`(async () => { try { return { v: await (${js}) }; } catch (e) { return { e: String((e && e.message) || e) }; } })()`); if (r.e !== undefined) throw new Error(r.e); return r.v; };
  const watchPage = () => win.webContents.executeJavaScript("window.__bad = []; document.addEventListener('securitypolicyviolation', (e) => __bad.push(e.violatedDirective + ' ' + e.blockedURI)); addEventListener('error', (e) => __bad.push(e.message)); addEventListener('unhandledrejection', (e) => __bad.push('promise: ' + (e.reason && e.reason.message))); 0");
  await watchPage();
  say(await page("typeof SecureVault === 'object' && typeof SecureUtxo === 'object' && typeof require === 'undefined' && typeof process === 'undefined'"), 'окно открыто: мост есть, Node странице не виден');
  if ((await page("localStorage.getItem('av45l')")) !== LANG) { const again = new Promise((r) => win.webContents.once('did-finish-load', r)); await page(`(localStorage.setItem('av45l', '${LANG}'), location.reload(), 1)`); await again; await watchPage(); }
  await wait(500); await shot(`${PHASE}-home`);
  // Разметка, попавшая в страницу, не приводит с диска ни скрипта, ни стиля, ни картинки, ни текста файла.
  if (PHASE === '1') {
    const dir = path.join(OUT, 'чужое'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'x.js'), "(parent || window).__alien = 'скрипт';"); fs.writeFileSync(path.join(dir, 'x.css'), ':root{--alien:1}'); fs.copyFileSync(path.join(DESK, 'icon.png'), path.join(dir, 'x.png'));
    const at = String(require('url').pathToFileURL(dir));
    const got = await page(`(async () => { const put = (h) => { const d = document.createElement('div'); d.hidden = true; d.innerHTML = h; document.body.appendChild(d); return d; }, all = [
      put('<iframe srcdoc="<script src=&quot;${at}/x.js&quot;></script>"></iframe>'), put('<link rel="stylesheet" href="${at}/x.css">'), put('<img src="${at}/x.png">')];
      let text = null; try { text = await (await fetch('${at}/x.css')).text(); } catch (_) {} await new Promise((r) => setTimeout(r, 900));
      const out = [window.__alien, getComputedStyle(document.documentElement).getPropertyValue('--alien'), all[2].firstChild.naturalWidth, text]; all.forEach((d) => d.remove()); window.__bad = (window.__bad || []).filter((x) => !/x\\.(js|css|png)|file/.test(x)); return out; })()`);
    for (let i = errors.length; i--;) if (/x\.(js|css|png)|Content Security Policy/.test(errors[i])) errors.splice(i, 1);
    say(JSON.stringify(got) === '[null,"",0,null]', 'вставленная разметка не берёт с диска ни кода, ни стиля, ни картинки, ни текста', JSON.stringify(got));
    say(await page("wcLib().then((x) => typeof x === 'function')"), 'библиотеку связи с телефоном страница под той же политикой загружает');
  }
  if (PHASE === '1') {
    if (COINS.some((c) => c !== 'eth')) {
    const w = await page(`SecureSeed.createWalletSeed({ wordCount: 12, lang: '${LANG}' })`); say(/^bc1/.test(JSON.stringify(w.btc).replace(/^["[]+/, '')) && /ltc1/.test(JSON.stringify(w.ltc)), 'кошелёк создан, фраза записана и проверена', JSON.stringify(w));
    // На компьютере фраза в файл не пишется: кошелёк подключается отдельным входом по записанной фразе.
    await page(`SecureUtxo.login({ lang: '${LANG}' })`); const st = await page('SecureUtxo.status()'); say(st && JSON.stringify(st).length > 20, 'вход по записанной фразе', JSON.stringify(st));
    for (const coin of COINS.filter((c) => c !== 'eth')) await cycle(coin);
    }
    kept.count = (await page('SecureVault.list({})')).vaults.length; kept.wallet = human.wallet;
  } else if (PHASE === '3') {
    // Компьютер пропал. На новом — только файл со строкой и основная фраза с бумаги; кошелька здесь ещё нет.
    const { coin, address, text, paper } = kept.last, nk = `${coin}-mainnet`, all = async () => (await page('SecureVault.list({})')).vaults, V = (m, o) => page(`SecureVault.${m}(${JSON.stringify(o)})`);
    say(!(await all()).length && !!text, 'новый компьютер: сейфов нет, файл со строкой есть'); human.vault = paper;
    await page(`(async () => { UW.mainnet = true; tokMenuPickCoin('${coin}'); route('ops'); for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-click="vlRestore()"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 100)); } })()`);
    await wait(200); if (process.env.AV_SHOTS) await shot(`3-${coin}-vosstanovit`);
    await page(`(() => { document.getElementById('vr-text').value = ${JSON.stringify(text)}; document.getElementById('vr-go').click(); })()`);
    let v = null; for (let i = 0; i < 300 && !(v = (await all().catch(() => []))[0]); i++) await wait(100);
    let box = ''; for (let i = 0; i < 50 && !/✓/.test(box = await page("(document.getElementById('ph-box') || {}).innerText || ''")); i++) await wait(100); if (process.env.AV_SHOTS) await shot(`3-${coin}-vernulsya`);
    say(v && v.address === address && v.state === 'IDLE' && v.locked === true && !v.error && !v.toSave.length && /✓/.test(box) && box.includes(address), 'сейф вернулся по файлу и основной фразе, под новым паролем', `${JSON.stringify(v)} ${box}`);
    say(!(await rounds()).some((e) => /ALERT|cancel/.test(e.kind)), 'сторож видит его и спокоен'); const had = net(nk).txs.size;
    await V('start', { id: v.id, lang: LANG }); say(net(nk).txs.size === had + 1, 'вывод с нового компьютера начат'); mine(nk); say(!(await rounds()).some((e) => /cancel/.test(e.kind)), 'и сторож ему не мешает');
    mine(nk, coin === 'ltc' ? 4200 : 1100); const to = outAddr(nk); await V('finish', { id: v.id, to, lang: LANG }); mine(nk); say(paid(nk, to) > (coin === 'ltc' ? 0.95e8 : 480000), 'деньги на своём адресе', String(paid(nk, to)));
  } else {
    const l = (await page('SecureVault.list({})')).vaults; say(l.length === kept.count && l.every((v) => !v.error), 'после перезапуска все сейфы на месте', `${l.length} из ${kept.count}: ${l.map((v) => v.error).filter(Boolean).join()}`);
    const ev = (await rounds()).map((e) => e.kind); say(!ev.some((k) => /ALERT|cancel/.test(k)), 'сторож читает их и спокоен', ev.join());
  }
  if (PHASE === '2' && kept.last) {
    const { coin, id } = kept.last, nk = `${coin}-mainnet`, has = net(nk).txs.size;
    await page(`SecureVault.start({ id: '${id}', lang: '${LANG}' })`); const more = net(nk).txs.size - has; mine(nk); const ev = (await rounds()).map((e) => e.kind);
    say(more === 1 && !ev.some((k) => /cancel/.test(k)), 'после перезапуска сейф открывается тем же паролем, свой вывод сторож не трогает', `${more} ${ev.join()}`);
    await page(`SecureVault.cancel({ id: '${id}' })`); mine(nk);
  }
  if (COINS.includes('eth') && PHASE !== '3') stop = await require('./eth_cycle.js')({ page, say, human, session: electron.session, lang: LANG, desk: DESK, shot, kept, phase: PHASE, watchPage });
  // Разделы страницы открываются под строгой политикой окна.
  const routes = await page("[...new Set([...document.querySelectorAll('[data-r]')].map((x) => x.dataset.r))]"); say(routes.length > 5, 'разделы страницы найдены', routes.join());
  for (const r of routes) { await page(`(() => { const b = document.querySelector('[data-r="${r}"]'); b.click(); return 1; })()`); await wait(120); if (process.env.AV_SHOTS) { await wait(500); await shot(`${PHASE}-${r}`); } }
  const bad = await page('window.__bad'); say(!bad.length, 'страница работала без ошибок и запретов политики', [...new Set(bad)].join('; '));
}

require(path.join(DESK, 'main.js'));
const limit = setTimeout(() => { say(false, 'стенд не уложился во время'); finish(); }, COINS.includes('eth') ? 420_000 : 240_000);
async function finish() {
  clearTimeout(limit); stop();
  say(!human.bad.length, 'все окна программы отвечали', human.bad.join('; '));
  const heard = 'stand hearing check'; await Promise.race([win.webContents.executeJavaScript(`console.error(${JSON.stringify(heard)}); 1`), wait(3000)]).catch(() => {});
  for (let i = 0; i < 40 && !errors.some((x) => x.includes(heard)); i++) await wait(50);
  const at = errors.findIndex((x) => x.includes(heard)); say(at >= 0, 'стенд слышит ошибки страницы'); if (at >= 0) errors.splice(at, 1);
  say(!errors.length, 'необработанных ошибок в программе не было', [...new Set(errors)].slice(0, 6).join('; '));
  say(!seen.unknown.size, 'все запросы к обозревателям известны', [...seen.unknown].slice(0, 5).join('; '));
  if (LANG !== 'ru') { const ru = [...human.asked.filter((x) => !x.startsWith('телефон:')), ...human.told, ...human.screens, ...human.refused].flatMap((x) => x.split('\n')).filter((x) => /[а-яё]/i.test(x) && !/^(фраза|введена): [^а-яё]*$/i.test(x)); say(!ru.length, 'в окнах, вопросах и отказах нет русских слов', [...new Set(ru)].slice(0, 12).join(' ⏎ ')); }
  fs.writeFileSync(KEEP, JSON.stringify(kept)); fs.writeFileSync(path.join(OUT, `asked-${PHASE}.txt`), [...human.asked, '— уведомления —', ...human.told].join('\n'));
  line(`ИТОГ: ${ok} пройдено, ${fail} провалено. Данные и снимки: ${OUT}`);
  app.exit(fail ? 1 : 0);
}
app.whenReady().then(run).catch(async (e) => { if (win) await shot(`${PHASE}-fail`); say(false, 'путь оборвался', `${e.message} ${(e.stack || '').split('\n').slice(1, 4).join(' ')}`); }).finally(finish);
