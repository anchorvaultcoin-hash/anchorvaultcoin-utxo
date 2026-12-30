// ТЕЛЕФОН КАК КОШЕЛЁК (WalletConnect).
//
// Телефон закрыл подключение, сменил счёт или молчит сервер пересылки — человек сразу знает, что случилось и где деньги,
// страница не перезагружается, начатая операция не ждёт ответа вечно.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path'), { EventEmitter } = require('events');
const { ethers } = require('../../desktop/node_modules/ethers');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const fn = (s) => cut(s, '\n}\n') + '\n}\n', J = JSON.stringify, nap = (ms) => new Promise((r) => setTimeout(r, ms));
const A = (n) => ethers.getAddress('0x' + ethers.id('адрес ' + n).slice(26));
const run = (src, env) => new Function('env', `with(env){${src}}`)(env);
const wait = cut('const WC_WAIT=20000', '\n').replace('20000', '60') + '\n';
const pc = wait + fn('function cutAt(job, ms){') + cut('const adrKey=', '\n') + '\n' + cut('let WCD=null, WCD_UP', 'async function rLinkPc(){') + cut('const firstNode=', '\n') + '\n' + fn('function takeWallet(') + fn('function disco(quiet){') + cut('let LOV_N=0;', '\n') + '\n';
const phone = wait + fn('function cutAt(job, ms){') + cut('const WCW={', '\n') + '\n' + fn('async function wcwClient(){') + fn('async function wcwPair(uri){');

// Телефон и библиотека: сеанс, счета, события. o: old — сеанс с прошлого раза, slow — когда появится QR, lib — когда загрузится сама библиотека.
const mk = (o = {}) => {
  const told = [], marks = [], ls = { 'av-wcd': o.old ? '1' : '' }, S = { user: null, mode: '', route: 'ops', trAdv: null }, inits = [], asks = [], el = { lov: 0, haddr: { textContent: '' } };
  const sess = (acc, chain = 1, app = o.app) => ({ peer: { metadata: app ? { name: 'AnchorVaultCoin', description: 'AnchorVaultCoin app — wallet for the panel' } : { name: 'MetaMask Wallet' } }, namespaces: { eip155: { accounts: [].concat(acc).map((a) => `eip155:${chain}:${a.toLowerCase()}`) } } });
  const lib = { init: async (opt) => {
    const pend = []; inits.push(opt); if (o.lib) await nap(o.lib); if (o.libBad) { o.libBad = 0; throw new Error('нет сети'); }
    const ev = new EventEmitter(), p = { session: o.old || null, accounts: o.old ? [o.first || A('телефон')] : [], signer: { client: { metadata: { url: 'file://' } }, request: (q, chain) => { asks.push([q.method, chain]); return o.answer ? o.answer(q) : new Promise((_, no) => pend.push(no)); } },
      on: (n, f) => { ev.on(n, f); }, removeListener: (n, f) => { ev.removeListener(n, f); }, count: () => ev.listenerCount('disconnect'), modal: { closed: 0, close() { this.closed++; if (p.shut) p.shut(); } }, connects: 0,
      connect() { this.connects++; marks.push(`QR ${this.signer.client.metadata.url}`); return new Promise((yes, no) => { p.shut = () => no(new Error('Connection request reset. Please try again.')); if (o.refuse) return no(new Error('User rejected.'));
        if (o.slow !== undefined) setTimeout(() => ev.emit('display_uri', 'wc:…'), o.slow); p.scan = (acc = A('телефон'), chain = 1) => { p.session = sess(acc, chain); p.accounts = [].concat(acc); ev.emit('accountsChanged', p.accounts); yes(p.session); }; if (o.scan !== undefined) setTimeout(() => p.scan(), o.scan); }); },
      disconnect: async () => { p.session = null; }, close: (sly) => { if (!sly) pend.splice(0).forEach((no) => no({ message: 'User disconnected.', code: 6000 })); const end = () => { p.session = undefined; p.accounts = []; ev.emit('disconnect', { code: 6000 }); }; pend.length || sly || o.at0 ? end() : setTimeout(end, 8); }, pick: (...l) => { p.accounts = l; ev.emit('accountsChanged', l); }, ev };
    lib.p = p; return p; } };
  class PhoneSigner { constructor(n, a, wc) { this.node = n; this.address = a; this.wc = wc; } }
  const env = { S, ethers: { ...ethers, Contract: class { constructor(a, b, s) { this.s = s; } } }, C: { CHAIN: o.chain || 1, RPC: 'https://узел' }, WC_PROJECT_ID: 'id', ETH_NET: 'mainnet', NET_CHAIN: { mainnet: 1n }, ABI: [], ERC20: [], PhoneSigner, mainNode: () => ({}),
    createProvider: async () => { if (o.node) await o.node(lib.p); return { n: 1 }; }, wcLib: async () => lib, lsGet: (k, d) => (k in ls ? ls[k] : d), lsSet: (k, v) => { ls[k] = v; }, t: (k) => k, tl: (ru) => ru, uxSub: (x, v) => x + ':' + v.why, perr: (e) => e.message || 'пусто', sh: String,
    toast: (m, k) => told.push(`${k}:${m}`), log: () => {}, route: (r) => { S.route = r; marks.push(r); }, forget: () => marks.push('забыто'), netDotsEth: () => {}, headWallet: (v) => marks.push('шапка ' + (v ? 1 : 0)), $: (i) => el[i] || null, loadRoles: async () => {}, refreshIB: async () => {}, trPollStart: () => {},
    showL: () => { el.lov = env.get(1); }, hideL: (n) => { if (!n || n === env.get(0)) el.lov = 0; }, showWalletSetup: () => marks.push('окно создания кошелька'), setTimeout, clearTimeout, location: { reload: () => marks.push('ПЕРЕЗАГРУЗКА') },
    window: { SecureWallet: { getAddress: async () => ({ address: o.nopc ? '' : A('компьютер') }) } }, connect: async () => { marks.push('кошелёк компьютера'); S.user = A('компьютер'); S.mode = ''; } };
  const P = run(pc + 'env.get=(up)=>(up?++LOV_N:LOV_N); return { wcdConnect, wcdProv, wcdAccs, wcdAsk, wcd: () => WCD, asks: () => WCD_ASK };', env);
  return { ...P, S, ls, told, marks, inits, asked: asks, el, lib, env, o, show: () => env.window.wcdShow(), off: () => env.window.wcdOff() };
};
const live = (acc = A('телефон'), chain = 1) => ({ peer: { metadata: { name: 'MetaMask Wallet' } }, namespaces: { eip155: { accounts: [].concat(acc).map((a) => `eip155:${chain}:${a.toLowerCase()}`) } } });
const isPhone = (k, who = A('телефон')) => k.S.user === who && k.S.mode === 'wc' && k.S.sign.address === who && k.S.vlt.s === k.S.sign;

