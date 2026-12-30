// Аварийный вывод сейфа BTC/LTC на живом regtest (LTC: AV_UW_COIN=ltc): переводы на аварийный адрес
// подписаны для всех уровней; вывод из покоя, во время чужого вывода и с последнего уровня;
// неверные 4 символа адреса и сейф без резерва — отказ. Движок телефона (mobile/dist).
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const AVM = require(ROOT + '/mobile/test/node_env.js'); const E = AVM.E; const FS = AVM.memfs;
const RPC = process.env.AV_RPC_URL || 'http://127.0.0.1:18443/';
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let rid = 0, ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
async function call(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++rid, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const COIN = process.env.AV_UW_COIN === 'ltc' ? 'ltc' : 'btc';
const NK = COIN + '-regtest';
const backend = { isEncryptionAvailable: () => true, encryptString: (s) => new TextEncoder().encode('p:' + s),
  decryptString: (x) => { const s = new TextDecoder().decode(x); if (!s.startsWith('p:')) throw new Error('bad'); return s.slice(2); } };
const store = (dir) => AVM.createWalletStore({ dir, backend, platform: 'android', fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
const addrOf = (spk) => spk.address || (spk.addresses || [])[0];

(async () => {
  E.setupSigner.configureSpawn({ script: path.join(ROOT, 'desktop', 'lib', 'vendor', 'setup_signer_child.js'), env: null });
  const sink = await call('getnewaddress', [], true);
  const mine = (n) => call('generatetoaddress', [n, sink], true);
  await mine(1);
  const project = await call('getnewaddress', ['', 'bech32'], true);
  process.env.AV_REGTEST_COIN_FEE_ADDRESS = project;
  const reserveAddr = await call('getnewaddress', ['', 'bech32'], true);
  let failRaw = null;
  const wallet = {
    async fundingTx({ to, amountSats }) {
      const raw = await call('createrawtransaction', [[], [{ [to]: Number(amountSats) / 1e8 }]]);
      const funded = await call('fundrawtransaction', [raw, { replaceable: false, fee_rate: COIN === 'ltc' ? 10 : 2 }], true);
      const signed = await call('signrawtransactionwithwallet', [funded.hex], true);
      const dec = await call('decoderawtransaction', [signed.hex]);
      const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === to);
      return { txid: dec.txid, vout, amount: amountSats, raw: signed.hex, preview: { fee: '0.0001', outputs: dec.vout.map(o => ({ amount: String(o.value), address: addrOf(o.scriptPubKey), kind: o.n === vout ? 'to' : 'change' })) } };
    },
    async publishRaw(netKey, raw, txid) { if (failRaw && raw === failRaw) { failRaw = null; throw new Error('отказ сети (проверка)'); } const t = await call('sendrawtransaction', [raw]); if (t !== txid) throw new Error('txid'); return { txid: t, accepted: ['regtest'] }; },
  };
  const asks = [];
  const R1 = '/rsv';
  const svc = AVM.createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: R1 + '/utxo-vaults', keyStore: store(R1), wallet, engine: E,
    rpcsFor: () => [(m, p) => call(m, p), (m, p) => call(m, p)],
    confirm: async (title, message, detail) => { asks.push({ title, message, detail }); return true; },
    showPhrases: async () => {}, askRevault: async () => { throw new Error('нет'); },
    addressUtxos: async (nk, a) => (await call('scantxoutset', ['start', [`addr(${a})`]])).unspents.map(u => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) })) });
  const create = (amount, reserve) => svc.create({ coin: COIN, mainnet: false, level: 'SAFE', amount, netKeyOverride: NK, reserve });
  const recv = async (addr) => { const r = await call('scantxoutset', ['start', [`addr(${addr})`]]); return Math.round(r.total_amount * 1e8); };
  const AMT = COIN === 'ltc' ? '0.5' : '0.002';

  console.log(`══ ${COIN.toUpperCase()}: создание с аварийным адресом ══\n`);
  let bad = null; try { await create(AMT, COIN === 'ltc' ? 'bc1qxyz' : 'ltc1qxyz'); } catch (e) { bad = e; }
  say(bad && bad.code === 'BAD_RESERVE', 'аварийный адрес чужой сети — отказ', bad && bad.message);
  const v1 = await create(AMT, reserveAddr); await mine(1);
  const R = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v1.id}/reserve.json`, 'utf8'));
  say(R.to === reserveAddr && R.feeBps === 1000 && R.levels.length === 3 && R.levels.every(x => x.raw), `подписаны аварийные переводы всех уровней (${R.levels.length})`, JSON.stringify(R.levels.map(x => x.error || 'ok')));
  let L = (await svc.list()).find(x => x.id === v1.id);
  say(L.reserve && L.reserve.to === reserveAddr && L.reserveReady === true, 'в списке: резерв есть, перевод текущего уровня готов', JSON.stringify(L.reserve));
  const pv = await svc.reservePreview({ id: v1.id });
  const carried0 = Number(R.levels[0].send) + Number(R.levels[0].fee) + Number(R.levels[0].projectFee);
  say(pv.tail === reserveAddr.slice(-4) && Number(R.levels[0].projectFee) >= Math.floor(carried0 * 0.1) - 1, `предпросмотр: на резерв ${pv.amount}, комиссия проекта ${pv.fee} (10 %), сети ${pv.netFee}`);

  console.log('\n══ аварийный вывод из покоя ══\n');
  let e1 = null; try { await svc.reserve({ id: v1.id, tail: 'zzzz' }); } catch (e) { e1 = e; }
  say(e1 && e1.code === 'BAD_TAIL', 'неверные 4 символа адреса — отказ, ничего не отправлено', e1 && e1.message);
  const before = await recv(reserveAddr), beforeP = await recv(project);
  const r1 = await svc.reserve({ id: v1.id, tail: reserveAddr.slice(-4) });
  await mine(1);
  const gotR = (await recv(reserveAddr)) - before, gotP = (await recv(project)) - beforeP;
  say(r1.txid && r1.ownTrans === true && gotR === Number(R.levels[0].send), `на аварийный адрес пришло ${gotR} (ожидалось ${R.levels[0].send})`);
  say(gotP === Number(R.levels[0].projectFee), `комиссия проекта ${gotP} — на адрес проекта`);
  const ask = asks[asks.length - 1];
  say(ask && ask.title === 'Аварийный вывод' && ask.detail.includes(reserveAddr) && ask.detail.includes('комиссия проекта 10 %'), 'окно подтверждения показало аварийный адрес и комиссию из байтов');
  L = (await svc.list()).find(x => x.id === v1.id);
  say(L && (L.state === 'EMPTY' || L.state === 'PASSED'), `сейф закрыт (${L && L.state})`);
  const w1 = await svc.watchAll();
  say(!w1.events.some(e => e.id === v1.id && (/cancel/.test(e.kind) || /^ALERT_(?!NO_EVIDENCE)/.test(e.kind))), 'сторож не поднимает тревогу и ничего не отменяет', JSON.stringify(w1.events));

  console.log('\n══ аварийный вывод во время чужого вывода ══\n');
  const v2 = await create(AMT, reserveAddr); await mine(1);
  const b2 = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v2.id}/bundle.json`, 'utf8'));
  await call('sendrawtransaction', [b2.presigned.chain.levels[0].transition.raw]); await mine(1);   // вор начал вывод
  const R2 = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v2.id}/reserve.json`, 'utf8'));
  const before2 = await recv(reserveAddr);
  const r2 = await svc.reserve({ id: v2.id, tail: reserveAddr.slice(-4) }); await mine(1);
  say(r2.txid && r2.ownTrans === false && (await recv(reserveAddr)) - before2 === Number(R2.levels[0].send), 'начатый вором вывод ушёл на аварийный адрес (переход вора своим не помечен)');

  console.log('\n══ последний уровень: отмен не осталось, резерв работает ══\n');
  const v3 = await create(AMT, reserveAddr); await mine(1);
  const b3 = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v3.id}/bundle.json`, 'utf8'));
  for (let i = 0; i < 2; i++) {                                      // вор дважды начинает — сторож дважды отменяет
    await call('sendrawtransaction', [b3.presigned.chain.levels[i].transition.raw]); await mine(1);
    await svc.watchAll(); await mine(1);
  }
  await call('sendrawtransaction', [b3.presigned.chain.levels[2].transition.raw]); await mine(1);   // третий раз — отмены нет
  L = (await svc.list()).find(x => x.id === v3.id);
  say(L.levelIndex === 2 && L.state === 'UNVAULTED' && L.canCancel === false && L.reserveReady === true, `уровень ${L.levelIndex}, отмены нет, резерв готов`, JSON.stringify(L));
  const R3 = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v3.id}/reserve.json`, 'utf8'));
  const before3 = await recv(reserveAddr);
  const r3 = await svc.reserve({ id: v3.id, tail: reserveAddr.slice(-4) }); await mine(1);
  say(r3.txid && (await recv(reserveAddr)) - before3 === Number(R3.levels[2].send), 'с последнего уровня деньги спасены на аварийный адрес');

  console.log('\n══ без аварийного адреса сейф не открывается; адрес из вкладки «Аварийный адрес» ══\n');
  let e4 = null; try { await create(AMT, null); } catch (e) { e4 = e; }
  say(e4 && e4.code === 'NEED_RESERVE', 'без аварийного адреса сейф не открывается — деньги не тронуты', e4 && e4.message);
  const rs4 = await svc.setReserveAddress({ coin: COIN, mainnet: false, netKeyOverride: NK, address: reserveAddr });
  const v4 = await create(AMT, null); await mine(1);
  L = (await svc.list()).find(x => x.id === v4.id);
  say(rs4.address === reserveAddr && L.reserve && L.reserve.to === reserveAddr && L.reserveReady === true, 'адрес из вкладки «Аварийный адрес» сам подставился в новый сейф', JSON.stringify(L.reserve));

  console.log('\n══ сбой сети при аварийном выводе: сторож снова защищает ══\n');
  const v5 = await create(AMT, reserveAddr); await mine(1);
  const R5 = JSON.parse(FS.readFileSync(`${R1}/utxo-vaults/${NK}/${v5.id}/reserve.json`, 'utf8'));
  failRaw = R5.levels[0].raw;                                     // переход уйдёт, аварийный перевод — «не принят»
  let e5 = null; try { await svc.reserve({ id: v5.id, tail: reserveAddr.slice(-4) }); } catch (e) { e5 = e; }
  say(e5 && e5.code === 'PUBLISH_FAILED' && !FS.existsSync(`${R1}/utxo-vaults/${NK}/${v5.id}/reserve-hold.json`), 'аварийный перевод не ушёл — пауза сторожа снята', e5 && e5.message);
  await mine(1);
  const w5 = await svc.watchAll();
  say(w5.events.some(e => e.id === v5.id && /cancel/.test(e.kind)), 'сторож отменил висящий переход — деньги вернулись в сейф', JSON.stringify(w5.events));
  await mine(1);
  const r5 = await svc.reserve({ id: v5.id, tail: reserveAddr.slice(-4) }); await mine(1);
  say(r5.txid && r5.ownTrans === true, 'повторный аварийный вывод прошёл со следующего уровня');

  console.log('\n══ подменённый аварийный перевод не отправляется ══\n');
  const v6 = await create(AMT, reserveAddr); await mine(1);
  const f6 = `${R1}/utxo-vaults/${NK}/${v6.id}/reserve.json`;
  const R6 = JSON.parse(FS.readFileSync(f6, 'utf8'));
  const t6 = JSON.parse(JSON.stringify(R6)); t6.levels[0].raw = R6.levels[1].raw;
  FS.writeFileSync(f6, JSON.stringify(t6));
  let e6 = null; try { await svc.reservePreview({ id: v6.id }); } catch (e) { e6 = e; }
  say(e6 && e6.code === 'TX_DRIFT', 'перевод не от этого перехода — отказ до отправки', e6 && e6.message);
  const t6b = JSON.parse(JSON.stringify(R6)); t6b.feeBps = 500;
  FS.writeFileSync(f6, JSON.stringify(t6b));
  let e6b = null; try { await svc.reservePreview({ id: v6.id }); } catch (e) { e6b = e; }
  say(e6b && e6b.code === 'TX_DRIFT', 'комиссия в байтах не равна заявленной — отказ', e6b && e6b.message);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
