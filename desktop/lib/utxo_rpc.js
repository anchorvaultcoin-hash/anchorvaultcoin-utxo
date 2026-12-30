// ПЕРЕХОДНИК «ДВИЖОК СЕЙФА → ОБОЗРЕВАТЕЛЬ».
//
// Движок сейфа (src/vault: вывод, отмена, сторож) говорит с сетью вызовами узла
// Bitcoin Core: gettxout, getmempoolentry, sendrawtransaction, submitpackage…
// Своего узла у человека нет, поэтому здесь те же вызовы выполняются через
// публичный обозреватель (Esplora API). Каждый обозреватель — ОТДЕЛЬНЫЙ «узел»:
// сторож уже умеет работать с несколькими независимыми узлами (кворум «самое
// опасное состояние побеждает», подтверждение публикации двумя источниками),
// и обозреватели попадают в эту же схему без изменений движка.
//
// Ответы повторяют форму ответов узла ровно настолько, насколько движок их
// читает (watcher.js txoutOrThrow, nodeHasPackages, разбор tx-results). Метод,
// которого здесь нет, — громкий отказ, а не тихое «ничего».
'use strict';
const { createChain, SOURCES, ChainError } = require('./utxo_chain.js');
const { WITNESSES, makeWitnessRpc } = require('./utxo_witness.js');
const { NETWORKS } = require('./vendor/networks.js');

const TX_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^([0-9a-f]{2})+$/;
const SKIP_MS = 30_000;              // промолчавший обозреватель столько не спрашивается, пока отвечают другие
const CHAIN_NAME = { main: 'main', signet: 'signet', test: 'test', regtest: 'regtest' };

// Пакетную публикацию умеют обозреватели Bitcoin (за ними Bitcoin Core 28+).
// У Litecoin Core 0.21 submitpackage нет — там сторож разгоняет отмену своим
// ключом якоря обычной транзакцией.
const packagesFor = (netKey) => NETWORKS[netKey] && NETWORKS[netKey].supports && NETWORKS[netKey].supports.packageRelay === true;

function nodeError(e) {
  // Текст ответа обозревателя сохраняется: движок узнаёт по нему «уже в мемпуле».
  const m = e && e.message ? String(e.message) : String(e);
  const err = new Error(m.replace(/^\S+: \d{3} /, ''));
  err.code = e && e.code;
  return err;
}

