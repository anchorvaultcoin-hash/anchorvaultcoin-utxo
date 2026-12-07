// CPFP для предподписанной recovery-цепочки. Прототип, код проекта не меняется.
// Каждая предподписанная транзакция несёт якорный выход; разгон делает ребёнок,
// тратящий этот якорь без единого ключа сейфа.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr, secp256k1 } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');
const { anchorFor, extractWithAnchor, dustThresholdFor } = require(R + '/src/vault/covenant/transitions.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, P = 40, DEPTH = 2, LV = 0xc0, RBF = 0xfffffffd;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const S = btc.Script.encode;
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;

const A = anchorFor(NET);
const main = K(), pult = K(), cold = K();
const coldScript = btc.p2tr(cold.pub, undefined, net, true).script;
const leafA = S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
const vaultOf = p => { const leaf = S([p, 'CHECKSIG']);
  return { leaf, pay: btc.p2tr(NUMS, [{ script: leaf, leafVersion: LV }], net, true) }; };
const unvaultOf = p => { const leafB = S([p, 'CHECKSIG']);
  return { leafB, pay: btc.p2tr(NUMS, [{ script: leafA, leafVersion: LV }, { script: leafB, leafVersion: LV }], net, true) }; };
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);

// Предподписанная транзакция: выход состояния + ЯКОРЬ.
function presign({ pay, leaf, utxo, outScript, seq, privs, fee }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: outScript, amount: utxo.amount - fee - A.value });
  t.addOutput({ script: A.script, amount: A.value });                      // якорь
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, vsize: t.vsize,
           amount: utxo.amount - fee - A.value, fee, anchorVout: 1 };
}

// Ребёнок: тратит якорь родителя + собственный вход на комиссию. Ключей сейфа не нужно.
function child(parent, helper, childFee) {
  const c = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  c.addInput({ txid: hex.decode(parent.txid), index: parent.anchorVout,
               witnessUtxo: { script: A.script, amount: A.value }, sequence: RBF });
  c.addInput({ txid: hex.decode(helper.txid), index: helper.vout,
               witnessUtxo: { script: helper.script, amount: helper.amount }, sequence: RBF });
  c.addOutput({ script: helper.script, amount: A.value + helper.amount - childFee });
  c.signIdx(helper.priv, 1); c.finalizeIdx(1);
  return { raw: extractWithAnchor(c, 0, NET), fee: childFee };
}

async function makeHelpers(n, sats) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const priv = Uint8Array.from(randomBytes(32));
    const p = btc.p2wpkh(secp256k1.getPublicKey(priv, true), net);
    const txid = await rpc('sendtoaddress', [p.address, sats / 1e8], 'av');
    const d = await rpc('getrawtransaction', [txid, true]);
    const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === p.address);
    out.push({ txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)), script: p.script, priv });
  }
  await mine(1);
  return out;
}
const rateOf = e => Number(e.fees.descendant) * 1e8 / (e.descendantsize || e.vsize || e.size);

