// Кошелёк BTC/LTC настольного пульта на ЖИВОМ узле: подписи всех четырёх видов
// адресов (44/49/84/86) принимаются консенсусом, «всё» и сдача — тоже,
// награда за блок до зрелости не тратится. На Litecoin — то же без taproot
// (AV_UW_COIN=ltc под scripts/with_litecoin.sh).
// Запуск: npm run test:desktop-wallet  /  npm run test:desktop-wallet:ltc
'use strict';
require('../finish.js');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js')))
  execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe' });
const W = require('../../desktop/lib/utxo_wallet.js');

const RPC = process.env.AV_RPC_URL || 'http://127.0.0.1:18443/';
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json();
  if (j.error) throw new Error(`${m}: ${j.error.message}`);
  return j.result;
}

const COIN = process.env.AV_UW_COIN === 'ltc' ? 'ltc' : 'btc';
const NK = COIN + '-regtest';
const addrOf = (spk) => spk.address || (spk.addresses && spk.addresses[0]);
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

(async () => {
  await W.init();
  const seed = W.seedFromMnemonic(PHRASE);
  const watch = W.makeWatch(seed, NK);
  const sink = await rpc('getnewaddress', [], true);
  await rpc('generatetoaddress', [1, sink], true);

  // Монеты на все четыре вида адресов кошелька (в том числе на ветку сдачи).
  async function fund(item, btcAmount) {
    const txid = await rpc('sendtoaddress', [item.address, btcAmount], true);
    return { txid, item };
  }
  const want = COIN === 'btc'
    ? [[watch.at(84, 0, 0), 0.01], [watch.at(86, 0, 0), 0.02], [watch.at(49, 0, 0), 0.03], [watch.at(44, 1, 4), 0.04]]
    : [[watch.at(84, 0, 0), 0.03], [watch.at(49, 0, 0), 0.03], [watch.at(44, 1, 4), 0.04]];
  const N = want.length;
  const funded = [];
  for (const [it, a] of want) funded.push(await fund(it, a));
  await rpc('generatetoaddress', [1, sink], true);
  const tip = await rpc('getblockcount');

  async function coinsOf(list) {
    const out = [];
    for (const { txid, item } of list) {
      const t = await rpc('getrawtransaction', [txid, true]);
      const vout = t.vout.findIndex(o => o.scriptPubKey.hex === item.script);
      const hdr = await rpc('getblockheader', [t.blockhash]);
      out.push({ txid, vout, value: BigInt(Math.round(t.vout[vout].value * 1e8)), height: hdr.height,
        purpose: item.purpose, chain: item.chain, index: item.index, prevRaw: t.hex });
    }
    return out;
  }
  const coins = await coinsOf(funded);
  say(coins.length === N && coins.every(c => c.vout >= 0), `${COIN}: на ${N} вида адресов пришли монеты`);

  // 1. Перевод со всеми видами входов и со сдачей.
  const dest = await rpc('getnewaddress', ['', COIN === 'btc' ? 'bech32m' : 'bech32'], true);
  const r = W.buildSend({ seed, netKey: NK, coins, tip, to: dest, amount: '0.095', feeRate: 2, change: { purpose: 84, index: 0 } });
  say(r.inputs === N && r.outputs.length === 2, `собран перевод: ${N} входа разных видов, получатель и сдача`);
  const acc = await rpc('testmempoolaccept', [[r.raw]]);
  say(acc[0].allowed === true, `узел принимает подписи всех видов (${watch.purposes.join(', ')})`, JSON.stringify(acc[0]));
  say(acc[0].vsize === undefined || acc[0].vsize === r.vsize, `размер у узла совпал с расчётом (${acc[0].vsize} вБ)`);
  const sent = await rpc('sendrawtransaction', [r.raw]);
  say(sent === r.txid, 'txid узла совпал с txid кошелька');
  await rpc('generatetoaddress', [1, sink], true);
  const out = await rpc('getrawtransaction', [r.txid, true]);
  const toOut = out.vout.find(o => addrOf(o.scriptPubKey) === dest);
  say(toOut && Math.round(toOut.value * 1e8) === 9500000, 'получатель получил ровно 0.095');
  const chOut = out.vout.find(o => addrOf(o.scriptPubKey) === watch.at(84, 1, 0).address);
  say(chOut && Math.round(chOut.value * 1e8) === Number(BigInt(r.outputs.find(o => o.kind === 'change').sats)), 'сдача пришла на свой адрес');

  // 2. «Всё» со сдачи.
  const tip2 = await rpc('getblockcount');
  const chCoin = { txid: r.txid, vout: out.vout.indexOf(chOut), value: BigInt(Math.round(chOut.value * 1e8)), height: tip2,
    purpose: 84, chain: 1, index: 0, prevRaw: out.hex };
  const m = W.buildSend({ seed, netKey: NK, coins: [chCoin], tip: tip2, to: dest, amount: 'max', feeRate: 1, change: { purpose: 84, index: 1 } });
  const acc2 = await rpc('testmempoolaccept', [[m.raw]]);
  say(acc2[0].allowed === true && m.outputs.length === 1, '«всё» со сдачи принято узлом, выход один', JSON.stringify(acc2[0]));

  // 3. Награда за блок: незрелая — отказ кошелька; зрелая — узел принимает.
  const cbAddr = watch.at(84, 0, 7);
  const [blk] = await rpc('generatetoaddress', [1, cbAddr.address]);
  const b = await rpc('getblock', [blk, 2]);
  const cbTx = b.tx[0];
  const cb = { txid: cbTx.txid, vout: cbTx.vout.findIndex(o => o.scriptPubKey.hex === cbAddr.script), value: BigInt(Math.round(cbTx.vout[0].value * 1e8)),
    height: b.height, purpose: 84, chain: 0, index: 7, prevRaw: cbTx.hex };
  let early = null; try { W.buildSend({ seed, netKey: NK, coins: [cb], tip: b.height + 10, to: dest, amount: '1', feeRate: 1 }); } catch (e) { early = e; }
  say(early && early.code === 'IMMATURE', 'незрелую награду за блок кошелёк не тратит');
  await rpc('generatetoaddress', [100, sink], true);
  const tip3 = await rpc('getblockcount');
  // Награда в regtest убывает с высотой (у Litecoin на ~1500 блоках это доли монеты) — берём половину.
  const mat = W.buildSend({ seed, netKey: NK, coins: [cb], tip: tip3, to: dest, amount: W.fmt(cb.value / 2n), feeRate: 1, change: { purpose: 84, index: 2 } });
  const acc3 = await rpc('testmempoolaccept', [[mat.raw]]);
  say(acc3[0].allowed === true, 'зрелая награда тратится, узел принимает', JSON.stringify(acc3[0]));

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
