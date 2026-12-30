// B-12 на живом узле: сдача при частичной трате уходит в НОВЫЙ сейф с
// предподписанной цепочкой, созданной ДО публикации траты.

require('../finish.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault } = require('../../src/vault/covenant/lifecycle.js');
const { spendWithChangeVault, prepareChangeSpend, ChangeError } = require('../../src/vault/covenant/change_vault.js');
const { TxError } = require('../../src/vault/covenant/transitions.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', LEVEL = 'TEST_FAST', DEPTH = 1;
const net = NETWORKS[NETKEY];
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
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]); return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
// Litecoin Core 0.21 отдаёт addresses[], Bitcoin Core — address.
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), `av-chg-${tag}-`));
const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const makeFunder = (amt = 0.5) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};
async function expectErr(label, fn, cls, code) {
  try { await fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) { say(e instanceof cls && e.code === code, label, `ожидали ${code}, получили ${e.name}/${e.code || '—'}: ${e.message}`); }
}

(async () => {
  console.log(`B-12: сдача в новый сейф, сеть ${NETKEY}\n`);
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const common = { netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
                   mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 }, anchorPub: ANCHOR_KEY.pub };

  // ── сейф A доводится до состояния UNVAULT ──
  const dirA = tmp('A');
  const A = await withSetupSigners(DEPTH + 1, ss =>
    createVault({ ...common, dir: dirA, signers: ss, chainDepth: DEPTH, fund: makeFunder(0.5), feeSats: 3000n, cancelFee: 3000n }));
  await rpc('sendrawtransaction', [A.funding.raw]); await mine(1);
  await rpc('sendrawtransaction', [A.transition.raw]); await mine(Number(A.unvault.N));
  const U = A.unvault;
  const utxo = { txid: A.transition.txid, vout: 0, amount: BigInt(A.transition.carried), confirmations: Number(U.N) };
  const dest = btc.p2tr(K().pub, undefined, net, true).address;
  console.log(`сейф A в UNVAULT: ${utxo.amount} сат, подтверждений ${utxo.confirmations}\n`);

  // ── отказы до подписи ──
  console.log('══ отказы ══\n');
  await expectErr('сдача на адрес UNVAULT отвергнута (это и есть B-12)',
    () => prepareChangeSpend({ unvaultState: U, utxo, toAddress: dest, sendAmount: 10_000_000n, feeSats: 3000n,
                               changeVaultAddress: U.p.address, network: net }), ChangeError, 'CHANGE_TO_UNVAULT');
  await expectErr('незрелый UNVAULT — IMMATURE',
    () => prepareChangeSpend({ unvaultState: U, utxo: { ...utxo, confirmations: 1 }, toAddress: dest, sendAmount: 10_000_000n,
                               feeSats: 3000n, changeVaultAddress: A.vault.p.address, network: net }), TxError, 'IMMATURE');
  await expectErr('полная трата без сдачи — NO_CHANGE (для неё есть buildUnvaultSpend)',
    () => prepareChangeSpend({ unvaultState: U, utxo, toAddress: dest, sendAmount: utxo.amount - 3000n, feeSats: 3000n,
                               changeVaultAddress: A.vault.p.address, network: net }), ChangeError, 'NO_CHANGE');
  await expectErr('новый сейф в другой сети — NETWORK_MISMATCH',
    () => spendWithChangeVault({ unvaultState: U, utxo, toAddress: dest, sendAmount: 10_000_000n, feeSats: 3000n,
                                 keys: { main, pult }, newVault: { dir: tmp('x'), netKey: NETKEY.startsWith('ltc') ? 'btc-regtest' : 'ltc-regtest' } }),
    ChangeError, 'NETWORK_MISMATCH');

  // ── штатный сценарий ──
  console.log('\n══ трата с сдачей в новый сейф B ══\n');
  const dirB = tmp('B');
  const res = await withSetupSigners(DEPTH + 1, ss => spendWithChangeVault({
    unvaultState: U, utxo, toAddress: dest, sendAmount: 10_000_000n, feeSats: 3000n,
    keys: { main, pult }, network: net,
    newVault: { ...common, dir: dirB, signers: ss, chainDepth: DEPTH, feeSats: 3000n, cancelFee: 3000n } }));
  const B = res.vault;
  say(fs.existsSync(path.join(dirB, 'bundle.json')) && loadVault(dirB).state === 'READY',
      'bundle нового сейфа записан и READY ДО публикации траты');
  say(B.bundle.funding.txid === res.spend.txid && B.bundle.funding.vout === 1 &&
      B.bundle.funding.amount === String(res.spend.change),
      'bundle B привязан к outpoint\'у сдачи, предсказанному до подписи',
      `${res.spend.txid.slice(0, 16)}…:1, ${res.spend.change} сат`);
  say(B.bundle.funding.raw === null, 'в bundle B нет байтов пополнения: пополнение — сама трата');
  // U-4: у траты есть якорь — застрявшую трату разгоняют, а не переподписывают.
  say(res.spend.anchorVout === 2 && res.spend.anchor > 0n && res.spend.neverResign === true,
      'U-4: у траты T2′ есть якорный выход и пометка «не переподписывать»', `якорь ${res.spend.anchor} сат`);

  say((await accept(res.spend.raw)) === 'ПРИНЯТА', 'трата принята узлом');
  const pushed = await rpc('sendrawtransaction', [res.spend.raw]);
  say(pushed === res.spend.txid, 'узел подтвердил предсказанный txid');
  // U-4: разгон застрявшей траты ребёнком через якорь — тем же кодом, что у сторожа.
  {
    const { buildBump } = require('../../src/vault/watcher/watcher.js');
    const { secp256k1 } = require('@noble/curves/secp256k1.js');
    const feePriv = ANCHOR_KEY.priv;
    const feePay = btc.p2wpkh(secp256k1.getPublicKey(feePriv, true), net);
    const ftx = await rpc('sendtoaddress', [feePay.address, 0.01], true);
    const fdec = await rpc('getrawtransaction', [ftx, true]);
    const fvout = fdec.vout.findIndex(o => addrOf(o.scriptPubKey) === feePay.address);
    const bump = buildBump({ netKey: NETKEY, L: { index: 0, cancel: { txid: res.spend.txid, anchorVout: res.spend.anchorVout } },
      feeSource: { txid: ftx, vout: fvout, amount: BigInt(Math.round(fdec.vout[fvout].value * 1e8)), priv: feePriv, anchorPriv: ANCHOR_KEY.priv },
      bumpFeeSats: 20_000n, anchorPub: ANCHOR_KEY.pub });
    say((await accept(bump.raw)) === 'ПРИНЯТА', 'U-4: ребёнок-разгон траты T2′ принят узлом — txid не меняется', bump.txid.slice(0, 12));
  }
  await mine(1);

  const scan = await rpc('scantxoutset', ['start', [{ desc: `addr(${dest})` }]]);
  say(scan.unspents.length === 1 && BigInt(Math.round(scan.unspents[0].amount * 1e8)) === 10_000_000n,
      'получатель получил ровно свою часть');
  const scanB = await rpc('scantxoutset', ['start', [{ desc: `addr(${B.vault.p.address})` }]]);
  say(scanB.unspents.length === 1 && BigInt(Math.round(scanB.unspents[0].amount * 1e8)) === res.spend.change,
      'сдача лежит на VAULT нового сейфа B, не на UNVAULT');

  const L0 = B.bundle.presigned.chain.levels[0];
  say((await accept(L0.transition.raw)) === 'ПРИНЯТА', 'предподписанный переход сейфа B принят узлом');
  await rpc('sendrawtransaction', [L0.transition.raw]); await mine(1);
  say((await accept(L0.cancel.raw)) === 'ПРИНЯТА', 'предподписанная ОТМЕНА для сдачи существует и принята узлом',
      'то, чего у сдачи в UNVAULT не было');
  await rpc('sendrawtransaction', [L0.cancel.raw]); await mine(1);
  const L1 = B.bundle.presigned.chain.levels[1];
  say((await accept(L1.transition.raw)) === 'ПРИНЯТА', 'после отмены переход уровня 1 сейфа B принят узлом');

  // Повторная попытка потратить старый UNVAULT-выход: его уже нет.
  say((await accept(res.spend.raw)) !== 'ПРИНЯТА', 'старый UNVAULT-выход потрачен, повтор траты отвергнут');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
