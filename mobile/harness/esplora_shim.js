// СТЕНД (не входит в APK): обозреватель в формате Esplora поверх локального узла regtest.
// Отвечает приложению так же, как mempool.space / litecoinspace.org, а данные берёт у
// bitcoind / litecoind. Плюс две служебные ручки стенда: /__fund и /__mine.
// node esplora_shim.js <порт> <rpc-url> <rpc-user> <rpc-pass>
'use strict';
const http = require('http');
const [PORT, RPC, USER, PASS] = process.argv.slice(2);
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
let rid = 0;
async function rpc(method, params = [], wallet = '') {
  const r = await fetch(RPC + (wallet ? `/wallet/${wallet}` : ''), { method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++rid, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.rpc = j.error; throw e; }
  return j.result;
}
const sats = (v) => Math.round(v * 1e8);

// ── индекс цепи: выходы, траты, история адресов ──
const outs = new Map();          // `${txid}:${n}` → { address, value, spk, type, height, spent: {txid, vin, height}|null }
const txs = new Map();           // txid → { height, hash, vout: [...], vin: [{txid, vout}], weight }
const addrTx = new Map();        // address → Set(txid)
let indexed = -1;
function addTx(tx, height, hash) {
  const vin = (tx.vin || []).filter((i) => i.txid).map((i) => ({ txid: i.txid, vout: i.vout }));
  const vout = tx.vout.map((o) => ({ value: sats(o.value), scriptpubkey: o.scriptPubKey.hex,
    scriptpubkey_address: o.scriptPubKey.address || (o.scriptPubKey.addresses && o.scriptPubKey.addresses[0]) || null, scriptpubkey_type: o.scriptPubKey.type }));
  txs.set(tx.txid, { height, hash, vin, vout, weight: tx.weight });
  vout.forEach((o, n) => {
    const k = `${tx.txid}:${n}`, prev = outs.get(k);
    outs.set(k, { address: o.scriptpubkey_address, value: o.value, height, spent: prev ? prev.spent : null });
    if (o.scriptpubkey_address) { if (!addrTx.has(o.scriptpubkey_address)) addrTx.set(o.scriptpubkey_address, new Set()); addrTx.get(o.scriptpubkey_address).add(tx.txid); }
  });
  vin.forEach((i, n) => {
    const o = outs.get(`${i.txid}:${i.vout}`);
    if (o) { o.spent = { txid: tx.txid, vin: n, height }; if (o.address) addrTx.get(o.address).add(tx.txid); }
  });
}
let syncing = null;
async function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    const tip = await rpc('getblockcount');
    for (let h = indexed + 1; h <= tip; h++) {
      const hash = await rpc('getblockhash', [h]);
      const b = await rpc('getblock', [hash, 2]);
      for (const tx of b.tx) addTx(tx, h, hash);
      indexed = h;
    }
    // мемпул: пересобирается каждый раз (на regtest он крошечный)
    for (const [k, t] of txs) if (t.height === null) {
      txs.delete(k);
      t.vout.forEach((o, n) => outs.delete(`${k}:${n}`));
      t.vin.forEach((i) => { const o = outs.get(`${i.txid}:${i.vout}`); if (o && o.spent && o.spent.txid === k) o.spent = null; });
      for (const set of addrTx.values()) set.delete(k);
    }
    const pool = await rpc('getrawmempool');
    for (const id of pool) { try { addTx(await rpc('getrawtransaction', [id, true]), null, null); } catch (_) { /* ушла из мемпула */ } }
  })().finally(() => { syncing = null; });
  return syncing;
}
function stats(addr, confirmed) {
  const s = { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 };
  const seen = new Set();
  for (const [k, o] of outs) {
    if (o.address !== addr) continue;
    if ((o.height !== null) === confirmed) { s.funded_txo_count++; s.funded_txo_sum += o.value; seen.add(k.split(':')[0]); }
    if (o.spent && ((o.spent.height !== null) === confirmed)) { s.spent_txo_count++; s.spent_txo_sum += o.value; seen.add(o.spent.txid); }
  }
  s.tx_count = seen.size;
  return s;
}
const status = (t) => t.height === null ? { confirmed: false } : { confirmed: true, block_height: t.height, block_hash: t.hash };

