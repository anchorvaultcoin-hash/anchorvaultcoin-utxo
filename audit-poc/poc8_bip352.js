// PoC 8. Утверждение 12: соответствие BIP-352. Независимый прогон по ОФИЦИАЛЬНЫМ векторам
// (файл сверен по sha256 с bitcoin/bips). Проверяются и промежуточные величины, и подпись.
const R = process.env.AV_ROOT;
const sp = require(R + '/src/bip352/silent_payments.js');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { sha256 } = require(R + '/node_modules/@noble/hashes/sha2.js');
const { hex } = require(R + '/node_modules/@scure/base');
const vectors = require('/tmp/av/official_vectors.json');

const msg = sha256(new TextEncoder().encode('message'));
const aux = sha256(new TextEncoder().encode('random auxiliary data'));
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
let sendOk = 0, sendBad = [], recvOk = 0, recvBad = [], sigOk = 0, sigBad = [];

for (const v of vectors) {
  for (const [i, t] of v.sending.entries()) {
    let got;
    try { got = sp.createOutputs({ vin: t.given.vin, recipients: t.given.recipients.flatMap(r => Array(r.count || 1).fill(r.address)) }).outputs; }
    catch (e) { sendBad.push(`${v.comment} #${i}: исключение ${e.message}`); continue; }
    const variants = t.expected.outputs;
    const ok = variants.some(exp => same(exp, got));
    ok ? sendOk++ : sendBad.push(`${v.comment} #${i}: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(variants)}`);
  }
  for (const [i, t] of v.receiving.entries()) {
    const km = t.given.key_material;
    const bSpend = sp.modN(sp.toInt(hex.decode(km.spend_priv_key)));
    const spendPub = hex.encode(sp.P.BASE.multiply(bSpend).toBytes(true));
    let res;
    try { res = sp.scanOutputs({ vin: t.given.vin, outputs: t.given.outputs,
            scanPriv: km.scan_priv_key, spendPub, labels: t.given.labels || [] }); }
    catch (e) { recvBad.push(`${v.comment} #${i}: исключение ${e.message}`); continue; }
    const expList = t.expected.outputs || [];
    const expN = t.expected.n_outputs;
    const expPub = expList.map(o => o.pub_key);
    const expTw  = expList.map(o => o.priv_key_tweak);
    const gotPub = res.found.map(f => f.output), gotTw = res.found.map(f => f.tweak);
    if (expN !== undefined) {
      if (res.found.length === expN) recvOk++;
      else recvBad.push(`${v.comment} #${i}: найдено ${res.found.length}, ожидалось n_outputs=${expN}`);
    } else if (same(expPub, gotPub) && same(expTw, gotTw)) recvOk++;
    else recvBad.push(`${v.comment} #${i}: ключи ${JSON.stringify(gotPub).slice(0,60)} vs ${JSON.stringify(expPub).slice(0,60)}`);

    // Ключ действительно управляет выходом: подпись должна совпасть с эталонной.
    for (const o of expList) {
      const f = res.found.find(x => x.output === o.pub_key);
      if (!f) { sigBad.push(`${v.comment} #${i}: выход ${o.pub_key.slice(0,12)} не найден`); continue; }
      const d = sp.be256(sp.modN(bSpend + sp.modN(sp.toInt(hex.decode(f.tweak)))));
      const sig = hex.encode(schnorr.sign(msg, d, aux));
      sig === o.signature ? sigOk++ : sigBad.push(`${v.comment} #${i}: подпись ${sig.slice(0,16)} != ${o.signature.slice(0,16)}`);
    }
  }
}
console.log('векторов в наборе:', vectors.length);
console.log('сторона отправителя: совпало', sendOk, ', расхождений', sendBad.length);
console.log('сторона получателя:  совпало', recvOk, ', расхождений', recvBad.length);
console.log('подписи найденными ключами: совпало', sigOk, ', расхождений', sigBad.length);
for (const b of [...sendBad, ...recvBad, ...sigBad].slice(0, 12)) console.log("  РАСХОЖДЕНИЕ:", String(b).slice(0, 180));
