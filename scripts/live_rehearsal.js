// Репетиция на ЖИВОЙ тестовой сети (REPORT_22 §12, §13): Bitcoin signet и
// Litecoin testnet4.
//
// Полный цикл сейфа с боевыми правилами ретрансляции и боевыми уровнями
// (SAFE, а не TEST_FAST): создание → ядро резерва → пополнение → навязанный
// переход → сторож публикует отмену (на сетях с ключевым якорём — вместе с
// разгоном CPFP) → отмена подтверждена → переход следующего уровня принят.
// CSV-пути (normal/deviceLoss) не ждём: это сутки и трое; их корректность
// доказана на regtest теми же байтами (test:timelocks).
//
// Нужен синхронизированный узел с кошельком «av» и балансом (кран).
// Скрипт ничего не майнит.
//
//   AV_NETKEY=btc-signet   node scripts/live_rehearsal.js
//   AV_NETKEY=ltc-testnet4 node scripts/live_rehearsal.js
//   AV_AMOUNT, AV_FEE, AV_CANCEL_FEE, AV_FUND_FEE_RATE, AV_RPC_URL, AV_RPC_AUTH — переопределения.
//
// Тот же скрипт на regtest: AV_NETKEY=btc-regtest ./scripts/with_regtest.sh scripts/live_rehearsal.js

const fs = require('fs');
const path = require('path');
const os = require('os');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { createVault, loadVault } = require('../src/vault/covenant/lifecycle.js');
const { exportCore, encodeCore, decodeCore, restoreBundle } = require('../src/vault/recovery/core.js');
const { watchOnce } = require('../src/vault/watcher/watcher.js');
const { anchorFor } = require('../src/vault/covenant/transitions.js');
const { generateRevaultKey } = require('../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');

