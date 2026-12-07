// ЗАПАС У ЯКОРЯ CPFP. Измерение, а не рассуждение.
//
// Якорь — выход, который может потратить кто угодно; через него разгоняется
// комиссия предподписанной транзакции. Сейчас его номинал равен порогу пыли
// РОВНО: 240 сат в BTC. Запас нулевой. Транзакции подписываются на годы вперёд,
// и если сеть однажды поднимет dustRelayFee, вся предподписанная цепочка станет
// нерелеевой — а переподписать её нечем, ключ уничтожен.
//
// Здесь измеряется: где настоящий порог, сколько стоит запас и не ломает ли он
// сам CPFP.  Запуск: ./scripts/with_regtest.sh audit-poc/e1_anchor_margin.js

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');
const { buildVaultState, buildUnvaultState, controlBlockFor } = require('../src/vault/covenant/covenant.js');
const { anchorFor, finalizeAnchorInput, extractWithAnchor } = require('../src/vault/covenant/transitions.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
const PORT = NETKEY.startsWith('ltc') ? 19443 : 18443;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
const LV = 0xc0, RBF = 0xfffffffd;
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const accepted = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]); return r.allowed; };
const reason = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]); return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)], true);
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

// BIP-86: выход p2tr(pub) держит ТВИКНУТЫЙ ключ. Подписывать нетвикнутым —
// ровно находка B-1. Здесь тот же расчёт, написанный отдельно от src.
const N_ORDER = secp256k1.Point.Fn.ORDER;
const tagged = (tag, msg) => { const t = sha256(new TextEncoder().encode(tag));
  return sha256(Uint8Array.from([...t, ...t, ...msg])); };
const be32 = v => { const o = new Uint8Array(32); let x = v;
  for (let i = 31; i >= 0; i--) { o[i] = Number(x & 0xffn); x >>= 8n; } return o; };
function tweakPriv(priv) {
  let d = BigInt('0x' + hex.encode(priv)) % N_ORDER;
  const pt = secp256k1.Point.BASE.multiply(d);
  if (!pt.hasEvenY()) d = N_ORDER - d;
  const t = BigInt('0x' + hex.encode(tagged('TapTweak', schnorr.getPublicKey(priv)))) % N_ORDER;
  return be32((d + t) % N_ORDER);
}

