// ПАНЕЛИ CREATOR И GUARDIAN. Перед отправкой видно, что именно подписывают: сумма, кому, какой токен, что изменится.
// Запущенные передачи ролей видны все сразу, и каждую Creator может отменить.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path'), vm = require('vm');
const { ethers } = require('../../desktop/node_modules/ethers');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const fn = (s) => cut(s, '\n}\n') + '\n}\n', op = (n) => cut(`window.${n}=`, '\n};\n') + '\n};\n', line = (s) => cut(s, '\n') + '\n', J = JSON.stringify;
const I18N = new Function('return {' + html.match(/^  (?:gd_\w+|guardian_\w+|status_paused|status_active|ib_status|txc_op|txc_addr):\{.*\},$/gm).join('\n') + '}')();
const has = (n) => html.includes(n);

const A = (n) => ethers.getAddress('0x' + String(n).repeat(40)), me = A(1), other = A(2), stranger = A(3), dai = A(4), Z = ethers.ZeroAddress, NOW = 1_800_000_000, DAY = 86400;
const src = [fn('async function loadPendingRole('), fn('function renderPendingRole('), has('async function crReq(') ? fn('async function crReq(') : '', cut('function txDetails(', '\n}\n') + '\n}\n', fn('async function doneGo('), fn('async function rGuardian('),
  ...'dRCFT dRRVT dW1 dX1 dWAll dAddReg dATk dRTk dSWB dCCT'.split(' ').map(op), has('window.dCGT=') ? op('dCGT') : 'window.dCGT=async()=>{};\n', op('dAG'), ...'dUP dRP dEP dCP dExP'.split(' ').map((n) => line(`window.${n}=`)), line('const soft=')].join('\n');

/* Страница без браузера: контракт, вопросы и отправка — подставные; каждая отправка записывает, что показали человеку. */
function mk({ lang = 'ru', yes = true, sent = true, chain = {}, val = {} } = {}) {
  const el = (id) => ({ id, innerHTML: '', cls: new Set(['hidden']), classList: { add() {}, remove() {} } });
  const box = { prole: el('prole'), page: el('page') }, log = { tx: [], ask: [], go: [], toast: [], call: [] };
  const read = { pendingCreator: Z, pendingGuardian: Z, creatorshipRequestedAt: 0n, guardianshipRequestedAt: 0n, CREATOR_COOLDOWN: BigInt(7 * DAY), GUARDIAN_COOLDOWN: BigInt(2 * DAY), paused: false, pauseTimestamp: 0n,
    creatorWithdrawalTo: Z, creatorWithdrawalAmount: 0n, creatorWithdrawalUnlock: 0n, reserveWithdrawalTo: Z, reserveWithdrawalAmount: 0n, reserveWithdrawalUnlock: 0n, ...chain };
  const vlt = new Proxy({}, { get: (_, k) => async (...a) => { log.call.push(k); if (!(k in read)) return `${k}(${a.map(String).join()})`; const v = typeof read[k] === 'function' ? read[k](...a) : read[k]; if (v instanceof Error) throw v; return v; } });
  const w = {}, c = { window: w, ethers, S: { user: me, isCr: true, isGd: true, lang, vlt, paused: undefined }, C: { ANCR: A(9) }, DAY_S: DAY, PROLE_TIMER: null, setInterval: () => 1, clearInterval() {}, Promise, Number, String, BigInt, Object, Error, parseInt, ERC20: [], console,
    $: (id) => box[id] || (id in val ? { value: val[id] } : null), E: (s) => String(s).replace(/</g, '&lt;'), t: (k) => (I18N[k] ? I18N[k][lang] : k), tl: (r, e, z) => ({ ru: r, en: e, zh: z }[lang]), fu: (v, d = 18) => ethers.formatUnits(v, d), tr: (s) => s,
    fd: (ts) => 'дата ' + ts, fmtWhen: (ts) => 'дата ' + ts, fmtLeft: (s) => Math.ceil(s / DAY) + ' дн', chainNow: () => NOW, netClock: async () => {}, netErr: (e) => e.message === 'сети нет', uiBusy: () => false,
    allTokens: () => ({ DAI: { address: dai, decimals: 18, symbol: 'DAI' } }), tokByAddr: () => ({ symbol: 'DAI' }), syncChainTokens: async () => {}, refreshIB: async () => {}, loadRoles: async () => { log.go.push('роли'); }, route: (n) => { log.go.push(n); }, toast: (m) => log.toast.push(m),
    cdlg: async (h, b) => { log.ask.push(`${h} | ${b}`); return yes; }, txc: async (name, p, d) => { const did = await p(); log.tx.push({ name, did, d: String(d || '').replace(/<\/div>/g, '; ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') }); return sent ? { hash: '0x1' } : null; } };
  if (val.erc) c.ethers = { ...ethers, Contract: class { constructor() { return val.erc; } } };
  vm.createContext(c); vm.runInContext(src, c);
  return { c, w, log, box, text: (id) => box[id].innerHTML };
}

