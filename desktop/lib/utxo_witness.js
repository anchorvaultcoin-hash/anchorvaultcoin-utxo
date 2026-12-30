// СВИДЕТЕЛИ ДЛЯ LITECOIN: открытые службы со своим интерфейсом (не Esplora).
//
// Зачем. У Bitcoin пять обозревателей, а у Litecoin с нужным интерфейсом один — litecoinspace.org. Откажет он,
// отстанет или соврёт — сторож слеп, и сверить его слово не с чем. BlockCypher и bitaps отвечают на те же
// вопросы: есть ли транзакция, в каком она блоке, потрачен ли выход (траты, ещё не вошедшие в блок, тоже видны).
// Вместе их трое, поэтому ложь или молчание одного ничего не решает.
//
// Границы.
//   * Спрашивает их только сторож и вывод из сейфа. Монеты, историю и комиссию кошелёк берёт у обозревателя.
//   * BlockCypher бесплатен до 100 запросов в час, поэтому его ответ о транзакции держится 10 минут (bitaps — 2,
//     о ещё не вошедшей в блок — тоже 2).
//     «Ждёт ли транзакция блока» (getmempoolentry) спрашивается всегда заново: по этому ответу судят о публикации.
//   * bitaps публиковать не умеет; отказ одного источника публикации не мешает — принимает другой.
//   * Чужой ответ разбирается строго: не тот txid, не число, не hex — «не знаю», а не «нет».
'use strict';
const { createChain, ChainError } = require('./utxo_chain.js');
const { NETWORKS } = require('./vendor/networks.js');

const TX_RE = /^[0-9a-f]{64}$/, HEX_RE = /^([0-9a-f]{2})+$/;
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

const WITNESSES = Object.freeze({
  'ltc-mainnet': Object.freeze([
    Object.freeze({ kind: 'blockcypher', base: 'https://api.blockcypher.com/v1/ltc' }),
    Object.freeze({ kind: 'bitaps', base: 'https://api.bitaps.com/ltc/v1' }),
  ]),
});

// Как спросить службу и как прочитать ответ. height: номер блока, null — ещё не в блоке.
// more — в ответе не все выходы. dead — служба сама считает транзакцию проигравшей: она воздерживается.
const KINDS = {
  blockcypher: {
    genesis: { path: '/main/blocks/0', read: (t) => JSON.parse(t).hash },
    tip: { path: '/main', read: (j) => j.height },
    tx: (id) => `/main/txs/${id}`, raw: (id) => `/main/txs/${id}?includeHex=true`, push: '/main/txs/push', keepMs: 10 * 60_000,
    read: (j) => ({ txid: j.hash, height: j.block_height === -1 ? null : j.block_height, dead: j.double_spend === true && j.block_height === -1,
      vsize: j.vsize, fee: j.fees, more: !!j.next_outputs, outs: j.outputs.map((o) => ({ value: o.value, script: o.script, spent: !!o.spent_by })) }),
  },
  bitaps: {
    genesis: { path: '/blockchain/block/0', read: (t) => JSON.parse(t).data.hash },
    tip: { path: '/blockchain/block/last', read: (j) => j.data.height },
    tx: (id) => `/blockchain/transaction/${id}`, raw: null, push: null, keepMs: 2 * 60_000,
    read: ({ data: d }) => ({ txid: d.txId, height: d.blockHeight === null ? null : d.blockHeight, dead: d.valid === false,
      vsize: d.vSize, fee: d.fee, more: false,
      outs: Object.keys(d.vOut).map((_, i) => d.vOut[String(i)]).map((o) => ({ value: o.value, script: o.scriptPubKey, spent: o.spent.length > 0 })) }),
  },
};

