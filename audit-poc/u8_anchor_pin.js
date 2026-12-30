// U-8 (REPORT_23, неформальный заход). Может ли держатель bundle запиннить
// ОТМЕНУ через якорь ПЕРЕХОДА на Bitcoin?
//
// Якорь P2A — «кто угодно может потратить». Атакующий публикует переход и тут
// же вешает на его якорь цепочку из 24 мусорных детей. У перехода теперь 24
// потомка; отмена сторожа — 25-й, а лимит мемпула — 25 включая родителя.
// Отмена отвергается: «too-long-mempool-chain». Окно N идёт.
//
// Запуск: AV_ROOT=$PWD ./scripts/with_regtest.sh audit-poc/u8_anchor_pin.js
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr, secp256k1 } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'), os = require('os'), path = require('path');
const { withSetupSigners } = require(R + '/src/vault/signer/setup_signer.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { anchorFor, extractWithAnchor } = require(R + '/src/vault/covenant/transitions.js');
const AK = (() => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: secp256k1.getPublicKey(p, true) }; })();
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = false) {
  const r = await fetch('http://127.0.0.1:18443/' + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)]);
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]); return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

(async () => {
  const main = K(), pult = K(), revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const fund = async (address) => {
    const raw = await rpc('createrawtransaction', [[], [{ [address]: 0.5 }]]);
    const fr = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], true);
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const v = d.vout.findIndex(o => o.scriptPubKey.address === address);
    return { txid: d.txid, vout: v, amount: BigInt(Math.round(d.vout[v].value * 1e8)), raw: sr.hex };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-u8-'));
  const V = await withSetupSigners(2, ss => createVault({ dir, netKey: NET, level: 'TEST_FAST',
    mainPub: main.pub, pultPub: pult.pub, revault, signers: ss, fund, feeSats: 3000n, cancelFee: 3000n, chainDepth: 1, anchorPub: AK.pub }));
  await rpc('sendrawtransaction', [V.funding.raw]); await mine(1);
  const L0 = V.bundle.presigned.chain.levels[0];
  const spec = anchorFor(NET, AK.pub);
  console.log(`якорь перехода: ${spec.kind} ${spec.value} сат\n`);

  // Помощник для комиссий мусорных детей — заранее, чтобы не майнить после перехода.
  const aPriv = Uint8Array.from(randomBytes(32)), aPub = secp256k1.getPublicKey(aPriv, true);
  const aPay = btc.p2wpkh(aPub, net);
  const htx = await rpc('sendtoaddress', [aPay.address, 0.05], true); await mine(1);

  // Атакующий: только bundle. Публикует переход.
  await rpc('sendrawtransaction', [L0.transition.raw]);
  say(true, 'атакующий опубликовал переход (нужен только bundle)');

  const hd = await rpc('getrawtransaction', [htx, true]);
  const hv = hd.vout.findIndex(o => o.scriptPubKey.address === aPay.address);
  let feeIn = { txid: htx, vout: hv, amount: BigInt(Math.round(hd.vout[hv].value * 1e8)) };

  // Вариант А (Core ≤ 30): 24 потомка → лимит descendantcount.
  // Вариант Б (Core 31, кластерный мемпул): ОДИН ребёнок почти в 100 кВБ →
  // кластер перехода упирается в limitclustersize, и отмене места нет.
  const info = await rpc('getmempoolinfo');
  console.log(`мемпул: limitclustersize=${info.limitclustersize || '—'}, кластерный=${'limitclustersize' in info}`);
  const BIG = 'limitclustersize' in info;
  let prev = null, count = 0;
  for (let i = 0; i < (BIG ? 1 : 24); i++) {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    if (i === 0) {
      t.addInput({ txid: hex.decode(L0.transition.txid), index: L0.transition.anchorVout,
                   witnessUtxo: { script: spec.script, amount: spec.value }, sequence: 0xfffffffd });
      t.addInput({ txid: hex.decode(feeIn.txid), index: feeIn.vout, witnessUtxo: { script: aPay.script, amount: feeIn.amount }, sequence: 0xfffffffd });
      let out = spec.value + feeIn.amount - 500n;
      if (BIG) {
        // ~3100 выходов по 31 байту ≈ 96 кВБ; комиссия 1 сат/вБ — ниже уже не ретранслируется.
        const N = 3100, fee = 100_000n, each = 330n;
        out = spec.value + feeIn.amount - fee - each * BigInt(N);
        for (let k = 0; k < N; k++) t.addOutput({ script: aPay.script, amount: each });
      }
      t.addOutput({ script: aPay.script, amount: out });
      t.signIdx(aPriv, 1); t.finalizeIdx(1);
      const raw = extractWithAnchor(t, 0, NET, { anchorPub: AK.pub });   // путь «кто угодно» — без ключа
      try { const txid = await rpc('sendrawtransaction', [raw]); prev = { txid, amount: out }; count++; }
      catch (e) { console.log(`   ребёнок 1 отвергнут: ${e.message}`); break; }
    } else {
      t.addInput({ txid: hex.decode(prev.txid), index: BIG ? 3100 : 0, witnessUtxo: { script: aPay.script, amount: prev.amount }, sequence: 0xfffffffd });
      const out = prev.amount - 300n;
      t.addOutput({ script: aPay.script, amount: out });
      t.signIdx(aPriv, 0); t.finalizeIdx(0);
      const raw = hex.encode(t.extract());
      try { const txid = await rpc('sendrawtransaction', [raw]); prev = { txid, amount: out }; count++; }
      catch (e) { console.log(`   ребёнок ${i + 1} отвергнут: ${e.message}`); break; }
    }
  }
  const me = await rpc('getmempoolentry', [L0.transition.txid]);
  say(count === 0, `атакующий не смог навесить на якорь ни одного ребёнка (навесил ${count})`, `descendantcount=${me.descendantcount}`);

  const r = await accept(L0.cancel.raw);
  say(r === 'ПРИНЯТА', 'U-8 закрыт: отмена входит в мемпул — якорь ключевой, пиннить нечем', r);

  // Что видит сторож: разгон отмены не поможет — сама отмена не входит.
  console.log('\nвывод: с P2A держатель bundle пиннил отмену на узлах с лимитом потомков (Core < 30);\nс ключевым якорём поверхности нет ни на одной версии узла.');
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
