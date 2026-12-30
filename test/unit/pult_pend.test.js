// ОТПРАВЛЕННАЯ ОПЕРАЦИЯ И ПЕРЕМЕНЫ В СЕЙФЕ.
//
// Приложение закрыли, пока сеть не подтвердила операцию: после запуска видно, что она в пути, и её не отправляют второй раз.
// Деньги ушли или ключи сменились не отсюда — человек узнаёт сразу, а сбой узла за кражу не принимается.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const { ethers } = require('../../desktop/node_modules/ethers');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const J = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
const fn = (s) => cut(s, '\n}\n') + '\n}\n';
const A = (n) => ethers.getAddress('0x' + ethers.id('адрес ' + n).slice(26)), H = (n) => ethers.id('операция ' + n);
const run = (src, env) => new Function('env', `with(env){${src}}`)(env);
const down = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), tick = () => new Promise((r) => setImmediate(r)), nap = (ms) => new Promise((r) => setTimeout(r, ms));
const head = 'const RPC_LATE_MS=5, RPC_CUT_MS=40;' + cut('const adrKey=', '\n') + '\n' + cut('function cutAt(', '// Узел ответил, но не по делу') + cut('/* Один вопрос нескольким узлам.', 'const ethMax=');
const parts = head + cut('/* ── Отправленная операция ──', '/* Ждём включения в блок по нескольким узлам');

// Узел: h — высота, rc — квитанция, tx — операция, cnt — счётчик, v — сейф.
const node = (x = {}) => { const say_ = (v) => async () => { if (x.dead) throw down(); return typeof v === 'function' ? v() : v; }; return { x, getTransactionReceipt: say_(() => x.rc || null), getTransaction: say_(() => x.tx || null), getTransactionCount: say_(() => x.cnt || 0), getBlockNumber: say_(() => x.h || 100) }; };
const mk = (nodes = [], o = {}) => {
  const ls = o.ls || {}, told = [], bell = [], bar = { innerHTML: '', off: true, n: 0, classList: { toggle: (_c, v) => { bar.off = v; } } }, lov = { on: false, classList: { contains: () => lov.on } };
  const S = { user: A('я'), lang: 'ru', route: 'ops', prov: {}, ...o.S }, marks = [], asked = [];
  class Contract {
    constructor(_a, _b, p) { this.x = p.x; }
    async getVaultCore(u, id) { await tick(); if (this.x.dead) throw down(); if (o.reads) o.reads.push(id); const v = (this.x.v || {})[id]; if (!v) throw Object.assign(new Error('revert'), { gone: 1 }); return [BigInt(id), v.tok || A('токен'), v.a, BigInt(v.st || 0), 1n]; }
    async getVaultAuth(u, id) { const v = (this.x.v || {})[id]; if (!v) throw Object.assign(new Error('revert'), { gone: 1 }); return [1n, v.m || A('к1'), v.r || A('к2')]; }
  }
  const env = { S, ethers: { ...ethers, Contract }, C: { CONTRACT: A('контракт'), CHAIN: 1, EXP: 'https://etherscan.io' }, ABI: [], lsGet: (k, d) => (k in ls ? ls[k] : d), lsSet: (k, v) => { ls[k] = String(v); }, ensureRpcPool: async () => {}, ethNodes: () => nodes,
    $: (i) => (i === 'pnw' ? bar : i === 'lov' ? lov : {}), E: String, t: (k) => k, tl: (ru) => ru, toast: (m, k) => told.push(`${k}:${m}`), notify: (k, ti, tx, key) => bell.push([k, ti, tx, key]), tr: String, fu: (v, d) => ethers.formatUnits(v, d),
    tokByAddr: (a) => (a === A('токен') ? { symbol: 'ANCR', decimals: 0 } : null), errName: (e) => (e.gone ? 'BadVaultId' : ''), uiBusy: () => !!S.busy, route: (r) => marks.push(r), cdlg: async (ti, b, yes, no) => { asked.push([ti, b, yes, no]); return !!o.yes; },
    refreshIB: async () => { marks.push('шапка'); P.pendTick(); await (P.PEND.run ? Promise.race([Promise.resolve(), nap(1)]) : null); } };
  const P = run(parts + 'return { PEND, EVW, pendGet, pendSet, pendDrop, pendNote, pendLook, pendBar, pendTick, pendTick0, pendFree, evGet, evOwn, evRest, evSeen, evLook, evWatch, mostSaid };', env);
  return { ...P, S, ls, told, bell, bar, lov, marks, asked, nodes, env };
};
const rc = (h, st = 1, b = 'блок') => ({ hash: H(h), blockHash: b, status: st });

