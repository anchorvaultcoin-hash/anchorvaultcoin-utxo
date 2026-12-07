const NET = process.env.AV_NETKEY || 'btc-regtest';
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = []) {
  const r = await fetch(`http://127.0.0.1:${PORT}/`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
(async () => {
  const mi = await rpc('getmempoolinfo');
  const ni = await rpc('getnetworkinfo');
  console.log(`${NET}:`);
  console.log('  minrelaytxfee     ', ni.relayfee, '(единиц/квБ) =', (ni.relayfee * 1e8 / 1000).toFixed(2), 'сат/вБ');
  console.log('  mempoolminfee     ', mi.mempoolminfee);
  console.log('  incrementalrelayfee', ni.incrementalfee !== undefined ? ni.incrementalfee : '—');
  for (const cmd of ['submitpackage', 'testmempoolaccept', 'getmempoolentry']) {
    let has = false;
    try { await rpc(cmd, []); has = true; } catch (e) { has = !/Method not found/i.test(e.message); }
    console.log(`  ${cmd.padEnd(18)} ${has ? 'есть' : 'НЕТ'}`);
  }
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
