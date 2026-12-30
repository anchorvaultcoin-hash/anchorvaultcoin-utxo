// СТЕНД (не входит в программы): маленькая цепь Bitcoin/Litecoin в памяти. Отвечает как обозреватель
// Esplora, разбирает настоящие транзакции и отказывает как узел: нет входа, рано по BIP68, вход уже
// потрачен, низкая комиссия. Наружу не уходит ни один запрос. Общая для стенда телефона
// (phone_cycle.js, в браузере) и стенда настольной программы (desktop/harness/window_cycle.js).
(function (root, make) { if (typeof module === 'object' && module.exports) module.exports = make; else root.createFakeNet = make; })(typeof self !== 'undefined' ? self : globalThis,
function createFakeNet(opts) {
  'use strict';
  const { engine: E, networks, load = () => null, keep = () => {} } = opts;
  const LOOSE = { allowUnknownInputs: true, allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, disableScriptCheck: true };
  const HOSTS = [[/^https:\/\/litecoinspace\.org\/testnet\/api/, 'ltc-testnet4'], [/^https:\/\/litecoinspace\.org\/api/, 'ltc-mainnet'],
    [/^https:\/\/(?:mempool\.space|blockstream\.info)\/signet\/api/, 'btc-signet'],
    [/^https:\/\/(?:mempool\.bitaroo\.net|btcscan\.org|mempool\.emzy\.de|blockstream\.info|mempool\.space)\/api/, 'btc-mainnet']];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── цепь ──────────────────────────────────────────────────────────────────
  let saved = {}; try { saved = load() || {}; } catch (_) { /* первая проба */ }
  const nets = {};
  function parse(raw, nk) {
    const t = E.btc.Transaction.fromRaw(E.hex.decode(raw), LOOSE), ins = [], outs = [];
    for (let i = 0; i < t.inputsLength; i++) { const n = t.getInput(i); ins.push({ key: `${E.hex.encode(n.txid)}:${n.index}`, seq: n.sequence === undefined ? 0xffffffff : n.sequence >>> 0 }); }
    for (let i = 0; i < t.outputsLength; i++) {
      const o = t.getOutput(i); let address = null;
      try { address = E.btc.Address(networks[nk]).encode(E.btc.OutScript.decode(o.script)); } catch (_) { /* не адрес */ }
      outs.push({ value: Number(o.amount), script: E.hex.encode(o.script), address });
    }
    return { id: t.id, raw, ins, outs, weight: t.unsignedTx.length * 3 + raw.length / 2 };
  }
  const net = (nk) => nets[nk] || (nets[nk] = (() => {
    const n = { nk, tip: 3000, txs: new Map(), spent: new Map() }, s = saved[nk];
    if (s) { n.tip = s.tip; for (const [raw, h, free] of s.txs) put(n, parse(raw, nk), h, free); }
    return n;
  })());
  function store() { const o = {}; for (const k of Object.keys(nets)) o[k] = { tip: nets[k].tip, txs: [...nets[k].txs.values()].map((t) => [t.raw, t.h, t.free]) }; keep(o); }
  function put(n, t, h, free) { t.h = h; t.free = free; n.txs.set(t.id, t); for (const i of t.ins) n.spent.set(i.key, t.id); }
  function drop(n, id) { const t = n.txs.get(id); if (!t) return; n.txs.delete(id); for (const i of t.ins) if (n.spent.get(i.key) === id) n.spent.delete(i.key); t.outs.forEach((_, v) => { const by = n.spent.get(`${id}:${v}`); if (by) drop(n, by); }); }
  const prevOf = (n, i) => { const [id, v] = i.key.split(':'), p = n.txs.get(id); return p && p.outs[Number(v)] ? { tx: p, out: p.outs[Number(v)] } : null; };
  const feeOf = (n, t) => (t.free ? 0 : t.ins.reduce((s, i) => s + prevOf(n, i).out.value, 0) - t.outs.reduce((s, o) => s + o.value, 0));
  const no = (code, message) => Object.assign(new Error(`sendrawtransaction RPC error: ${JSON.stringify({ code, message })}`), { status: 400, why: message });
  function accept(n, raw, pack) {
    const t = parse(raw, n.nk), have = n.txs.get(t.id);
    if (have) { if (have.h === null) return t.id; throw no(-27, 'Transaction already in block chain'); }
    for (const i of t.ins) {
      const p = prevOf(n, i); if (!p) throw no(-25, 'bad-txns-inputs-missingorspent');
      const by = n.spent.get(i.key); if (by && n.txs.get(by).h !== null) throw no(-25, 'bad-txns-inputs-missingorspent');
      if (!(i.seq & 0x80000000)) { const need = i.seq & 0xffff; if (need && (p.tx.h === null || n.tip + 1 - p.tx.h < need)) throw no(-26, 'non-BIP68-final'); }
    }
    const fee = feeOf(n, t); if (fee < 0) throw no(-26, 'bad-txns-in-belowout');
    if (!pack && fee < Math.ceil(t.weight / 4)) throw no(-26, 'min relay fee not met');
    for (const i of t.ins) {
      const by = n.spent.get(i.key); if (!by) continue;
      if (n.nk.startsWith('ltc')) throw no(-26, 'txn-mempool-conflict');
      if (fee <= feeOf(n, n.txs.get(by))) throw no(-26, 'insufficient fee, rejecting replacement');
      drop(n, by);
    }
    put(n, t, null, false); store(); return t.id;
  }
  function mine(nk, k = 1) { const n = net(nk); for (const t of n.txs.values()) if (t.h === null) t.h = n.tip + 1; n.tip += k; store(); }
  function fund(nk, address, sats) {
    const n = net(nk), script = E.hex.encode(E.btc.OutScript.encode(E.btc.Address(networks[nk]).decode(address))), le = new DataView(new ArrayBuffer(8)); le.setBigUint64(0, BigInt(Math.round(sats)), true);
    const raw = '0200000001' + E.hex.encode(E.entropy.secureRandom(32)) + '000000000151ffffffff01' + E.hex.encode(new Uint8Array(le.buffer)) + (script.length / 2).toString(16).padStart(2, '0') + script + '00000000';
    return known(nk, raw);
  }
  // Транзакция, которая в этой сети уже есть: чем она оплачена, стенду неважно.
  function known(nk, raw) { const n = net(nk), x = parse(raw, nk); put(n, x, n.tip, true); store(); return x.id; }
  // ── обозреватель ──────────────────────────────────────────────────────────
  const status = (n, t) => (t.h === null ? { confirmed: false } : { confirmed: true, block_height: t.h, block_hash: '00'.repeat(32), block_time: 1790000000 + t.h * 600 });
  const txJson = (n, t) => ({ txid: t.id, version: 2, weight: t.weight, fee: feeOf(n, t), status: status(n, t),
    vin: t.ins.map((i) => { const p = t.free ? null : prevOf(n, i), [txid, vout] = i.key.split(':'); return p ? { txid, vout: Number(vout), prevout: { value: p.out.value, scriptpubkey: p.out.script, scriptpubkey_address: p.out.address || undefined } } : { txid, vout: Number(vout), is_coinbase: true }; }),
    vout: t.outs.map((o) => ({ value: o.value, scriptpubkey: o.script, scriptpubkey_address: o.address || undefined, scriptpubkey_type: 'v0_p2wpkh' })) });
  const gone = () => Object.assign(new Error('Transaction not found'), { status: 404 });
  const need = (n, id) => { const t = n.txs.get(id); if (!t) throw gone(); return t; };
  function touching(n, a) { return [...n.txs.values()].filter((t) => t.outs.some((o) => o.address === a) || (!t.free && t.ins.some((i) => prevOf(n, i).out.address === a))); }
  function stats(n, a, conf) {
    const s = { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 };
    for (const t of touching(n, a)) { if ((t.h !== null) !== conf) continue; s.tx_count++;
      for (const o of t.outs) if (o.address === a) { s.funded_txo_count++; s.funded_txo_sum += o.value; }
      if (!t.free) for (const i of t.ins) { const p = prevOf(n, i); if (p.out.address === a) { s.spent_txo_count++; s.spent_txo_sum += p.out.value; } } }
    return s;
  }
  const ROUTES = [
    ['GET', /^\/block-height\/0$/, (n) => networks[n.nk].genesis],
    ['GET', /^\/blocks\/tip\/height$/, (n) => String(n.tip)],
    ['GET', /^\/v1\/fees\/recommended$/, () => ({ fastestFee: 4, halfHourFee: 3, hourFee: 2, economyFee: 1, minimumFee: 1 })],
    ['GET', /^\/address\/(\w+)$/, (n, m) => ({ address: m[1], chain_stats: stats(n, m[1], true), mempool_stats: stats(n, m[1], false) })],
    ['GET', /^\/address\/(\w+)\/utxo$/, (n, m) => touching(n, m[1]).flatMap((t) => t.outs.map((o, v) => ({ o, v })).filter(({ o, v }) => o.address === m[1] && !n.spent.has(`${t.id}:${v}`)).map(({ o, v }) => ({ txid: t.id, vout: v, value: o.value, status: status(n, t) })))],
    ['GET', /^\/address\/(\w+)\/txs$/, (n, m) => touching(n, m[1]).sort((a, b) => (b.h ?? 1e9) - (a.h ?? 1e9)).slice(0, 25).map((t) => txJson(n, t))],
    ['GET', /^\/address\/(\w+)\/txs\/chain\/\w+$/, () => []],
    ['GET', /^\/tx\/(\w{64})$/, (n, m) => txJson(n, need(n, m[1]))],
    ['GET', /^\/tx\/(\w{64})\/hex$/, (n, m) => need(n, m[1]).raw],
    ['GET', /^\/tx\/(\w{64})\/status$/, (n, m) => status(n, need(n, m[1]))],
    ['GET', /^\/tx\/(\w{64})\/outspend\/(\d+)$/, (n, m) => { const by = n.spent.get(`${m[1]}:${m[2]}`), t = by && n.txs.get(by); return t ? { spent: true, txid: by, vin: t.ins.findIndex((i) => i.key === `${m[1]}:${m[2]}`), status: status(n, t) } : { spent: false }; }],
    ['POST', /^\/tx$/, (n, m, body) => accept(n, body.trim())],
    ['POST', /^\/txs\/test$/, (n, m, body) => JSON.parse(body).map((raw) => { const t = parse(raw, n.nk); return { txid: t.id, allowed: true, vsize: Math.ceil(t.weight / 4), fees: { base: 0.00002 } }; })],
    ['POST', /^\/txs\/package$/, (n, m, body) => { const r = {}; for (const raw of JSON.parse(body)) { const t = parse(raw, n.nk); accept(n, raw, true); r[t.id] = { txid: t.id }; } return { package_msg: 'success', 'tx-results': r }; }],
  ];
  const seen = { calls: 0, away: new Set(), unknown: new Set(), dead: new Set() };   // dead — «упавшие» сайты
  // own(адрес) — запросы, которые пропускаются дальше (файлы самой страницы).
  const fakeFetch = (real = null, own = () => false) => async (url, opts = {}) => {
    const u = String((url && url.url) || url), h = HOSTS.find(([re]) => re.test(u));
    if (!h) { if (real && own(u)) return real(url, opts); seen.away.add(new URL(u).host); throw new TypeError('Failed to fetch'); }
    await wait(1); seen.calls++;
    if (seen.dead.has(new URL(u).host)) throw new TypeError('Failed to fetch');
    const path = u.replace(h[0], ''), meth = String(opts.method || 'GET').toUpperCase();
    for (const [me, re, fn] of ROUTES) { const m = me === meth && re.exec(path); if (!m) continue;
      try { const r = fn(net(h[1]), m, String(opts.body || '')); return new Response(typeof r === 'string' ? r : JSON.stringify(r), { status: 200 }); }
      catch (e) { if (!e.status) console.error('[стенд]', path, e); return new Response(e.message, { status: e.status || 500 }); } }
    seen.unknown.add(`${meth} ${path}`); return new Response('not found', { status: 404 });
  };
  const paid = (nk, a) => [...net(nk).txs.values()].reduce((s, t) => s + t.outs.reduce((x, o) => x + (o.address === a ? o.value : 0), 0), 0);
  return { nets, net, accept, mine, fund, known, paid, seen, fetch: fakeFetch };
});
