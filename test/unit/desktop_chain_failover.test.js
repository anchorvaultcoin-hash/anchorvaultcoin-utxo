// КОШЕЛЁК BTC/LTC: зависший обозреватель не держит обход (desktop/lib/utxo_chain.js).
//
// Случай из жизни: mempool.space не отвечает, blockstream.info отвечает. Раньше
// каждый запрос ждал зависший источник 3 × 20 с, и «Ищу монеты…» шло минутами.
// Теперь: не ответивший источник временно пропускается, пока есть рабочий;
// высоту не ждём дольше grace после первого ответа; сверка монет — у всех,
// кто отвечает. Время в тесте сжато: попытка 60 мс, пропуск 1 с.

const { createChain } = require('../../desktop/lib/utxo_chain.js');
const { explorerRpcs } = require('../../desktop/lib/utxo_rpc.js');
const { NETWORKS } = require('../../desktop/lib/vendor/networks.js');
const { createUtxoService } = require('../../desktop/lib/utxo_service.js');
const W = require('../../desktop/lib/utxo_wallet.js');
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// Таймер AbortSignal.timeout не держит процесс: без этого тест с одним висящим
// запросом тихо завершился бы, не дойдя до итога (в приложении цикл событий жив всегда).
const KEEP = setInterval(() => {}, 1000);
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const GEN = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const A = 'https://a.example/api', B = 'https://b.example/api';
const ADDRS = Array.from({ length: 20 }, (_, i) => 'bc1q' + String(i).padStart(2, '0') + 'x'.repeat(36));

// Подделка сети: state[base] = 'up' | 'hang' | 'busy'. Висящий запрос ждёт отмены по таймауту.
function net(state) {
  const hits = { [A]: 0, [B]: 0 };
  const fetch = async (url, opts) => {
    const base = url.startsWith(A) ? A : B, path = url.slice(base.length);
    hits[base]++;
    if (state[base] === 'hang') return new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('timeout'))));
    const reply = (status, body) => ({ ok: status === 200, status, text: async () => body });
    if (state[base] === 'busy') return reply(429, 'Too Many Requests');
    if (path === '/block-height/0') return reply(200, GEN);
    if (path === '/blocks/tip/height') return reply(200, base === A ? '900001' : '900000');
    if (/^\/address\/[^/]+\/utxo$/.test(path)) return reply(200, JSON.stringify([{ txid: 'ab'.repeat(32), vout: 0, value: 5000, status: { confirmed: true, block_height: 899000 } }]));
    if (/^\/address\/[^/]+$/.test(path)) return reply(200, JSON.stringify({ chain_stats: { tx_count: 1, funded_txo_sum: 5000, spent_txo_sum: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } }));
    return reply(404, 'not found');
  };
  return { fetch, hits };
}