function makeWitnessRpc({ netKey, kind, base, fetch, now = Date.now, chain = null, ...pool }) {
  const net = NETWORKS[netKey], K = Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : null;
  if (!net || !K) throw new ChainError('BAD_NETWORK', `неизвестный источник: ${netKey} ${kind}`);
  const c = chain || createChain({ netKey, genesis: net.genesis, genesisAt: K.genesis, sources: [base], fetch, now, ...pool });
  const name = c.sources[0];
  const bad = (what) => new ChainError('BAD_REPLY', `${name}: ${what}`);
  const missing = (e) => e instanceof ChainError && e.code === 'REFUSED' && /^\S+: 404 /.test(e.message);
  const read = (fn, j) => { try { return fn(j); } catch { throw bad('неожиданный ответ'); } };

  let top = null;                                    // { at, h }: высота, не старше минуты
  async function tip() {
    if (top && now() - top.at < 60_000 && now() >= top.at) return top.h;
    const h = read(K.tip.read, await c.call(K.tip.path));
    if (!isCount(h) || h === 0) throw bad('высота не число');
    top = { at: now(), h };
    return h;
  }

  const kept = new Map();                            // txid → { at, tx }
  async function txOf(txid, fresh = false) {
    if (typeof txid !== 'string' || !TX_RE.test(txid)) throw new Error('недопустимый txid');
    const had = kept.get(txid), age = had ? now() - had.at : -1;
    // Не вошедшая в блок — самое подвижное состояние: дольше двух минут на память не полагаемся.
    const keep = had && had.tx && had.tx.height === null ? Math.min(K.keepMs, 2 * 60_000) : K.keepMs;
    if (!fresh && had && age >= 0 && age < keep) return had.tx;
    let tx = null;
    try { tx = read(K.read, await c.call(K.tx(txid))); } catch (e) { if (!missing(e)) throw e; }
    if (tx) {
      if (tx.txid !== txid) throw bad('ответ о другой транзакции');
      if (tx.dead) throw bad('транзакция спорная — своего мнения нет');
      if (tx.height !== null && !(isCount(tx.height) && tx.height > 0)) throw bad('высота блока не число');
      if (!tx.outs.length || !tx.outs.every((o) => isCount(o.value) && typeof o.script === 'string' && HEX_RE.test(o.script))) throw bad('выходы описаны неверно');
    }
    kept.delete(txid); kept.set(txid, { at: now(), tx });
    if (kept.size > 300) kept.delete(kept.keys().next().value);
    return tx;
  }

  const methods = {
    async getblockhash([h]) { if (h !== 0) throw new Error(`${name}: отдаёт только первый блок`); await c.call(K.tip.path); return net.genesis; },
    async getblockcount() { return tip(); },
    async getblockchaininfo() { return { chain: net.chain, blocks: await tip(), initialblockdownload: false }; },
    async gettxout([txid, vout, includeMempool = true]) {
      if (!Number.isSafeInteger(vout) || vout < 0) throw new Error('недопустимый номер выхода');
      const tx = await txOf(txid);
      if (!tx || (tx.height === null && includeMempool === false)) return null;
      const o = tx.outs[vout];
      if (!o) { if (tx.more) throw bad('в ответе не все выходы'); return null; }
      if (o.spent) return null;
      return { bestblock: '', confirmations: tx.height === null ? 0 : Math.max(1, (await tip()) - tx.height + 1), value: o.value / 1e8, valueSats: o.value,
        scriptPubKey: { hex: o.script, address: null, type: null }, coinbase: false };
    },
    async hastx([txid]) { return !!(await txOf(txid)); },
    async getmempoolentry([txid]) {
      const tx = await txOf(txid, true);
      if (!tx || tx.height !== null) throw new Error('Transaction not in mempool');
      return { vsize: Number(tx.vsize), weight: Number(tx.vsize) * 4, fees: { base: Number(tx.fee) / 1e8 } };
    },
    async getrawtransaction([txid, verbose = false]) {
      if (typeof txid !== 'string' || !TX_RE.test(txid)) throw new Error('недопустимый txid');
      if (verbose || !K.raw) throw new Error(`${name}: байты транзакции не отдаёт`);
      let j;
      try { j = await c.call(K.raw(txid)); } catch (e) { if (missing(e)) throw new Error('No such mempool or blockchain transaction'); throw e; }
      const h = String(j && j.hex || '').toLowerCase();
      if (!HEX_RE.test(h)) throw bad('байты транзакции не hex');
      return h;
    },
    async sendrawtransaction([raw]) {
      if (typeof raw !== 'string' || !HEX_RE.test(raw)) throw new Error('нечего публиковать');
      if (!K.push) throw new Error(`${name}: публиковать не умеет`);
      let j;
      try { j = await c.call(K.push, { method: 'POST', body: JSON.stringify({ tx: raw }), contentType: 'application/json' }); }
      // Служба — не узел: отстала на блок и отвергает верную транзакцию. Её отказ — не отказ сети (см. fanoutRpc).
      catch (e) { const err = new Error(String(e && e.message || e).replace(/^\S+: \d{3} /, '')); err.code = e && e.code === 'REFUSED' ? 'WITNESS' : e && e.code; throw err; }
      const t = String(j && j.tx && j.tx.hash || '').toLowerCase();
      if (!TX_RE.test(t)) throw bad('ответ не txid');
      return t;
    },
    async help([cmd]) { return cmd === 'submitpackage' ? 'help: unknown command: submitpackage' : `${cmd}`; },
  };
  const rpc = async (method, params = []) => {
    const fn = Object.prototype.hasOwnProperty.call(methods, method) ? methods[method] : null;
    if (!fn) throw new Error(`метод ${method} через ${name} недоступен`);
    return fn(Array.isArray(params) ? params : []);
  };
  rpc.source = name;
  rpc.witness = true;                                // кошелёк через неё не публикует — это делает сейф (vault_service.js, publish)
  return rpc;
}

module.exports = { WITNESSES, makeWitnessRpc };