(async () => {
  // ── 1. QR: сервер молчит, человек не спешит, окно закрыли, нажали дважды ──
  {
    let k = mk(); await k.show(); say(k.told.join() === 'warning:wc_fail:wc_mute' && k.lib.p.modal.closed && !k.el.lov && !k.S.user && !k.ls['av-wcd'], 'QR не появился — сказано, что сервер молчит, пустое окно убрано', J([k.told, k.el.lov]));
    k = mk({ slow: 5, scan: 160 }); await k.show(); say(isPhone(k) && k.told.join() === 'success:wcd_connected' && k.ls['av-wcd'] === '1' && !k.el.lov && k.marks.includes('QR https://anchorvaultcoin.com') && k.el.haddr.textContent.startsWith('📱'), 'QR на экране — сканировать можно не спеша; телефону назван адрес пульта, а не файл', J([k.told, k.marks]));
    k = mk({ slow: 5 }); let job = k.show(); await nap(20); k.lib.p.modal.close(); await job; say(k.told.join() === 'info:op_cancelled' && !k.el.lov && !k.S.user, 'окно с QR закрыли — это отмена, а не ошибка', J(k.told));
    k = mk({ refuse: 1 }); await k.show(); say(k.told.join() === 'warning:wc_fail:User rejected.', 'на телефоне отказали — причина названа', J(k.told));
    k = mk({ slow: 5, scan: 40 }); job = k.show(); await nap(10); k.el.lov = 0; await k.show(); const again = k.el.lov; await job; say(k.inits.length === 1 && k.lib.p.connects === 1 && again && !k.el.lov && k.told.length === 1 && isPhone(k), 'нажали второй раз — подключение одно, окно ожидания вернулось и закрылось', J([k.inits.length, again, k.told]));
    k = mk({ lib: 100, slow: 1, scan: 5 }); await k.show(); const first = k.told.join(); await k.show(); say(first === 'warning:wc_fail:wc_mute' && k.inits.length === 1 && isPhone(k), 'библиотека не соединилась за отведённое время — сказано; следующая попытка ждёт её же, а не заводит вторую', J([k.told, k.inits.length]));
    k = mk({ libBad: 1, slow: 1, scan: 5 }); await k.show(); const bad = k.told.join(); await k.show(); say(bad === 'warning:wc_fail:нет сети' && k.inits.length === 2 && isPhone(k), 'первая попытка сорвалась — вторая проходит', J(k.told));
  }

  // ── 2. телефон закрыл подключение ──
  const up = async (o = {}) => { const k = mk({ slow: 1, scan: 5, ...o }); await k.show(); k.told.length = k.marks.length = 0; return k; };
  {
    let k = await up(); k.lib.p.close(); await nap(20); say(k.told.join() === 'warning:wcd_gone' && k.S.user === A('компьютер') && k.ls['av-wcd'] === '' && k.el.haddr.textContent === '' && !k.marks.includes('ПЕРЕЗАГРУЗКА') && !k.marks.includes('окно создания кошелька'), 'телефон закрыл подключение — сказано, дальше работает кошелёк компьютера, страница на месте', J([k.told, k.marks]));
    k = await up({ nopc: 1 }); k.lib.p.close(); await nap(320); say(k.told.join() === 'warning:wcd_gone' && k.S.user === null && !k.S.mode && k.marks.at(-1) === 'home' && !k.marks.includes('окно создания кошелька'), 'своего кошелька на компьютере нет — главная, без лишних окон', J(k.marks));
    for (const [how, sly] of [['библиотека сперва отказала в запросе, а событие прислала следом', 0], ['пришло только событие', 1]]) {
      k = await up(); let err = ''; const job = k.S.sign.wc.request({ method: 'eth_sendTransaction' }).catch((e) => { err = e.message; }); await nap(5); const n = [k.asks(), k.lib.p.count()]; k.lib.p.close(sly); await Promise.race([job, nap(80)]); await nap(20);
      say(err === 'wcd_gone' && !k.told.length && k.S.user === A('компьютер') && !k.asks() && J(n) === '[1,2]' && k.lib.p.count() === 1, `закрыл, пока ждали подпись (${how}), — операция не ждёт вечно, причина сказана один раз ею самой`, J([err, k.told, n, k.lib.p.count()]));
    }
    k = await up(); k.lib.p.close(); await nap(20); k.told.length = 0; await k.show(); say(isPhone(k) && k.inits.length === 1 && k.lib.p.connects === 2 && k.told.join() === 'success:wcd_connected', 'после этого телефон подключается снова тем же способом', J([k.told, k.inits.length]));
    k = await up({ answer: async (q) => (q.method === 'x' ? 'готово' : Promise.reject(new Error('User rejected.'))) }); const r = await k.S.sign.wc.request({ method: 'x' }), no = await k.S.sign.wc.request({ method: 'y' }).catch((e) => e.message);
    say(r === 'готово' && no === 'User rejected.' && k.asks() === 0 && k.lib.p.count() === 1, 'ответ и отказ телефона доходят как есть, лишних слушателей не остаётся', J([r, no, k.lib.p.count()]));
  }

  // ── 3. сеть и счёт ──
  {
    let k = await up({ answer: async () => 'ок' }); await k.S.sign.wc.request({ method: 'eth_sendTransaction' }); await k.S.sign.wc.request({ method: 'eth_signTypedData_v4' }); say(J(k.asked) === J([['eth_sendTransaction', 'eip155:1'], ['eth_signTypedData_v4', 'eip155:1']]), 'сеть названа в самом запросе: какая выбрана на телефоне, неважно', J(k.asked));
    k = await up(); k.lib.p.pick(A('телефон')); await nap(5); say(isPhone(k) && !k.marks.length && !k.told.length, 'весть о том же счёте ничего не меняет: набранное на странице цело', J([k.marks, k.told]));
    k = await up(); k.lib.p.session = live([A('телефон'), A('второй')]); k.lib.p.pick(A('второй'), A('телефон')); await nap(5); say(isPhone(k, A('второй')) && k.told.length === 1 && k.told[0].startsWith('success:t_connected') && k.marks.at(-1) === 'home' && !k.marks.includes('ПЕРЕЗАГРУЗКА'), 'на телефоне выбрали другой счёт — пульт берёт его без перезагрузки', J([k.S.user, k.told]));
    k = await up(); k.lib.p.pick(A('чужой')); await nap(5); say(isPhone(k), 'счёт, к которому доступа не давали, не берётся', k.S.user);
    const other = mk({ old: live(A('телефон'), 11155111) }); await other.wcdConnect(true); say(other.S.user === A('компьютер') && other.ls['av-wcd'] === '1' && !other.told.length, 'подключение для другой сети не используется и не выдаётся за закрытое', J([other.S.user, other.told]));
    k = mk({ old: live(A('телефон'), 11155111), slow: 1, scan: 5 }); await k.show(); say(isPhone(k) && k.lib.p.connects === 1, '…а кнопка «Показать QR» подключает телефон к этой сети', J(k.told));
  }

  // ── 4. запуск приложения ──
  {
    let k = mk({ old: live() }); const back = await k.wcdConnect(true); say(back && isPhone(k) && !k.lib.p.connects && k.S.route === 'ops' && !k.told.length, 'после перезапуска телефон подключается сам, без QR, на прежнем разделе', J([k.marks, k.told]));
    k = mk({}); k.ls['av-wcd'] = '1'; const none = await k.wcdConnect(true); say(none === false && k.told.join() === 'warning:wcd_gone' && k.ls['av-wcd'] === '' && k.S.user === A('компьютер') && !k.lib.p.connects, 'телефон закрыл подключение, пока приложения не было, — сказано, открыт кошелёк компьютера', J([k.told, k.ls]));
    k = mk({ old: live(), node: async (p) => { p.close(1); } }); await k.wcdConnect(true); say(k.S.user === A('компьютер') && k.told.join() === 'warning:wcd_gone' && k.S.mode === '', 'закрыл в первую секунду запуска — то же самое, без путаницы двух кошельков', J([k.S.user, k.told]));
    k = mk({ old: live(A('т'), 1), app: 1 }); k.o.old.peer.metadata = { name: 'AnchorVaultCoin', description: 'AnchorVaultCoin app — wallet for the panel' }; await k.wcdConnect(true); const ours = k.S.wcApp, mm = await up(); say(ours === true && mm.S.wcApp === false, 'наше приложение отличено от прочих кошельков', J([ours, mm.S.wcApp]));
    k = await up(); k.lib.p.disconnect = () => new Promise(() => {}); k.env.setTimeout = (f) => setTimeout(f, 1); await k.off(); say(k.marks.includes('ПЕРЕЗАГРУЗКА') && k.ls['av-wcd'] === '', '«Отключить телефон» срабатывает, даже если сервер молчит', J(k.marks));
  }

  // ── 5. сторона телефона ──
  {
    const make = (o = {}) => { const told = [], inits = [], heard = [], c = { on: (n) => heard.push(n), core: { pairing: { pair: () => (o.pair ? new Promise(() => {}) : Promise.resolve()) } } };
      const P = run(phone + 'return { wcwClient, wcwPair, WCW };', { WC_PROJECT_ID: 'id', C: { CHAIN: 1 }, wcLib: async () => ({ init: async (x) => { inits.push(x); if (o.hang) await nap(o.hang); if (o.bad) { o.bad = 0; throw new Error('нет сети'); } return { signer: { client: c } }; } }), wcwPaint: () => {}, wcwProposal: () => {}, wcwRequest: () => {}, toast: (m, k) => told.push(`${k}:${m}`), uxSub: (x, v) => x + ':' + v.why, perr: (e) => e.message, t: (k) => k, setTimeout, clearTimeout }); return { ...P, told, inits, heard, c }; };
    let k = make({ hang: 10 }); const two = await Promise.all([k.wcwClient(), k.wcwClient()]); await k.wcwClient(); say(two[0] === k.c && two[1] === k.c && k.inits.length === 1 && k.heard.join() === 'session_proposal,session_request,session_delete', 'раздел открыли, пока телефон соединялся сам, — соединение одно, каждый запрос придёт один раз', J([k.inits.length, k.heard]));
    k = make({ hang: 100 }); const slow = await k.wcwClient().catch((e) => e.message), then = await k.wcwClient(); say(slow === 'wc_mute' && then === k.c && k.inits.length === 1, 'сервер молчит — телефон говорит об этом, а не ждёт без конца', J([slow, k.inits.length]));
    k = make({ bad: 1 }); const e1 = await k.wcwClient().catch((e) => e.message); say(e1 === 'нет сети' && (await k.wcwClient()) === k.c, 'первая попытка сорвалась — вторая проходит', e1);
    k = make({ pair: 1 }); await k.wcwPair('wc:' + 'a'.repeat(64) + '@2?relay-protocol=irn&symKey=1'); say(k.told.at(-1) === 'error:wc_fail:wc_mute', 'QR прочитан, а сервер молчит — сказано', J(k.told));
    say(k.inits[0].telemetryEnabled === false && k.inits[0].showQrModal === false && (html.match(/telemetryEnabled:false/g) || []).length === 2, 'статистика WalletConnect выключена на обеих сторонах');
  }

  const texts = ['wcd_gone', 'wc_mute'].map((k) => new Function('return ' + ((html.match(new RegExp(`^  ${k}:(\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}),$`, 'm')) || [])[1] || 'null'))());
  say(texts.every((x) => x && /[Дд]еньги на месте/.test(x.ru) && /[Mm]oney is in place/.test(x.en) && /资金安然无恙/.test(x.zh) && x.en.length < 160), 'обе вести говорят, что деньги на месте, и помещаются в сообщение', J(texts));
  say((cut('let WCD=null, WCD_UP', 'async function rLinkPc(){').match(/location\.reload/g) || []).length === 1 && /wcdConnect\(true\)\.catch\(e=>toast\(uxSub\(t\('wc_fail'\),\{why:perr\(e\)\}\),'warning',12000\)\)/.test(html), 'страница перезагружается только по кнопке отключения; сорвалось подключение при запуске — сказано');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('СБОЙ ПРОВЕРКИ', e); process.exit(1); });
