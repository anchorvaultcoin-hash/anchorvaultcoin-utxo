// ДАННЫЕ ЦЕПИ ДЛЯ КОШЕЛЬКА BTC/LTC: публичные обозреватели (Esplora API).
//
// Зачем. Свой узел обычному человеку не поднять. Поэтому какие монеты лежат на
// адресах, сколько стоит комиссия и куда отправить подписанную транзакцию —
// спрашиваем у открытых обозревателей. Серверов проекта в цепочке нет.
//
// Чему обозреватель НЕ может навредить. Украсть он не может ничего: ключи у него
// не бывают, а сумма и скрипт каждой тратимой монеты сверяются по байтам её
// транзакции (txid — хеш этих байтов), подпись же обязуется суммами входов —
// подсунутое число дало бы просто недействительную транзакцию. Что он может —
// соврать о балансе или спрятать монету. Против этого:
//   * у Bitcoin пять независимых обозревателей (mempool.bitaroo.net, btcscan.org,
//     mempool.emzy.de, blockstream.info, mempool.space): 10.12.2026 у пользователя
//     mempool.space был недоступен, а blockstream.info и mempool.emzy.de резали
//     запросы (429) — с тремя BTC не подключался вовсе. Ответы сравниваются:
//     тратятся только монеты, которые подтверждают ВСЕ ответившие; расхождение
//     показывается;
//   * у каждого источника проверяется генезис: это действительно та сеть;
//   * адреса источников зашиты здесь, страница их не задаёт;
//   * ответы ограничены по времени и размеру, перенаправления запрещены.

'use strict';

const SOURCES = Object.freeze({
  'btc-mainnet': Object.freeze(['https://mempool.bitaroo.net/api', 'https://btcscan.org/api', 'https://mempool.emzy.de/api',
                                'https://blockstream.info/api', 'https://mempool.space/api']),
  'btc-signet': Object.freeze(['https://mempool.space/signet/api', 'https://blockstream.info/signet/api']),
  'ltc-mainnet': Object.freeze(['https://litecoinspace.org/api']),
  'ltc-testnet4': Object.freeze(['https://litecoinspace.org/testnet/api']),
});
// Ссылки на транзакцию для человека — те же обозреватели.
const TX_PAGE = Object.freeze({
  'btc-mainnet': 'https://mempool.space/tx/',
  'btc-signet': 'https://mempool.space/signet/tx/',
  'ltc-mainnet': 'https://litecoinspace.org/tx/',
  'ltc-testnet4': 'https://litecoinspace.org/testnet/tx/',
});

const TIMEOUT_MS = 20000;
const FEE_SANE_MAX = 500;         // выше — не оценка, а сбой источника (тот же предел, что LIMITS.MAX_RATE)
const MAX_JSON = 1 << 20;            // 1 МиБ
const MAX_RAW = 8 << 20;             // байты транзакции в hex
const MAX_TXS = 8 << 20;             // страница истории адреса: 25 транзакций со свидетелями
const PARALLEL = 6;                  // одновременных запросов к одному источнику
const RETRIES = 3;
const DOWN_MS = 5 * 60_000;          // не ответивший источник пропускается столько, пока есть другой
const TIP_GRACE_MS = 5000;           // высота: после первого ответа остальных ждём не дольше этого
const PROBE_MS = 5000;               // не ответивший источник в сверке — одна короткая попытка
const CUT_MS = 8000;                 // остальные отвечают, а этот молчит: столько ждём его и не переспрашиваем
const FRESH_MS = 30_000;             // «только что ответил»: связь есть
const LAG_MS = 3000;                 // отвечает дольше этого и вчетверо медленнее остальных — отстающий
const SKIP_MS = 5000;                // только что промолчал — столько не спрашиваем, пока отвечают другие
const READ_MS = 10 * 60_000;         // столько помним прочитанную историю засыпанного адреса
const LAG_BLOCKS = 3;                // отстал от большинства сильнее — новых денег не видит, в сверке не участвует

class ChainError extends Error {
  constructor(code, msg) { super(msg); this.name = 'ChainError'; this.code = code; }
}

const TX_RE = /^[0-9a-f]{64}$/;
const ADDR_RE = /^[a-zA-Z0-9]{14,100}$/;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

function host(base) { try { return new URL(base).host; } catch { return base; } }

