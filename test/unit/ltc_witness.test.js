// LITECOIN: ТРИ НЕЗАВИСИМЫХ ИСТОЧНИКА ДЛЯ СТОРОЖА (desktop/lib/utxo_witness.js).
//
// Обозреватель с интерфейсом Esplora у Litecoin один. Пока сторож спрашивал только его, одного сбоя, отставания или
// лжи этого сайта хватало, чтобы чужой вывод остался незамеченным. Здесь — «мир» из одной и той же цепи, которую
// показывают три сайта, каждый на своём языке; любой можно заглушить или заставить врать.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const { WITNESSES, makeWitnessRpc } = require('../../desktop/lib/utxo_witness.js');
const { explorerRpcs, makeSourceRpc } = require('../../desktop/lib/utxo_rpc.js');
const { SOURCES } = require('../../desktop/lib/utxo_chain.js');
const { CSP_MOBILE, CSP } = require('../../desktop/lib/csp.js');
const { NETWORKS } = require('../../desktop/lib/vendor/networks.js');
const { watchOnce } = require('../../src/vault/watcher/watcher.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const boom = async (p) => { try { return { v: await p }; } catch (e) { return { e: String(e && e.message || e) }; } };

const NET = 'ltc-testnet4', GEN = NETWORKS[NET].genesis;
const A = 'a1'.repeat(32), B = 'b2'.repeat(32), C = 'c3'.repeat(32), X = 'ff'.repeat(32);
const SCRIPT = '5120' + 'ab'.repeat(32);

// Мир: txid → { height, outs: [{ value, script, spentBy }], hex, dead }. Каждый сайт рассказывает о нём по-своему.
function world(txs, { tip = 1000 } = {}) {
  const w = { txs, tip, calls: [], pushed: [], mode: {}, patch: {} };
  const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  w.fetch = async (url, o = {}) => {
    const u = new URL(url), p = u.pathname, site = u.host;
    w.calls.push(site + p + u.search);
    if (w.mode[site] === 'down') return reply(403, 'closed');
    const own = w.mode[site] && w.mode[site].txs ? w.mode[site].txs : w.txs, top = w.mode[site] && w.mode[site].tip || w.tip;
    const fix = (b) => (w.patch[site] ? w.patch[site](b) : b);
    let m;
    if (site === 'api.blockcypher.com') {
      if (p === '/v1/ltc/main') return reply(200, fix({ name: 'LTC.main', height: top }));
      if (p === '/v1/ltc/main/blocks/0') return reply(200, { hash: w.genesis || GEN, height: 0 });
      if (p === '/v1/ltc/main/txs/push') { const raw = JSON.parse(o.body).tx; w.pushed.push([site, raw]);
        if (w.refuse) return reply(400, { error: w.refuse }); return reply(201, { tx: { hash: w.idOf ? w.idOf(raw) : A } }); }
      if ((m = /^\/v1\/ltc\/main\/txs\/([0-9a-f]{64})$/.exec(p))) { const t = own[m[1]]; if (!t) return reply(404, { error: `Transaction ${m[1]} not found.` });
        return reply(200, fix({ hash: m[1], block_height: t.height === null ? -1 : t.height, vsize: 150, fees: 9000, double_spend: !!t.dead, ...(u.search === '?includeHex=true' ? { hex: t.hex } : {}),
          outputs: t.outs.map((x) => ({ value: x.value, script: x.script, ...(x.spentBy ? { spent_by: x.spentBy } : {}) })) })); }
    }
    if (site === 'api.bitaps.com') {
      if (p === '/ltc/v1/blockchain/block/last') return reply(200, fix({ data: { height: top } }));
      if (p === '/ltc/v1/blockchain/block/0') return reply(200, { data: { height: 0, hash: w.genesis || GEN } });
      if ((m = /^\/ltc\/v1\/blockchain\/transaction\/([0-9a-f]{64})$/.exec(p))) { const t = own[m[1]]; if (!t) return reply(404, { message: 'transaction not found' });
        return reply(200, fix({ data: { txId: m[1], blockHeight: t.height, vSize: 150, fee: 9000, valid: !t.dead,
          vOut: Object.fromEntries(t.outs.map((x, i) => [i, { value: x.value, scriptPubKey: x.script, spent: x.spentBy ? [{ txId: x.spentBy, vIn: 0 }] : [] }])) } })); }
    }
    if (site === 'litecoinspace.org') {
      const q = p.replace('/testnet/api', '');
      if (q === '/blocks/tip/height') return reply(200, String(top));
      if (q === '/block-height/0') return reply(200, w.genesis || GEN);
      if (q === '/tx') { w.pushed.push([site, o.body]); return w.refuse ? reply(400, w.refuse) : reply(200, w.idOf ? w.idOf(o.body) : A); }
      if ((m = /^\/tx\/([0-9a-f]{64})(\/outspend\/(\d+)|\/hex)?$/.exec(q))) { const t = own[m[1]]; if (!t) return reply(404, 'Transaction not found');
        if (m[2] === '/hex') return reply(200, t.hex || '00'); if (m[3]) return reply(200, { spent: !!t.outs[+m[3]].spentBy });
        return reply(200, { txid: m[1], weight: 600, fee: 9000, status: t.height === null ? { confirmed: false } : { confirmed: true, block_height: t.height }, vout: t.outs.map((x) => ({ value: x.value, scriptpubkey: x.script })) }); }
    }
    return reply(500, 'неизвестный запрос ' + url);
  };
  return w;
}
const out = (value = 5000, spentBy = null) => ({ value, script: SCRIPT, spentBy });
const CY = { kind: 'blockcypher', base: 'https://api.blockcypher.com/v1/ltc' }, BI = { kind: 'bitaps', base: 'https://api.bitaps.com/ltc/v1' };
const each = (w, opt = {}) => [CY, BI].map((k) => makeWitnessRpc({ netKey: NET, ...k, fetch: w.fetch, ...opt }));

(async () => {
  // ── 1. Кого спрашивают ──
  const none = async () => { throw new Error('сеть не нужна'); };
  say(explorerRpcs('ltc-mainnet', { fetch: none }).map((r) => r.source).join() === 'litecoinspace.org,api.blockcypher.com,api.bitaps.com',
    'сторож Litecoin спрашивает три независимых источника, обозреватель — первым');
  say(explorerRpcs('btc-mainnet', { fetch: none }).length === SOURCES['btc-mainnet'].length && explorerRpcs('ltc-testnet4', { fetch: none }).length === 1
    && explorerRpcs('ltc-mainnet', { fetch: none, sources: ['https://litecoinspace.org/api'] }).length === 1, 'в других сетях и при своём списке источников ничего не добавлено');
  const hosts = Object.values(WITNESSES).flat().map((x) => new URL(x.base).origin);
  say(hosts.every((h) => h.startsWith('https://') && CSP_MOBILE.includes(h + ' ')) && hosts.every((h) => !CSP.includes(h)), 'телефону эти адреса разрешены, странице на компьютере — нет: там сеть ведёт само приложение');
  say(Object.isFrozen(WITNESSES) && Object.isFrozen(WITNESSES['ltc-mainnet']) && Object.isFrozen(WITNESSES['ltc-mainnet'][0]), 'список источников неизменяем');
  for (const kind of ['constructor', '__proto__', 'esplora', undefined]) { let e = null; try { makeWitnessRpc({ netKey: NET, kind, base: CY.base, fetch: none }); } catch (x) { e = x; } say(e && e.code === 'BAD_NETWORK', `неизвестный вид источника (${kind}) — отказ`); }

  // ── 2. Ответы: одинаковы у всех трёх ──
  { const w = world({ [A]: { height: 990, outs: [out(5000), out(700, B)], hex: '0200' }, [B]: { height: null, outs: [out(600)], hex: '0201' } });
    const three = [makeSourceRpc({ netKey: NET, base: SOURCES[NET][0], fetch: w.fetch }), ...each(w)];
    const same = async (label, m, p, want) => { const got = []; for (const r of three) { const x = await boom(r(m, p)); got.push(x.e ? 'ошибка: ' + x.e : JSON.stringify(x.v)); } say(got.every((g) => g === want), label, got.join(' | ')); };
    const g = (conf, value) => JSON.stringify({ bestblock: '', confirmations: conf, value: value / 1e8, valueSats: value, scriptPubKey: { hex: SCRIPT, address: null, type: null }, coinbase: false });
    await same('выход в блоке, не потрачен', 'gettxout', [A, 0, true], g(11, 5000));
    await same('выход потрачен транзакцией, которая ещё ждёт блока, — потрачен', 'gettxout', [A, 1, true], 'null');
    await same('выход транзакции, которая ждёт блока, — виден, 0 подтверждений', 'gettxout', [B, 0, true], g(0, 600));
    await same('его же без ожидающих — нет', 'gettxout', [B, 0, false], 'null');
    await same('выхода с таким номером нет', 'gettxout', [A, 7, true], 'null');
    await same('неизвестной транзакции нет', 'gettxout', [X, 0, true], 'null');
    await same('высота', 'getblockcount', [], '1000');
    await same('первый блок', 'getblockhash', [0], JSON.stringify(GEN));
    await same('ждёт блока', 'getmempoolentry', [B], JSON.stringify({ vsize: 150, weight: 600, fees: { base: 0.00009 } }));
    await same('уже в блоке — не ждёт', 'getmempoolentry', [A], 'ошибка: Transaction not in mempool');
    await same('неизвестная — не ждёт', 'getmempoolentry', [X], 'ошибка: Transaction not in mempool');
    await same('пакетов в этой сети нет', 'help', ['submitpackage'], JSON.stringify('help: unknown command: submitpackage'));
    const [cy, bi] = each(w);
    say((await cy('getrawtransaction', [A])) === '0200' && /^No such mempool/.test((await boom(cy('getrawtransaction', [X]))).e) && /не отдаёт/.test((await boom(bi('getrawtransaction', [A]))).e), 'байты транзакции: BlockCypher отдаёт, bitaps честно отказывает');
    for (const r of [cy, bi]) for (const [m, p] of [['gettxout', ['../../x', 0]], ['gettxout', [A, -1]], ['getmempoolentry', ['?token=1']], ['getrawtransaction', [A + '?x']], ['getblockhash', [5]], ['constructor', []], ['estimatesmartfee', [6]]])
      say(!!(await boom(r(m, p))).e, `${r.source}: ${m} ${JSON.stringify(p).slice(0, 24)} — отказ`);
  }

  // ── 3. Чужая сеть и негодные ответы: «не знаю», а не «нет» ──
  { const w = world({ [A]: { height: 990, outs: [out()] } }); w.genesis = '00'.repeat(32);
    for (const r of each(w)) say(/другая сеть/.test((await boom(r('gettxout', [A, 0]))).e || ''), `${r.source}: другая сеть — ответы не принимаются`); }
  { const bads = [
      ['ответ о другой транзакции', (b) => (b.data ? { data: { ...b.data, txId: B } } : { ...b, hash: B })],
      ['высота блока не число', (b) => (b.data ? { data: { ...b.data, blockHeight: '990' } } : { ...b, block_height: '990' })],
      ['высота блока отрицательная', (b) => (b.data ? { data: { ...b.data, blockHeight: -7 } } : { ...b, block_height: -7 })],
      ['сумма дробная', (b) => (b.data ? { data: { ...b.data, vOut: { 0: { ...b.data.vOut[0], value: 1.5 } } } } : { ...b, outputs: [{ ...b.outputs[0], value: 1.5 }] })],
      ['скрипт не hex', (b) => (b.data ? { data: { ...b.data, vOut: { 0: { ...b.data.vOut[0], scriptPubKey: 'zz' } } } } : { ...b, outputs: [{ ...b.outputs[0], script: 'zz' }] })],
      ['выходов нет', (b) => (b.data ? { data: { ...b.data, vOut: {} } } : { ...b, outputs: [] })],
      ['номера выходов с пропуском', (b) => (b.data ? { data: { ...b.data, vOut: { 1: b.data.vOut[0] } } } : { ...b, outputs: [null] })],
      ['пустой ответ', () => null], ['массив', () => []], ['строка', () => 'ok'],
    ];
    for (const [label, f] of bads) for (const k of [0, 1]) { const w = world({ [A]: { height: 990, outs: [out()] } }); const r = each(w)[k]; w.patch[r.source] = f; const x = await boom(r('gettxout', [A, 0])); say(!!x.e, `${r.source}: ${label} — «не знаю»`, JSON.stringify(x)); } }
  { const w = world({ [A]: { height: null, outs: [out()], dead: true } });
    for (const r of each(w)) say(/своего мнения нет/.test((await boom(r('gettxout', [A, 0]))).e || ''), `${r.source}: транзакция, проигравшая другой, — источник воздерживается`); }
  { const w = world({ [A]: { height: 5, outs: [out()] } }); w.patch['api.blockcypher.com'] = (b) => (b.outputs ? { ...b, next_outputs: 'https://…' } : b);
    const [cy] = each(w); say(/не все выходы/.test((await boom(cy('gettxout', [A, 30]))).e || '') && (await cy('gettxout', [A, 0])).confirmations === 996, 'в ответе не все выходы: недостающий — «не знаю», а не «потрачен»'); }

  // ── 4. Память ответов: бесплатный предел BlockCypher — 100 запросов в час ──
  { let t = 1e12; const txs = { [A]: { height: 990, outs: [out()] }, [B]: { height: null, outs: [out()] } }, w = world(txs);
    const [cy, bi] = each(w, { now: () => t }); const hits = (site, id) => w.calls.filter((c) => c.startsWith(site) && c.includes(id)).length;
    const ask = async (id) => { await cy('gettxout', [id, 0]); await bi('gettxout', [id, 0]); };
    await ask(A); await ask(A); t += 119_000; await ask(A);
    say(hits('api.blockcypher.com', A) === 1 && hits('api.bitaps.com', A) === 1, 'в пределах двух минут повторных запросов нет');
    t += 2_000; await ask(A); say(hits('api.blockcypher.com', A) === 1 && hits('api.bitaps.com', A) === 2, 'bitaps спрашивается заново через 2 минуты');
    t += 480_000; await ask(A); say(hits('api.blockcypher.com', A) === 2, 'BlockCypher — через 10 минут');
    await ask(B); t += 121_000; await ask(B); say(hits('api.blockcypher.com', B) === 2, 'о транзакции, которая ждёт блока, ответ держится не дольше 2 минут');
    const n = hits('api.blockcypher.com', B); await cy('getmempoolentry', [B]); await cy('getmempoolentry', [B]); say(hits('api.blockcypher.com', B) === n + 2, '«ждёт ли блока» спрашивается каждый раз заново');
    txs[C] = { height: 995, outs: [out()] }; const k = hits('api.blockcypher.com', C); await cy('gettxout', [C, 0]); t -= 3600_000; await cy('gettxout', [C, 0]);
    say(hits('api.blockcypher.com', C) === k + 2, 'часы перевели назад — памяти не верим'); }
  { let t = 1e12; const w = world({ [A]: { height: 990, outs: [out()] } }), [cy] = each(w, { now: () => t }), ids = [A, B, C, 'd4'.repeat(32), 'e5'.repeat(32), 'f6'.repeat(32)];
    for (let i = 0; i < 20; i++) { for (const id of ids) await cy('gettxout', [id, 0]); t += 180_000; }
    say(w.calls.length <= 80, `час работы сторожа с одним сейфом укладывается в бесплатный предел (${w.calls.length} запросов из 100)`); }
  { const w = world({}), [cy] = each(w); for (let i = 0; i < 700; i++) await cy('gettxout', [i.toString(16).padStart(64, '0'), 0]); await cy('gettxout', ['0'.repeat(64), 0]);
    say(w.calls.filter((c) => c.endsWith('0'.repeat(64))).length === 2, 'память ограничена: старые ответы вытесняются'); }

  // ── 5. Публикация ──
  { const w = world({}), [cy, bi] = each(w); say((await cy('sendrawtransaction', ['0100'])) === A && w.pushed.length === 1 && w.pushed[0][1] === '0100', 'BlockCypher публикует');
    say(/публиковать не умеет/.test((await boom(bi('sendrawtransaction', ['0100']))).e) && w.pushed.length === 1, 'bitaps ничего не публикует и говорит об этом');
    w.refuse = 'Error validating transaction: Transaction with hash ab already exists..'; const e = (await boom(cy('sendrawtransaction', ['0100']))).e;
    say(/already/i.test(e) && !/api\.blockcypher\.com/.test(e), '«уже есть» узнаётся по тексту ответа', e); }

  // ── 6. Настоящий сейф Litecoin: кража при сбое и при лжи обозревателя ──
  const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'ltc_testnet4_rehearsal', 'bundle.json'), 'utf8'));
  const own = { main: bundle.keys.main, pult: bundle.keys.pult, revault: bundle.keys.revault }, L0 = bundle.presigned.chain.levels[0];
  const quiet = () => ({ [L0.from.txid]: { height: 900, outs: Array.from({ length: L0.from.vout + 1 }, () => out(100000)) } });
  const theft = () => { const t = quiet(); t[L0.from.txid].outs[L0.from.vout].spentBy = L0.transition.txid; t[L0.transition.txid] = { height: 999, outs: [out(90000), out(240)] }; return t; };
  const run = async (set) => { const w = world(theft()); w.idOf = (raw) => (raw === L0.cancel.raw ? L0.cancel.txid : X); set(w);
    const rpcs = [makeSourceRpc({ netKey: NET, base: SOURCES[NET][0], fetch: w.fetch }), ...each(w)];
    const pushed = () => w.pushed.filter(([, raw]) => raw === L0.cancel.raw).map(([s]) => s);
    const push = w.fetch; w.fetch = push;
    const r = await watchOnce({ rpcs, bundle, notes: {}, ownerKeys: own }); return { r, pushed: pushed() }; };
  { const { pushed } = await run(() => {}); say(pushed.includes('litecoinspace.org') && pushed.includes('api.blockcypher.com'), 'чужой вывод: отмена уходит через оба источника, умеющих публиковать', pushed.join()); }
  { const { pushed } = await run((w) => { w.mode['litecoinspace.org'] = 'down'; }); say(pushed.join() === 'api.blockcypher.com', 'обозреватель недоступен — чужой вывод всё равно замечен и отменён', pushed.join()); }
  { const { pushed } = await run((w) => { w.mode['litecoinspace.org'] = { txs: quiet() }; }); say(pushed.includes('api.blockcypher.com'), 'обозреватель врёт «всё спокойно» — чужой вывод всё равно замечен и отменён', pushed.join()); }
  { const { pushed } = await run((w) => { w.mode['api.blockcypher.com'] = 'down'; w.mode['api.bitaps.com'] = 'down'; }); say(pushed.join() === 'litecoinspace.org', 'обе новые службы недоступны — всё работает, как раньше', pushed.join()); }
  { const w = world(quiet()), rpcs = [makeSourceRpc({ netKey: NET, base: SOURCES[NET][0], fetch: w.fetch }), ...each(w)]; w.mode['api.bitaps.com'] = { txs: theft() };
    await watchOnce({ rpcs, bundle, notes: {}, ownerKeys: own, dryRun: true }); say(!w.pushed.length, 'пробный обход ничего не публикует'); }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
