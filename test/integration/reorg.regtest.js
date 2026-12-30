// Реорганизация цепи после отмены (REPORT_23, лупа «а если блок откатят»).
//
// Сценарий: атакующий публикует переход → сторож отменяет → отмена в блоке →
// владелец публикует переход уровня 1 → он в блоке → узел откатывает ДВА блока.
// Ожидание: обе транзакции возвращаются в мемпул, сторож без состояния читает
// узел заново и не ошибается; после повторного майнинга всё на месте.
// Отдельно: откат до подтверждения отмены — атакующий пытается «оживить»
// свой переход поверх отката; отмена уже в мемпуле и побеждает.

require('../finish.js');
const fs = require('fs'), path = require('path'), os = require('os');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault } = require('../../src/vault/covenant/lifecycle.js');
const { watchOnce } = require('../../src/vault/watcher/watcher.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', LEVEL = 'TEST_FAST', DEPTH = 1;
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)]);
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const inMempool = async txid => { try { await rpc('getmempoolentry', [txid]); return true; } catch { return false; } };
const confs = async (txid, vout) => { const o = await rpc('gettxout', [txid, vout, true]); return o ? o.confirmations : null; };
const makeFunder = (amt = 0.3) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};
const row = (r, i) => r.report.find(x => x.level === i);

(async () => {
  console.log(`реорганизация, сеть ${NETKEY}\n`);
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 }), pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const common = { netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
                   mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 }, anchorPub: ANCHOR_KEY.pub };
  const A = await withSetupSigners(DEPTH + 1, ss => createVault({ ...common, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'av-reorg-')),
    signers: ss, chainDepth: DEPTH, fund: makeFunder(0.3), feeSats: 3000n, cancelFee: 3000n }));
  const b = A.bundle, L0 = b.presigned.chain.levels[0], L1 = b.presigned.chain.levels[1];
  await rpc('sendrawtransaction', [A.funding.raw]); await mine(2);

  console.log('══ откат после подтверждённой отмены и перехода уровня 1 ══\n');
  await rpc('sendrawtransaction', [L0.transition.raw]);              // атакующий
  let r = await watchOnce({ rpc, bundle: b, notes: {} });
  say(row(r, 0).action === 'cancel-published', 'сторож отменил навязанный переход');
  await mine(1);
  const hCancel = await rpc('getbestblockhash');
  await rpc('sendrawtransaction', [L1.transition.raw]);              // атакующий снова, уже уровень 1
  await mine(1);
  const hT1 = await rpc('getbestblockhash');
  say((await confs(L1.transition.txid, 0)) === 1, 'отмена и переход уровня 1 подтверждены');

  await rpc('invalidateblock', [hCancel]);                           // откат двух блоков
  say((await rpc('getblockcount')) >= 0 && (await confs(L1.transition.txid, 0)) === 0,
      'два блока откачены: переход уровня 1 снова не подтверждён');
  say(await inMempool(L0.cancel.txid) && await inMempool(L1.transition.txid),
      'обе транзакции вернулись в мемпул — их не надо публиковать заново');
  r = await watchOnce({ rpc, bundle: b, notes: {} });
  say(row(r, 0).state === 'PASSED' && row(r, 1).state === 'UNVAULTED' && row(r, 1).action === 'ALERT_TERMINAL',
      'сторож после отката видит ту же картину: уровень 0 пройден, уровень 1 в UNVAULT без отмены → ALERT',
      JSON.stringify(r.report));
  await rpc('reconsiderblock', [hCancel]);
  say((await confs(L1.transition.txid, 0)) === 1, 'после возврата блоков всё подтверждено снова');

  console.log('\n══ откат ДО подтверждения отмены: атакующий пытается «оживить» переход ══\n');
  const B = await withSetupSigners(DEPTH + 1, ss => createVault({ ...common, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'av-reorg2-')),
    signers: ss, chainDepth: DEPTH, fund: makeFunder(0.2), feeSats: 3000n, cancelFee: 3000n }));
  const bb = B.bundle, M0 = bb.presigned.chain.levels[0];
  await rpc('sendrawtransaction', [B.funding.raw]); await mine(1);
  await rpc('sendrawtransaction', [M0.transition.raw]);
  await mine(1);                                                     // переход подтверждён, отмены ещё нет
  const hT0 = await rpc('getbestblockhash');
  r = await watchOnce({ rpc, bundle: bb, notes: {} });
  say(row(r, 0).action === 'cancel-published', 'сторож отменил подтверждённый переход (отмена в мемпуле)');
  await rpc('invalidateblock', [hT0]);                               // блок с переходом откатили
  say(await inMempool(M0.transition.txid) && await inMempool(M0.cancel.txid),
      'после отката переход и отмена оба в мемпуле — отмена остаётся ребёнком перехода');
  await mine(1);
  say((await confs(M0.cancel.txid, 0)) === 1 && (await confs(M0.transition.txid, 0)) === null,
      'новый блок содержит и переход, и отмену: UNVAULT-выход потрачен отменой, средства в VAULT уровня 1');
  r = await watchOnce({ rpc, bundle: bb, notes: {} });
  say(row(r, 0).state === 'PASSED' && row(r, 1).state === 'IDLE', 'сторож: уровень 0 пройден, уровень 1 IDLE');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