// Тело ответа — с пределом ПО ХОДУ чтения: огромный ответ обрывается сразу, а не после загрузки в память.
async function readCapped(res, limit, name) {
  const tooBig = () => new ChainError('TOO_BIG', `${name}: слишком большой ответ`);
  if (!res.body || typeof res.body.getReader !== 'function') { const t = await res.text(); if (t.length > limit) throw tooBig(); return t; }
  const reader = res.body.getReader(), parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { try { await reader.cancel(); } catch (_) { /* уже закрыт */ } throw tooBig(); }
    parts.push(value);
  }
  const all = new Uint8Array(size); let off = 0;
  for (const p of parts) { all.set(p, off); off += p.byteLength; }
  return new TextDecoder().decode(all);
}

// Срок запроса — вместе с чтением тела: источник, который отвечает по байту в минуту, держал бы сторожа.
// Второй срок (cutMs) короче и действует, только если others() говорит «остальные отвечают»: значит, связь есть
// и дело в самом источнике. Свой таймер, а не AbortSignal.timeout: старые телефоны (WebView до 103) его не знают.
function deadline(ms, cutMs = ms, others = () => false) {
  const ac = new AbortController();
  let cut = false, look = null;
  const end = setTimeout(() => ac.abort(), ms);
  const check = () => { if (others()) { cut = true; ac.abort(); } else look = setTimeout(check, 500); };
  if (cutMs < ms) look = setTimeout(check, cutMs);
  return { signal: ac.signal, get late() { return ac.signal.aborted; }, get cut() { return cut; }, done() { clearTimeout(end); clearTimeout(look); } };
}

// Простой семафор на источник: обозреватели режут тех, кто стучится толпой.
function limiter(n) {
  let active = 0; const q = [];
  const next = () => { if (active >= n || !q.length) return; active++; const { fn, res, rej } = q.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); }); };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}

// Где у источника спросить первый блок. У служб с другим интерфейсом (utxo_witness.js) — своё место.
const GENESIS_AT = Object.freeze({ path: '/block-height/0', read: (t) => t });

