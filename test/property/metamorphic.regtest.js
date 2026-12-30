// МЕТАМОРФНЫЕ СВОЙСТВА.
//
// Здесь не проверяется, что функция вернула ожидаемое значение. Проверяется
// пара «что обязано измениться / что обязано остаться» при известном изменении
// входа. Такой тест нельзя пройти, повторив в оракуле ту же ошибку, что в коде:
// оракулом выступает УЗЕЛ, а ожидания сформулированы из правил Bitcoin, а не из
// нашей реализации.
//
// Несущая пара для всей предподписанной архитектуры:
//   свидетель изменён -> txid ТОТ ЖЕ, wtxid другой, транзакция всё ещё валидна;
//   любое зафиксированное подписью поле изменено -> узел отвергает.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { buildVaultState, buildUnvaultState, controlBlockFor } = require('../../src/vault/covenant/covenant.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
const LV = 0xc0, RBF = 0xfffffffd;
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const verdict = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
  return r.allowed ? 'ПРИНЯТА' : (r['reject-reason'] || 'отвергнута'); };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)], true);
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

// txid не включает свидетель, wtxid включает.
const dsha = b => sha256(sha256(b));
const rev = b => hex.encode(Uint8Array.from(b).reverse());
const txidOf = raw => { const t = btc.RawTx.decode(hex.decode(raw)); const nw = { ...t, segwitFlag: false, witnesses: undefined };
                        return rev(dsha(btc.RawTx.encode(nw))); };
const wtxidOf = raw => rev(dsha(hex.decode(raw)));
const mutate = (raw, fn) => { const t = btc.RawTx.decode(hex.decode(raw)); fn(t); return hex.encode(btc.RawTx.encode(t)); };

// Одна метаморфная проверка: изменение -> ожидание по txid/wtxid -> вердикт узла.
async function meta(subject, label, fn, { txid, wtxid, expect }) {
  let m;
  try { m = mutate(subject.raw, fn); }
  catch (e) { say(false, label, `мутация не собралась: ${e.message}`); return; }
  const sameTxid = txidOf(m) === subject.txid;
  const sameWtxid = wtxidOf(m) === subject.wtxid;
  const v = await verdict(m);
  const okTxid  = txid  === undefined || sameTxid  === (txid  === 'same');
  const okWtxid = wtxid === undefined || sameWtxid === (wtxid === 'same');
  const okNode  = expect === 'accept' ? v === 'ПРИНЯТА' : v !== 'ПРИНЯТА';
  say(okTxid && okWtxid && okNode, label,
      `txid ${sameTxid ? 'тот же' : 'другой'}, wtxid ${sameWtxid ? 'тот же' : 'другой'}, узел: ${v}`);
}