(async () => {
  const spec = anchorFor(NETKEY);
  console.log(`сеть ${net.name}: запас у якоря «${spec.kind}», текущий номинал ${spec.value} сат\n`);

  const eph = mk(), main = mk(), pult = mk(), revault = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST' });
  const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });

  // Переход с якорем заданного номинала.
  async function transitionWith(anchorValue) {
    const ftx = await rpc('sendtoaddress', [V.p.address, 0.2], true); await mine(1);
    const fd = await rpc('getrawtransaction', [ftx, true]);
    const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
    const total = BigInt(Math.round(fd.vout[fv].value * 1e8));
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(ftx), index: fv, witnessUtxo: { script: V.p.script, amount: total }, sequence: RBF });
    t.addOutput({ script: U.p.script, amount: total - 3000n - anchorValue });
    t.addOutput({ script: spec.script, amount: anchorValue });
    const msg = t.preimageWitnessV1(0, [V.p.script], btc.SigHash.DEFAULT, [total], undefined, V.scripts.leafU, LV);
    t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, eph.priv, randomBytes(32)),
                                            V.scripts.leafU, controlBlockFor(V, 'leafU')] });
    return { raw: hex.encode(t.extract()), txid: t.id, anchorVout: 1, anchorValue };
  }

  // ── 1. Где настоящий порог: бисекция на живом узле ──
  console.log('── 1. настоящий порог принятия якоря ──');
  let lo = 1n, hi = spec.value * 4n, floor = null;
  const cache = new Map();
  const okAt = async v => { if (!cache.has(v)) cache.set(v, await accepted((await transitionWith(v)).raw)); return cache.get(v); };
  if (!(await okAt(hi))) { console.log(`   даже ${hi} сат не проходит — измерение бессмысленно`); process.exit(2); }
  while (lo < hi) { const mid = (lo + hi) / 2n; if (await okAt(mid)) hi = mid; else lo = mid + 1n; }
  floor = lo;
  console.log(`   узел принимает якорь начиная с ${floor} сат`);
  console.log(`   в коде стоит ${spec.value} сат → запас ${spec.value - floor} сат` +
              (spec.value === floor ? '  ← НУЛЕВОЙ' : ''));
  console.log(`   отказ на ${floor - 1n} сат: ${await reason((await transitionWith(floor - 1n)).raw)}`);

  // ── 2. Сколько стоит запас и не ломает ли он CPFP ──
  // У P2A свидетель пустой, поэтому у разгоняющей транзакции обязан быть ещё
  // один вход со свидетелем — он же и платит комиссию. Заводим свой P2TR.
  console.log('\n── 2. запас: цена и работоспособность разгона ──');
  async function helper(btcAmount = 0.01) {
    const k = mk();
    const pay = btc.p2tr(k.pub, undefined, net, true);
    const txid = await rpc('sendtoaddress', [pay.address, btcAmount], true);
    await mine(1);
    const d = await rpc('getrawtransaction', [txid, true]);
    const vout = d.vout.findIndex(o => addrOf(o.scriptPubKey) === pay.address);
    return { k, pay, txid, vout, amount: BigInt(Math.round(d.vout[vout].value * 1e8)) };
  }

  for (const val of [floor, (floor * 11n) / 10n, (floor * 14n) / 10n, floor * 2n]) {
    const tr = await transitionWith(val);
    if (!(await accepted(tr.raw))) { console.log(`   якорь ${String(val).padStart(4)} сат: переход НЕ принят`); continue; }
    await rpc('sendrawtransaction', [tr.raw]);

    const h = await helper();
    const child = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    child.addInput({ txid: hex.decode(tr.txid), index: tr.anchorVout,
                     witnessUtxo: { script: spec.script, amount: val }, sequence: RBF });
    child.addInput({ txid: hex.decode(h.txid), index: h.vout,
                     witnessUtxo: { script: h.pay.script, amount: h.amount }, sequence: RBF });
    // Комиссия ребёнка высокая — он платит и за родителя.
    const childFee = 50_000n;
    child.addOutput({ script: btc.p2tr(mk().pub, undefined, net, true).script,
                      amount: val + h.amount - childFee });
    const hMsg = child.preimageWitnessV1(1, [spec.script, h.pay.script], btc.SigHash.DEFAULT,
                                         [val, h.amount]);
    child.updateInput(1, { finalScriptWitness: [schnorr.sign(hMsg, tweakPriv(h.k.priv), randomBytes(32))] });
    finalizeAnchorInput(child, 0, NETKEY);
    const raw = extractWithAnchor(child, 0, NETKEY);
    const v = await reason(raw);
    const pct = ((Number(val) / Number(floor) - 1) * 100).toFixed(0);
    console.log(`   якорь ${String(val).padStart(4)} сат: переход принят, разгон ${v === 'ПРИНЯТА' ? 'работает' : 'НЕ работает: ' + v}` +
                `; запас ${String(val - floor).padStart(4)} сат (${pct} %)`);
    if (v === 'ПРИНЯТА') await rpc('sendrawtransaction', [raw]);
    await mine(1);
  }

  const rec = (floor * 14n) / 10n;
  console.log('\n── вывод ──');
  console.log(`   Порог сети: ${floor} сат. В коде: ${spec.value} сат. Запас: ${spec.value - floor} сат.`);
  console.log('   Номинал якоря НЕ сгорает: при разгоне ребёнок забирает его обратно как вход.');
  console.log('   Это заблокированные сатоши, а не расход, — значит запас почти бесплатен.');
  console.log(`   Рекомендация: ${rec} сат (+40 %). Цена ${rec - spec.value} сат на сейф.`);
  console.log('   Зачем: транзакции подписываются на годы вперёд, переподписать их нечем');
  console.log('   (ключ уничтожен). Если сеть поднимет dustRelayFee хотя бы на процент,');
  console.log('   вся предподписанная цепочка перестанет ретранслироваться.');
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
