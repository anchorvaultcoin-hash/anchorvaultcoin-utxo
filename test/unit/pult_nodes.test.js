// СПИСОК УЗЛОВ. Данные сейфа перед подписью подтверждает большинство, поэтому у каждого узла ровно один голос:
// один и тот же узел дважды и две двери одной компании большинством не считаются.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const fn = (s) => cut(s, '\n}\n') + '\n}\n', J = JSON.stringify, nap = (ms) => new Promise((r) => setTimeout(r, ms));
const lists = new Function(cut('const RPC_LISTS = {', '\n};') + '\n}; return RPC_LISTS;')(), host = (u) => new URL(u).hostname, firm = (u) => host(u).split('.').slice(-2).join('.');
const src = cut('let RPC_POOL = [];', '\nconst RPC_ENOUGH') + '\nconst RPC_ENOUGH = 3, RPC_LATE_MS = 60, RPC_CUT_MS = 300;\n' + (html.includes('const nodeFirm') ? cut('const nodeFirm', '\nasync function probeRpc(') : '') + fn('async function createProvider(network) {') + fn('function cutAt(job, ms){')
  + fn('async function askNodes(') + fn('function mostSaid(') + cut('let RPC_POOL_TRY = 0', 'async function quorumGuard(') + fn('async function quorumGuard(');

// slow: сколько узел думает; lie: узел → что он врёт об аварийном адресе; dead: узел не отвечает.
const mk = (o = {}) => {
  const asked = [], told = [], S = { user: 'я', vid: 1n, route: 'ops' }, pace = (u) => (o.slow ? o.slow(host(u)) : 5);
  const env = { RPC_LISTS: o.lists || lists, NET_CHAIN: { mainnet: 1n }, ETH_NET: 'mainnet', S, C: { CONTRACT: 'сейф' }, ABI: [], console: { log() {} }, setTimeout, clearTimeout, setInterval, clearInterval, URL,
    rpcRaw: async (u) => { await nap(pace(u)); return { ok: true, chain: '0x1' }; }, mainNode: (pool) => ({ pool }), perr: (e) => e.message, t: (k) => k, tl: (x) => x, route: () => {}, log: (x) => told.push(typeof x === 'function' ? x() : x), toast: (m) => told.push(m), cdlg: async (a, b) => { told.push('вопрос: ' + b); return !!o.yes; },
    probeRpc: async (url) => { asked.push(host(url)); await nap(pace(url)); if (o.dead && o.dead(host(url))) throw new Error('timeout'); return { url, getBlockNumber: async () => { await nap(1); return 100; } }; },
    ethers: { Contract: class { constructor(a, b, p) { this.h = host(p.url); } async getVaultAuth() { return ['n', 'осн', 'зап']; } async getVaultCore() { return [1, 'токен', 5, 0, 0]; } async globalEmergency() { return (o.lie && o.lie(this.h)) || 'правда'; } } } };
  const P = new Function('env', `with(env){${src} return { createProvider, ensureRpcPool, quorumGuard, pool: () => RPC_POOL.map((x) => x.url), first: (h) => RPC_POOL.sort((a, b) => (a.url.includes(h) ? -1 : 0) - (b.url.includes(h) ? -1 : 0)) }; }`)(env);
  return { ...P, S, asked, told };
};
const twice = (l) => l.filter((x, i) => l.indexOf(x) !== i);

