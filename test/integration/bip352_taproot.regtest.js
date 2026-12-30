// Итерация 1C (§7 брифа): экспериментальная проверка совместимости
// стандартного BIP-352 и Taproot script tree сейфа.
//
// Вопрос сформулирован в брифе так: возможно ли ОДНОВРЕМЕННО
//   1) сохранить стандартную BIP-352 совместимость,
//   2) получить уникальный taproot-выход,
//   3) закоммитить требуемое UNVAULT script tree,
//   4) сделать выход обнаруживаемым СТАНДАРТНЫМ BIP-352 получателем.
//
// Ответ добывается экспериментом на живом узле, а не рассуждением.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const sp = require('../../src/bip352/silent_payments.js');
const { buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultSpend } = require('../../src/vault/covenant/transitions.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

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
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const cat = (...a) => { const n = a.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;

const P = sp.P;

// Даём отправителю собственный P2WPKH-выход, чтобы владеть его приватным ключом.
async function fundSenderInput(userAddr) {
  const priv = Uint8Array.from(randomBytes(32));
  const pub = secp256k1.getPublicKey(priv, true);
  const pay = btc.p2wpkh(pub, net);
  const txid = await rpc('sendtoaddress', [pay.address, 1.0], true);
  await rpc('generatetoaddress', [1, userAddr], true);
  const dec = await rpc('getrawtransaction', [txid, true]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === pay.address);
  return { priv, pub, pay, txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)) };
}