(async () => {
  const me = A('я'), min = 60000, note = (P, x = {}) => P.pendSet(me, { hash: H(1), n: 7, at: Date.now(), name: 'Вывод', lang: 'ru', ...x });

  // ── 1. чем кончилась операция ──
  {
    const look = async (nodes, x = {}) => { const P = mk(nodes.map(node)); note(P, x); return P.pendLook(me, P.pendGet(me)); };
    const got = [await look([{ rc: rc(1) }, { rc: rc(1) }, {}]), await look([{ rc: rc(1, 0) }, { rc: rc(1, 0) }]), await look([{ rc: rc(1) }]),
      await look([{ rc: rc(1) }, {}, {}]), await look([{ rc: rc(1, 1, 'раз') }, { rc: rc(1, 1, 'два') }, {}]), await look([{ rc: rc(1) }, { dead: 1 }, { dead: 1 }])];
    say(got.join() === 'ok,bad,ok,go,go,go', 'прошла или отклонена — когда так говорят двое; одному узлу из нескольких на слово не верим', got.join());
    const age = (m, nodes = [{}, {}, {}]) => look(nodes, { at: Date.now() - m * min }), ages = [await age(1), await age(5), await age(40), await age(40, [{}, { dead: 1 }]), await age(40, [{ tx: { nonce: 7 } }, {}, {}])];
    say(ages.join() === 'go,dark,gone,go,go', 'узлы её не видят: сначала ждём, потом говорим, через полчаса отпускаем; один ответивший узел ничего не решает', ages.join());
    const over = [await look([{ cnt: 8 }, { cnt: 8 }, {}]), await look([{ cnt: 8 }, {}, {}]), await look([{ cnt: 7 }, { cnt: 7 }, { cnt: 7 }]), await look([{ cnt: 8 }, { cnt: 8 }], { n: -1 })];
    say(over.join() === 'over,go,go,go', 'номер занят другой операцией — говорят двое; номер неизвестен — не гадаем', over.join());
    let late = 0; const P = mk([node({ cnt: 8 }), node({ cnt: 8 })]); P.nodes.forEach((n) => { n.getTransactionReceipt = async () => (++late > 2 ? rc(1) : null); }); note(P); const second = await P.pendLook(me, P.pendGet(me));
    const N = mk([node({ tx: { nonce: 12 } }), node(), node()]); note(N, { n: -1 }); await N.pendLook(me, N.pendGet(me));
    say(second === 'ok' && N.pendGet(me).n === 12, 'счётчик ушёл вперёд раньше квитанции — переспросим её; номер операции с телефона узнан у сети', J([second, N.pendGet(me)]));
  }

  // ── 2. полоса и итог после перезапуска ──
  {
    const P = mk([node({ tx: { nonce: 7 } }), node(), node()]); await P.pendTick0(); const empty = P.bar.off && !P.bar.innerHTML; note(P); await P.pendTick0();
    say(empty && !P.bar.off && P.bar.innerHTML.includes('<b>Вывод</b>') && P.bar.innerHTML.includes('pend_bar') && P.bar.innerHTML.includes('/tx/' + H(1)), 'приложение закрывали: после запуска видно, что операция в пути, и ссылка на неё', P.bar.innerHTML);
    P.S.lang = 'en'; await P.pendTick0(); say(!P.bar.innerHTML.includes('Вывод') && P.bar.innerHTML.includes('pend_bar'), 'язык сменили — название на прежнем языке не показано', P.bar.innerHTML);
    P.PEND.mine.add(H(1)); P.lov.on = true; await P.pendTick0(); const under = P.bar.innerHTML; P.lov.on = false; await P.pendTick0(); say(under === '' && P.bar.innerHTML.includes('pend_bar'), 'окно ожидания открыто — полосы нет; окно скрыли — полоса на его месте', J([under, P.bar.innerHTML]));
    const end = async (nodes, x, S) => { const Q = mk(nodes.map(node), { S }); note(Q, x); await Q.pendTick0(); return Q; };
    const good = await end([{ rc: rc(1) }, { rc: rc(1) }]), bad = await end([{ rc: rc(1, 0) }, { rc: rc(1, 0) }]), gone = await end([{}, {}], { at: Date.now() - 40 * min }), busy = await end([{ rc: rc(1) }, { rc: rc(1) }], {}, { busy: 1 });
    say(good.told.join() === 'success:✓ Вывод' && good.marks.join() === 'шапка,ops' && !good.pendGet(me) && good.bar.off, 'прошла — итог показан один раз, раздел перечитан', J([good.told, good.marks]));
    say(bad.told.join() === 'error:Вывод: tx_reverted' && gone.told.join() === 'warning:Вывод: pend_gone' && !gone.pendGet(me), 'отклонена или потерялась — сказано прямо', J([bad.told, gone.told]));
    say(busy.marks.join() === 'шапка' && busy.told.length === 1, 'человек заполняет форму — раздел под ним не перерисован', J(busy.marks));
    const O = mk([node({ cnt: 8 }), node({ cnt: 8 })]); note(O); await O.pendTick0(); const first = [O.told.length, O.bar.off]; await O.pendTick0(); say(J(first) === '[0,false]' && O.told.join() === 'warning:tx_replaced' && !O.pendGet(me), 'вместо неё прошла другая — сказано со второго раза: узлы могли отстать', J([first, O.told]));
    const W = mk([node({ rc: rc(1) }), node({ rc: rc(1) })]); note(W); const job = W.pendTick0(); W.S.user = A('другой'); await job; say(!W.told.length && !!W.pendGet(me), 'кошелёк сменили, пока спрашивали сеть, — чужой итог не показан');
    const D = mk([node({ rc: rc(1) }), node({ rc: rc(1) })]); note(D); D.pendTick(); await nap(30); say(!D.PEND.run && D.told.length === 1, 'обновление шапки изнутри не ждёт само себя', J([!!D.PEND.run, D.told]));
    const X = mk([], { ls: {} }); X.pendSet(me, { hash: 'не номер', at: Date.now() }); const junk = X.pendGet(me); note(X, { at: Date.now() - 25 * 60 * min }); say(junk === null && X.pendGet(me) === null, 'испорченная или вчерашняя запись не показывается');
  }

  // ── 3. отправка: запись появляется до ответа сети, отказ возвращает прежнюю ──
  {
    const key = ethers.Wallet.createRandom(), raw = await key.signTransaction({ to: A('контракт'), data: '0x', value: 0n, chainId: 1, nonce: 7, gasLimit: 100000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n, type: 2 }), hash = ethers.keccak256(raw), u = key.address;
    const src = parts + cut('let OP_NOW=null;', '/* Пока пульт сверяется с сетью') + cut('const RAW_TX =', '\n') + '\n' + cut('class SecureWalletSigner {', '\n}\n') + '\n}\n' + cut('class PhoneSigner extends SecureWalletSigner {', '\n}\n') + '\n}\nreturn { SecureWalletSigner, PhoneSigner, pendGet, pendSet, setOp: (x) => { OP_NOW = x; } };';
    const go = (o = {}) => { const M = mk([node({ tx: { nonce: 7 } }), node({ tx: { nonce: 7 } })], { S: { user: u }, yes: o.yes }); const env = { ...M.env, NET_CHAIN: { mainnet: 1n }, ETH_NET: 'mainnet', GAS_BIG: 10n ** 30n, ethDown: down, isRevert: () => false, perr: String, window: { SecureWallet: { signTransaction: async () => ({ signedTx: raw }) } } }; return { M, ...run(src, env) }; };
    const send = async (o = {}) => { const G = go(o), s = new G.SecureWalletSigner({}, u); if (o.was) G.pendSet(u, o.was); let mid = null, err = ''; s.broadcast = async () => { mid = G.pendGet(u); if (o.no) throw Object.assign(new Error('отказ'), o.no); };
      await s.signAndSend({ to: A('контракт') }, 7n, 100000n, { maxFee: 4n, prio: 1n }, true, o.op).catch((e) => { err = e.message; }); return { mid, now: G.pendGet(u), err, own: !!M_own(G.M, u) }; };
    const M_own = (M, who) => M.evGet(who).own;
    const a = await send({ op: { name: 'Пополнение' } }); say(a.mid && a.mid.hash === hash && a.mid.n === 7 && a.mid.name === 'Пополнение' && a.now.hash === hash && a.own, 'номер операции записан до ответа сети: закрой приложение сразу, и она не потеряется', J(a));
    const was = { hash: H('прежняя'), n: 7, at: Date.now(), name: 'Вывод', lang: 'ru' }, no = await send({ was, no: { code: 'INSUFFICIENT_FUNDS' } }), lost = await send({ was, no: { unsure: true } });
    say(no.err === 'отказ' && no.now.hash === was.hash, 'сеть операцию не взяла — запись о прежней возвращается', J(no)); say(!lost.err && lost.now.hash === hash && lost.now.name === 'Вывод', 'неизвестно, ушла ли она, — запись остаётся; та же операция с большей платой сохраняет название', J(lost));

    const phone = async (o = {}) => { const G = go(o), sent = [], s = new G.PhoneSigner({ pollingInterval: 1 }, u, { request: async (q) => { sent.push(q.method); return hash; } }); s.gasFor = async () => 1n; if (o.was) G.pendSet(u, o.was); const op = { name: 'Вывод' }; G.setOp(op); let err = ''; for (const n of G.M.nodes) n.x.tx = { nonce: 7, from: u };
      if (o.done) for (const n of G.M.nodes) n.x.rc = { hash: was.hash, blockHash: 'б', status: 1 }; await s.sendTransaction({ to: A('контракт'), data: '0x' }).catch((e) => { err = e.message; }); return { sent, err, asked: G.M.asked, now: G.pendGet(u), gone: op.gone }; };
    const free = await phone(), wait = await phone({ was }), other = await phone({ was, yes: 1 }), done = await phone({ was, done: 1 });
    say(free.sent.length === 1 && !free.asked.length && free.now.hash === hash && free.now.name === 'Вывод', 'операция через телефон тоже записана', J(free));
    say(!wait.sent.length && wait.err === 'User denied' && !wait.gone && wait.asked.length === 1 && wait.asked[0][0] === 'pend_t' && wait.asked[0][2] === 'pend_go' && wait.now.hash === was.hash, 'прежняя ещё в пути: «Подождать» — на телефон ничего не уходит', J(wait));
    say(other.sent.length === 1 && other.now.hash === hash && done.sent.length === 1 && !done.asked.length, '«Это другая» — уходит; прежняя уже прошла — вопроса нет', J([other, done]));
  }

  // ── 3а. ожидание в самом приложении: дождались — запись убрана, перемены в сейфе объяснены ──
  {
    const wait = async (nodes) => { const M = mk(nodes.map(node), { S: { prov: { avMain: true, pollingInterval: 3 } } }), W = run(parts + 'const RAW_TX=new Map(), TX_WAIT={ stuck: 60000, alone: 20 };' + fn('async function waitMined(tx){') + 'return { waitMined, PEND, pendGet, pendSet, evGet };', M.env); W.pendSet(me, { hash: H(1), n: 7, at: Date.now(), name: 'Вывод', lang: 'ru' }); M.env.S.waiting = null;
      const job = W.waitMined({ hash: H(1), nonce: 7, from: me }).then((r) => 'итог ' + r.status, (e) => e.message); const held = W.PEND.mine.has(H(1)); const end = await Promise.race([job, nap(400)]); return { held, end, left: W.pendGet(me), mine: W.PEND.mine.size, own: Date.now() - (W.evGet(me).own || 0) < 5000 }; };
    const good = await wait([{ rc: rc(1) }, { rc: rc(1) }]), over = await wait([{ cnt: 8 }, { cnt: 8 }]);
    say([good, over].every((x) => x.held && !x.left && !x.mine && x.own) && good.end === 'итог 1' && over.end === 'tx_replaced', 'пока ждёт само приложение, полоса ей не мешает; дождались или её заменили — запись убрана', J([good, over]));
  }

  // ── 4. деньги ушли или ключи сменились не отсюда ──
  {
    const vault = (x = {}) => ({ 5: { a: 100n, ...x } }), old = Date.now() - 10 * min;
    const mem = (x = {}) => ({ 5: { a: '100', m: A('к1').toLowerCase(), r: A('к2').toLowerCase(), k: 'ANCR', d: 0, b: 90, t: old, ...x } });
    const look = async (nodes, m, o = {}) => { const reads = [], P = mk(nodes.map(node), { S: o.S, reads }); if (m) P.ls['av45ev:' + A('контракт').toLowerCase().slice(2, 10) + ':' + me.toLowerCase()] = JSON.stringify(m); P.EVW.ids = o.ids || []; if (o.pend) note(P); const job = P.evLook(); if (o.mid) o.mid(P); await job; return { P, reads, bell: P.bell.map((x) => `${x[1]}|${x[2]}`), rec: P.evGet(me)[5], keys: P.bell.map((x) => x[3]) }; };
    const same = (v, h = 100) => [{ v, h }, { v, h }, { v, h }];
    const first = await look(same(vault()), null, { ids: ['5'] }); say(!first.bell.length && first.rec.a === '100' && first.rec.k === 'ANCR' && first.rec.b === 100, 'сейф увиден впервые — запомнен, тревоги нет', J(first.rec));
    const less = await look(same(vault({ a: 40n })), mem()), more = await look(same(vault({ a: 140n })), mem()), calm = await look(same(vault()), mem());
    say(less.bell.join() === 'ev_less_t|ev_less' && less.rec.a === '40' && !more.bell.length && more.rec.a === '140' && !calm.bell.length, 'часть денег вывели не отсюда — сказано; пополнили или всё по-прежнему — тихо', J([less.bell, more.bell, calm.bell]));
    const keys = await look(same(vault({ m: A('чужой') })), mem()), back = await look(same(vault({ r: A('чужой') })), mem()), both = await look(same(vault({ a: 1n, m: A('чужой') })), mem());
    say(keys.bell.join() === 'ev_keys_t|ev_keys' && back.bell.join() === 'ev_keys_t|ev_keys' && both.bell.length === 2, 'сменили основной или запасной ключ — сказано; и деньги, и ключи — два сообщения', J([keys.bell, back.bell, both.bell]));
    const shut = await look(same(vault({ a: 0n, st: 2 })), mem()), gone = await look(same({}), mem()); say([shut, gone].every((x) => x.bell.join() === 'ev_shut_t|ev_shut' && !x.rec), 'сейф закрыт или передан не отсюда — сказано, запись убрана', J([shut.bell, gone.bell]));
    const again = await look(same(vault({ a: 40n })), mem()); say(again.keys[0] === less.keys[0] && less.keys[0] !== keys.keys[0], 'одно событие — один ключ сообщения: колокольчик его не повторит', J([again.keys, less.keys]));

    const own = await look(same(vault({ a: 40n })), { ...mem(), own: old + 1 }), now = await look(same(vault({ a: 40n })), { ...mem(), own: Date.now() - 1000 }), sent = await look(same(vault({ a: 40n })), mem(), { pend: 1 });
    say(!own.bell.length && own.rec.a === '40', 'своя операция — перемены не тревога, новая сумма запомнена', J([own.bell, own.rec])); say([now, sent].every((x) => !x.bell.length && !x.reads.length && x.rec.a === '100'), 'своя операция идёт или только что прошла — сейф пока не сверяем', J([now.reads, sent.reads]));

    const thief = vault({ a: 0n, st: 2 }), one = await look([{ v: thief }, { v: vault() }, { v: vault() }], mem()), split = await look([{ v: thief }, { v: vault() }, { dead: 1 }], mem()), mute = await look([{ dead: 1 }, { dead: 1 }], mem());
    say([one, split, mute].every((x) => !x.bell.length && x.rec && x.rec.a === '100'), 'один узел лжёт, узлы разошлись или молчат — тревоги нет', J([one.bell, split.bell, mute.bell]));
    const stale = await look([{ v: thief, h: 80 }, { v: thief, h: 89 }, { v: vault(), h: 100 }], mem()), mixed = await look([{ v: vault({ a: 500n }), h: 80 }, { v: vault({ a: 40n }), h: 100 }, { v: vault({ a: 40n }), h: 101 }], mem()), mined = await look([{ v: thief, h: 100 }, { v: thief, h: 100 }], mem(), { S: { mined: { n: 105 } } });
    say(!stale.bell.length && stale.rec.a === '100' && !mined.bell.length, 'узлы отстали и отвечают вчерашним — за кражу это не принято', J([stale.bell, mined.bell])); say(mixed.bell.length === 1 && mixed.rec.a === '40' && mixed.rec.b === 100, 'отставший узел не мешает остальным; лживая высота запись не портит', J([mixed.bell, mixed.rec]));
    const high = await look([{ v: vault(), h: 100 }, { v: vault(), h: 9e9 }], mem()); say(high.rec.b === 100, 'узел назвал высоту из будущего — запомнена меньшая: сверка не ослепнет', J(high.rec));
    const swap = await look(same(thief), mem(), { mid: (P) => { P.S.user = A('другой'); } }); say(!swap.bell.length && swap.rec.a === '100', 'кошелёк сменили, пока читали сеть, — ни тревоги, ни записи', J(swap.bell));
    const odd = await look(same(vault({ tok: A('неизвестный') })), mem()); say(!odd.bell.length && odd.rec.a === '100', 'токен ещё не загружен — ждём, а не гадаем', J(odd.bell));
    const Z = mk(same(vault()).map(node)); let runs = 0; Z.nodes[0].getBlockNumber = async () => { runs++; return 100; }; Z.evSeen([{ vid: 5n }]); Z.evSeen([{ vid: 5n }]); await nap(20); Z.evSeen([{ vid: 5n }]); await nap(10); say(runs === 1 && Z.evGet(me)[5].a === '100', 'главный раздел перерисовали трижды — сверка одна', String(runs));
    const texts = ['ev_less', 'ev_shut', 'ev_keys', 'ev_less_t', 'ev_shut_t', 'ev_keys_t', 'pend_bar', 'pend_dark', 'pend_q', 'pend_t', 'pend_gone', 'pend_dark_q'].map((k) => (html.match(new RegExp(`^  ${k}:(\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}),$`, 'm')) || [])[1]);
    const all = texts.map((x) => x && new Function('return ' + x)()); say(all.every(Boolean) && ['ru', 'en', 'zh'].every((l) => all[0][l].includes('{y}') && all[1][l].includes('{x}') && all[2][l].includes('{y}') && all[3][l].includes('{x}') && all[4][l].includes('{k}') && all[5][l].includes('{k}') && all[0][l].includes('0.5%') === (l !== 'ru') && all[2][l].includes('20%')), 'тексты на трёх языках: что случилось, где деньги, один шаг, верная комиссия', J(all));
  }

  say(/await emWatch\(\); pendTick\(\);\n\s*if\(Date\.now\(\)-EVW\.at>6e4\) evWatch\(\);/.test(fn('async function refreshIB(retry=0){')) && /if\(!lost\) evSeen\(vaultRows\);/.test(html) && /pendBar\(null\); EVW\.at=0; EVW\.ids=\[\];/.test(fn('function forget(){')) && /<div id="pnw" class="hidden" role="status"/.test(html), 'сверка идёт сама раз в минуту и на главной; кошелёк отключили — полоса убрана');

  // ── 5. окно ожидания: конец прежней операции не закрывает окно новой ──
  {
    const el = { lcan: {}, ltit: {}, lmsg: {}, lhsh: { textContent: '' }, lov: { on: false } }; el.lov.classList = { add: () => { el.lov.on = true; }, remove: () => { el.lov.on = false; } };
    const one = (n) => { const l = cut(n, '\n'); return l + '\n'; }, w = {}, mined = {};
    const T = run('let LOOK=null, LOOK_T=0, LOOK_UP=false, OP_NOW=null;' + one('let LOV_N=0;') + one('function showL(') + one('function hideL(') + 'const setLH=(h)=>{ $("lhsh").textContent=h; };' + fn('async function txc(') + 'return { txc, up: () => LOV_N };', { $: (i) => el[i], t: (k) => k, tl: (ru) => ru, toast: () => {}, log: () => {}, perr: String, apBlocked: () => false, checkGas: async () => true, sh: String, S: {}, setTimeout: (f) => { f(); return 0; }, clearTimeout: () => {}, console: { error() {} }, waitMined: (tx) => new Promise((r) => { mined[tx.hash] = () => r({ status: 1, blockNumber: 1 }); }) });
    const a = T.txc('первая', async () => ({ hash: '0x1' }), false); await nap(5); el.lov.on = false; el.lhsh.textContent = ''; const b = T.txc('вторая', () => new Promise((r) => { w.b = () => r({ hash: '0x2' }); }), false); await nap(5); mined['0x1'](); await a; const kept = el.lov.on; w.b(); await nap(5); const link = el.lhsh.textContent; mined['0x2'](); await b;
    say(kept && link === '0x2' && !el.lov.on, 'прежняя операция прошла, пока открыто окно следующей, — окно на месте и закрывается своей', J([kept, link, el.lov.on]));
    el.lhsh.textContent = ''; const c = T.txc('третья', () => new Promise((r) => { w.c = () => r({ hash: '0x3' }); }), false); await nap(5); el.lov.on = false; const d = T.txc('четвёртая', () => new Promise((r) => { w.d = () => r({ hash: '0x4' }); }), false); await nap(5); w.c(); await nap(5);
    const foreign = el.lhsh.textContent; w.d(); await nap(5); const mine4 = el.lhsh.textContent; mined['0x3'](); mined['0x4'](); await Promise.all([c, d]);
    say(foreign === '' && mine4 === '0x4', 'прежнюю подтвердили на телефоне позже — её номер не попал в окно новой', J([foreign, mine4]));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('СБОЙ ПРОВЕРКИ', e); process.exit(1); });
