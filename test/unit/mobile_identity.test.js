// «Это вы?» перед каждой подписью на телефоне: палец, лицо или код. Нет «да» — нет подписи; отказ, сбой датчика и пропавшее
// окно денег не двигают и человека не запирают. Нативная часть (IdentityCheck) проверяется на подделках Android.
'use strict';
require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm'), { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..'), read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const NATIVE = ['mobile', 'secure-wallet', 'android', 'src', 'main', 'java', 'com', 'anchorvaultcoin', 'securewallet'];
const APP = ['mobile', 'android-src', 'app', 'src', 'main', 'java', 'com', 'anchorvaultcoin', 'wallet'];
const html = read('docs', 'pulse_test_utxo.html'), bridge = read('mobile', 'vault_bridge.js'), texts = require(path.join(ROOT, 'desktop', 'lib', 'texts.js'));
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));

// ── нативная часть ──
function native() {
  if (spawnSync('javac', ['-version']).error) { console.log('     (javac нет — нативная часть проверена только по тексту)'); return; }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'avc-id-'));
  try {
    const src = [...files(path.join(ROOT, 'test', 'android', 'identity')), ...['IdentityCheck.java', 'SignWords.java'].map((f) => path.join(ROOT, ...NATIVE, f))].filter((f) => f.endsWith('.java'));
    const c = spawnSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', out, ...src], { encoding: 'utf8' });
    if (c.status !== 0) return say(false, 'нативная проверка собирается', String(c.stderr).slice(0, 600));
    const r = spawnSync('java', ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-cp', out, 'IdentityCheckTest'], { encoding: 'utf8' }), lines = String(r.stdout).split('\n');
    const bad = lines.filter((l) => l.startsWith('FAIL')), good = lines.filter((l) => l.startsWith('OK'));
    say(r.status === 0 && !bad.length && good.length >= 33 && /^ИТОГ: \d+ пройдено, 0 провалено\.$/m.test(r.stdout),
      `окно «это вы?»: ${good.length} случаев (отказ, датчик, пропавшее окно, два запроса, старый Android)`, bad.join(' | ') || String(r.stderr).slice(0, 400));
    // Названия операций в окне телефона — те же, что в пульте (OPN), на трёх языках.
    const at = html.indexOf('const OPN={'), opn = new Function(html.slice(at, html.indexOf('};', at) + 2) + ' return OPN;')();
    const at2 = html.indexOf('const T712'), T712 = [...html.slice(at2, html.indexOf('};', at2)).matchAll(/^\s*(\w+):\s*\[/gm)].map((m) => m[1]);
    const said = {}; for (const l of lines) { const m = /^WORD (\w+)\|(\w+)\|(.*)$/.exec(l); if (m) (said[m[2]] = said[m[2]] || {})[m[1]] = m[3]; }
    const key = (o) => ({ InitSecureTransfer: 'transferVault' }[o] || o[0].toLowerCase() + o.slice(1)), off = [];
    for (const o of T712) ['ru', 'en', 'zh'].forEach((l, i) => { const want = opn[key(o)] && opn[key(o)][i].split(/[,，]/)[0]; if (!want || (said[o] || {})[l] !== want) off.push(`${o}/${l}: ${(said[o] || {})[l]} ≠ ${want}`); });
    say(T712.length >= 10 && !off.length, `окно телефона называет операцию теми же словами, что пульт (${T712.length} видов, три языка)`, off.join('; '));
    say(said.to.ru === 'Куда: 0xAb⏎Сумма: 1.5 ETH' && said.zero.ru === 'Куда: 0xAb' && said.none.ru === '' && said.odd.ru === '' && said.Unknown.en === 'Unknown',
      'адрес — целиком, ETH — только когда уходит; незнакомая подпись показана как есть');
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}

// ── хранилище ключей: обойти окно нельзя ──
function kotlin() {
  const k = read(...NATIVE, 'SecureWalletPlugin.kt').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const body = (n) => { const i = k.indexOf(`fun ${n}(call: PluginCall)`), j = k.indexOf('\n    @PluginMethod', i); return k.slice(i, j < 0 ? k.indexOf('\n    private fun ', i) : j); };
  const td = body('signTypedData'), tx = body('signTransaction'), rest = k.replace(td, '').replace(tx, '');
  const inside = (b, what) => { const i = b.indexOf(') { asked ->'); return i > 0 && !b.slice(0, i).includes(what) && b.slice(i).includes(what); };
  say([td, tx].every((b) => inside(b, 'loadPrivateKey(') && inside(b, 'Credentials.create(') && (b.match(/confirmed\(call, SignWords\.title\(lang\)/g) || []).length === 1 && !/Thread \{/.test(b))
    && inside(td, 'Sign.signMessage(') && inside(tx, 'TransactionEncoder.signMessage(') && !/Sign\.signMessage\(|TransactionEncoder|encodeDigest/.test(rest),
    'ключ читается и подпись ставится только после «да», другой дороги к подписи нет');
  say(/IdentityCheck\.ask\(activity, title, what, details, object : IdentityCheck\.Done \{\s*override fun yes\(asked: Boolean\) \{ Thread \{ sign\(asked\) \}\.start\(\) \}\s*override fun no\(byPerson: Boolean, why: String\) \{ call\.reject\(why, if \(byPerson\) "CANCELLED" else "IDENTITY"\) \}/.test(k)
    && (k.match(/\bsign\(/g) || []).length === 1, '«нет» только отвечает отказом');
  say(/SignWords\.op\(lang, primaryType\), SignWords\.to\(lang, message\.optString\("to"\), null\)/.test(td) && /SignWords\.tx\(lang\), SignWords\.to\(lang, call\.getString\("to"\), call\.getString\("value"\)\)/.test(tx),
    'что подписывается, окно берёт из самой подписи, а не со слов страницы');
  say(!/setUserAuthenticationRequired|BiometricPrompt|onSuccess/.test(k), 'ключи к отпечатку не привязаны: смена пальца или кода их не стирает');
}

// ── вход, BTC/LTC и сборка ──
function app() {
  const main = read(...APP, 'MainActivity.java'), sec = read(...APP, 'security', 'SecurityPlugin.java'), box = read(...APP, 'watch', 'VaultBoxPlugin.java');
  const enter = main.slice(main.indexOf('    private void enter() {'), main.lastIndexOf('}'));
  say(/showLock\(\);\s*IdentityCheck\.ask\(this, "AnchorVaultCoin", VersionGate\.tr\(/.test(enter) && /yes\(boolean asked\) \{ unlock\(\); \}/.test(enter) && /no\(boolean byPerson, String why\) \{ if \(byPerson\) moveTaskToBack\(true\); \}/.test(enter)
    && !/BiometricPrompt|BiometricManager|\bfinish\(\)/.test(main) && (main.match(/\bunlock\(\)/g) || []).length === 2, 'вход — та же проверка: замок до ответа, открывает только «да», ошибка оставляет замок с кнопкой');
  say(/if \(lock == null \? away > RELOCK_MS : !IdentityCheck\.open\(\)\) enter\(\);/.test(main) && /b\.setOnClickListener\(v -> enter\(\)\);/.test(main) && /super\.onCreate[\s\S]*\n {8}enter\(\);\n {4}\}/.test(main),
    'спрашивает при запуске, после пяти минут в фоне и по кнопке; открытое окно не дублируется, пропавшее кнопку не запирает');
  say(/IdentityCheck\.ask\(getActivity\(\), SignWords\.title\(call\.getString\("lang"\)\), call\.getString\("what"\), call\.getString\("text"\)/.test(sec)
    && /yes\(boolean asked\) \{ JSObject r = new JSObject\(\); r\.put\("asked", asked\); call\.resolve\(r\); \}/.test(sec)
    && /no\(boolean byPerson, String why\) \{ call\.reject\(why, byPerson \? "CANCELLED" : "IDENTITY"\); \}/.test(sec) && /runOnUiThread\(IdentityCheck::sweep\)/.test(sec), 'BTC/LTC спрашивают той же проверкой');
  const all = files(path.join(ROOT, 'mobile', 'android-src', 'app', 'src', 'main')).filter((f) => f.endsWith('.java')).map((f) => fs.readFileSync(f, 'utf8')).join('\n').replace(/\/\*\*[\s\S]*?\*\//g, '');
  say(!/java\.nio\.file|\.readAllBytes\(|java\.util\.stream|String\.join\(/.test(all) && /in\.readFully\(all\)/.test(box) && /byte\[\] all = read\(f\);/.test(box), 'на старых Android записанное хранилище открывается: нет вызовов, которых там не было');
  say(/^\s*minSdkVersion = 23$/m.test(read('mobile', 'android-src', 'variables.gradle')), 'Android 5 не обещаем: держать ключ в защищённом хранилище он не умеет');
  const sh = read('mobile', 'build_apk.sh'), cp = sh.indexOf('; cp "$ROOT/mobile/secure-wallet/android/src/main/java/com/anchorvaultcoin/securewallet/"* "$SW/"');
  say(cp > 0 && cp < sh.indexOf('./gradlew'), 'перед сборкой хранилище ключей берётся из этого репозитория');
}

// ── мост: настоящий vault_bridge.js с подставным телефоном ──
function phone({ lang = 'ru', press = () => 'ok' } = {}) {
  const P = { asked: [], signed: [], toasts: [], windows: [], sweeps: 0, answer: async () => ({ asked: true }), opt: {} };
  const el = () => { const kids = {}, e = { dataset: {}, style: {}, innerHTML: '', isConnected: true, remove() { e.isConnected = false; }, querySelector: (s) => (kids[s] = kids[s] || {}) }; return e; };
  const document = { createElement: el, addEventListener() {}, body: { appendChild(w) {
    const title = (/font-size:15px[^>]*>([^<]*)</.exec(w.innerHTML) || [])[1] || ''; P.windows.push(title);
    setImmediate(() => { const b = w.querySelector(press(title) === 'ok' ? '#m-ok' : '#m-no'); if (b.onclick) b.onclick(); }); } } };
  const sign = (out) => async (a) => { P.asked.push(a); const r = await P.answer(a); P.signed.push(a); return { ...out, ...r }; };
  const plugins = {
    VaultBox: { load: async () => ({ data: '' }), save: async () => {} },
    Watchtower: { status: async () => ({ ok: true, vaults: false }), add: async () => ({}), list: async () => ({ vaults: [] }), owner: async () => {}, eth: async () => {}, remove: async () => {}, fix: async () => {} },
    DeviceSecurity: { scan: async () => ({}), appInfo: async () => ({}), secure: async () => {}, identity: async (a) => { P.asked.push(a); return P.answer(a); }, sweep: async () => { P.sweeps++; } },
    VaultBackup: { save: async () => ({}) },
    SecureWallet: { getAddress: async () => ({ address: null }), importWallet: async () => ({}), signTypedData: sign({ signature: '0x1' }), signTransaction: sign({ rawTransaction: '0x2' }) },
  };
  const svc = { status: () => ({}), list: async () => [], watchAll: async () => ({ events: [] }), ownAddresses: () => new Set() };
  const AVM = { memfs: { setOnChange() {}, snapshot: () => ({}), restore() {}, existsSync: () => false }, E: { setupSigner: { configureSpawn() {} } }, NETWORKS: {}, W: {}, texts, rpc: {},
    createChain: () => ({}), createTeller: () => () => [], createWalletStore: () => ({ list: () => [], getKey: () => { throw new Error('нет'); } }),
    createUtxoService: (o) => { P.opt.utxo = o; return svc; },
    createVaultService: (o) => { P.opt.vault = o; return { ...svc,
      start: async () => { if (!(await o.confirm('Начать вывод из сейфа', 'Начать вывод 0.5 BTC?', '', 'Начать вывод'))) throw Object.assign(new Error('Отменено пользователем'), { code: 'CANCELLED' }); P.signed.push('start'); return {}; },
      cancel: async () => { if (await o.confirm('Отменить вывод', 'Отменить вывод из сейфа?', '', 'Отменить вывод', { sign: false })) P.signed.push('cancel'); return {}; } }; } };
  const window = { AVM, ethers: {}, Capacitor: { registerPlugin: (n) => new Proxy({}, { get: (_, k) => plugins[n][k] || (async () => { throw new Error('не реализовано'); }) }) } };
  const ls = {}, box = { window, document, console: { log() {}, error() {} }, S: { lang }, AV_NET: 'main', toast: (m, k) => P.toasts.push([m, k]), log() {}, navigator: {}, fetch: async () => { throw new Error('сети нет'); },
    localStorage: { getItem: (k) => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = String(v); } }, crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0 };
  vm.runInNewContext(bridge, box);
  window.SecureWallet = window.Capacitor.registerPlugin('SecureWallet'); window.AVBridgeWrap();
  P.window = window; return P;
}
const no = (why) => async () => { throw Object.assign(new Error(why), { code: why === 'closed' ? 'CANCELLED' : 'IDENTITY' }); };
const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
const CYR = /[а-яё]/i, ZH = /[一-鿿]/, VID = { id: '0123456789abcdef' };

async function btc() {
  const P = phone(); await P.window.SecureUtxo.status();
  const { vault, utxo } = P.opt, ask = (...a) => vault.confirm(...a);
  say(vault.confirm === utxo.confirm && await ask('Начать вывод из сейфа', 'Начать вывод 0.5 BTC?', 'Сеть', 'Начать вывод') === true && P.windows.length === 1 && P.asked.length === 1
    && P.asked[0].what === 'Начать вывод из сейфа' && P.asked[0].text === 'Начать вывод 0.5 BTC?' && P.asked[0].lang === 'ru', 'BTC/LTC: сначала окно с условиями, потом «это вы?» с названием операции', JSON.stringify(P.asked));
  say(await ask('Отменить вывод', 'Отменить вывод из сейфа?', '', 'Отменить вывод', { sign: false }) === true && P.asked.length === 1, 'готовая отмена вывода уходит без пальца');
  say(await ask('Отправка BTC', 'Отправить?', '', 'Отправить', {}) === true && P.asked.length === 2 && await ask('Отправка BTC', 'Отправить?', '', 'Отправить', { sign: true }) === true && P.asked.length === 3,
    'не сказано прямо, что подписи нет, — спрашиваем');
  P.answer = no('closed'); say(await ask('Начать вывод из сейфа', 'x', '', 'ок') === false && !P.toasts.length, 'человек закрыл окно телефона — то же, что «Отмена»');
  const Q = phone({ press: () => 'no' }); await Q.window.SecureUtxo.status();
  say(await Q.opt.vault.confirm('Начать вывод из сейфа', 'x', '', 'ок') === false && !Q.asked.length, 'нажали «Отмена» в пульте — телефон ничего не спрашивает');
  const seen = [];
  for (const lang of ['ru', 'en', 'zh']) for (const why of ['busy', 'lost', 'away', 'timeout', 'lockout', 'error', 'что-то новое', 'constructor']) {
    const X = phone({ lang }); await X.window.SecureUtxo.status(); X.answer = no(why);
    const e = await caught(X.window.SecureVault.start(VID)), m = e ? e.message : '';
    const calm = { ru: /деньги на месте|Ответьте в том окне/i, en: /your money is in place|Answer in that window/i, zh: /资金仍在原处|请先在该窗口中完成/ }[lang];
    const step = { ru: /кнопку ещё раз/, en: /press the button again/i, zh: /再次点击按钮/ }[lang];
    if (!e || e.code !== 'IDENTITY' || X.signed.length || !calm.test(m) || !step.test(m) || m.length > 160 || (lang === 'ru') !== CYR.test(m) || (lang === 'zh') !== ZH.test(m)) seen.push(`${lang}/${why} (${m.length}): ${m}`);
  }
  say(!seen.length, 'сбой проверки: вывод не начат, сказано, что деньги на месте, и что сделать — на трёх языках', seen.join(' | '));
  const N = phone(); await N.window.SecureUtxo.status(); N.answer = async () => ({ asked: false });
  say(await N.opt.vault.confirm('Начать вывод из сейфа', 'x', '', 'ок') === true && await N.opt.vault.confirm('Начать вывод из сейфа', 'x', '', 'ок') === true
    && N.toasts.length === 1 && /блокировку экрана/.test(N.toasts[0][0]) && N.toasts[0][1] === 'warning', 'телефон без блокировки: деньги не заперты, совет поставить её — один раз');
  const old = phone(); await old.window.SecureUtxo.status(); old.answer = async () => { throw new Error('"DeviceSecurity.identity()" is not implemented on android'); };
  say((await caught(old.window.SecureVault.start(VID))) !== null && !old.signed.length, 'телефон не умеет спросить вовсе — подписи нет');
  // Окно пропало молча: операция ждёт его, но следующая (отмена вывода) не должна ждать вечно.
  const W = phone(); await W.window.SecureUtxo.status(); let drop = null;
  W.answer = () => new Promise((_, rej) => { drop = () => rej(Object.assign(new Error('lost'), { code: 'IDENTITY' })); });
  const calmly = W.window.SecureVault.cancel(VID); await calmly; const before = W.sweeps;
  const first = caught(W.window.SecureVault.start(VID)); for (let i = 0; i < 50 && !drop; i++) await new Promise((r) => setImmediate(r));
  const second = W.window.SecureVault.cancel(VID), asked = W.sweeps; drop(); const e1 = await first; await second;
  say(before === 0 && asked === 1 && e1 && e1.code === 'IDENTITY' && W.signed.join() === 'cancel,cancel', 'пропавшее окно не запирает отмену вывода: новое нажатие просит телефон проверить, есть ли оно ещё', `${before} ${asked} ${W.signed}`);
}

async function eth() {
  const P = phone({ lang: 'en' }), SW = P.window.SecureWallet, r = await SW.signTypedData({ walletId: 'main', primaryType: 'Withdraw' }), t = await SW.signTransaction({ walletId: 'owner' });
  say(r.signature === '0x1' && t.rawTransaction === '0x2' && P.asked.every((a) => a.lang === 'en') && P.asked[0].walletId === 'main' && !P.windows.length, 'Ethereum: спрашивает само хранилище ключей, на языке пульта');
  const out = [];
  for (const [why, code] of [['closed', 'CANCELLED'], ['lost', 'IDENTITY'], ['lockout', 'IDENTITY']]) for (const f of ['signTypedData', 'signTransaction']) {
    const X = phone(); X.answer = no(why); const e = await caught(X.window.SecureWallet[f]({ walletId: 'main' }));
    if (!e || e.code !== code || X.signed.length || /lost|lockout|closed/.test(e.message) || (code === 'CANCELLED' && e.message !== 'Отменено.')) out.push(`${f}/${why}: ${e && e.code} ${e && e.message}`);
  }
  say(!out.length, 'отказ — тихая «Отмена», сбой — понятные слова; подписи нет', out.join(' | '));
  const X = phone(); X.answer = async () => { throw new Error('Signing failed: x'); };
  const e = await caught(X.window.SecureWallet.signTypedData({})); say(e && /Signing failed/.test(e.message) && !e.code, 'другая ошибка подписи доходит как была');
}

// ── страница: пока человек не приложил палец, операция не считается ушедшей ──
async function page() {
  const cut = (a, b) => { const i = html.indexOf(a); if (i < 0) throw new Error('нет места: ' + a); return html.slice(i, html.indexOf(b, i) + b.length); };
  const make = (sign) => {
    const log = [], op = { name: 'Вывод' };
    const run = new Function('window', 'ethers', 'log', 'op', `const GAS_BIG=10n**30n, cdlg=async()=>true, t=(k)=>k, ethMax=String, NET_CHAIN={main:1}, ETH_NET='main', RAW_TX=new Map(), lsGet=()=>'', lsSet=()=>{},
      pendGet=()=>null, pendNote=()=>log.push('запись'), pendSet=()=>{}, toast=()=>{}, $=()=>({}); let OP_NOW=op;
      ${cut('function opGo(op,where){', '\n')}
      class X { constructor(){ this.address='0x1'; this.walletId='owner'; } ${cut('  async signAndSend(tx, nonce', '\n  }\n')} async broadcast(){ log.push('сеть '+op.gone); } }
      return new X().signAndSend({ to:'0x2', data:'0x' }, 1, 21000n, { maxFee:1n, prio:1n }, true, op);`);
    const window = { SecureWallet: { signTransaction: async () => { log.push('палец ' + op.gone); await sign(op); return { rawTransaction: '0x' }; } } };
    return { log, op, run: () => run(window, { Transaction: { from: () => ({ hash: '0xh' }) }, TransactionResponse: class {} }, log, op) };
  };
  const a = make(async () => {}); await a.run(); say(a.log.join() === 'палец undefined,запись,сеть net', 'операция помечена ушедшей только после подписи', a.log.join());
  const b = make(async () => { throw Object.assign(new Error('Отменено.'), { code: 'CANCELLED' }); }), e = await caught(b.run());
  say(e && e.code === 'CANCELLED' && !b.op.gone && b.log.join() === 'палец undefined', 'отказ: в сеть ничего не ушло, и пульт так и считает', b.log.join());
  const c = make(async (op) => { op.off = true; }), e2 = await caught(c.run());
  say(e2 && /denied/.test(e2.message) && !c.op.gone && c.log.length === 1, '«Отмена» нажата, пока спрашивал телефон, — подписанное не отправляется', c.log.join());
  // txc: отказ человека — спокойное сообщение, сбой — ошибка.
  const told = async (err) => {
    const out = [];
    const F = new Function('out', 'err', `const apBlocked=()=>false, confirmTx=async()=>{}, txDetails=()=>'', t=(k)=>k, checkGas=async()=>true, showL=()=>{}, hideL=()=>{}, log=(m,k)=>out.push('журнал '+k), toast=(m,k)=>out.push(k+': '+m), perr=(e)=>e.message, S={}, setTimeout=(f)=>f(),
      $=()=>({}), console={error:()=>out.push('консоль')}; let LOV_N=1, OP_NOW=null; ${cut('const vlCancelled=(e)=>', '\n')} ${cut('async function txc(', '\n}\n')} return txc('Вывод', async()=>{ throw err; }, false);`);
    await F(out, err); return out.filter((x) => x !== 'журнал undefined').join();
  };
  const calm = await told(Object.assign(new Error('Отменено.'), { code: 'CANCELLED' })), loud = await told(new Error('сломалось'));
  say(calm === 'info: Отменено.,журнал warning' && loud === 'error: сломалось,журнал error,консоль', 'палец не приложили — «Отменено», а не красная ошибка', `${calm} / ${loud}`);
}

// ── сервисы: где телефон не спрашивают ──
function marks() {
  const free = [];
  for (const f of ['vault_service.js', 'utxo_service.js']) {
    const s = read('desktop', 'lib', f);
    for (const m of s.matchAll(/await confirm\(/g)) {
      const from = m.index + m[0].length; let i = from, d = 1, q = '';
      for (; d && i < s.length; i++) { const c = s[i]; if (q) { if (c === '\\') i++; else if (c === q) q = ''; } else if (c === "'" || c === '`' || c === '"') q = c; else if (c === '(') d++; else if (c === ')') d--; }
      const call = s.slice(from, i - 1).trim(); if (/\{ sign: false \}$/.test(call)) free.push((/^'([^']+)'/.exec(call) || [])[1]);
    }
  }
  say(JSON.stringify(free.sort()) === JSON.stringify(['Выход из кошелька BTC/LTC', 'Замена кошелька BTC/LTC', 'Отменить вывод', 'Проверьте аварийный адрес']),
    'без пальца — только там, где подписи нет: отмена вывода, вопрос об адресе перед пополнением, выход и замена кошелька', free.join(', '));
}

(async () => { native(); kotlin(); app(); marks(); await btc(); await eth(); await page(); })()
  .catch((e) => say(false, 'тест оборвался', e.stack))
  .then(() => { console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(fail ? 1 : 0); });