function createChain({ netKey, genesis, genesisAt = GENESIS_AT, fetch: fetchFn = globalThis.fetch, sources = SOURCES[netKey], wait = sleep,
                       timeoutMs = TIMEOUT_MS, downMs = DOWN_MS, tipGraceMs = TIP_GRACE_MS, probeMs = PROBE_MS, cutMs = CUT_MS,
                       peers = null, skipMs = SKIP_MS, lagMs = LAG_MS, now = Date.now } = {}) {
  if (!Array.isArray(sources) || !sources.length) throw new ChainError('NO_SOURCE', `для сети ${netKey} нет обозревателей`);
  if (typeof fetchFn !== 'function') throw new ChainError('NO_FETCH', 'нет функции сетевого запроса');
  if (typeof genesis !== 'string' || !TX_RE.test(genesis)) throw new ChainError('NO_GENESIS', `для сети ${netKey} не задан генезис`);
  const srcs = sources.map(base => ({ base, name: host(base), run: limiter(PARALLEL), checked: null, lat: null, downUntil: 0, okAt: null, failAt: null, lag: 0, tip: null }));
  // У сторожа каждый обозреватель — отдельный «узел» со своей цепью из одного источника (utxo_rpc.js). О том, что
  // молчит именно он, а не связь, такая цепь узнаёт из общего списка peers: без него один заблокированный сайт
  // задерживал каждый вопрос сторожа на минуту, и отмена вывода тянулась минутами.
  if (peers) peers.push(...srcs);
  const pool = peers || srcs;
  // Источник, который не ответил (нет связи, 429/5xx после всех попыток),
  // помечается «упавшим» на downMs — пока есть другой рабочий:
  //   * поиск адресов (addressFast) и байты транзакции (rawTx, их сверяют с txid)
  //     его ПРОПУСКАЮТ — иначе каждый из десятков адресов ждал бы 3 × 20 с;
  //   * сверка монет, комиссия, отправка, высота и генезис его по-прежнему
  //     СПРАШИВАЮТ — одной короткой попыткой (probeMs): ответил — снова в
  //     сверке, нет — выпадает, как выпадал и раньше. Пропуск надолго ослабил бы
  //     сверку двух источников, поэтому только что промолчавшего не спрашивают лишь
  //     skipMs: вопросов подряд бывают десятки, и по 5 секунд на каждый — это минуты.
  const isDown = (src) => src.downUntil > now();
  const others = (src) => pool.filter(o => o !== src && o.checked !== false);
  const othersUp = (src) => others(src).some(o => !isDown(o));
  const recent = (at, ms) => at !== null && now() >= at && now() - at < ms;
  const othersAnswer = (src) => others(src).some(o => recent(o.okAt, FRESH_MS));
  // Самый быстрый из остальных: на медленной связи короткие сроки растут вместе с ним, чтобы не отсечь честных.
  const pace = (src) => { const l = others(src).map(o => o.lat).filter(x => x !== null); return l.length ? Math.min(...l) : 0; };

  async function request(src, path, { method = 'GET', body = null, limit = MAX_JSON, json = true, contentType = 'text/plain', skipIfDown = false } = {}) {
    if (!/^\/[A-Za-z0-9/_.-]*(\?includeHex=true)?$/.test(path)) throw new ChainError('BAD_PATH', 'недопустимый путь запроса');
    return src.run(async () => {
      const down = isDown(src) && othersUp(src), get = method === 'GET';
      if (down && (skipIfDown || (get && recent(src.failAt, skipMs)))) throw new ChainError('NET', `${src.name}: не отвечал — временно пропущен`);
      const tries = down ? 1 : RETRIES, tmo = down ? Math.min(timeoutMs, Math.max(probeMs, 3 * pace(src))) : timeoutMs;
      let lastErr = null;
      for (let attempt = 0; attempt < tries; attempt++) {
        let res, text;
        const t0 = Date.now(), again = attempt + 1 < tries;
        // Отправку раньше срока не рвём: источник мог уже принять транзакцию.
        const till = deadline(tmo, get ? Math.max(cutMs, 4 * pace(src)) : tmo, () => othersAnswer(src));
        try {
          res = await fetchFn(src.base + path, {
            method, redirect: 'error', cache: 'no-store', credentials: 'omit',
            headers: body === null ? { accept: json ? 'application/json' : 'text/plain' } : { 'content-type': contentType },
            body: body === null ? undefined : body,
            signal: till.signal,
          });
          text = await readCapped(res, limit, src.name);
        } catch (e) {
          if (e instanceof ChainError) throw e;                      // слишком большой ответ
          lastErr = new ChainError('NET', till.late ? `${src.name}: не ответил вовремя` : `${src.name}: нет связи (${String(e && e.message || e).slice(0, 80)})`);
          if (!get || till.cut || !again) break;
          await wait(500 * (attempt + 1)); continue;
        } finally { till.done(); }
        if (res.status === 429 || res.status >= 500) {
          lastErr = new ChainError('BUSY', `${src.name}: ответ ${res.status}${text ? ' — ' + text.slice(0, 120) : ''}`);
          if (!get || !again) break;
          await wait(1000 * 2 ** attempt); continue;
        }
        src.okAt = now();
        // Ответил — жив, даже если ответ «такой транзакции нет» (404). Скорость нужна поиску адресов: он идёт через быстрый.
        if (res.ok || res.status === 404) {
          const dt = Date.now() - t0;
          src.lat = src.lat === null ? dt : Math.round(src.lat * 0.7 + dt * 0.3);
          // Отвечает, но тянет: три таких ответа подряд — и дальше спрашиваем его изредка, как упавшего. Иначе один сайт,
          // отвечая чуть быстрее предела, растягивал бы каждый обход сторожа и каждое нажатие на минуты.
          src.lag = dt > lagMs && dt > 4 * pace(src) && othersAnswer(src) ? src.lag + 1 : 0;
          if (src.lag < 3) src.downUntil = 0; else { src.failAt = now(); src.downUntil = src.failAt + downMs; }
        }
        if (!res.ok) throw new ChainError('REFUSED', `${src.name}: ${res.status} ${text.slice(0, 200)}`);
        if (!json) return text.trim();
        try { return JSON.parse(text); } catch { throw new ChainError('BAD_REPLY', `${src.name}: ответ не JSON`); }
      }
      const err = lastErr || new ChainError('NET', `${src.name}: нет ответа`);
      if (err.code === 'NET' || err.code === 'BUSY') { src.failAt = now(); src.downUntil = src.failAt + downMs; }
      throw err;
    });
  }

  // Та ли это сеть: генезис источника обязан совпасть с карточкой сети.
  async function checked(src, skipIfDown = false) {
    if (src.checked === true) return;
    const said = await request(src, genesisAt.path, { json: false, skipIfDown });
    let g; try { g = String(genesisAt.read(said)); } catch { throw new ChainError('BAD_REPLY', `${src.name}: первый блок не назван`); }
    if (g.toLowerCase() !== genesis) {
      src.checked = false;
      throw new ChainError('WRONG_NETWORK', `${src.name}: это другая сеть (генезис ${g.slice(0, 16)}…)`);
    }
    src.checked = true;
  }
  // На сколько блоков источник отстал. Он честен, но завис: новых денег не видит, и в сверке «согласны все» запер бы
  // их, а самым быстрым — показал бы пустой кошелёк. Мерка — большинство источников, а не самая большая высота:
  // выдуманной высотой честных из сверки не выбить. Из двух источников отставшим не считается ни один.
  function behind(src) {
    const tips = srcs.map(s => s.tip).filter(h => h !== null).sort((a, b) => b - a), n = tips[tips.length >> 1] - src.tip;
    return src.tip !== null && n > LAG_BLOCKS ? n : 0;
  }
  // Порядок вопросов «кто ответит первым»: рабочие и не отставшие вперёд, среди них — быстрые.
  const byspeed = () => srcs.filter(s => s.checked !== false)
    .sort((a, b) => (isDown(a) - isDown(b)) || (!!behind(a) - !!behind(b)) || ((a.lat ?? 1e9) - (b.lat ?? 1e9)));
  // Спросить ВСЕ источники; упавший возвращается как { ok:false, error }. fresh — отставших не слушать.
  async function all(fn, { fresh = false } = {}) {
    return Promise.all(srcs.map(async (src) => {
      try {
        if (fresh && behind(src)) throw new ChainError('LAG', `${src.name}: отстал от сети на ${behind(src)} блоков — пропущен`);
        await checked(src); return { src: src.name, ok: true, value: await fn(src) };
      }
      catch (e) { return { src: src.name, ok: false, error: e instanceof ChainError ? e.message : String(e && e.message || e), code: (e && e.code) || null }; }
    }));
  }
  const oks = (rs) => {
    const good = rs.filter(r => r.ok);
    if (!good.length) throw new ChainError('ALL_DOWN', 'обозреватели не отвечают: ' + rs.map(r => r.error).join('; '));
    return good;
  };

  // Высота — наибольшая из ответивших. После первого ответа остальных ждём не
  // дольше tipGraceMs: зависший источник не держит весь обход.
  async function tip() {
    const vals = [], errs = [];
    await new Promise((resolve) => {
      let left = srcs.length, grace = null;
      const done = () => { if (--left === 0) { clearTimeout(grace); resolve(); } };
      for (const src of srcs) (async () => {
        try {
          await checked(src);
          const h = Number(await request(src, '/blocks/tip/height', { json: false }));
          if (!isCount(h)) throw new ChainError('BAD_REPLY', `${src.name}: высота не число`);
          vals.push(src.tip = h);
          if (!grace && left > 1) grace = setTimeout(resolve, tipGraceMs);
        } catch (e) { errs.push(e instanceof ChainError ? e.message : String(e && e.message || e)); }
        done();
      })();
    });
    if (!vals.length) throw new ChainError('ALL_DOWN', 'обозреватели не отвечают: ' + errs.join('; '));
    return Math.max(...vals);
  }

  // ПЕРЕПОЛНЕННЫЙ АДРЕС. Список монет обозреватели отдают, только если на адресе их не больше 500, а сводку — пока
  // история не слишком длинная. Засыпать чужой адрес мелочью может кто угодно за несколько долларов, и кошелёк
  // переставал видеть свои деньги, а сторож — доплачивать за отмену кражи. Историю по страницам отдают все.
  const crowded = (e) => e instanceof ChainError && e.code === 'REFUSED' && /too many|too large/i.test(e.message);
  // Использовался ли адрес и что на нём — от каждого источника.
  async function summary(src, addr, opts = {}) {
    try { return stats(await request(src, `/address/${addr}`, opts), src.name); }
    catch (e) { if (!crowded(e)) throw e; return { txCount: 1, confirmed: 0n, pending: 0n }; }   // длинная история — значит, адрес в деле
  }
  function stats(j, name) {
    const ok = (s) => s && isCount(s.tx_count) && isCount(s.funded_txo_sum) && isCount(s.spent_txo_sum);
    if (!j || !ok(j.chain_stats) || !ok(j.mempool_stats)) throw new ChainError('BAD_REPLY', `${name}: неожиданный ответ об адресе`);
    return { txCount: j.chain_stats.tx_count + j.mempool_stats.tx_count,
      confirmed: BigInt(j.chain_stats.funded_txo_sum) - BigInt(j.chain_stats.spent_txo_sum),
      pending: BigInt(j.mempool_stats.funded_txo_sum) - BigInt(j.mempool_stats.spent_txo_sum) };
  }
  async function address(addr) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    return all((src) => summary(src, addr), { fresh: true });
  }
  // Был ли адрес в деле — у самого быстрого источника, при сбое у следующего.
  // Это поиск адресов, а не деньги: монеты к отправке сверяются у ВСЕХ (utxos).
  // Соврать «в минус» — спрятать адрес, и человек увидит меньше, чем есть. Соврать «в плюс» — назвать пустые
  // адреса занятыми: поэтому адрес сдачи по этим ответам далеко не уходит (utxo_wallet.js, buildSend).
  async function addressFast(addr) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    const order = byspeed();
    const errors = [];
    for (const src of order) {
      try { await checked(src, true); return { src: src.name, ok: true, value: await summary(src, addr, { skipIfDown: true }), errors }; }
      catch (e) { errors.push(e instanceof ChainError ? e.message : String(e && e.message || e)); }
    }
    throw new ChainError('ALL_DOWN', 'обозреватели не отвечают: ' + errors.join('; '));
  }
  function utxoList(j, name) {
    if (!Array.isArray(j) || j.length > 5000) throw new ChainError('BAD_REPLY', `${name}: неожиданный список монет`);
    return j.map(u => {
      if (!u || typeof u.txid !== 'string' || !TX_RE.test(u.txid) || !isCount(u.vout) || !isCount(u.value) || !u.status || typeof u.status.confirmed !== 'boolean')
        throw new ChainError('BAD_REPLY', `${name}: монета описана неверно`);
      const height = u.status.confirmed ? u.status.block_height : null;
      if (u.status.confirmed && !(isCount(height) && height > 0)) throw new ChainError('BAD_REPLY', `${name}: у монеты нет высоты блока`);
      return { txid: u.txid, vout: u.vout, value: BigInt(u.value), height };
    });
  }
  async function utxos(addr) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    return all(async (src) => {
      try { return utxoList(await request(src, `/address/${addr}/utxo`), src.name); }
      catch (e) { if (!crowded(e)) throw e; return unspentOf(addr, await longHistory(src, addr)); }
    }, { fresh: true });
  }
  // История засыпанного адреса: прочитанное помним, иначе каждый обход — сотня запросов, и нас отрезали бы за частоту.
  const read = new Map();
  async function longHistory(src, addr) {
    const k = `${src.name}|${addr}`, was = read.get(k), had = was && now() - was.at < READ_MS && now() >= was.at ? was : null;
    const h = await pages(src, addr, { known: had && new Set(had.txs.map(t => t.txid)) });
    const got = new Set(h.txs.map(t => t.txid)), txs = h.met ? [...h.txs, ...had.txs.filter(t => !got.has(t.txid))] : h.txs;
    const complete = h.met ? had.complete : h.complete;
    read.set(k, { at: h.met ? had.at : now(), txs: txs.filter(t => t.height !== null), complete });
    return { txs, complete };
  }
  // Монеты адреса по его истории. Страницы идут от новых к старым, а трата всегда новее самой монеты, поэтому
  // о каждой увиденной монете известно верно, и не потрачена ли она; partial — до самых старых не дочитали.
  function unspentOf(addr, { txs, complete }) {
    const spent = new Set(txs.flatMap(t => t.vin.map(v => v.prev)));
    const list = txs.flatMap(t => t.vout.map((o, vout) => ({ txid: t.txid, vout, value: o.value, height: t.height, addr: o.addr })))
      .filter(u => u.addr === addr && !spent.has(`${u.txid}:${u.vout}`)).map(({ addr: _, ...u }) => u);
    return Object.assign(list, { partial: !complete });
  }
  // Не потрачена ли одна известная монета — от каждого источника (сколько бы монет ни было на её адресе).
  async function unspent(txid, vout) {
    if (!TX_RE.test(txid) || !isCount(vout)) throw new ChainError('BAD_TXID', 'недопустимая монета');
    return all(async (src) => {
      const j = await request(src, `/tx/${txid}/outspend/${vout}`);
      if (!j || typeof j.spent !== 'boolean') throw new ChainError('BAD_REPLY', `${src.name}: неожиданный ответ о монете`);
      return !j.spent;
    }, { fresh: true });
  }

  // ИСТОРИЯ АДРЕСА (только чтение, для экрана «История операций»): Esplora
  // /address/:a/txs — неподтверждённые и первые 25 подтверждённых, дальше
  // /address/:a/txs/chain/:последний_txid. Спрашивается быстрый источник, при сбое
  // следующий — как поиск адресов. Источник может только скрыть операцию (человек
  // увидит меньше); денег эти данные не касаются — монеты к отправке сверяются в utxos.
  function txList(j, name) {
    if (!Array.isArray(j) || j.length > 100) throw new ChainError('BAD_REPLY', `${name}: неожиданный список транзакций`);
    const io = (x, k) => (x && x[k] && typeof x[k].scriptpubkey_address === 'string' ? x[k].scriptpubkey_address : null);
    return j.map(tx => {
      if (!tx || typeof tx.txid !== 'string' || !TX_RE.test(tx.txid) || !Array.isArray(tx.vin) || !Array.isArray(tx.vout) || !tx.status || typeof tx.status.confirmed !== 'boolean')
        throw new ChainError('BAD_REPLY', `${name}: транзакция описана неверно`);
      const height = tx.status.confirmed ? tx.status.block_height : null;
      const time = tx.status.confirmed ? tx.status.block_time : null;
      if (tx.status.confirmed && !(isCount(height) && height > 0 && isCount(time))) throw new ChainError('BAD_REPLY', `${name}: у транзакции нет блока`);
      const vin = tx.vin.map(v => {
        if (v && v.is_coinbase) return { addr: null, value: 0n, prev: null };
        if (!v || !v.prevout || !isCount(v.prevout.value)) throw new ChainError('BAD_REPLY', `${name}: вход описан неверно`);
        return { addr: io(v, 'prevout'), value: BigInt(v.prevout.value), prev: `${v.txid}:${v.vout}` };
      });
      const vout = tx.vout.map(o => {
        if (!o || !isCount(o.value)) throw new ChainError('BAD_REPLY', `${name}: выход описан неверно`);
        return { addr: typeof o.scriptpubkey_address === 'string' ? o.scriptpubkey_address : null, value: BigInt(o.value) };
      });
      return { txid: tx.txid, height, time, fee: isCount(tx.fee) ? BigInt(tx.fee) : null, vin, vout };
    });
  }
  // known — уже прочитанные подтверждённые транзакции: дойдя до них (met), дальше не читаем.
  async function pages(src, addr, { maxPages = 20, known = null, ...opts } = {}) {
    const out = [], seen = new Set();
    let page = txList(await request(src, `/address/${addr}/txs`, { ...opts, limit: MAX_TXS }), src.name);
    for (let n = 0; ; n++) {
      let lastConf = null;
      for (const t of page) { if (!seen.has(t.txid)) { seen.add(t.txid); out.push(t); } if (t.height !== null) lastConf = t.txid; }
      const conf = page.filter(t => t.height !== null).length;
      if (known && page.some(t => t.height !== null && known.has(t.txid))) return { txs: out, met: true };
      if (conf < 25 || !lastConf) return { txs: out, complete: true };
      if (n + 1 >= maxPages) return { txs: out, complete: false };
      page = txList(await request(src, `/address/${addr}/txs/chain/${lastConf}`, { ...opts, limit: MAX_TXS }), src.name);
    }
  }
  async function addressTxs(addr, { maxPages = 20 } = {}) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    const order = byspeed();
    const errors = [];
    for (const src of order) {
      try {
        await checked(src, true);
        return { src: src.name, ...await pages(src, addr, { maxPages, skipIfDown: true }), errors };
      } catch (e) { errors.push(e instanceof ChainError ? e.message : String(e && e.message || e)); }
    }
    throw new ChainError('ALL_DOWN', 'обозреватели не отвечают: ' + errors.join('; '));
  }

  // Байты транзакции: годится ответ любого источника — их сверяет с txid кошелёк.
  async function rawTx(txid) {
    if (!TX_RE.test(txid)) throw new ChainError('BAD_TXID', 'недопустимый txid');
    let last = null;
    for (const src of srcs) {
      try {
        await checked(src, true);
        const h = (await request(src, `/tx/${txid}/hex`, { json: false, limit: MAX_RAW, skipIfDown: true })).toLowerCase();
        if (/^([0-9a-f]{2})+$/.test(h)) return h;
        last = new ChainError('BAD_REPLY', `${src.name}: байты транзакции не hex`);
      } catch (e) { last = e; }
    }
    throw last || new ChainError('ALL_DOWN', 'байты транзакции не получены');
  }

  // Ставки (сат/вБ). Берём наибольшую из ответов: заниженная ставка — зависшая
  // транзакция; завышенную ограничивает потолок кошелька и окно подтверждения.
  async function feeRates() {
    const rs = oks(await all(async (src) => {
      try {
        const j = await request(src, '/v1/fees/recommended');
        const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100000;
        if (j && ok(j.fastestFee) && ok(j.halfHourFee) && ok(j.hourFee)) return { fast: j.fastestFee, normal: j.halfHourFee, slow: j.hourFee };
      } catch (e) { if (!(e instanceof ChainError) || e.code !== 'REFUSED') throw e; }
      const j = await request(src, '/fee-estimates');
      const pick = (k) => { const v = j && j[k]; return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100000 ? v : null; };
      const fast = pick('1') ?? pick('2'), normal = pick('3') ?? pick('6'), slow = pick('6') ?? pick('12');
      if (fast === null || normal === null || slow === null) throw new ChainError('BAD_REPLY', `${src.name}: нет оценки комиссии`);
      return { fast, normal, slow };
    }));
    // Оценка одного источника бывает абсурдной (так Blockstream в signet отдаёт 1999 сат/вБ
    // при пустых блоках). Такая оценка отбрасывается, если другой источник даёт разумную.
    const sane = rs.filter(r => r.value.normal <= FEE_SANE_MAX);
    const use = sane.length ? sane : rs;
    const up = (k) => Math.max(1, Math.ceil(Math.max(...use.map(r => r.value[k]))));
    return { fast: up('fast'), normal: up('normal'), slow: up('slow') };
  }

  // Публикация — во ВСЕ источники сразу: если один промолчал, примет другой.
  async function broadcast(rawHex, txid) {
    if (!/^([0-9a-f]{2})+$/.test(rawHex) || !TX_RE.test(txid)) throw new ChainError('BAD_TX', 'нечего публиковать');
    const rs = await all(async (src) => request(src, '/tx', { method: 'POST', body: rawHex, json: false }));
    const accepted = rs.filter(r => r.ok && String(r.value).toLowerCase() === txid).map(r => r.src);
    const already = rs.filter(r => !r.ok && /txn-already-known|txn-already-in-mempool|already in (the )?(block ?chain|mempool)/i.test(r.error)).map(r => r.src);
    if (!accepted.length && !already.length) {
      const why = rs.map(r => r.ok ? `${r.src}: ответил не тем txid` : r.error).join('; ');
      throw new ChainError('REJECTED', `сеть не приняла транзакцию: ${why.slice(0, 600)}`);
    }
    return { txid, accepted: [...accepted, ...already], errors: rs.filter(r => !r.ok && !already.includes(r.src)).map(r => r.error) };
  }

  // Низкоуровневый запрос к ПЕРВОМУ источнику цепи — для переходника движка
  // сейфа (utxo_rpc.js), где у каждого обозревателя своя цепь из одного источника.
  // Ошибка ответа (400/404) приходит как ChainError с текстом обозревателя.
  async function call(path, opts = {}) {
    const src = srcs[0];
    await checked(src);
    return request(src, path, opts);
  }

  return { netKey, sources: srcs.map(s => s.name), tip, address, addressFast, addressTxs, utxos, unspent, rawTx, feeRates, broadcast, call, txPage: TX_PAGE[netKey] || null };
}

module.exports = { createChain, SOURCES, TX_PAGE, ChainError };