// Собирает и публикует транзакцию с одним P2WPKH-входом и одним заданным выходом.
async function sendTo(input, outScript, feeSats, userAddr) {
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(input.txid), index: input.vout,
                witnessUtxo: { script: input.pay.script, amount: input.amount },
                sequence: 0xfffffffd });
  tx.addOutput({ script: outScript, amount: input.amount - feeSats });
  tx.signIdx(input.priv, 0);
  tx.finalize();
  const raw = hex.encode(tx.extract());
  const txid = await rpc('sendrawtransaction', [raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  return { txid, raw };
}

// Вход в форме, понятной сканеру: берём его из ответа узла, а не из своей памяти.
async function vinFromNode(txid) {
  const dec = await rpc('getrawtransaction', [txid, true]);
  const out = [];
  for (const v of dec.vin) {
    const prev = await rpc('getrawtransaction', [v.txid, true]);
    out.push({ txid: v.txid, vout: v.vout, scriptSig: v.scriptSig, txinwitness: v.txinwitness,
               prevout: { scriptPubKey: { hex: prev.vout[v.vout].scriptPubKey.hex } } });
  }
  const outputs = dec.vout.filter(o => o.scriptPubKey.hex.startsWith('5120'))
                          .map(o => o.scriptPubKey.hex.slice(4));
  return { vin: out, outputs, dec };
}

(async () => {
  const userAddr = await rpc('getnewaddress', [], true);

  // Получатель silent payments.
  const bScan = sp.modN(sp.toInt(Uint8Array.from(randomBytes(32))));
  const bSpend = sp.modN(sp.toInt(Uint8Array.from(randomBytes(32))));
  const Bscan = P.BASE.multiply(bScan), Bspend = P.BASE.multiply(bSpend);
  const spAddress = sp.encodeAddress(Bscan, Bspend, 'tsp');
  console.log(`silent payment адрес получателя:\n  ${spAddress}\n`);

  // ── ЧАСТЬ 1. Стандартный BIP-352 на живом узле ──
  console.log('══ Стандартный BIP-352: платёж, обнаружение, трата ══\n');
  const in1 = await fundSenderInput(userAddr);
  const vinForSend = [{ txid: in1.txid, vout: in1.vout, scriptSig: '', txinwitness: '',
                        prevout: { scriptPubKey: { hex: hex.encode(in1.pay.script) } },
                        private_key: hex.encode(in1.priv) }];
  const made = sp.createOutputs({ vin: vinForSend, recipients: [spAddress] });
  const Pk = hex.decode(made.outputs[0]);
  const pkScript = btc.OutScript.encode({ type: 'tr', pubkey: Pk });
  const sent1 = await sendTo(in1, pkScript, 1000n, userAddr);
  say(true, 'платёж по BIP-352 отправлен', `выход ${made.outputs[0].slice(0, 20)}…`);

  const node1 = await vinFromNode(sent1.txid);
  const scan1 = sp.scanOutputs({ vin: node1.vin, outputs: node1.outputs,
                                 scanPriv: hex.encode(sp.be256(bScan)),
                                 spendPub: hex.encode(Bspend.toBytes(true)) });
  say(scan1.found.length === 1 && scan1.found[0].output === made.outputs[0],
      'стандартный получатель находит выход, сканируя транзакцию с узла',
      `найдено ${scan1.found.length}`);

  // Трата найденного выхода ключом b_spend + t_k — доказательство владения.
  {
    const t = sp.modN(sp.toInt(hex.decode(scan1.found[0].tweak)));
    let d = sp.modN(bSpend + t);
    if (!P.BASE.multiply(d).hasEvenY()) d = sp.modN(sp.N - d);
    const dec = await rpc('getrawtransaction', [sent1.txid, true]);
    const vout = dec.vout.findIndex(o => o.scriptPubKey.hex === hex.encode(pkScript));
    const amount = BigInt(Math.round(dec.vout[vout].value * 1e8));
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: hex.decode(sent1.txid), index: vout,
                  witnessUtxo: { script: pkScript, amount }, sequence: 0xfffffffd });
    tx.addOutputAddress(userAddr, amount - 1000n, net);
    const msg = tx.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [amount]);
    tx.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, sp.be256(d), randomBytes(32))] });
    const [acc] = await rpc('testmempoolaccept', [[hex.encode(tx.extract())]]);
    say(!!acc.allowed, 'получатель тратит выход ключом b_spend + t_k',
        acc['reject-reason'] || 'узел принял трату по key path');
  }

  // ── ЧАСТЬ 2. Попытка совмещения с деревом сейфа ──
  console.log('\n══ Композиция: тот же BIP-352 выход + UNVAULT script tree ══\n');
  const mk = () => schnorr.getPublicKey(randomBytes(32));
  const mainPriv = randomBytes(32), pultPriv = randomBytes(32), revaultPriv = randomBytes(32);
  const U = buildUnvaultState({
    mainPub: schnorr.getPublicKey(mainPriv), pultPub: schnorr.getPublicKey(pultPriv),
    revaultPub: schnorr.getPublicKey(revaultPriv), netKey: NETKEY, level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });

  const in2 = await fundSenderInput(userAddr);
  const vinForSend2 = [{ txid: in2.txid, vout: in2.vout, scriptSig: '', txinwitness: '',
                         prevout: { scriptPubKey: { hex: hex.encode(in2.pay.script) } },
                         private_key: hex.encode(in2.priv) }];
  const made2 = sp.createOutputs({ vin: vinForSend2, recipients: [spAddress] });
  const Pk2 = hex.decode(made2.outputs[0]);

  // Тот же ключ P_k, но теперь как ВНУТРЕННИЙ ключ taproot с деревом сейфа.
  const composed = btc.p2tr(Pk2, U.tree, net, true);
  say(hex.encode(composed.tweakedPubkey) !== made2.outputs[0],
      'выход с деревом НЕ равен стандартному выходу BIP-352',
      `BIP-352: ${made2.outputs[0].slice(0, 24)}…\n       с деревом: ${hex.encode(composed.tweakedPubkey).slice(0, 24)}…`);

  const sent2 = await sendTo(in2, composed.script, 1000n, userAddr);
  const node2 = await vinFromNode(sent2.txid);
  const scan2 = sp.scanOutputs({ vin: node2.vin, outputs: node2.outputs,
                                 scanPriv: hex.encode(sp.be256(bScan)),
                                 spendPub: hex.encode(Bspend.toBytes(true)) });
  say(scan2.found.length === 0,
      'СТАНДАРТНЫЙ получатель BIP-352 такой выход НЕ находит',
      `найдено ${scan2.found.length} — сканер ищет P_k, а в цепи лежит P_k, дотвиканный merkle root`);

  // При этом выход рабочий: дерево закоммичено и script path тратится.
  {
    const dec = await rpc('getrawtransaction', [sent2.txid, true]);
    const vout = dec.vout.findIndex(o => o.scriptPubKey.hex === hex.encode(composed.script));
    const amount = BigInt(Math.round(dec.vout[vout].value * 1e8));
    const state = { kind: 'UNVAULT', netKey: NETKEY, N: U.N, P: U.P,
                    p: composed, tree: U.tree, scripts: U.scripts, paths: U.paths };
    const spend = buildUnvaultSpend({ unvaultState: state, path: 'cancel',
      utxo: { txid: sent2.txid, vout, amount, confirmations: 0 },
      toAddress: userAddr, sendAmount: 'all', feeSats: 1000n,
      keys: { revault: { priv: revaultPriv, pub: schnorr.getPublicKey(revaultPriv) } }, network: net });
    const [acc] = await rpc('testmempoolaccept', [[spend.raw]]);
    say(!!acc.allowed, 'но script path сейфа на этом выходе работает',
        acc['reject-reason'] || 'узел принял трату по Leaf B');
  }

  // Получатель, ЗНАЮЩИЙ merkle root, выход найдёт — но это уже не BIP-352.
  {
    const t = sp.modN(sp.toInt(sp.taggedHash('TapTweak', cat(Pk2, U.p.tapMerkleRoot))));
    const Q = P.fromBytes(cat(Uint8Array.from([2]), Pk2)).add(P.BASE.multiply(t));
    say(hex.encode(Q.toBytes(true).slice(1)) === hex.encode(composed.tweakedPubkey),
        'расширенный сканер (знающий merkle root) выход находит',
        'но это НЕ BIP-352: стандартный получатель merkle root не знает и знать не может');
  }

  console.log('\n══ ВЫВОД ЭКСПЕРИМЕНТА ══\n');
  console.log('  Пункты 2 и 3 брифа выполнимы: выход уникален и дерево закоммичено.');
  console.log('  Пункты 1 и 4 одновременно с ними — НЕТ.');
  console.log('  Причина не в реализации, а в определении: BIP-352 задаёт выход как');
  console.log('  P_k = B_spend + t_k·G, то есть ключ полностью определён и места под');
  console.log('  коммитмент к дереву в нём нет. Любой script tree меняет выходной ключ');
  console.log('  на Q = P_k + TapTweak(P_k, merkle_root)·G, а стандартный получатель');
  console.log('  ищет ровно P_k. Чтобы найти Q, ему нужен merkle_root — величина, которой');
  console.log('  в BIP-352 не существует.');
  console.log('  Согласно §7 брифа: НЕСОВМЕСТИМО — остановиться и задокументировать.');
  console.log('  Собственный «похожий на BIP-352» протокол не создавать.');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