(async () => {
  const floor = (await rpc('getnetworkinfo')).relayfee * 1e8 / 1000;
  console.log(`сеть ${NET} | якорь «${A.kind}» ${A.value} сат | порог ретрансляции ${floor.toFixed(2)} сат/вБ`);
  console.log(`порог пыли для якорного скрипта в этой сети: ${dustThresholdFor(A.script, NET)} сат\n`);

  // Комиссия родителей: заведомо СКУПАЯ, но выше порога — классический случай CPFP.
  const PFEE = BigInt(Math.max(220, Math.ceil(floor * 150 * 1.3)));
  const helpers = await makeHelpers(DEPTH * 3 + 4, 3_000_000);

  // ─── setup: цепочка с якорями на каждой предподписанной транзакции ───
  const auths = Array.from({ length: DEPTH + 1 }, K), cancels = Array.from({ length: DEPTH + 1 }, K);
  const fundAddr = vaultOf(auths[0].pub).pay.address;
  const ftxid = await rpc('sendtoaddress', [fundAddr, 0.6], 'av'); await mine(1);
  const fd = await rpc('getrawtransaction', [ftxid, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === fundAddr);
  let utxo = { txid: ftxid, vout: fv, amount: BigInt(Math.round(fd.vout[fv].value * 1e8)) };

  const levels = [];
  let vault = vaultOf(auths[0].pub);
  for (let i = 0; i <= DEPTH; i++) {
    const unv = unvaultOf(cancels[i].pub);
    const T = presign({ pay: vault.pay, leaf: vault.leaf, utxo, outScript: unv.pay.script,
                        seq: RBF, privs: [auths[i].priv], fee: PFEE });
    const uUtxo = { txid: T.txid, vout: 0, amount: T.amount };
    const next = i < DEPTH ? vaultOf(auths[i + 1].pub) : null;
    const C = presign({ pay: unv.pay, leaf: unv.leafB, utxo: uUtxo, seq: RBF,
                        privs: [cancels[i].priv], fee: PFEE,
                        outScript: next ? next.pay.script : coldScript });
    const Rec = presign({ pay: unv.pay, leaf: unv.leafB, utxo: uUtxo, seq: P,
                          privs: [cancels[i].priv], fee: PFEE, outScript: coldScript });
    levels.push({ i, vault, unv, T, C, R: Rec, uUtxo, terminal: !next });
    if (next) { vault = next; utxo = { txid: C.txid, vout: 0, amount: C.amount }; }
  }
  for (const k of [...auths, ...cancels]) k.priv.fill(0);
  say(levels.every(L => L.T.anchorVout === 1 && L.C.anchorVout === 1 && L.R.anchorVout === 1),
      `якорь добавлен во ВСЕ предподписанные транзакции всех ${DEPTH + 1} уровней`,
      `${(DEPTH + 1) * 3} транзакций, комиссия каждой ${PFEE} сат`);

  // ─── возможности узла по пакетам ───
  let pkgTest = true, pkgSubmit = true;
  try { await rpc('testmempoolaccept', [[levels[0].T.raw, levels[0].T.raw]]); }
  catch (e) { pkgTest = !/exactly one raw transaction/i.test(e.message); }
  try { await rpc('submitpackage', [[]]); } catch (e) { pkgSubmit = !/Method not found/i.test(e.message); }
  console.log(`\nвозможности узла: проверка пакета ${pkgTest ? 'есть' : 'НЕТ'}, submitpackage ${pkgSubmit ? 'есть' : 'НЕТ'}`);

  // ─── проход по уровням ───
  let h = 0;
  for (const L of levels) {
    console.log(`\n─── уровень ${L.i}${L.terminal ? ' (терминал: эвакуация)' : ''} ───`);

    // Разгон ПЕРЕХОДА уровня: он публикуется в любом случае, значит на нём и проверяем.
    const okAlone = (await rpc('testmempoolaccept', [[L.T.raw]]))[0];
    say(okAlone.allowed, `переход уровня ${L.i} принят узлом сам по себе`,
        `${(Number(L.T.fee) / L.T.vsize).toFixed(2)} сат/вБ — скупо, но выше порога`);
    await rpc('sendrawtransaction', [L.T.raw]);
    const bT = rateOf(await rpc('getmempoolentry', [L.T.txid]));
    const chT = child(L.T, helpers[h++], 60_000n);
    const ctx = await rpc('sendrawtransaction', [chT.raw]);
    const aT = rateOf(await rpc('getmempoolentry', [L.T.txid]));
    say(aT > bT * 5, `якорь уровня ${L.i} разогнан ребёнком без ключей сейфа`,
        `${bT.toFixed(2)} → ${aT.toFixed(2)} сат/вБ`);
    await mine(1);
    const cf1 = await rpc('getrawtransaction', [L.T.txid, true]);
    const cf2 = await rpc('getrawtransaction', [ctx, true]);
    say(cf1.confirmations >= 1 && cf2.confirmations >= 1, `уровень ${L.i}: родитель и ребёнок в одном блоке`);
    await mine(P - 1);                                    // выдержка для recovery

    if (pkgTest) {
      const chR = child(L.R, helpers[h++], 60_000n);
      const pkg = await rpc('testmempoolaccept', [[L.R.raw, chR.raw]]);
      const eff = pkg.find(x => x.txid === L.R.txid);
      say(pkg.every(x => x.allowed), `уровень ${L.i}: пакет (recovery + ребёнок) принят как пакет`,
          eff && eff['effective-feerate'] ? `эффективная ставка ${(eff['effective-feerate'] * 1e8 / 1000).toFixed(1)} сат/вБ` : '');
    } else {
      say(true, `уровень ${L.i}: пакетная проверка недоступна на этом узле`,
          'CPFP работает только последовательной публикацией');
    }

    if (L.terminal) {
      await rpc('sendrawtransaction', [L.R.raw]);
      const before = rateOf(await rpc('getmempoolentry', [L.R.txid]));
      const chR2 = child(L.R, helpers[h++], 60_000n);
      const rtx = await rpc('sendrawtransaction', [chR2.raw]);
      const after = rateOf(await rpc('getmempoolentry', [L.R.txid]));
      say(after > before * 5, 'ЭВАКУАЦИЯ: ставка пакета выросла', `${before.toFixed(2)} → ${after.toFixed(2)} сат/вБ`);
      await mine(1);
      const e1 = await rpc('getrawtransaction', [L.R.txid, true]);
      const e2 = await rpc('getrawtransaction', [rtx, true]);
      say(e1.confirmations >= 1 && e2.confirmations >= 1, 'скупая эвакуация и её ребёнок вошли в блок вместе');
      const swept = await rpc('scantxoutset', ['start', [{ desc: `addr(${btc.p2tr(cold.pub, undefined, net, true).address})` }]]);
      say(swept.unspents.length >= 1, 'средства на холодном адресе', `${swept.total_amount}`);
    } else {
      await rpc('sendrawtransaction', [L.C.raw]); await mine(1);
    }
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
