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

// Простой семафор на источник: обозреватели режут тех, кто стучится толпой.
function limiter(n) {
  let active = 0; const q = [];
  const next = () => { if (active >= n || !q.length) return; active++; const { fn, res, rej } = q.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); }); };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}

function createChain({ netKey, genesis, fetch: fetchFn = globalThis.fetch, sources = SOURCES[netKey], wait = sleep,
                       timeoutMs = TIMEOUT_MS, downMs = DOWN_MS, tipGraceMs = TIP_GRACE_MS, probeMs = PROBE_MS, now = Date.now } = {}) {
  if (!Array.isArray(sources) || !sources.length) throw new ChainError('NO_SOURCE', `для сети ${netKey} нет обозревателей`);
  if (typeof fetchFn !== 'function') throw new ChainError('NO_FETCH', 'нет функции сетевого запроса');
  if (typeof genesis !== 'string' || !TX_RE.test(genesis)) throw new ChainError('NO_GENESIS', `для сети ${netKey} не задан генезис`);
  const srcs = sources.map(base => ({ base, name: host(base), run: limiter(PARALLEL), checked: null, lat: null, downUntil: 0 }));
  // Источник, который не ответил (нет связи, 429/5xx после всех попыток),
  // помечается «упавшим» на downMs — пока есть другой рабочий:
  //   * поиск адресов (addressFast) и байты транзакции (rawTx, их сверяют с txid)
  //     его ПРОПУСКАЮТ — иначе каждый из десятков адресов ждал бы 3 × 20 с;
  //   * сверка монет, комиссия, отправка, высота и генезис его по-прежнему
  //     СПРАШИВАЮТ — одной короткой попыткой (probeMs): ответил — снова в
  //     сверке, нет — выпадает, как выпадал и раньше. Пропуск здесь ослабил бы
  //     сверку двух источников.
  const isDown = (src) => src.downUntil > now();
  const othersUp = (src) => srcs.some(o => o !== src && o.checked !== false && !isDown(o));

  async function request(src, path, { method = 'GET', body = null, limit = MAX_JSON, json = true, contentType = 'text/plain', skipIfDown = false } = {}) {
    if (!/^\/[A-Za-z0-9/_.-]*$/.test(path)) throw new ChainError('BAD_PATH', 'недопустимый путь запроса');
    return src.run(async () => {
      const down = isDown(src) && othersUp(src);
      if (down && skipIfDown) throw new ChainError('NET', `${src.name}: не отвечал — временно пропущен`);
      const tries = down ? 1 : RETRIES, tmo = down ? Math.min(timeoutMs, probeMs) : timeoutMs;
      let lastErr = null;
      for (let attempt = 0; attempt < tries; attempt++) {
        let res;
        const t0 = Date.now();
        try {
          res = await fetchFn(src.base + path, {
            method, redirect: 'error', cache: 'no-store', credentials: 'omit',
            headers: body === null ? { accept: json ? 'application/json' : 'text/plain' } : { 'content-type': contentType },
            body: body === null ? undefined : body,
            signal: AbortSignal.timeout(tmo),
          });
        } catch (e) {
          lastErr = new ChainError('NET', `${src.name}: нет связи (${String(e && e.message || e).slice(0, 80)})`);
          if (method !== 'GET') break;
          await wait(500 * (attempt + 1)); continue;
        }
        const text = await readCapped(res, limit, src.name);
        if (res.status === 429 || res.status >= 500) {
          lastErr = new ChainError('BUSY', `${src.name}: ответ ${res.status}${text ? ' — ' + text.slice(0, 120) : ''}`);
          if (method !== 'GET') break;
          await wait(1000 * 2 ** attempt); continue;
        }
        if (!res.ok) throw new ChainError('REFUSED', `${src.name}: ${res.status} ${text.slice(0, 200)}`);
        // Скорость источника — по удачным ответам: поиск адресов идёт через быстрый.
        const dt = Date.now() - t0;
        src.lat = src.lat === null ? dt : Math.round(src.lat * 0.7 + dt * 0.3);
        src.downUntil = 0;
        if (!json) return text.trim();
        try { return JSON.parse(text); } catch { throw new ChainError('BAD_REPLY', `${src.name}: ответ не JSON`); }
      }
      const err = lastErr || new ChainError('NET', `${src.name}: нет ответа`);
      if (err.code === 'NET' || err.code === 'BUSY') src.downUntil = now() + downMs;
      throw err;
    });
  }

  // Та ли это сеть: генезис источника обязан совпасть с карточкой сети.
  async function checked(src, skipIfDown = false) {
    if (src.checked === true) return;
    const g = await request(src, '/block-height/0', { json: false, skipIfDown });
    if (g.toLowerCase() !== genesis) {
      src.checked = false;
      throw new ChainError('WRONG_NETWORK', `${src.name}: это другая сеть (генезис ${g.slice(0, 16)}…)`);
    }
    src.checked = true;
  }
  // Спросить ВСЕ источники; упавший возвращается как { ok:false, error }.
  async function all(fn) {
    return Promise.all(srcs.map(async (src) => {
      try { await checked(src); return { src: src.name, ok: true, value: await fn(src) }; }
      catch (e) { return { src: src.name, ok: false, error: e instanceof ChainError ? e.message : String(e && e.message || e) }; }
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
          vals.push(h);
          if (!grace && left > 1) grace = setTimeout(resolve, tipGraceMs);
        } catch (e) { errs.push(e instanceof ChainError ? e.message : String(e && e.message || e)); }
        done();
      })();
    });
    if (!vals.length) throw new ChainError('ALL_DOWN', 'обозреватели не отвечают: ' + errs.join('; '));
    return Math.max(...vals);
  }

  // Использовался ли адрес и что на нём — от каждого источника.
  function stats(j, name) {
    const ok = (s) => s && isCount(s.tx_count) && isCount(s.funded_txo_sum) && isCount(s.spent_txo_sum);
    if (!j || !ok(j.chain_stats) || !ok(j.mempool_stats)) throw new ChainError('BAD_REPLY', `${name}: неожиданный ответ об адресе`);
    return { txCount: j.chain_stats.tx_count + j.mempool_stats.tx_count,
      confirmed: BigInt(j.chain_stats.funded_txo_sum) - BigInt(j.chain_stats.spent_txo_sum),
      pending: BigInt(j.mempool_stats.funded_txo_sum) - BigInt(j.mempool_stats.spent_txo_sum) };
  }
  async function address(addr) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    return all(async (src) => stats(await request(src, `/address/${addr}`), src.name));
  }
  // Был ли адрес в деле — у самого быстрого источника, при сбое у следующего.
  // Это поиск адресов, а не деньги: монеты к отправке сверяются у ВСЕХ (utxos).
  // Соврать здесь источник может только «в минус» — спрятать адрес, и тогда
  // человек увидит меньше, чем есть; украсть так нельзя.
  async function addressFast(addr) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    const order = srcs.filter(s => s.checked !== false).sort((a, b) => (isDown(a) - isDown(b)) || ((a.lat ?? 1e9) - (b.lat ?? 1e9)));
    const errors = [];
    for (const src of order) {
      try { await checked(src, true); return { src: src.name, ok: true, value: stats(await request(src, `/address/${addr}`, { skipIfDown: true }), src.name), errors }; }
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
    return all(async (src) => utxoList(await request(src, `/address/${addr}/utxo`), src.name));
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
        if (v && v.is_coinbase) return { addr: null, value: 0n };
        if (!v || !v.prevout || !isCount(v.prevout.value)) throw new ChainError('BAD_REPLY', `${name}: вход описан неверно`);
        return { addr: io(v, 'prevout'), value: BigInt(v.prevout.value) };
      });
      const vout = tx.vout.map(o => {
        if (!o || !isCount(o.value)) throw new ChainError('BAD_REPLY', `${name}: выход описан неверно`);
        return { addr: typeof o.scriptpubkey_address === 'string' ? o.scriptpubkey_address : null, value: BigInt(o.value) };
      });
      return { txid: tx.txid, height, time, fee: isCount(tx.fee) ? BigInt(tx.fee) : null, vin, vout };
    });
  }
  async function addressTxs(addr, { maxPages = 20 } = {}) {
    if (!ADDR_RE.test(addr)) throw new ChainError('BAD_ADDRESS', 'недопустимый адрес');
    const order = srcs.filter(s => s.checked !== false).sort((a, b) => (isDown(a) - isDown(b)) || ((a.lat ?? 1e9) - (b.lat ?? 1e9)));
    const errors = [];
    for (const src of order) {
      try {
        await checked(src, true);
        const out = [], seen = new Set();
        let page = txList(await request(src, `/address/${addr}/txs`, { skipIfDown: true, limit: MAX_TXS }), src.name);
        for (let n = 0; ; n++) {
          let lastConf = null;
          for (const t of page) { if (!seen.has(t.txid)) { seen.add(t.txid); out.push(t); } if (t.height !== null) lastConf = t.txid; }
          const conf = page.filter(t => t.height !== null).length;
          if (conf < 25 || !lastConf) return { src: src.name, txs: out, complete: true, errors };
          if (n + 1 >= maxPages) return { src: src.name, txs: out, complete: false, errors };
          page = txList(await request(src, `/address/${addr}/txs/chain/${lastConf}`, { skipIfDown: true, limit: MAX_TXS }), src.name);
        }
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

  return { netKey, sources: srcs.map(s => s.name), tip, address, addressFast, addressTxs, utxos, rawTx, feeRates, broadcast, call, txPage: TX_PAGE[netKey] || null };
}

module.exports = { createChain, SOURCES, TX_PAGE, ChainError };
