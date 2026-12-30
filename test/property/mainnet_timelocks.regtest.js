// БОЕВЫЕ ЗАДЕРЖКИ НА ЖИВОМ УЗЛЕ.
//
// Тест `mainnet_params` проверяет, что числа N и P попадают в границы BIP-68.
// Он ничего не говорит о том, ПРАВИЛЬНО ЛИ ОНИ ЗАПИСАНЫ В СКРИПТ. А риск здесь
// настоящий: числа кодируются минимальным пушем CScriptNum, и у значений со
// старшим битом в младшем байте (432 = B0 01, 1008 = F0 03) добавляется знаковый
// байт. Ошибка в кодировании даёт либо MINIMALDATA, либо ДРУГОЕ ЧИСЛО — то есть
// сейф с задержкой не той, что обещана.
//
// Проверяются ровно те значения, что пойдут в майнет: все шесть пар обеих сетей.
// Оракулов два и оба независимы от нашего кода:
//   * узел разбирает скрипт сам (decodescript) и называет число;
//   * CScriptNum переписан в тесте заново, по описанию, а не скопирован.
// Плюс граница CSV прогоняется вживую на боевом значении BTC VAULT (432 блока).

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { covenantLevels } = require('../../src/vault/covenant/timelocks.js');
const { scriptNum, decodeScriptNum, NUMS, LEAF_VERSION } = require('../../src/vault/covenant/covenant.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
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
const mine = async n => { const a = await rpc('getnewaddress', [], true);
  for (let left = n; left > 0; left -= 500) await rpc('generatetoaddress', [Math.min(500, left), a], true); };
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

// Независимая реализация минимального кодирования CScriptNum.
// Написана по описанию правила, а не подсмотрена в src: совпадение что-то значит.
function cscriptnum(v) {
  if (v === 0) return new Uint8Array(0);
  const neg = v < 0; let n = Math.abs(v); const out = [];
  while (n > 0) { out.push(n & 0xff); n = Math.floor(n / 256); }
  if (out[out.length - 1] & 0x80) out.push(neg ? 0x80 : 0x00);
  else if (neg) out[out.length - 1] |= 0x80;
  return Uint8Array.from(out);
}

(async () => {
  console.log(`сеть ${net.name}: боевые значения таймлоков на узле\n`);

  // ═══ 1. Кодирование чисел: наш кодировщик против независимого ═══
  console.log('── 1. минимальный пуш CScriptNum ──');
  const probes = [1, 2, 16, 17, 126, 127, 128, 129, 255, 256, 257, 32766, 32767, 65535];
  const live = [];
  for (const nk of ['btc-mainnet', 'ltc-mainnet'])
    for (const [lvl, v] of Object.entries(covenantLevels(nk))) live.push([`${nk} ${lvl} N`, v.N], [`${nk} ${lvl} P`, v.P]);
  let mism = [];
  for (const v of probes.concat(live.map(x => x[1])))
    if (hex.encode(scriptNum(v)) !== hex.encode(cscriptnum(v))) mism.push(`${v}: ${hex.encode(scriptNum(v))} против ${hex.encode(cscriptnum(v))}`);
  say(mism.length === 0, `кодировщик совпал с независимым на ${probes.length + live.length} значениях`,
      mism.slice(0, 3).join('; '));
  let rt = [];
  for (const [, v] of live) if (decodeScriptNum(scriptNum(v)) !== v) rt.push(String(v));
  say(rt.length === 0, 'все боевые значения кодируются и читаются обратно без потерь', rt.join(', '));
  for (const [name, v] of live.filter(([n]) => n.includes('FORTRESS') || n.includes('SAFE N')))
    console.log(`       ${name} = ${v} → ${hex.encode(scriptNum(v))}`);

  // ═══ 2. Узел сам называет число в скрипте ═══
  console.log('\n── 2. узел разбирает боевые скрипты и называет число ──');
  const main = mk(), pult = mk();
  let wrong = [];
  for (const [name, v] of live) {
    const leaf = btc.Script.encode([scriptNum(v), 'CHECKSEQUENCEVERIFY', 'VERIFY',
                                    main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
    const d = await rpc('decodescript', [hex.encode(leaf)]);
    const first = String(d.asm).split(' ')[0];
    if (first !== String(v)) wrong.push(`${name}: узел прочитал «${first}» вместо ${v}`);
    if (!String(d.asm).includes('OP_CHECKSEQUENCEVERIFY')) wrong.push(`${name}: нет OP_CHECKSEQUENCEVERIFY`);
  }
  say(wrong.length === 0, `узел прочитал верное число во всех ${live.length} боевых скриптах`,
      wrong.slice(0, 3).join('\n       '));

  // ═══ 3. Граница CSV вживую на боевом значении ═══
  // Берём N = 432 (BTC VAULT, 3 суток). Значение двухбайтовое со знаковым
  // байтом — именно тот случай, где ошибка кодирования была бы вероятна.
  const N = covenantLevels('btc-mainnet').VAULT.N;
  console.log(`\n── 3. граница CSV вживую: N = ${N} (BTC VAULT, 3 суток) ──`);
  const leafA = btc.Script.encode([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY',
                                   main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
  const tree = [{ script: leafA, leafVersion: LEAF_VERSION }];
  const pay = btc.p2tr(NUMS, tree, net, true);
  const cb = btc.TaprootControlBlock.encode(pay.tapLeafScript.find(
    x => hex.encode(x[1].slice(0, -1)) === hex.encode(leafA))[0]);

  const ftx = await rpc('sendtoaddress', [pay.address, 0.2], true);
  await mine(1);
  const fd = await rpc('getrawtransaction', [ftx, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === pay.address);
  const amount = BigInt(Math.round(fd.vout[fv].value * 1e8));
  const dest = btc.p2tr(mk().pub, undefined, net, true);

  const spendAt = (seq) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(ftx), index: fv, witnessUtxo: { script: pay.script, amount }, sequence: seq });
    t.addOutput({ script: dest.script, amount: amount - 5000n });
    const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [amount], undefined, leafA, LEAF_VERSION);
    const s1 = schnorr.sign(msg, main.priv, randomBytes(32));
    const s2 = schnorr.sign(msg, pult.priv, randomBytes(32));
    t.updateInput(0, { finalScriptWitness: [s2, s1, leafA, cb] });
    return hex.encode(t.extract());
  };
  const verdict = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
    return r.allowed ? 'ПРИНЯТА' : (r['reject-reason'] || 'отвергнута'); };

  // Один подтверждающий блок уже есть; докапываем до N-1 подтверждений.
  await mine(N - 2);
  const vBefore = await verdict(spendAt(N));
  say(vBefore !== 'ПРИНЯТА', `при ${N - 1} подтверждениях трата отвергнута`, `узел: ${vBefore}`);
  const vLow = await verdict(spendAt(N - 1));
  say(vLow !== 'ПРИНЯТА', `заниженный nSequence (${N - 1}) отвергнут даже позже`, `узел: ${vLow}`);
  await mine(1);
  const vAt = await verdict(spendAt(N));
  say(vAt === 'ПРИНЯТА', `ровно при ${N} подтверждениях трата принята`, `узел: ${vAt}`);
  const vStillLow = await verdict(spendAt(N - 1));
  say(vStillLow !== 'ПРИНЯТА', `nSequence ниже CSV отвергнут и при достаточном возрасте`, `узел: ${vStillLow}`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