function makeSourceRpc({ netKey, base, fetch, chain = null, peers = null, ...times }) {
  const net = NETWORKS[netKey];
  if (!net) throw new ChainError('BAD_NETWORK', `неизвестная сеть: ${netKey}`);
  const c = chain || createChain({ netKey, genesis: net.genesis, sources: [base], fetch, peers, skipMs: SKIP_MS, ...times });
  const name = c.sources[0];
  const getJson = (p) => c.call(p);
  const getText = (p) => c.call(p, { json: false });
  // «Нет такой транзакции» у Esplora — ответ 404 (текст ошибки: «<источник>: 404 …»).
  const missing = (e) => e instanceof ChainError && e.code === 'REFUSED' && /^\S+: 404 /.test(e.message);
  async function tip() { const h = Number(await getText('/blocks/tip/height')); if (!Number.isSafeInteger(h) || h < 0) throw new ChainError('BAD_REPLY', `${name}: высота не число`); return h; }
  async function txJson(txid) {
    if (typeof txid !== 'string' || !TX_RE.test(txid)) throw new Error('недопустимый txid');
    try { return await getJson(`/tx/${txid}`); }
    catch (e) { if (missing(e)) return null; throw e; }
  }

  const methods = {
    async getblockhash([h]) { if (!Number.isSafeInteger(h) || h < 0) throw new Error('недопустимая высота'); return (await getText(`/block-height/${h}`)).toLowerCase(); },
    async getblockcount() { return tip(); },
    async getblockchaininfo() { return { chain: CHAIN_NAME[net.chain] || net.chain, blocks: await tip(), initialblockdownload: false }; },
    async gettxout([txid, vout, includeMempool = true]) {
      if (!Number.isSafeInteger(vout) || vout < 0) throw new Error('недопустимый номер выхода');
      const tx = await txJson(txid);
      if (!tx || !Array.isArray(tx.vout) || vout >= tx.vout.length) return null;
      if (!tx.status || typeof tx.status.confirmed !== 'boolean') throw new ChainError('BAD_REPLY', `${name}: у транзакции нет статуса`);
      if (!tx.status.confirmed && includeMempool === false) return null;
      const os = await getJson(`/tx/${txid}/outspend/${vout}`);
      if (!os || typeof os.spent !== 'boolean') throw new ChainError('BAD_REPLY', `${name}: неожиданный ответ о трате выхода`);
      if (os.spent) return null;                      // потрачен, в том числе в мемпуле (include_mempool)
      const o = tx.vout[vout];
      if (!o || !Number.isSafeInteger(o.value) || typeof o.scriptpubkey !== 'string' || !HEX_RE.test(o.scriptpubkey))
        throw new ChainError('BAD_REPLY', `${name}: выход описан неверно`);
      let confirmations = 0;
      if (tx.status.confirmed) {
        const h = tx.status.block_height;
        if (!Number.isSafeInteger(h) || h < 0) throw new ChainError('BAD_REPLY', `${name}: нет высоты блока`);
        confirmations = Math.max(1, (await tip()) - h + 1);
      }
      return { bestblock: '', confirmations, value: o.value / 1e8, valueSats: o.value,
        scriptPubKey: { hex: o.scriptpubkey, address: o.scriptpubkey_address || null, type: o.scriptpubkey_type || null }, coinbase: false };
    },
    async hastx([txid]) { return !!(await txJson(txid)); },
    // Кто потратил выход и куда ушла большая часть денег. Не потрачен — null.
    async getspender([txid, vout]) {
      const os = Number.isSafeInteger(vout) && vout >= 0 && TX_RE.test(String(txid)) ? await getJson(`/tx/${txid}/outspend/${vout}`) : null;
      const tx = os && os.spent === true ? await txJson(os.txid) : null;
      const top = tx && Array.isArray(tx.vout) ? tx.vout.reduce((a, o) => (o && Number(o.value) > Number((a || {}).value || 0) ? o : a), null) : null;
      return top && /^[A-Za-z0-9]{14,100}$/.test(String(top.scriptpubkey_address)) ? { txid: os.txid, to: top.scriptpubkey_address } : null;
    },
    async getmempoolentry([txid]) {
      const tx = await txJson(txid);
      if (!tx || !tx.status || tx.status.confirmed !== false) throw new Error('Transaction not in mempool');
      const w = Number(tx.weight), fee = Number(tx.fee);
      return { vsize: Math.ceil(w / 4), weight: w, fees: { base: fee / 1e8 } };
    },
    async getrawtransaction([txid, verbose = false]) {
      if (typeof txid !== 'string' || !TX_RE.test(txid)) throw new Error('недопустимый txid');
      if (verbose) throw new Error('getrawtransaction verbose через обозреватель не поддерживается');
      try { const h = (await getText(`/tx/${txid}/hex`)).toLowerCase(); if (!HEX_RE.test(h)) throw new Error('не hex'); return h; }
      catch (e) { if (missing(e)) throw new Error('No such mempool or blockchain transaction'); throw nodeError(e); }
    },
    async sendrawtransaction([raw]) {
      if (typeof raw !== 'string' || !HEX_RE.test(raw)) throw new Error('нечего публиковать');
      try { const t = (await c.call('/tx', { method: 'POST', body: raw, json: false })).toLowerCase(); if (!TX_RE.test(t)) throw new Error(`${name}: ответ не txid`); return t; }
      catch (e) { throw nodeError(e); }
    },
    async submitpackage([raws]) {
      if (!packagesFor(netKey)) throw new Error('Method not found: submitpackage');
      if (!Array.isArray(raws) || raws.length < 1 || raws.length > 25 || !raws.every(r => typeof r === 'string' && HEX_RE.test(r))) throw new Error('недопустимый пакет');
      try { return await c.call('/txs/package', { method: 'POST', body: JSON.stringify(raws), contentType: 'application/json' }); }
      catch (e) { throw nodeError(e); }
    },
    async testmempoolaccept([raws]) {
      if (!Array.isArray(raws) || !raws.every(r => typeof r === 'string' && HEX_RE.test(r))) throw new Error('недопустимый запрос');
      try { return await c.call('/txs/test', { method: 'POST', body: JSON.stringify(raws), contentType: 'application/json' }); }
      catch (e) { throw nodeError(e); }
    },
    async estimatesmartfee([target = 6]) {
      let rate = null;
      try { const j = await getJson('/v1/fees/recommended'); rate = target <= 2 ? j.fastestFee : target <= 3 ? j.halfHourFee : j.hourFee; }
      catch (e) { const j = await getJson('/fee-estimates'); rate = j[String(target)] ?? j['6'] ?? j['3']; }
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return { errors: ['нет оценки'], blocks: target };
      return { feerate: Math.max(1, rate) / 1e5, blocks: target };
    },
    async help([cmd]) {
      if (cmd === 'submitpackage') return packagesFor(netKey) ? 'submitpackage ["rawtx",...] ( maxfeerate maxburnamount )' : 'help: unknown command: submitpackage';
      return `${cmd}`;
    },
  };

  const rpc = async (method, params = []) => {
    const fn = Object.prototype.hasOwnProperty.call(methods, method) ? methods[method] : null;
    if (!fn) throw new Error(`метод ${method} через обозреватель недоступен`);
    return fn(Array.isArray(params) ? params : []);
  };
  rpc.source = name;
  return rpc;
}

// По «узлу» на каждый обозреватель сети. У Litecoin обозреватель один, поэтому к нему добавлены две службы со
// своим интерфейсом (utxo_witness.js). Обозреватель — первым: по нему берутся ставка и текст отказа.
// times — сроки ожидания для проверок (timeoutMs, probeMs, cutMs, wait, now); в приложении не задаются.
function explorerRpcs(netKey, { fetch = globalThis.fetch, sources = SOURCES[netKey], witnesses = sources === SOURCES[netKey] ? WITNESSES[netKey] || [] : [], ...times } = {}) {
  if (!Array.isArray(sources) || !sources.length) throw new ChainError('NO_SOURCE', `для сети ${netKey} нет обозревателей`);
  const peers = [];                                  // общий список: по остальным видно, молчит сайт или нет связи
  return [...sources.map(base => makeSourceRpc({ netKey, base, fetch, peers, ...times })), ...witnesses.map((w) => makeWitnessRpc({ netKey, ...w, fetch, peers, skipMs: SKIP_MS, ...times }))];
}

module.exports = { makeSourceRpc, explorerRpcs, packagesFor };
