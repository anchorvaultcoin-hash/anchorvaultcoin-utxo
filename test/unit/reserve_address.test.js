// Аварийный адрес BTC/LTC — как аварийный адрес контракта: один на сеть, задать — сразу,
// поменять — через 7 дней ожидания, без него сейф не открыть. Сервис сейфов (настоящий движок
// адресов), мост телефона, копия сейфов и вкладка «Аварийный адрес» на странице.
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const E = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js'));
const { createVaultService } = require(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'));
const html = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
const bridge = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };

const addr = (netKey) => E.btc.p2wpkh(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true), E.networks.NETWORKS[netKey]).address;
const DAY = 24 * 3600 * 1000;

(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-raddr-'));
  let clock = 1765000000000, answer = true, phrases = 0, funded = 0;
  const asks = [], keys = new Map();
  const svc = createVaultService({
    dir, keyStore: { list: () => [...keys.keys()].map((walletId) => ({ walletId })), put: (id, _a, k) => { keys.set(id, k); }, getKey: (id) => keys.get(id) },
    wallet: { fundingTx: async () => { funded++; throw new Error('не должно вызываться'); } },
    rpcsFor: () => [], showPhrases: async () => { phrases++; throw new Error('не должно вызываться'); },
    confirm: async (title, message, detail, button) => { asks.push({ title, message, detail, button }); return answer; },
    engine: E, now: () => clock,
  });
  const BTC = { coin: 'btc', mainnet: false }, LTC = { coin: 'ltc', mainnet: false };
  const a1 = addr('btc-signet'), a2 = addr('btc-signet'), a3 = addr('btc-signet'), l1 = addr('ltc-testnet4');

  // ── сервис ──
  let s = await svc.reserveAddress(BTC);
  say(s.address === null && s.pending === null && s.net === 'btc-signet' && s.ticker === 'sBTC', 'сначала адреса нет (Bitcoin signet)', JSON.stringify(s));
  say(await code(() => svc.setReserveAddress({ ...BTC, address: addr('btc-mainnet') })) === 'BAD_RESERVE'
    && await code(() => svc.setReserveAddress({ ...BTC, address: l1 })) === 'BAD_RESERVE'
    && await code(() => svc.setReserveAddress({ ...BTC, address: 'tb1qnotanaddress' })) === 'BAD_RESERVE'
    && await code(() => svc.setReserveAddress({ ...BTC, address: '' })) === 'BAD_RESERVE' && asks.length === 0,
  'чужая сеть, LTC вместо BTC, мусор и пусто — отказ, окно даже не открывается');

  answer = false;
  say(await code(() => svc.setReserveAddress({ ...LTC, address: l1 })) === 'CANCELLED' && (await svc.reserveAddress(LTC)).address === null,
    'человек отказался в окне — адрес не сохранён');
  answer = true; asks.length = 0;

  s = await svc.setReserveAddress({ ...BTC, address: ` ${a1} ` });
  const ask1 = asks[0] || {};
  say(s.address === a1 && !s.pending && ask1.title === 'Аварийный адрес' && ask1.detail.includes(a1) && /7 дней/.test(ask1.detail) && ask1.button === 'Задать',
    'первый раз — сразу, с окном подтверждения (адрес, комиссия проекта 10 %, смена через 7 дней)', JSON.stringify(ask1));
  const file = path.join(dir, 'btc-signet', 'reserve-address.json');
  say(fs.existsSync(file) && (fs.statSync(file).mode & 0o077) === 0, 'хранится в папке сейфов этой сети, файл только для владельца');
  say((await svc.reserveAddress(LTC)).address === null, 'BTC и LTC независимы: у LTC адреса всё ещё нет');
  say(await code(() => svc.setReserveAddress({ ...BTC, address: a1 })) === 'SAME_RESERVE', 'тот же адрес второй раз — «уже задан»');

  asks.length = 0; clock += 1000;
  s = await svc.setReserveAddress({ ...BTC, address: a2 });
  say(s.address === a1 && s.pending && s.pending.address === a2 && s.pending.unlocksAt === clock + 7 * DAY && asks[0].title === 'Смена аварийного адреса' && asks[0].detail.includes(a1),
    'смена — не сразу: новый адрес ждёт 7 дней, старый действует', JSON.stringify(s));
  say(await code(() => svc.setReserveAddress({ ...BTC, address: a2 })) === 'SAME_RESERVE', 'ожидающий адрес второй раз — «уже задан»');
  s = await svc.cancelReserveAddress(BTC);
  say(s.address === a1 && s.pending === null, 'смену можно отменить — остаётся прежний адрес');

  await svc.setReserveAddress({ ...BTC, address: a3 });
  clock += 7 * DAY - 1;
  say((await svc.reserveAddress(BTC)).address === a1, 'за миг до 7 дней — ещё старый адрес');
  clock += 1;
  s = await svc.reserveAddress(BTC);
  say(s.address === a3 && s.pending === null && JSON.parse(fs.readFileSync(file, 'utf8')).address === a3, 'через 7 дней новый адрес вступил в силу и записан');

  // ── без адреса сейф не открыть ──
  phrases = 0; funded = 0;
  let e = null; try { await svc.create({ ...LTC, level: 'SAFE', amount: '0.01' }); } catch (x) { e = x; }
  say(e && e.code === 'NEED_RESERVE' && /Litecoin testnet4/.test(e.message) && /«Аварийный адрес»/.test(e.message) && phrases === 0 && funded === 0,
    'сейф LTC без аварийного адреса LTC не открывается — до фраз и денег', e && e.message);
  e = null; try { await svc.create({ ...BTC, level: 'SAFE', amount: '0.01', reserve: l1 }); } catch (x) { e = x; }
  say(e && e.code === 'BAD_RESERVE' && phrases === 0 && funded === 0, 'явный адрес не из той сети — отказ до фраз и денег', e && e.message);

  // ── мост телефона ──
  say(/reserveAddress: async \(a\) => \(await ready\)\.vault\.reserveAddress\(coinArgs\(a\)\)/.test(bridge)
    && /setReserveAddress: serial\(async \(a\) => \{[\s\S]{0,200}vault\.setReserveAddress\(\{ \.\.\.coinArgs\(a\), address: String\(a\.address \|\| ''\)\.slice\(0, 120\) \}\);\s*await flush\(\); backupAfter\(false\)/.test(bridge)
    && /cancelReserveAddress: serial\(/.test(bridge), 'телефон: три действия, запись сразу на диск и в копию');
  // Переводы — одна таблица на компьютер и телефон (desktop/lib/texts.js). Строка не по образцу дала бы общий
  // текст ошибки, поэтому сверяются и слова из самой строки.
  const X = require(path.join(ROOT, 'desktop', 'lib', 'texts.js'));
  say(/A\.texts\.trError\(msg, code, lang\(\)\)/.test(bridge) && /A\.texts\.trWindow\(text, lang\(\)\)/.test(bridge), 'телефон переводит ошибки и окна той же таблицей, что и компьютер');
  const tr = (msg) => [X.trError(msg, null, 'en'), X.trError(msg, null, 'zh')];
  const t1 = tr(e && 'сначала задайте аварийный адрес Bitcoin signet во вкладке «Аварийный адрес»'), t2 = tr('этот аварийный адрес уже задан');
  say(t1 && /Bitcoin signet/.test(t1[0]) && /Emergency address/.test(t1[0]) && /紧急地址/.test(t1[1]) && t2 && /already set/.test(t2[0]), 'ошибки переведены на английский и китайский', JSON.stringify([t1, t2]));
  { const vs = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'), 'utf8');
    const m = vs.match(/new VaultError\('FUNDING_UNCERTAIN', `([^`]*)`\)/);
    const msg = m ? m[1].replace('${e.message}', 'timeout') : '';
    const t3 = msg ? tr(msg) : null;
    say(!!msg && !/отправлено/.test(msg) && t3 && /Could not confirm/.test(t3[0]) && /timeout/.test(t3[0]) && /无法确认/.test(t3[1]),
      'пополнение без ответа сети: сообщение не утверждает, что деньги ушли, и переведено', JSON.stringify([msg, t3])); }
  const conf = (text, k) => X.trWindow(text, k === 1 ? 'en' : 'zh');
  const allAsks = [ask1, ...asks];
  const left = [];
  for (const k of [1, 2]) for (const a of allAsks) for (const x of [a.title, a.message, a.detail, a.button]) {
    const out = conf(x, k).replace(/[0-9a-z]{30,}/g, '');
    if (/[А-Яа-яЁё]/.test(out)) left.push(out);
  }
  say(allAsks.length >= 3 && left.length === 0, 'окна подтверждения полностью переведены (EN и ZH)', left.slice(0, 2).join(' | '));
  const a = bridge.indexOf('// ── ядро копии'), b = bridge.indexOf('// ── конец ядра копии ──');
  const core = new Function('btoa', 'atob', bridge.slice(a, b) + '\nreturn { bkMerge };')(btoa, atob);
  const put = [];
  const fakeFs = { existsSync: (p) => p.endsWith('/utxo-vaults/ltc-testnet4/reserve-address.json'), restore: (root, files) => put.push(...Object.keys(files)), rmSync() {} };
  core.bkMerge({ files: { 'utxo-vaults/btc-signet/reserve-address.json': '{}', 'utxo-vaults/ltc-testnet4/reserve-address.json': '{}',
    'utxo-vaults/btc-signet/other.json': '{}', 'utxo-vaults/../reserve-address.json': '{}', 'utxo-vaults/BTC/reserve-address.json': '{}', 'evil/btc-signet/reserve-address.json': '{}' } },
  fakeFs, '/av', null, null);
  say(put.length === 1 && put[0] === 'utxo-vaults/btc-signet/reserve-address.json', 'копия сейфов возвращает аварийный адрес сети; свой не перезаписывает, лишнее не берёт', JSON.stringify(put));

  // ── страница ──
  const I18N = {};
  for (const m of html.matchAll(/^\s*(rx_\w+|emgr_eth_scope):\{ru:"((?:[^"\\]|\\.)*)",en:"((?:[^"\\]|\\.)*)",zh:"((?:[^"\\]|\\.)*)"\},?$/gm)) I18N[m[1]] = { ru: m[2], en: m[3], zh: m[4] };
  const used = [...new Set([...html.matchAll(/'(rx_\w+|emgr_eth_scope)'/g)].map((m) => m[1]))];
  say(used.length >= 12 && used.every((k) => I18N[k]), `тексты вкладки на трёх языках (${used.length})`, used.filter((k) => !I18N[k]).join(','));
  say(!Object.values(I18N).some((v) => /штраф|penalt|罚/i.test(v.ru + v.en + v.zh)), 'в текстах нет слова «штраф»');
  const fn = html.slice(html.indexOf('async function rEmgr(){'), html.indexOf('window.dSE=async function(){'));
  say(/const ux=\(window\.SecureVault&&window\.SecureVault\.reserveAddress\)\?/.test(fn) && /if\(!S\.user\)\{p\.innerHTML=nwc\(\)\+\(ux\?/.test(fn) && /\$\{ux\}\s*<\/div>`;\s*if\(ux\) emgrUtxoPaint\(\);/.test(fn)
    && /const RX_COINS=\['btc','ltc'\];/.test(fn) && /emgr_eth_scope/.test(fn), 'вкладка: Ethereum (все токены контракта) + BTC + LTC; BTC/LTC видны и без кошелька Ethereum');
  say(!/id="vl-reserve"/.test(html) && /<div id="vl-rx">/.test(html) && /window\.SecureVault\.create\(\{ coin:UW\.coin, mainnet:UW\.mainnet, level, amount, words, lang:S\.lang \}\)/.test(html),
    'в форме сейфа поля адреса больше нет — адрес берётся из вкладки');
  // поведение формы и вкладки на подставных данных
  const el = {};
  const mk = (id) => (el[id] = el[id] || { id, innerHTML: '', disabled: false, value: '' });
  const ctx = { $: (id) => (el[id] || null), E: (x) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), t: (k) => (I18N[k] ? I18N[k].ru : k),
    uxErr: (m) => `<err>${m}</err>`, tip: () => '', fd: (x) => `d${x}`, VL: { busy: false }, UW: { coin: 'btc', mainnet: false }, window: {} };
  const region = html.slice(html.indexOf('// Аварийный адрес монеты в форме нового сейфа'), html.indexOf('function vlLimit(coin){'));
  const run = new Function(...Object.keys(ctx), region + '\nreturn vlRxPaint;');
  const state = { btc: { address: null, pending: null }, ltc: { address: 'tltc1q<b>x', pending: { address: 'tltc1qnew', unlocksAt: 1765000000000 } } };
  ctx.window.SecureVault = { reserveAddress: async ({ coin }) => state[coin] };
  mk('vl-rx'); mk('vl-create-btn');
  await run(...Object.values(ctx))();
  say(el['vl-create-btn'].disabled === true && /Без аварийного адреса BTC сейф BTC не открыть/.test(el['vl-rx'].innerHTML) && /route\('emgr'\)/.test(el['vl-rx'].innerHTML),
    'нет адреса — кнопка «Открыть» закрыта, ведёт во вкладку «Аварийный адрес»');
  state.btc.address = a3; ctx.VL.busy = false;
  await run(...Object.values(ctx))();
  say(el['vl-create-btn'].disabled === false && el['vl-rx'].innerHTML.includes(a3), 'адрес задан — показан, кнопка открыта');
  const tabRegion = html.slice(html.indexOf("const rxPh=(c)=>"), html.indexOf('window.emgrUtxoPaint=emgrUtxoPaint;'));
  const runTab = new Function(...Object.keys(ctx), 'const RX_COINS=["btc","ltc"];\n' + tabRegion + '\nreturn emgrUtxoPaint;');
  state.btc = { address: null, pending: null };
  mk('emgr-utxo');
  await runTab(...Object.values(ctx))();
  const tab = el['emgr-utxo'].innerHTML;
  say(/id="rx-new-btc"/.test(tab) && /rxSet\('btc'\)/.test(tab) && /rxCancel\('ltc'\)/.test(tab) && /tltc1qnew/.test(tab) && !/<b>x/.test(tab) && /tltc1q&#60;b&#62;x/.test(tab) && /d1765000000/.test(tab),
    'вкладка: BTC — пустая строка с кнопкой «Задать»; LTC — адрес (экранирован), ожидающая смена с датой и «Отменить»');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
