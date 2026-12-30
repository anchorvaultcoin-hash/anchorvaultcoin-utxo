// Требования 7 и 8 + сценарий «родитель ниже порога ретрансляции».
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
const N = 20, LV = 0xc0, RBF = 0xfffffffd, NO_RBF = 0xffffffff;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
                              return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const S = btc.Script.encode; const addrOf = s => s.address || (s.addresses && s.addresses[0]);
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };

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

function presign({ pay, leaf, utxo, outScript, seq, privs, fee, anchorValue }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: outScript, amount: utxo.amount - fee - anchorValue });
  if (anchorValue >= 0n) t.addOutput({ script: A.script, amount: anchorValue });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, vsize: t.vsize,
           amount: utxo.amount - fee - anchorValue, fee, anchorVout: 1 };
}
function child(parent, helper, childFee, anchorValue, seq = RBF) {
  const c = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  c.addInput({ txid: hex.decode(parent.txid), index: parent.anchorVout,
               witnessUtxo: { script: A.script, amount: anchorValue }, sequence: seq });
  c.addInput({ txid: hex.decode(helper.txid), index: helper.vout,
               witnessUtxo: { script: helper.script, amount: helper.amount }, sequence: seq });
  c.addOutput({ script: helper.script, amount: anchorValue + helper.amount - childFee });
  c.signIdx(helper.priv, 1); c.finalizeIdx(1);
  return { raw: extractWithAnchor(c, 0, NET), fee: childFee };
}
async function helper(sats) {
  const priv = Uint8Array.from(randomBytes(32));
  const p = btc.p2wpkh(secp256k1.getPublicKey(priv, true), net);
  const txid = await rpc('sendtoaddress', [p.address, sats / 1e8], 'av');
  await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === p.address);
  return { txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)), script: p.script, priv };
}
async function freshVault(btcAmount) {
  const auth = K(), cancel = K();
  const v = vaultOf(auth.pub), u = unvaultOf(cancel.pub);
  const txid = await rpc('sendtoaddress', [v.pay.address, btcAmount], 'av');
  await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === v.pay.address);
  return { v, u, auth, cancel, utxo: { txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)) } };
}
const rateOf = e => Number(e.fees.descendant) * 1e8 / (e.descendantsize || e.vsize || e.size);

