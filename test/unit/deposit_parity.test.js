// КАНОНИЧЕСКАЯ ФОРМА ПРИВАТНОГО КЛЮЧА СЛОЯ ДЕПОЗИТА.
//
// Появился после мутационного прогона: мутант M20 снимал поправку чётности в
// silentDepositLayer.scanTx и выживал. Причина — schnorr правит чётность внутри
// себя, поэтому ПОДПИСЬ сходится в любом случае. Но ключ отдаётся наружу, в
// ПУЛЬТ, а оттуда может попасть в стороннюю библиотеку, которая чётность не
// правит. Значит проверять надо само ЗНАЧЕНИЕ, а не только то, что им удалось
// подписать. Сеть для этого не нужна: BIP-352 считается на своей стороне.
//
// Проверка детерминирована по построению: перебираем достаточно ключей, чтобы
// заведомо встретить оба варианта чётности сырого значения.

const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const sp = require('../../src/bip352/silent_payments.js');
const { silentDepositLayer } = require('../../src/vault/deposit/deposit_layer.js');

let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const NET = 'btc-regtest';
const scanPriv = hex.encode(Uint8Array.from(randomBytes(32)));
const spendPriv = hex.encode(Uint8Array.from(randomBytes(32)));
const layer = silentDepositLayer({ scanPriv, spendPriv, netKey: NET, allowUnverifiedKeys: true });
const bSpend = sp.modN(sp.toInt(hex.decode(spendPriv)));

console.log('канонический вид ключа найденного silent-выхода\n');

// Плательщик с P2TR-входом: BIP-352 берёт его открытый ключ прямо из
// scriptPubKey, разбирать свидетель не нужно — сеть не требуется.
function payment(i) {
  const priv = Uint8Array.from(randomBytes(32));
  const xonly = schnorr.getPublicKey(priv);
  const txid = hex.encode(Uint8Array.from(randomBytes(32)));
  const vin = [{ txid, vout: 0, scriptSig: '', txinwitness: '',
                 prevout: { scriptPubKey: { hex: '5120' + hex.encode(xonly) } },
                 private_key: hex.encode(priv) }];
  const made = sp.createOutputs({ vin, recipients: [layer.address] });
  const vinScan = vin.map(({ private_key, ...rest }) => rest);
  return { vin: vinScan, outputs: made.outputs };
}

let even = 0, odd = 0, checked = 0, wrong = [];
for (let i = 0; i < 40; i++) {
  const tx = payment(i);
  const found = layer.scanTx(tx);
  if (found.length !== 1) { wrong.push(`платёж ${i}: найдено ${found.length} выходов`); continue; }
  const f = found[0];
  checked++;

  // Сырое значение до поправки — то, что вернул бы код без неё.
  const raw = sp.modN(bSpend + sp.modN(sp.toInt(hex.decode(f.tweak))));
  const rawEven = secp256k1.Point.BASE.multiply(raw).hasEvenY();
  rawEven ? even++ : odd++;

  const d = sp.toInt(f.priv);
  const canonical = rawEven ? raw : sp.modN(sp.N - raw);
  if (d !== canonical) wrong.push(`платёж ${i}: возвращено не каноническое значение`);
  if (!secp256k1.Point.BASE.multiply(d).hasEvenY()) wrong.push(`платёж ${i}: у отданного ключа НЕЧЁТНЫЙ Y`);
  if (hex.encode(schnorr.getPublicKey(f.priv)) !== hex.encode(f.pub))
    wrong.push(`платёж ${i}: ключ не соответствует выходу`);
}

say(checked === 40, `просканировано платежей: ${checked} из 40`);
say(even > 0 && odd > 0,
    `встречены обе чётности сырого значения: чётных ${even}, нечётных ${odd}`,
    'без обоих случаев проверка ничего бы не значила');
say(wrong.length === 0, 'у каждого найденного выхода ключ отдан в каноническом виде',
    wrong.slice(0, 3).join('\n       '));

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad ? 1 : 0);