(async () => {
  // ── 1. список пополняют сразу из нескольких мест ──
  // Пульт ещё подключается к узлам, а главная, тревоги и сверка уже просят их список.
  for (const [what, slow] of [['узлы отвечают одинаково быстро', () => 12], ['узлы отвечают один за другим', (h) => 8 + 10 * lists.mainnet.findIndex((u) => host(u) === h)], ['первые — самые медленные', (h) => 130 - 10 * lists.mainnet.findIndex((u) => host(u) === h)]]) {
    const k = mk({ slow }), up = k.createProvider('mainnet'); await nap(2); const n = k.asked.length; await Promise.all([up, k.ensureRpcPool(), k.ensureRpcPool()]); await nap(420);
    say(!twice(k.pool()).length && k.pool().length >= 3 && !twice(k.asked).length, `${what}: каждый узел в списке один раз и опрошен один раз`, J([k.pool().map(host), k.asked]));
    say(!twice(k.pool().map(firm)).length && k.pool().length === new Set(lists.mainnet.map(firm)).size, `${what}: две двери одной компании — один голос, остальные компании на месте`, J(k.pool().map(host)));
  }
  // Лжец, попавший в список дважды, сошёл бы за большинство.
  for (const [what, liars, quick] of [['первый узел', [host(lists.mainnet[0])], 12], ['компания с тремя дверями', lists.mainnet.map(host).filter((h) => /blxrbdn/.test(h)), 4]]) {
    const k = mk({ slow: (h) => (liars.includes(h) ? quick : 12), lie: (h) => liars.includes(h) && 'адрес вора' }), up = k.createProvider('mainnet'); await nap(2); await Promise.all([up, k.ensureRpcPool()]); await nap(200); k.first(liars[0]); k.told.length = 0;
    const sign = await k.quorumGuard('я', 1n), left = k.pool().map(host).filter((h) => liars.includes(h));
    say(sign === false && k.told.includes('qg_main') && !left.length, `лжёт ${what}: слово одно, подпись не поставлена, экран перечитан, лжеца больше не спрашивают`, J([sign, k.told, left]));
  }

  // ── 2. узлов не хватает ──
  {
    const near = lists.mainnet.slice(0, 4).map(host);
    let k = mk({ slow: () => 40 }); const all = [k.ensureRpcPool(), k.ensureRpcPool(), k.ensureRpcPool()]; await all[2]; say(k.pool().length === 4 && J(k.asked) === J(near), 'узлы уже спрашивают — остальные ждут того же ответа, а не видят «узел один»', J([k.pool().length, k.asked]));
    k = mk({ slow: () => 40 }); const up = k.createProvider('mainnet'); await nap(2); const g = await k.quorumGuard('я', 1n); say(g === true && !k.told.some((x) => /^вопрос/.test(x)), 'подпись нажали, пока пульт подключается, — сверка дождалась узлов, лишнего вопроса нет', J([g, k.told])); await up;
    k = mk({ slow: () => 4000 }); k.createProvider('mainnet').catch(() => {}); await nap(2); const t0 = Date.now(); k.ensureRpcPool().catch(() => {}); const w = await Promise.race([k.quorumGuard('я', 1n), nap(120).then(() => 'ждёт')]); say(w === 'ждёт' && Date.now() - t0 < 400, 'узлы молчат — сверка ждёт отмеренное, а не бросается подписывать', J(w));
    k = mk({ dead: () => true }); await k.ensureRpcPool(); const n = k.asked.length; await k.ensureRpcPool(); const no = await k.quorumGuard('я', 1n); say(n === 4 && k.asked.length === 4 && no === false && k.told.some((x) => /qg_single/.test(x)), 'сети нет — узлы не дёргаем подряд, о единственном узле сказано вопросом, «нет» — подписи нет', J([n, k.asked.length, no, k.told]));
  }

  // ── 3. тренировка ──
  { const k = mk({ lists: { mainnet: lists.sepolia } }); await k.createProvider('mainnet'); await nap(80); say(k.pool().length === lists.sepolia.length, 'в тренировке все узлы — разные компании', J(k.pool().map(host))); }
  say(!/RPC_POOL\.push\(/.test(html) && (html.match(/poolAdd\(/g) || []).length === 3, 'в список узлы попадают только через проверку «один узел — один голос»');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('СБОЙ ПРОВЕРКИ', e); process.exit(1); });