(async () => {
  // ── 1. передача ролей ──
  {
    const both = { pendingCreator: other, pendingGuardian: stranger, creatorshipRequestedAt: BigInt(NOW - DAY), guardianshipRequestedAt: BigInt(NOW - 3 * DAY) };
    let k = mk({ chain: both }); await k.c.loadPendingRole(me, A(5)); let s = k.text('prole');
    say(s.includes(other) && s.includes(stranger) && s.includes('dCCT()') && s.includes('dCGT()'), 'Creator передаёт обе роли — видны обе передачи, у каждой своя кнопка отмены', s.slice(0, 300));
    say(/6 дн/.test(s) && /Срок ожидания прошёл/.test(s) && /остаётесь Creator/.test(s) && /Guardian остаётся прежним/.test(s), 'у каждой передачи свой срок и кто остаётся в роли до приёма', s.slice(0, 300));
    k = mk({ chain: { ...both, pendingGuardian: me } }); await k.c.loadPendingRole(me, A(5)); s = k.text('prole'); say(s.includes('dAG()') && s.includes('dCCT()') && s.includes('dCGT()'), 'роль Guardian передают самому Creator — он может и принять её, и отменить передачу', s.slice(0, 300));
    k = mk({ chain: both }); k.c.S.isCr = false; k.c.S.user = other; await k.c.loadPendingRole(me, A(5)); s = k.text('prole'); say(/Вам передают роль Creator/.test(s) && /disabled/.test(s) && !/dCCT|dCGT/.test(s), 'получатель до срока видит дату, нажать нечего, чужую передачу отменить не предлагают', s.slice(0, 300));
    k = mk({ chain: both }); k.c.S.isCr = false; k.c.S.user = A(7); await k.c.loadPendingRole(me, A(5)); say(k.text('prole') === '' && k.c.S.pend === null, 'остальные пользователи о передаче ролей ничего не видят');
    for (const lang of ['en', 'zh']) { k = mk({ lang, chain: both }); await k.c.loadPendingRole(me, A(5)); say(!/[а-яё]/i.test(k.text('prole').replace(/дата \d+|\d+ дн/g, '')), `передача ролей: на языке ${lang} нет русских слов`, k.text('prole').slice(0, 400)); }
    k = mk(); await k.w.dCGT(); say(k.log.tx.length === 1 && k.log.tx[0].did === 'cancelGuardianshipTransfer()' && k.log.go.includes('роли') && k.log.ask.length === 1, 'отмена передачи роли Guardian: вопрос, отправка, роли перечитаны', J(k.log));
    k = mk({ yes: false }); await k.w.dCGT(); say(!k.log.tx.length, 'ответили «нет» — ничего не отправлено', J(k.log));
    say(/dCGT:\(\)=>dCGT/.test(html) && / dCGT /.test(cut('const OPS', '.split(')), 'новая кнопка включена в список действий и защищена от второго нажатия');
  }

  // ── 2. комиссии и резерв: сумма и кому ──
  {
    const V = { cfa_DAI: other, cfv_DAI: '12.5', rva_DAI: stranger, rvv_DAI: '7' }, req = { creatorWithdrawalTo: other, creatorWithdrawalAmount: 5n * 10n ** 18n, creatorWithdrawalUnlock: BigInt(NOW - 1), reserveWithdrawalTo: stranger, reserveWithdrawalAmount: 9n * 10n ** 18n, reserveWithdrawalUnlock: BigInt(NOW - 1) };
    let k = mk({ val: V }); await k.w.dRCFT('DAI'); await k.w.dRRVT('DAI'); let [a, b] = k.log.tx;
    say([a, b].every((x) => /через 7 дней/.test(x.d) && x.d.includes(dai)) && a.d.includes('12.5 DAI') && a.d.includes(other) && b.d.includes('7.0 DAI') && b.d.includes(stranger), 'заявка на комиссии и резерв: видно токен, сумму, получателя и срок', J(k.log.tx));
    k = mk({ chain: req }); await k.w.dW1('cf', 'DAI'); await k.w.dW1('rv', 'DAI'); await k.w.dX1('cf', 'DAI'); await k.w.dX1('rv', 'DAI'); const d = k.log.tx;
    say(d.length === 4 && [0, 2].every((i) => d[i].d.includes('5.0 DAI') && d[i].d.includes(other)) && [1, 3].every((i) => d[i].d.includes('9.0 DAI') && d[i].d.includes(stranger)), '«Забрать» и «Отменить заявку»: сумма и получатель взяты из контракта, комиссии с резервом не перепутаны', J(d));
    k = mk({ chain: req }); await k.w.dWAll(); say(k.log.tx.length === 2 && k.log.tx[0].d.includes('5.0 DAI') && k.log.tx[1].d.includes('9.0 DAI'), '«Забрать всё»: у каждой отправки своя сумма и получатель', J(k.log.tx));
    k = mk({ chain: { ...req, creatorWithdrawalTo: new Error('сети нет') } }); await k.w.dW1('cf', 'DAI'); say(k.log.tx.length === 1 && k.log.tx[0].d.includes(dai) && !/Сумма|Кому/.test(k.log.tx[0].d), 'сеть не ответила — суммы и получателя не выдумываем', J(k.log.tx));
  }

  // ── 3. токены, бонус, пауза ──
  {
    const long = '<b>' + 'Ы'.repeat(80), erc = { decimals: async () => 8n, symbol: async () => long };
    let k = mk({ val: { ctk: stranger, erc } }); await k.w.dATk(); say(k.log.tx.length === 1 && k.log.tx[0].d.includes(stranger) && /Знаков после запятой 8/.test(k.log.tx[0].d) && k.log.tx[0].d.includes('&lt;b>') && !k.log.tx[0].d.includes('Ы'.repeat(41)), 'новый токен: имя, адрес и число знаков; чужое имя обрезано и не попадает в страницу разметкой', J(k.log.tx));
    k = mk({ val: { ctk: stranger, erc: { decimals: async () => 18n, symbol: async () => { throw new Error('нет имени'); } } } }); await k.w.dATk(); say(k.log.tx.length === 1 && /без названия/.test(k.log.tx[0].d), 'токен без имени так и назван', J(k.log.tx));
    k = mk({ val: { ctk: dai } }); await k.w.dRTk(); await k.w.dAddReg('DAI'); say(/Открытые сейфы работают как прежде/.test(k.log.tx[0].d) && k.log.tx.every((x) => x.d.includes(dai) && x.d.includes('DAI')), 'снять и вернуть токен: какой именно и что станет с открытыми сейфами', J(k.log.tx));
    k = mk({ val: { wba: '0.005', wbm2: '100' } }); await k.w.dSWB(); say(/0\.005 ANCR/.test(k.log.tx[0].d) && /не больше 100/.test(k.log.tx[0].d), 'бонус: размер и число выдач', J(k.log.tx));
    k = mk(); k.c.S.paused = true; await k.w.dUP(); say(/Снова можно открывать/.test(k.log.tx[0].d) && k.c.S.paused === false && k.log.go.includes('creator'), 'снять паузу: сказано, что изменится, панель перерисована', J(k.log));
  }

  // ── 4. Guardian ──
  for (const lang of ['ru', 'en', 'zh']) {
    const wait = { ru: 'Включить её можно с дата', en: 'It can be started from дата', zh: '可从 дата' }[lang], due = { ru: 'уже можно включить', en: 'can be started now', zh: '现在即可执行' }[lang];
    let k = mk({ lang, chain: { pauseTimestamp: BigInt(NOW + DAY) } }); await k.c.rGuardian(); say(k.text('page').includes(wait) && k.text('page').includes(String(NOW + DAY)) && !k.text('page').includes(due), `${lang}: паузу запросили — видно, с какого дня её можно включить`, k.text('page').slice(300, 900));
    k = mk({ lang, chain: { pauseTimestamp: BigInt(NOW - 5) } }); await k.c.rGuardian(); say(k.text('page').includes(due), `${lang}: срок вышел — сказано, что паузу уже можно включить`);
    k = mk({ lang }); await k.c.rGuardian(); say(!k.text('page').includes('gd-req'), `${lang}: паузу не запрашивали — лишней строки нет`);
    k = mk({ lang }); const ops = [['dRP', 'requestPause()', 'gd_do_req'], ['dEP', 'emergencyPause()', 'gd_do_on'], ['dCP', 'cancelPauseRequest()', 'gd_do_off'], ['dExP', 'executePause()', 'gd_do_on']];
    for (const [f] of ops) await k.w[f]();
    say(ops.every(([, did, key], i) => k.log.tx[i].did === did && k.log.tx[i].d.includes(I18N[key][lang])) && k.log.ask.length === 3 && k.log.ask.every((q) => q.includes(I18N.guardian_note[lang])), `${lang}: у каждой кнопки сказано, что произойдёт, и что на паузе вывод работает`, J([k.log.tx, k.log.ask]));
    say(k.log.go.filter((x) => x === 'guardian').length === 4 && k.c.S.paused === true, `${lang}: после отправки панель перерисована`, J(k.log.go));
  }
  { const k = mk({ chain: { paused: new Error('сети нет') } }); const r = await k.c.rGuardian().then(() => 'нарисовано', (e) => e.message); say(r === 'сети нет' && !/Активен|Активно/.test(k.text('page')), 'сеть молчит — «паузы нет» не утверждаем', J(r)); }
  { const k = mk({ sent: false }); await k.w.dEP(); say(k.c.S.paused === undefined && !k.log.go.length, 'отправка не удалась — пауза включённой не считается', J(k.log.go)); }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('СБОЙ ПРОВЕРКИ', e); process.exit(1); });
