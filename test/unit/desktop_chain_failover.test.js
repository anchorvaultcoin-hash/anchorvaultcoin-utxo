// КОШЕЛЁК BTC/LTC: зависший обозреватель не держит обход (desktop/lib/utxo_chain.js).
//
// Случай из жизни: mempool.space не отвечает, blockstream.info отвечает. Раньше
// каждый запрос ждал зависший источник 3 × 20 с, и «Ищу монеты…» шло минутами.
// Теперь: не ответивший источник временно пропускается, пока есть рабочий;
// высоту не ждём дольше grace после первого ответа; сверка монет — у всех,
// кто отвечает. Время в тесте сжато: попытка 60 мс, пропуск 1 с.

const { createChain } = require('../../desktop/lib/utxo_chain.js');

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
    wait: async () => {}, timeoutMs: 60, downMs: 1000, tipGraceMs: 150, probeMs: 100, now: () => clock }, extra));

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

  FINISHED = true; clearInterval(KEEP);
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