(async () => {
  let clock = 1_000_000;
  const mk = (n, extra = {}) => createChain(Object.assign({ netKey: 'btc-mainnet', genesis: GEN, sources: [A, B], fetch: n.fetch,
    wait: async () => {}, timeoutMs: 60, downMs: 1000, tipGraceMs: 150, probeMs: 100, skipMs: 0, now: () => clock }, extra));

  console.log('══ 1. основной источник завис, запасной отвечает ══\n');
  const st = { [A]: 'hang', [B]: 'up' };
  const n1 = net(st), c1 = mk(n1, { timeoutMs: 400 });   // зависший: 3 × 400 мс, grace — 150 мс
  let t0 = Date.now();
  const h = await c1.tip();
  const tTip = Date.now() - t0;
  say(h === 900000 && tTip < 700, 'высота пришла от рабочего источника, без долгого ожидания зависшего', `${tTip} мс (зависший держал бы ≥ 1200)`);
  await new Promise(r => setTimeout(r, 1300));           // зависший доходит до таймаутов и помечается
  const aHitsBefore = n1.hits[A];
  t0 = Date.now();
  const rs = await Promise.all(ADDRS.map(a => c1.addressFast(a)));
  const tScan = Date.now() - t0;
  say(rs.every(r => r.ok && r.src === 'b.example' && r.value.txCount === 1), '20 адресов найдены через рабочий источник');
  say(n1.hits[A] === aHitsBefore, 'к зависшему источнику больше не обращались', `запросов к нему: ${n1.hits[A] - aHitsBefore}`);
  say(tScan < 500, 'поиск 20 адресов — быстро, без ожиданий по 3 × таймаут', `${tScan} мс`);
  const hA = n1.hits[A]; t0 = Date.now();
  const u = await c1.utxos(ADDRS[0]);
  const tU = Date.now() - t0;
  const ua = u.find(x => x.src === 'a.example'), ub = u.find(x => x.src === 'b.example');
  say(ub && ub.ok && ub.value.length === 1 && ua && !ua.ok, 'сверка монет: рабочий ответил, зависший выпал из ответа', ua && ua.error);
  say(n1.hits[A] - hA === 1 && tU < 300, 'сверка монет НЕ пропускает упавший источник: одна короткая попытка, без 3 × таймаут', `попыток: ${n1.hits[A] - hA}, ${tU} мс`);
  st[A] = 'up';
  const u2 = await c1.utxos(ADDRS[2]);
  say(u2.every(x => x.ok), 'источник ожил до конца пропуска → сразу снова в сверке (не ждём 5 минут)');
  st[A] = 'hang'; clock += 2000;
  await c1.tip(); await new Promise(r => setTimeout(r, 1300));   // снова помечен упавшим
  const hB = n1.hits[A];
  let bErr = null; try { await c1.broadcast('00'.repeat(60), 'cd'.repeat(32)); } catch (e) { bErr = e; }
  say(n1.hits[A] - hB >= 1, 'отправка транзакции идёт и упавшему источнику (одна попытка), а не только одному', `попыток к A: ${n1.hits[A] - hB}`);

  console.log('\n══ 2. источник вернулся ══\n');
  clock += 1500; st[A] = 'up';
  const r2 = await c1.utxos(ADDRS[1]);
  say(r2.every(x => x.ok), 'время пропуска вышло → источник снова спрашивают, сверка снова у обоих');
  say((await c1.tip()) === 900001, 'высота — наибольшая из ответивших');

  console.log('\n══ 3. единственный источник (как LTC) не пропускается ══\n');
  const st3 = { [A]: 'hang' };
  const n3 = net(st3), c3 = mk(n3, { sources: [A] });
  let e3 = null; try { await c3.tip(); } catch (e) { e3 = e; }
  say(e3 && e3.code === 'ALL_DOWN', 'единственный источник завис → понятная ошибка «не отвечают»');
  st3[A] = 'up';
  say((await c3.tip()) === 900001, 'единственный источник ожил → сразу работает (его не «выключили» на 5 минут)');

  console.log('\n══ 4. оба источника не отвечают ══\n');
  const n4 = net({ [A]: 'busy', [B]: 'hang' }), c4 = mk(n4);
  let e4 = null; try { await c4.tip(); } catch (e) { e4 = e; }
  say(e4 && e4.code === 'ALL_DOWN' && /a\.example/.test(e4.message) && /b\.example/.test(e4.message), 'оба лежат → ошибка с причинами по каждому', e4 && e4.message.slice(0, 120));
  const hitsA = n4.hits[A];
  let e5 = null; try { await c4.addressFast(ADDRS[0]); } catch (e) { e5 = e; }
  say(e5 && e5.code === 'ALL_DOWN' && n4.hits[A] > hitsA, 'когда лежат все — пробуем снова, а не отказываем молча');

  console.log('\n══ 5. сторож: пять обозревателей, один молчит ══\n');
  { const S = ['a', 'b', 'c', 'd', 'e'].map((x) => `https://${x}.example/api`), state = {}, hits = {};
    let lag = 2;
    const fetch = (url, opts) => new Promise((res, rej) => {
      const base = S.find((s) => url.startsWith(s + '/')), path = url.slice(base.length), how = state[base];
      hits[base] = [...(hits[base] || []), `${opts.method} ${path}`];
      opts.signal.addEventListener('abort', () => rej(new Error('оборвано')));
      if (how === 'hang') return;
      const reply = (status, body) => setTimeout(() => res({ ok: status === 200, status, text: async () => body }), how > 0 ? how : lag);
      if (how === 'busy') return reply(429, 'Too Many Requests');
      if (path === '/block-height/0') return reply(200, GEN);
      if (path === '/tx' && opts.method === 'POST') return reply(200, 'cd'.repeat(32));
      return reply(404, 'Transaction not found');
    });
    const make = () => explorerRpcs('btc-mainnet', { sources: S, fetch, wait: async () => {}, timeoutMs: 700, probeMs: 60, cutMs: 100, now: () => clock });
    const count = (b) => (hits[b] || []).length;
    const ask = async (rpcs, method = 'gettxout', params = ['ab'.repeat(32), 0, true]) => { const t = Date.now(), r = await Promise.allSettled(rpcs.map((x) => x(method, params))); return { r, up: r.filter((x) => x.status === 'fulfilled').length, ms: Date.now() - t }; };

    state[S[0]] = 'hang';
    let R = make(), q = await ask(R);
    say(q.up === 4 && count(S[0]) === 1 && q.ms < 650, 'молчащий сайт не держит вопрос: остальные ответили, ждать и переспрашивать его незачем', `${q.ms} мс, запросов к нему ${count(S[0])} (раньше 3 полных срока)`);
    say(/a\.example: не ответил вовремя/.test(String(q.r[0].reason && q.r[0].reason.message)), 'причина названа: не ответил вовремя');
    let total = 0; for (let i = 0; i < 12; i++) total += (await ask(R)).ms;
    say(count(S[0]) === 1 && total < 1200, 'двенадцать следующих вопросов его не ждут', `${total} мс`);
    clock += 31_000; q = await ask(R);
    say(count(S[0]) === 2 && q.ms < 600, 'через полминуты — одна короткая попытка', `${q.ms} мс`);
    state[S[0]] = 'up'; clock += 31_000; q = await ask(R);
    say(q.up === 5, 'ожил — снова в сверке');

    state[S[0]] = 'hang'; clock += 400_000; await ask(R);
    let before = count(S[0]); q = await ask(R, 'sendrawtransaction', ['00'.repeat(60)]);
    say(hits[S[0]].slice(before).join() === 'POST /tx' && q.up === 4, 'отправку получает и промолчавший сайт: пропуск — только для вопросов');

    // Отставший, но живой: отправку раньше полного срока не рвём.
    state[S[0]] = 'up'; clock += 400_000; await ask(R); state[S[1]] = 250;
    q = await ask(R, 'sendrawtransaction', ['00'.repeat(60)]);
    say(q.up === 5, 'медленный сайт успевает принять транзакцию: отправка не обрывается коротким сроком');

    // Медленная связь: сроки меряются по остальным, честные источники не отсекаются.
    Object.assign(state, { [S[0]]: 'up', [S[1]]: 220 }); lag = 80; R = make(); clock += 400_000; await ask(R); state[S[1]] = 220; clock += 400_000; q = await ask(R);
    say(q.up === 5, 'на медленной связи источник, который втрое медленнее остальных, остаётся в сверке', `${q.ms} мс`);

    // Тянет, но отвечает: трижды — и дальше его спрашивают изредка. Его ответ, когда он приходит, засчитывается.
    Object.assign(state, { [S[0]]: 95, [S[1]]: 'up' }); lag = 2; clock += 400_000;
    R = explorerRpcs('btc-mainnet', { sources: S, fetch, wait: async () => {}, timeoutMs: 700, probeMs: 300, cutMs: 400, lagMs: 50, now: () => clock });
    let slowMs = 0, n0 = count(S[0]); for (let i = 0; i < 12; i++) slowMs += (await ask(R)).ms;
    say(count(S[0]) - n0 <= 4 && slowMs < 1000, 'сайт, который тянет с каждым ответом, не растягивает обход', `${slowMs} мс, запросов к нему ${count(S[0]) - n0} (без правила ≥ 1200 мс)`);
    clock += 31_000; q = await ask(R);
    say(q.up === 5 && count(S[0]) - n0 <= 5, 'но через полминуты его снова спрашивают, и ответ засчитывается');
    state[S[0]] = 'up'; clock += 31_000; await ask(R); q = await ask(R);
    say(q.up === 5, 'разогнался — снова наравне со всеми');

    // Замолчали все: это связь, а не сайт. Пропускать некого — спрашиваем всех и полным сроком.
    lag = 2; for (const b of S) state[b] = 'hang'; clock += 400_000; const was = S.map(count); q = await ask(R);
    say(q.up === 0 && S.every((b, i) => count(b) - was[i] === 3), 'молчат все — это связь: каждого спрашиваем трижды');
    for (const b of S) state[b] = 'up'; q = await ask(R);
    say(q.up === 5, 'связь вернулась — сразу отвечают все');

    // Litecoin: три источника с разным устройством — то же правило.
    const seen = {}, L = explorerRpcs('ltc-mainnet', { wait: async () => {}, timeoutMs: 700, probeMs: 60, cutMs: 100, now: () => clock, fetch: (url, opts) => new Promise((res, rej) => {
      const h = new URL(url).host, p = new URL(url).pathname; seen[h] = (seen[h] || 0) + 1; opts.signal.addEventListener('abort', () => rej(new Error('оборвано')));
      if (h === 'api.blockcypher.com') return;
      const g = NETWORKS['ltc-mainnet'].genesis, [st, body] = p.endsWith('/block-height/0') ? [200, g] : p.endsWith('/blockchain/block/0') ? [200, JSON.stringify({ data: { hash: g } })] : [404, 'not found'];
      setTimeout(() => res({ ok: st === 200, status: st, text: async () => body }), 2); }) });
    q = await ask(L); const q2 = await ask(L, 'gettxout', ['cd'.repeat(32), 0, true]);
    say(q.up === 2 && q2.up === 2 && seen['api.blockcypher.com'] === 1 && q.ms < 650 && q2.ms < 400, 'Litecoin: молчание одной службы не задерживает две другие', `${q.ms} и ${q2.ms} мс`);
  }

  console.log('\n══ 6. обзор кошелька: одиннадцать адресов, один сайт молчит ══\n');
  { await W.init();
    const watch = W.makeWatch(W.seedFromMnemonic(PHRASE), 'btc-mainnet');
    const mine = new Set(Array.from({ length: 11 }, (_, i) => watch.at(84, 0, i).address)), S = ['a', 'b', 'c'].map((x) => `https://${x}.example/api`);
    const at = []; let hang = false;                 // когда спрашивали молчащий
    const fetch = (url, opts) => new Promise((res, rej) => {
      const base = S.find((s) => url.startsWith(s + '/')), path = url.slice(base.length), addr = (path.match(/^\/address\/([^/]+)/) || [])[1], has = mine.has(addr);
      opts.signal.addEventListener('abort', () => rej(new Error('оборвано')));
      if (base === S[0] && hang) { at.push(path); return; }
      const reply = (status, body) => setTimeout(() => res({ ok: status === 200, status, text: async () => body }), 1);
      if (path === '/block-height/0') return reply(200, GEN);
      if (path === '/blocks/tip/height') return reply(200, '900000');
      if (/\/utxo$/.test(path)) return reply(200, JSON.stringify(has ? [{ txid: 'ab'.repeat(32), vout: [...mine].indexOf(addr), value: 5000, status: { confirmed: true, block_height: 899000 } }] : []));
      const st = { tx_count: has ? 1 : 0, funded_txo_sum: has ? 5000 : 0, spent_txo_sum: 0 };
      return reply(200, JSON.stringify({ chain_stats: st, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } }));
    });
    const chain = createChain({ netKey: 'btc-mainnet', genesis: GEN, sources: S, fetch, wait: async () => {}, timeoutMs: 900, probeMs: 150, cutMs: 150, tipGraceMs: 50 });
    const kept = new Map(), store = { list: () => [...kept.keys()].map((walletId) => ({ walletId, address: kept.get(walletId).a })), getKey: (id) => kept.get(id).k, put: (id, a, k) => kept.set(id, { a, k }), remove: (id) => kept.delete(id) };
    const svc = createUtxoService({ store, chainFor: () => chain, confirm: async () => true });
    await svc.login(PHRASE, { confirmed: true });
    const look = async () => { const t = Date.now(), r = await svc.scan({ coin: 'btc', mainnet: true }); return { r, ms: Date.now() - t }; };
    const calm = await look(); hang = true; const o = await look();
    say(calm.r.coins === 11 && o.r.coins === 11 && o.r.confirmed === calm.r.confirmed, 'все одиннадцать монет найдены и без молчащего сайта', JSON.stringify([calm.r.coins, o.r.coins]));
    say(o.ms < 900 && at.length <= 8, 'обзор ждёт молчащий сайт один раз, а не на каждом адресе', `${o.ms} мс, запросов к нему ${at.length} (первые шесть уходят разом; по одному на адрес было бы ≥ 18)`);
  }

  FINISHED = true; clearInterval(KEEP);
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
