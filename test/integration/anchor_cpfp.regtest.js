// Замечание 1: якорный выход есть в КАЖДОЙ поддерживаемой сети.
//
// Разгон дочерней транзакцией (CPFP) — механизм консенсусного уровня: чтобы
// поднять эффективную ставку застрявшего перехода, достаточно выхода, который
// может потратить кто угодно. P2A для этого не обязателен — он лишь дешевле.
// На Litecoin, где P2A нестандартен, ставится P2WSH(OP_TRUE).
//
// Проверяется не «якорь есть в коде», а что узел принимает трату якоря БЕЗ
// каких-либо наших ключей и что ставка пакета после этого реально растёт —
// именно её майнер и использует при выборе транзакций.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildVaultState, buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultTransition, anchorFor, extractWithAnchor } = require('../../src/vault/covenant/transitions.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
// Адрес узла: AV_RPC_URL важнее карточки — его задаёт scripts/with_regtest.sh от
// выбранного порта. Без этого тест шёл на порт из карточки и при параллельном
// прогоне разговаривал с ЧУЖИМ узлом (найдено в раунде 7).
const RPC = process.env.AV_RPC_URL || net.rpc, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(w ? RPC + 'wallet/av' : RPC, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
const mk = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

(async () => {
  const userAddr = await rpc('getnewaddress', [], true);
  const spec = anchorFor(NETKEY, ANCHOR_KEY.pub);
  console.log(`сеть ${net.name}: якорь «${spec.kind}», ${spec.value} сат, свидетель из ${spec.witness.length} элементов\n`);

  // ── сейф и переход с якорем ──
  const main = mk(), pult = mk(), revault = mk();
  let eph = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });
  const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });

  const rawFund = await rpc('createrawtransaction', [[], [{ [V.p.address]: 1.0 }]]);
  const funded = await rpc('fundrawtransaction', [rawFund], true);
  const signedFund = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const decFund = await rpc('decoderawtransaction', [signedFund.hex]);
  const vout = decFund.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
  const vaultUtxo = { txid: decFund.txid, vout, amount: BigInt(Math.round(decFund.vout[vout].value * 1e8)) };

  // Комиссия перехода нарочно скупая: ровно такой случай якорь и лечит.
  const transition = buildUnvaultTransition({ vaultState: V, unvaultState: U, utxo: vaultUtxo,
                                              feeSats: 200n, ephemeralPriv: eph.priv });
  eph.priv.fill(0); eph = null;
  say(transition.anchor === spec.value && transition.anchorKind === spec.kind,
      'переход собран с якорем', `${transition.anchorKind}, ${transition.anchor} сат, выход №${transition.anchorVout}`);

  // Вспомогательный выход на комиссию готовим ЗАРАНЕЕ: майнить блок после
  // публикации скупого перехода нельзя — он тут же подтвердится, и разгонять
  // будет нечего.
  const helperPriv = Uint8Array.from(randomBytes(32));
  const helperPub = secp256k1.getPublicKey(helperPriv, true);
  const helper = btc.p2wpkh(helperPub, net);

  await rpc('sendrawtransaction', [signedFund.hex]);
  const htxid = await rpc('sendtoaddress', [helper.address, 0.01], true);
  await rpc('generatetoaddress', [1, userAddr], true);
  const hdec = await rpc('getrawtransaction', [htxid, true]);
  const hvout = hdec.vout.findIndex(o => addrOf(o.scriptPubKey) === helper.address);
  const hAmount = BigInt(Math.round(hdec.vout[hvout].value * 1e8));

  await rpc('sendrawtransaction', [transition.raw]);
  say(true, 'скупой переход принят в мемпул', `${transition.txid}`);

  const before = await rpc('getmempoolentry', [transition.txid]);
  const vsizeOf = e => e.vsize || e.size;
  const rateBefore = Number(before.fees.descendant) * 1e8 / (before.descendantsize || vsizeOf(before));
  say(true, 'ставка пакета до разгона', `${rateBefore.toFixed(2)} сат/вБ`);

  // ── дочерняя транзакция: тратит якорь + собственный вход на комиссию ──
  const child = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  child.addInput({ txid: hex.decode(transition.txid), index: transition.anchorVout,
                   witnessUtxo: { script: spec.script, amount: spec.value }, sequence: 0xfffffffd });
  child.addInput({ txid: hex.decode(htxid), index: hvout,
                   witnessUtxo: { script: helper.script, amount: hAmount }, sequence: 0xfffffffd });
  const childFee = 50_000n;
  child.addOutputAddress(userAddr, spec.value + hAmount - childFee, net);
  child.signIdx(helperPriv, 1);
  child.finalizeIdx(1);
  // Якорь тратится БЕЗ ключа: свидетель из карточки сети (у P2A он пустой).
  const childRaw = extractWithAnchor(child, 0, NETKEY, { anchorPub: ANCHOR_KEY.pub, anchorPriv: ANCHOR_KEY.priv });

  const [acc] = await rpc('testmempoolaccept', [[childRaw]]);
  say(!!acc.allowed, 'узел принимает трату якоря БЕЗ единого нашего ключа',
      acc['reject-reason'] || `тип якоря ${spec.kind}`);
  if (!acc.allowed) { console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(1); }

  const childTxid = await rpc('sendrawtransaction', [childRaw]);
  const after = await rpc('getmempoolentry', [transition.txid]);
  const rateAfter = Number(after.fees.descendant) * 1e8 / (after.descendantsize || vsizeOf(after));
  say(rateAfter > rateBefore * 5,
      'ставка пакета выросла — именно её майнер и учитывает',
      `${rateBefore.toFixed(2)} → ${rateAfter.toFixed(2)} сат/вБ`);

  await rpc('generatetoaddress', [1, userAddr], true);
  const conf = await rpc('getrawtransaction', [transition.txid, true]);
  const confChild = await rpc('getrawtransaction', [childTxid, true]);
  say(conf.confirmations >= 1 && confChild.confirmations >= 1,
      'скупой переход и разгоняющая транзакция вошли в блок вместе');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