(async () => {
  console.log(`сеть ${net.name}: метаморфные свойства транзакций\n`);
  const userAddr = await rpc('getnewaddress', [], true);
  const main = mk(), pult = mk(), revault = mk(), eph = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });
  const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });

  const ftx = await rpc('sendtoaddress', [V.p.address, 0.5], true); await mine(1);
  const fd = await rpc('getrawtransaction', [ftx, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
  const fAmount = BigInt(Math.round(fd.vout[fv].value * 1e8));

  // Собирает трату листа и возвращает subject + функцию переподписи.
  function build({ pay, leaf, utxo, outs, seq, privs }) {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
                 witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
    for (const o of outs) t.addOutput(o);
    const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
    const cb = controlBlockFor(pay === V.p ? V : U, pay === V.p ? 'leafU' : (leaf === U.scripts.leafA ? 'leafA' : 'leafB'));
    const sign = () => privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
    t.updateInput(0, { finalScriptWitness: [...sign().reverse(), leaf, cb] });
    const raw = hex.encode(t.extract());
    return { raw, txid: txidOf(raw), wtxid: wtxidOf(raw), sign, leaf, cb, tx: t, msg };
  }

  // ─── Субъект 1: предподписанный переход (один свидетель-подпись) ───
  const S1 = build({ pay: V.p, leaf: V.scripts.leafU, utxo: { txid: ftx, vout: fv, amount: fAmount },
                     outs: [{ script: U.p.script, amount: fAmount - 5000n }], seq: RBF, privs: [eph.priv] });
  say(await verdict(S1.raw) === 'ПРИНЯТА', 'субъект 1 (переход) валиден до мутаций', S1.txid.slice(0, 20) + '…');

  console.log('\n── несущая пара: свидетель против зафиксированных полей ──');
  await meta(S1, 'переподписан другим nonce: txid тот же, wtxid другой, всё ещё валидна',
    t => { t.witnesses[0] = [S1.sign()[0], S1.leaf, S1.cb]; }, { txid: 'same', wtxid: 'diff', expect: 'accept' });
  await meta(S1, 'бит подписи перевёрнут: txid тот же, но узел отвергает',
    t => { t.witnesses[0][0][10] ^= 0xff; }, { txid: 'same', wtxid: 'diff', expect: 'reject' });

  console.log('\n── любое поле, зафиксированное подписью ──');
  await meta(S1, 'сумма выхода +1 сат', t => { t.outputs[0].amount += 1n; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'сумма выхода −1 сат', t => { t.outputs[0].amount -= 1n; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'подменён получатель',
    t => { t.outputs[0].script = btc.p2tr(mk().pub, undefined, net, true).script; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'изменён nSequence', t => { t.inputs[0].sequence = 0xfffffffe; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'изменён nLockTime', t => { t.lockTime = 500000; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'версия 2 -> 1', t => { t.version = 1; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'подменён txid входа', t => { t.inputs[0].txid = Uint8Array.from(randomBytes(32)); }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'подменён номер выхода входа', t => { t.inputs[0].index = t.inputs[0].index + 1; }, { txid: 'diff', expect: 'reject' });
  await meta(S1, 'дописан лишний выход',
    t => { t.outputs.push({ script: btc.p2tr(mk().pub, undefined, net, true).script, amount: 1000n }); },
    { txid: 'diff', expect: 'reject' });
  await meta(S1, 'подменён тапскрипт в свидетеле',
    t => { t.witnesses[0][1] = U.scripts.leafB; }, { txid: 'same', expect: 'reject' });
  await meta(S1, 'испорчен control block',
    t => { t.witnesses[0][2][5] ^= 0xff; }, { txid: 'same', expect: 'reject' });

  await rpc('sendrawtransaction', [S1.raw]); await mine(Number(U.N));

  // ─── Субъект 2: обычный вывод, две подписи, два выхода (есть сдача) ───
  const uUtxo = { txid: S1.txid, vout: 0, amount: fAmount - 5000n };
  const dest = btc.p2tr(mk().pub, undefined, net, true);
  const send = 10_000_000n, fee = 5000n;
  const S2 = build({ pay: U.p, leaf: U.scripts.leafA, utxo: uUtxo, seq: Number(U.N), privs: [main.priv, pult.priv],
                     outs: [{ script: dest.script, amount: send },
                            { script: U.p.script, amount: uUtxo.amount - send - fee }] });
  console.log('\n── субъект 2: обычный вывод, две подписи, два выхода ──');
  say(await verdict(S2.raw) === 'ПРИНЯТА', 'субъект 2 валиден до мутаций', S2.txid.slice(0, 20) + '…');
  await meta(S2, 'переподписан другими nonce: txid тот же, валидна',
    t => { const s = S2.sign(); t.witnesses[0] = [...s.reverse(), S2.leaf, S2.cb]; },
    { txid: 'same', wtxid: 'diff', expect: 'accept' });
  await meta(S2, 'порядок выходов переставлен',
    t => { t.outputs.reverse(); }, { txid: 'diff', expect: 'reject' });
  await meta(S2, 'выход удалён', t => { t.outputs.pop(); }, { txid: 'diff', expect: 'reject' });
  await meta(S2, 'порядок подписей в свидетеле переставлен',
    t => { const w = t.witnesses[0]; [w[0], w[1]] = [w[1], w[0]]; }, { txid: 'same', expect: 'reject' });
  await meta(S2, 'одна из двух подписей испорчена',
    t => { t.witnesses[0][1][7] ^= 0xff; }, { txid: 'same', expect: 'reject' });
  await meta(S2, 'сдача перенаправлена на чужой адрес',
    t => { t.outputs[1].script = btc.p2tr(mk().pub, undefined, net, true).script; }, { txid: 'diff', expect: 'reject' });
  await meta(S2, 'nSequence занижен ниже CSV',
    t => { t.inputs[0].sequence = Number(U.N) - 1; }, { txid: 'diff', expect: 'reject' });

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