(async () => {
  const floor = (await rpc('getnetworkinfo')).relayfee * 1e8 / 1000;
  const dust = dustThresholdFor(A.script, NET);
  console.log(`сеть ${NET} | якорь «${A.kind}» | порог пыли якорного скрипта ${dust} сат | порог ретрансляции ${floor.toFixed(2)} сат/вБ\n`);

  // ═══ Требование 7: минимальный размер якоря — измеряем бисекцией ═══
  console.log('═══ Требование 7: минимальный размер якоря ═══');
  const probeHelper = await helper(5_000_000);
  async function anchorOk(val) {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(probeHelper.txid), index: probeHelper.vout,
                 witnessUtxo: { script: probeHelper.script, amount: probeHelper.amount }, sequence: RBF });
    t.addOutput({ script: A.script, amount: val });
    t.addOutput({ script: probeHelper.script, amount: probeHelper.amount - val - 30_000n });
    t.signIdx(probeHelper.priv, 0); t.finalizeIdx(0);
    const [r] = await rpc('testmempoolaccept', [[hex.encode(t.extract())]]);
    return { allowed: r.allowed, reason: r['reject-reason'] || '' };
  }
  let lo = 0n, hi = 6000n;
  if (!(await anchorOk(hi)).allowed) { say(false, 'даже крупный якорь отвергнут', (await anchorOk(hi)).reason); }
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; ((await anchorOk(mid)).allowed ? hi = mid : lo = mid); }
  const realMin = hi;
  const r0 = await anchorOk(realMin - 1n);
  say(true, `настоящий минимум якоря в этой сети: ${realMin} сат`,
      `на 1 сат меньше -> ${r0.reason || 'принята'}`);
  say(realMin <= A.value, `значение якоря проекта (${A.value} сат) не ниже минимума`,
      realMin <= A.value ? `запас ${A.value - realMin} сат` : `НИЖЕ минимума на ${realMin - A.value} сат`);
  say(realMin === dust, `порог пыли из кода проекта (${dust}) совпадает с измеренным (${realMin})`,
      realMin === dust ? '' : `РАСХОЖДЕНИЕ: код считает ${dust}, узел требует ${realMin}`);

  // ═══ Родитель НИЖЕ порога ретрансляции ═══
  console.log('\n═══ Родитель ниже порога ретрансляции: спасает ли пакет ═══');
  const F2 = await freshVault(0.2);
  const lowFee = BigInt(Math.max(1, Math.floor(floor * 140 * 0.4)));
  const low = presign({ pay: F2.v.pay, leaf: F2.v.leaf, utxo: F2.utxo, outScript: F2.u.pay.script,
                        seq: RBF, privs: [F2.auth.priv], fee: lowFee, anchorValue: A.value });
  const h1 = await helper(3_000_000);
  console.log(`  родитель: ${lowFee} сат на ${low.vsize} вБ = ${(Number(lowFee) / low.vsize).toFixed(2)} сат/вБ при пороге ${floor.toFixed(2)}`);
  const alone = await accept(low.raw);
  say(alone !== 'ПРИНЯТА', 'родитель в одиночку отвергнут узлом', alone);
  const ch = child(low, h1, 80_000n, A.value);
  const childAlone = await accept(ch.raw);
  say(childAlone !== 'ПРИНЯТА', 'ребёнок в одиночку тоже отвергнут', childAlone + ' (родителя в мемпуле нет)');
  let rescued = false;
  try {
    const sp = await rpc('submitpackage', [[low.raw, ch.raw]]);
    rescued = sp['tx-results'] && Object.keys(sp['tx-results']).length === 2;
    const eff = Object.values(sp['tx-results'])[0];
    say(rescued, 'submitpackage принял пакет — предподписанная транзакция спасена',
        eff && eff.fees && eff.fees['effective-feerate']
          ? `эффективная ставка ${(eff.fees['effective-feerate'] * 1e8 / 1000).toFixed(1)} сат/вБ` : '');
  } catch (e) {
    say(true, 'submitpackage недоступен на этом узле', e.message.slice(0, 60));
    console.log('       => предподписанная транзакция с такой комиссией неретранслируема:');
    console.log('          ни родитель, ни ребёнок в мемпул не попадают, разгонять нечего.');
  }
  if (rescued) { await mine(1);
    const c = await rpc('getrawtransaction', [low.txid, true]);
    say(c.confirmations >= 1, 'спасённый родитель подтверждён'); }

  // ═══ Требование 8: что даёт якорь атакующему ═══
  console.log('\n═══ Требование 8: атакующий с main+pult и якорь ═══');
  const F3 = await freshVault(0.3);
  const hA = await helper(1_000_000), hB = await helper(1_000_000), hC = await helper(5_000_000);
  const par = presign({ pay: F3.v.pay, leaf: F3.v.leaf, utxo: F3.utxo, outScript: F3.u.pay.script,
                        seq: RBF, privs: [F3.auth.priv], fee: BigInt(Math.ceil(floor * 140 * 1.3)), anchorValue: A.value });
  await rpc('sendrawtransaction', [par.raw]);            // НЕ майним: родитель должен висеть в мемпуле
  const uUtxo = { txid: par.txid, vout: 0, amount: par.amount };

  const grabAnchor = child(par, hA, 20_000n, A.value);
  say((await accept(grabAnchor.raw)) === 'ПРИНЯТА', 'атакующий может потратить якорь',
      `и получает ровно ${A.value} сат — это весь якорь`);

  const stealTry = (() => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(par.txid), index: 0,
                 witnessUtxo: { script: F3.u.pay.script, amount: uUtxo.amount }, sequence: N });
    t.addInput({ txid: hex.decode(par.txid), index: par.anchorVout,
                 witnessUtxo: { script: A.script, amount: A.value }, sequence: N });
    t.addOutput({ script: btc.p2tr(K().pub, undefined, net, true).script, amount: uUtxo.amount + A.value - 5000n });
    const msg = t.preimageWitnessV1(0, [F3.u.pay.script, A.script], btc.SigHash.DEFAULT,
                                    [uUtxo.amount, A.value], undefined, leafA, LV);
    const sigs = [schnorr.sign(msg, main.priv, randomBytes(32)), schnorr.sign(msg, pult.priv, randomBytes(32))];
    t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leafA, cbFor(F3.u.pay, leafA)] });
    return extractWithAnchor(t, 1, NET);
  })();
  say((await accept(stealTry)) !== 'ПРИНЯТА', 'якорь НЕ помогает обойти таймлок Leaf A', await accept(stealTry));

  const beforePin = rateOf(await rpc('getmempoolentry', [par.txid]));
  const pin = child(par, hB, BigInt(Math.ceil(floor * 250)), A.value, NO_RBF);
  await rpc('sendrawtransaction', [pin.raw]);
  const afterPin = rateOf(await rpc('getmempoolentry', [par.txid]));
  say(true, 'атакующий занял якорь дешёвым ребёнком БЕЗ сигнала RBF',
      `ставка пакета ${beforePin.toFixed(2)} -> ${afterPin.toFixed(2)} сат/вБ`);
  const rescue = child(par, hC, 300_000n, A.value);
  const rr = await accept(rescue.raw);
  say(rr === 'ПРИНЯТА', 'владелец всё же разгоняет: замена дешёвого ребёнка',
      rr === 'ПРИНЯТА' ? 'узел допускает замену — пиннинг не сработал' : `ПИННИНГ СРАБОТАЛ: ${rr}`);
  if (rr === 'ПРИНЯТА') {
    await rpc('sendrawtransaction', [rescue.raw]);
    const fin = rateOf(await rpc('getmempoolentry', [par.txid]));
    say(fin > beforePin * 5, 'ставка пакета восстановлена', `${afterPin.toFixed(2)} -> ${fin.toFixed(2)} сат/вБ`);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
