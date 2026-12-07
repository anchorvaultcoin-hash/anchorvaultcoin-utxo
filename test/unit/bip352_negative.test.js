// Замечание 7: явные ОТРИЦАТЕЛЬНЫЕ проверки сканирования.
//
// «Совпало с эталоном» — не то же самое, что «чужое не находится»: обе
// реализации могли бы ошибаться одинаково. Здесь проверяется прямо: выходы
// обманки и выходы чужого получателя не попадают в кошелёк, а посторонний
// получатель не находит ничего вообще.

const { hex } = require('@scure/base');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { ripemd160 } = require('@noble/hashes/legacy.js');
const { randomBytes } = require('crypto');
const sp = require('../../src/bip352/silent_payments.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const P = sp.P;
const hash160 = b => ripemd160(sha256(b));
const key32 = () => Uint8Array.from(randomBytes(32));

function receiver(tag) {
  const bScan = key32(), bSpend = key32();
  const Bscan = P.BASE.multiply(sp.modN(sp.toInt(bScan)));
  const Bspend = P.BASE.multiply(sp.modN(sp.toInt(bSpend)));
  return { tag, bScan: hex.encode(bScan), bSpend,
           spendPub: hex.encode(Bspend.toBytes(true)),
           address: sp.encodeAddress(Bscan, Bspend, 'tsp') };
}

// Вход P2WPKH: для отправки нужен приватный ключ, для сканирования — свидетель.
function makeInput() {
  const priv = key32();
  const pub = secp256k1.getPublicKey(priv, true);
  const spk = '0014' + hex.encode(hash160(pub));
  const base = { txid: hex.encode(key32()), vout: 0, scriptSig: '',
                 prevout: { scriptPubKey: { hex: spk } } };
  return {
    forSend: { ...base, txinwitness: [], private_key: hex.encode(priv) },
    forScan: { ...base, txinwitness: [hex.encode(new Uint8Array(71)), hex.encode(pub)] },
  };
}

const A = receiver('A'), B = receiver('B'), C = receiver('C');
const inp = makeInput();
const made = sp.createOutputs({ vin: [inp.forSend], recipients: [A.address, B.address] });
const outA = made.outputs[0], outB = made.outputs[1];
const decoys = [hex.encode(schnorr.getPublicKey(key32())), hex.encode(schnorr.getPublicKey(key32()))];
const all = [outA, outB, ...decoys];

const scan = (r, outputs = all) =>
  sp.scanOutputs({ vin: [inp.forScan], outputs, scanPriv: r.bScan, spendPub: r.spendPub });

// ── получатель A ──
{
  const f = scan(A).found.map(x => x.output);
  say(f.length === 1 && f[0] === outA, 'A находит ровно свой выход', `найдено ${f.length}`);
  say(!f.includes(outB), 'A НЕ находит выход получателя B');
  say(!decoys.some(d => f.includes(d)), 'A НЕ находит выходы-обманки');
}

// ── получатель B ──
{
  const f = scan(B).found.map(x => x.output);
  say(f.length === 1 && f[0] === outB, 'B находит ровно свой выход', `найдено ${f.length}`);
  say(!f.includes(outA), 'B НЕ находит выход получателя A');
}

// ── посторонний получатель C ──
say(scan(C).found.length === 0, 'посторонний получатель C не находит ничего');

// ── только обманки ──
say(scan(A, decoys).found.length === 0, 'в транзакции из одних обманок A не находит ничего');

// ── подменённый scan-ключ ──
{
  const wrong = { ...A, bScan: hex.encode(key32()) };
  say(scan(wrong).found.length === 0, 'с чужим scan-ключом не находится ничего');
}

// ── подменённый spend-ключ ──
{
  const wrong = { ...A, spendPub: hex.encode(P.BASE.multiply(sp.modN(sp.toInt(key32()))).toBytes(true)) };
  say(scan(wrong).found.length === 0, 'с чужим spend-ключом не находится ничего');
}

// ── недопустимый вход: общий секрет строить не из чего ──
{
  const bad = { ...inp.forScan, prevout: { scriptPubKey: { hex: 'a914' + '11'.repeat(20) + '87' } } };
  const r = sp.scanOutputs({ vin: [bad], outputs: all, scanPriv: A.bScan, spendPub: A.spendPub });
  say(r.found.length === 0, 'вход недопустимого типа не даёт ни одного совпадения', r.reason || '');
}

// ── другой набор входов = другой outpoint = другой выход ──
{
  const other = makeInput();
  const made2 = sp.createOutputs({ vin: [other.forSend], recipients: [A.address] });
  say(made2.outputs[0] !== outA, 'та же пара отправитель–получатель в ДРУГОЙ транзакции даёт другой выход',
      'иначе платежи связывались бы между собой');
  const cross = sp.scanOutputs({ vin: [inp.forScan], outputs: [made2.outputs[0]],
                                 scanPriv: A.bScan, spendPub: A.spendPub });
  say(cross.found.length === 0, 'выход из другой транзакции не находится при сканировании этой');
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