// Сеть задаётся ЯВНО: умолчание однажды привело скрипт не в тот узел.
const NETKEY = process.env.AV_NETKEY;
const net = NETWORKS[NETKEY];
if (!NETKEY) { console.error('задайте AV_NETKEY (btc-signet | ltc-testnet4 | btc-regtest | ltc-regtest)'); process.exit(2); }
if (!net || net.chain === 'main') { console.error('только тестовые сети'); process.exit(2); }
const IS_REGTEST = net.chain === 'regtest';
const IS_LTC = NETKEY.startsWith('ltc');
const KEYED = net.anchor === 'p2wsh-key';
const LEVEL = IS_REGTEST ? 'TEST_FAST' : 'SAFE';
const DEPTH = 1, AMOUNT = Number(process.env.AV_AMOUNT || (IS_REGTEST ? 0.3 : IS_LTC ? 0.01 : 0.001));
// Комиссии предподписей: на LTC действует пол 50 сат/вБ (переход ~150 вБ,
// отмена с якорем ~210 вБ) — берём с запасом.
const FEE = BigInt(process.env.AV_FEE || (IS_LTC ? 9000 : 2000));
const CFEE = BigInt(process.env.AV_CANCEL_FEE || (IS_LTC ? 12000 : 2500));
const BUMP_FEE = BigInt(process.env.AV_BUMP_FEE || (IS_LTC ? 30000 : 3000));
const RPC = process.env.AV_RPC_URL || net.rpc;
const AUTH = 'Basic ' + Buffer.from(process.env.AV_RPC_AUTH || 'av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(RPC + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
// Litecoin Core 0.21 отдаёт addresses[], Bitcoin Core — address.
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// На regtest — майним; на signet — ждём блок сети (≈10 минут).
// Подтверждения читаются через gettxout непотраченного выхода: это работает
// на pruned-узле без txindex, в отличие от getrawtransaction.
async function waitConfirmed(txid, vout, n = 1) {
  if (IS_REGTEST) { await rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)]); return; }
  for (;;) {
    const o = await rpc('gettxout', [txid, vout, true]);
    if (!o) throw new Error(`выход ${txid}:${vout} исчез — потрачен или транзакция выпала из мемпула`);
    if (o.confirmations >= n) return;
    process.stdout.write(`  ждём подтверждений ${txid.slice(0, 12)}…: ${o.confirmations}/${n}\r`);
    await sleep(30_000);
  }
}
// Ставка пополнения: из AV_FUND_FEE_RATE, иначе оценка узла (+запас), иначе 10.
// На signet 2 сат/вБ висело 8 блоков — репетиция ждала не сейф, а кошелёк.
async function fundFeeRate() {
  if (process.env.AV_FUND_FEE_RATE) return Number(process.env.AV_FUND_FEE_RATE);
  if (IS_REGTEST) return 2;
  const est = await rpc('estimatesmartfee', [2]).catch(() => null);
  const satVb = est && est.feerate ? Math.ceil(est.feerate * 1e8 / 1000) : 10;
  return Math.max(satVb * 2, 10);
}
const makeFunder = amt => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  const fr = await fundFeeRate();
  console.log(`ставка пополнения: ${fr} сат/вБ`);
  const funded = await rpc('fundrawtransaction', [raw, { fee_rate: fr, replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};

(async () => {
  const info = await rpc('getblockchaininfo');
  console.log(`репетиция на ${net.name} (${info.chain}), высота ${info.blocks}, уровень ${LEVEL}, глубина ${DEPTH}\n`);
  if (info.chain !== net.chain) throw new Error(`узел в сети ${info.chain}, а карточка — ${net.chain}`);
  if (!IS_REGTEST && info.initialblockdownload) throw new Error('узел ещё синхронизируется');
  const bal = await rpc('getbalance', [], true);
  if (bal < AMOUNT + 0.0005) throw new Error(`баланс кошелька av ${bal}, нужно ≥ ${AMOUNT + 0.0005}`);

  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  // Ключ сторожа: якорь (на сетях с ключевым якорём) и UTXO на комиссию разгона.
  const watcherPriv = Uint8Array.from(randomBytes(32));
  const watcherPub = secp256k1.getPublicKey(watcherPriv, true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `av-live-${NETKEY}-`));
  const started = Date.now();

  const V = await withSetupSigners(DEPTH + 1, ss => createVault({
    dir, netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
    mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 },
    anchorPub: KEYED ? watcherPub : null,
    signers: ss, chainDepth: DEPTH, fund: makeFunder(AMOUNT), feeSats: FEE, cancelFee: CFEE }));
  const spec = anchorFor(NETKEY, KEYED ? watcherPub : null);
  console.log(`якорь: ${spec ? spec.kind + ' ' + spec.value + ' сат' : 'нет'}${KEYED ? ' (ключевой, ключ сторожа)' : ''}`);
  say(loadVault(dir).state === 'READY', `сейф создан и READY: ${V.vault.p.address}`,
      `N=${V.unvault.N} P=${V.unvault.P} блоков`);

  const core = exportCore(V.bundle);
  const text = encodeCore(core);
  const restored = await restoreBundle(decodeCore(text));
  say(restored.presigned.chain.levels.every((L, i) => L.transition.raw === V.bundle.presigned.chain.levels[i].transition.raw),
      `ядро резерва ${text.length} символов, восстанавливает цепочку байт в байт`);
  fs.writeFileSync(path.join(dir, 'core.txt'), text + '\n');

  const ftx = await rpc('sendrawtransaction', [V.funding.raw]);
  console.log(`пополнение ${ftx}`);
  // UTXO сторожа на комиссию разгона — из того же кошелька, после пополнения.
  const feePay = btc.p2wpkh(watcherPub, net);
  const feeAmt = IS_LTC ? 0.002 : 0.0001;
  const feeTxid = await rpc('sendtoaddress', [feePay.address, feeAmt], true);
  const feeDec = await rpc('decoderawtransaction', [(await rpc('gettransaction', [feeTxid], true)).hex]);
  const feeVout = feeDec.vout.findIndex(o => addrOf(o.scriptPubKey) === feePay.address);
  const feeSource = { txid: feeTxid, vout: feeVout, amount: BigInt(Math.round(feeDec.vout[feeVout].value * 1e8)),
                      priv: watcherPriv, anchorPriv: watcherPriv };
  console.log(`UTXO сторожа на комиссию ${feeTxid}:${feeVout}`);
  await waitConfirmed(ftx, V.funding.vout);
  say(true, 'пополнение подтверждено сетью');
  await waitConfirmed(feeTxid, feeVout);

  let w = await watchOnce({ rpc, bundle: V.bundle });
  say(w.report[0].state === 'IDLE', 'сторож: VAULT пополнен, переход не опубликован');

  const L0 = V.bundle.presigned.chain.levels[0];
  const [t0] = await rpc('testmempoolaccept', [[L0.transition.raw]]);
  say(!!t0.allowed, 'предподписанный переход принят узлом сети', t0.allowed ? `${t0.vsize} вБ` : t0['reject-reason']);
  const ttx = await rpc('sendrawtransaction', [L0.transition.raw]);
  console.log(`переход ${ttx}`);

  // Разрешения владельца нет → сторож обязан отменить. Это и есть репетиция
  // атаки. Отмена уходит вместе с разгоном: ребёнок тратит якорь (на LTC —
  // только ключом сторожа) и UTXO на комиссию.
  const OWNER = { main: hex.encode(main.pub), pult: hex.encode(pult.pub), revault: hex.encode(revault.pub) };
  w = await watchOnce({ rpc, bundle: V.bundle, feeSource, bumpFeeSats: BUMP_FEE, ownerKeys: OWNER });
  say(w.report[0].state === 'UNVAULTED' && /cancel/.test(w.report[0].action),
      'сторож увидел навязанный переход и опубликовал отмену', JSON.stringify(w.report[0]));
  say(!!w.report[0].bumpTxid, `разгон отмены опубликован (${w.report[0].package ? 'одним пакетом' : 'следом за родителем'})`,
      w.report[0].bumpTxid || w.report[0].bumpError);
  if (w.report[0].bumpTxid) {
    const me = await rpc('getmempoolentry', [L0.cancel.txid]).catch(() => null);
    if (me) {
      const own = Number(me.fees.base) * 1e8 / (me.vsize || me.size), pkg = Number(me.fees.descendant) * 1e8 / me.descendantsize;
      say(pkg > own, 'ставка пакета отмены выше собственной', `${own.toFixed(1)} → ${pkg.toFixed(1)} сат/вБ`);
    }
  }
  await waitConfirmed(L0.cancel.txid, 0);
  say(true, 'отмена подтверждена сетью — средства в VAULT уровня 1');
  if (w.report[0].bumpTxid) {
    const bumped = await rpc('gettxout', [w.report[0].bumpTxid, 0, true]);
    say(!!bumped && bumped.confirmations >= 1, 'ребёнок-разгон подтверждён вместе с отменой');
  }

  const L1 = V.bundle.presigned.chain.levels[1];
  const [t1] = await rpc('testmempoolaccept', [[L1.transition.raw]]);
  say(!!t1.allowed, 'переход уровня 1 принимается узлом (не публикуем — оставляем сейф в покое)',
      t1.allowed ? '' : t1['reject-reason']);
  w = await watchOnce({ rpc, bundle: V.bundle });
  say(w.report.length === 2 && w.report[1].state === 'IDLE', 'сторож: уровень 0 пройден, уровень 1 IDLE');

  const mins = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`\nкаталог сейфа: ${dir}`);
  console.log(`ИТОГ: ${ok} пройдено, ${fail} провалено, ${mins} мин.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