const routes = [
  ['GET', /^\/blocks\/tip\/height$/, async () => String(await rpc('getblockcount'))],
  ['GET', /^\/block-height\/(\d+)$/, async (m) => rpc('getblockhash', [Number(m[1])])],
  ['GET', /^\/address\/([a-z0-9]+)$/i, async (m) => { await sync(); return { address: m[1], chain_stats: stats(m[1], true), mempool_stats: stats(m[1], false) }; }],
  ['GET', /^\/address\/([a-z0-9]+)\/utxo$/i, async (m) => {
    await sync();
    const r = [];
    for (const [k, o] of outs) if (o.address === m[1] && !o.spent) { const [txid, n] = k.split(':'); r.push({ txid, vout: Number(n), value: o.value, status: status(txs.get(txid)) }); }
    return r;
  }],
  ['GET', /^\/tx\/([0-9a-f]{64})\/hex$/, async (m) => rpc('getrawtransaction', [m[1]])],
  ['GET', /^\/tx\/([0-9a-f]{64})\/status$/, async (m) => { await sync(); const t = txs.get(m[1]); if (!t) { const e = new Error('Transaction not found'); e.status = 404; throw e; } return status(t); }],
  ['GET', /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/, async (m) => {
    await sync();
    const o = outs.get(`${m[1]}:${m[2]}`);
    if (!o || !o.spent) return { spent: false };
    const t = txs.get(o.spent.txid);
    return { spent: true, txid: o.spent.txid, vin: o.spent.vin, status: status(t) };
  }],
  ['GET', /^\/tx\/([0-9a-f]{64})$/, async (m) => {
    await sync();
    const t = txs.get(m[1]); if (!t) { const e = new Error('Transaction not found'); e.status = 404; throw e; }
    let fee = 0; if (t.height === null) { try { fee = sats((await rpc('getmempoolentry', [m[1]])).fees.base); } catch (_) {} }
    return { txid: m[1], vin: t.vin, vout: t.vout, weight: t.weight, fee, status: status(t) };
  }],
  ['GET', /^\/fee-estimates$/, async () => ({ 1: 3, 2: 3, 3: 2, 6: 2, 12: 1, 144: 1 })],
  ['POST', /^\/tx$/, async (m, body) => { const id = await rpc('sendrawtransaction', [body.trim()]); await sync(); return id; }],
  ['POST', /^\/txs\/test$/, async (m, body) => rpc('testmempoolaccept', [JSON.parse(body)])],
  ['POST', /^\/txs\/package$/, async (m, body) => { const r = await rpc('submitpackage', [JSON.parse(body)]); await sync(); return r; }],
  // служебное стенда: пополнить адрес и намайнить блоки
  ['GET', /^\/__fund\/([a-z0-9]+)\/([0-9.]+)$/i, async (m) => {
    const id = await rpc('sendtoaddress', [m[1], Number(m[2])], 'stand');
    await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], 'stand')]); await sync(); return id;
  }],
  ['GET', /^\/__mine\/(\d+)$/, async (m) => { await rpc('generatetoaddress', [Number(m[1]), await rpc('getnewaddress', [], 'stand')]); await sync(); return String(await rpc('getblockcount')); }],
];

async function boot() {
  for (let i = 0; i < 60; i++) { try { await rpc('getblockcount'); break; } catch (_) { await new Promise((r) => setTimeout(r, 1000)); } }
  try { await rpc('createwallet', ['stand']); } catch (_) { try { await rpc('loadwallet', ['stand']); } catch (_) {} }
  if ((await rpc('getblockcount')) < 110) await rpc('generatetoaddress', [110, await rpc('getnewaddress', [], 'stand')]);
  await sync();
  http.createServer(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    let body = ''; req.on('data', (d) => { body += d; }); await new Promise((r) => req.on('end', r));
    const path = req.url.split('?')[0];
    for (const [meth, re, fn] of routes) {
      const m = path.match(re);
      if (!m || meth !== req.method) continue;
      try {
        const out = await fn(m, body);
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        res.writeHead(200, { ...cors, 'content-type': typeof out === 'string' ? 'text/plain' : 'application/json' });
        return res.end(text);
      } catch (e) {
        res.writeHead(e.status || 400, { ...cors, 'content-type': 'text/plain' });
        return res.end(e.rpc ? `sendrawtransaction RPC error: ${JSON.stringify(e.rpc)}` : String(e.message));
      }
    }
    res.writeHead(404, cors); res.end('not found');
  }).listen(Number(PORT), '127.0.0.1', () => console.log(`esplora-shim ${PORT} → ${RPC}`));
}
boot().catch((e) => { console.error(e); process.exit(1); });
