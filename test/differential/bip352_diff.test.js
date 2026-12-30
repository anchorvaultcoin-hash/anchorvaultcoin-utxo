// Дифференциальная сверка BIP-352: наша реализация против ОФИЦИАЛЬНОЙ эталонной.
//
// Официальные векторы проверяют фиксированный набор случаев. Здесь другое:
// на случайных сценариях сравниваются две независимые реализации.
//   наша:    @noble/curves + @noble/hashes + @scure/base   (JavaScript)
//   эталон:  secp256k1lab + bech32m из репозитория BIPs    (Python)
// Общего кода у них нет вообще — совпадение результатов означает, что ошибка
// должна была бы одновременно случиться в двух разных стеках арифметики.
//
// Эталон качается отдельно: ./scripts/fetch_bip352_reference.sh

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hex } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { ripemd160 } = require('@noble/hashes/legacy.js');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const sp = require('../../src/bip352/silent_payments.js');

const REF_DIR = process.env.BIP352_REF_DIR || require('path').join(require('os').homedir(), '.av-tools', 'bip352ref');
const COUNT = Number(process.argv[2] || 200);

if (!fs.existsSync(path.join(REF_DIR, 'reference.py'))) {
  console.error(`эталонная реализация не найдена в ${REF_DIR}`);
  console.error('скачать: ./scripts/fetch_bip352_reference.sh');
  process.exit(3);
}

const P = sp.P;
const hash160 = b => ripemd160(sha256(b));
const rnd = n => Math.floor(Math.random() * n);
const pick = a => a[rnd(a.length)];
const key32 = () => Uint8Array.from(randomBytes(32));

// Сценарий: входы (p2tr либо p2wpkh), получатель со своими метками,
// список адресов-получателей и посторонние выходы-обманки.
function makeScenario(id) {
  const inputs = [];
  const n = 1 + rnd(3);
  for (let i = 0; i < n; i++) {
    const priv = key32();
    const isXonly = Math.random() < 0.5;
    const pub = secp256k1.getPublicKey(priv, true);
    const spk = isXonly ? '5120' + hex.encode(pub.slice(1))
                        : '0014' + hex.encode(hash160(pub));
    inputs.push({ txid: hex.encode(key32()), vout: rnd(4),
                  priv: hex.encode(priv), is_xonly: isXonly, spk,
                  pub: hex.encode(pub) });
  }

  const bScan = key32(), bSpend = key32();
  const Bscan = P.BASE.multiply(sp.modN(sp.toInt(bScan)));
  const Bspend = P.BASE.multiply(sp.modN(sp.toInt(bSpend)));
  const labels = [];
  const nl = rnd(3);
  for (let i = 0; i < nl; i++) labels.push(i === 0 ? 0 : 1 + rnd(1000));

  const base = sp.encodeAddress(Bscan, Bspend, 'tsp');
  const labelled = labels.map(m =>
    sp.encodeAddress(Bscan, Bspend.add(P.BASE.multiply(sp.labelTweak(sp.modN(sp.toInt(bScan)), m))), 'tsp'));

  // Второй, посторонний получатель — чтобы проверить группировку по scan-ключу.
  const other = sp.encodeAddress(P.BASE.multiply(sp.modN(sp.toInt(key32()))),
                                 P.BASE.multiply(sp.modN(sp.toInt(key32()))), 'tsp');

  const pool = [base, ...labelled, other];
  const recipients = [];
  const nr = 1 + rnd(3);
  for (let i = 0; i < nr; i++) recipients.push(pick(pool));

  const decoys = [];
  for (let i = 0; i < rnd(3); i++) decoys.push(hex.encode(schnorr.getPublicKey(key32())));

  return { id, inputs, recipients, decoy_outputs: decoys,
           receiver: { b_scan: hex.encode(bScan), b_spend: hex.encode(bSpend), labels } };
}

// Наша сторона. Вход собирается в том же виде, в каком приходит с узла:
// свидетель — массив, prevout — реальный scriptPubKey.
function runJs(sc) {
  const vinSend = sc.inputs.map(i => ({
    txid: i.txid, vout: i.vout, scriptSig: '', txinwitness: [],
    prevout: { scriptPubKey: { hex: i.spk } }, private_key: i.priv }));
  const made = sp.createOutputs({ vin: vinSend, recipients: sc.recipients });

  const bScan = sp.modN(sp.toInt(hex.decode(sc.receiver.b_scan)));
  const Bspend = P.BASE.multiply(sp.modN(sp.toInt(hex.decode(sc.receiver.b_spend))));
  const Bscan = P.BASE.multiply(bScan);
  const addresses = [sp.encodeAddress(Bscan, Bspend, 'tsp')];
  for (const m of sc.receiver.labels)
    addresses.push(sp.encodeAddress(Bscan, Bspend.add(P.BASE.multiply(sp.labelTweak(bScan, m))), 'tsp'));

  // Для сканирования свидетель обязателен: подпись фиктивная, ключ настоящий.
  const vinScan = sc.inputs.map(i => ({
    txid: i.txid, vout: i.vout, scriptSig: '',
    txinwitness: i.is_xonly ? [hex.encode(new Uint8Array(64))]
                            : [hex.encode(new Uint8Array(71)), i.pub],
    prevout: { scriptPubKey: { hex: i.spk } } }));

  const outs = made.outputs.filter(Boolean);
  const all = [...outs, ...sc.decoy_outputs];
  const scan = outs.length
    ? sp.scanOutputs({ vin: vinScan, outputs: all, scanPriv: sc.receiver.b_scan,
                       spendPub: hex.encode(Bspend.toBytes(true)), labels: sc.receiver.labels })
    : { found: [] };

  return {
    id: sc.id, addresses, outputs: outs.slice().sort(),
    a_sum: made.aSum || null, A_sum: made.Asum || null,
    input_hash: made.inputHash !== undefined ? hex.encode(sp.be256(made.inputHash)) : null,
    found: scan.found.map(f => ({ pub_key: f.output, priv_key_tweak: f.tweak }))
                     .sort((a, b) => a.pub_key < b.pub_key ? -1 : 1),
  };
}

const scenarios = [];
for (let i = 0; i < COUNT; i++) scenarios.push(makeScenario(i));

const tmp = path.join(os.tmpdir(), `bip352-diff-${process.pid}.json`);
fs.writeFileSync(tmp, JSON.stringify({ scenarios }));

let refOut;
try {
  refOut = JSON.parse(execFileSync('python3',
    [path.join(__dirname, 'bip352_reference.py'), tmp, REF_DIR],
    { maxBuffer: 64 * 1024 * 1024 }).toString());
} catch (e) {
  console.error('эталон не отработал:', (e.stderr || e.message || '').toString().slice(0, 900));
  process.exit(2);
}

let ok = 0, fail = 0;
const problems = [];
for (const sc of scenarios) {
  const mine = runJs(sc);
  const theirs = refOut.results.find(r => r.id === sc.id);
  const cmp = (field, a, b) => {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    if (A === B) ok++;
    else { fail++; problems.push(`сценарий ${sc.id}, ${field}:\n    наш    ${A}\n    эталон ${B}`); }
  };
  cmp('адреса', mine.addresses, theirs.addresses);
  cmp('выходы', mine.outputs, theirs.outputs);
  cmp('сумма приватных ключей', mine.a_sum, theirs.a_sum);
  cmp('сумма публичных ключей', mine.A_sum, theirs.A_sum);
  cmp('input_hash', mine.input_hash, theirs.input_hash);
  cmp('найденное при сканировании', mine.found, theirs.found);
}

fs.unlinkSync(tmp);
console.log(`сценариев: ${COUNT}, сравнений: ${ok + fail}, совпало ${ok}, разошлось ${fail}`);
if (fail) {
  console.log('\nРАСХОЖДЕНИЯ:');
  for (const p of problems.slice(0, 8)) console.log('  ' + p);
  if (problems.length > 8) console.log(`  … и ещё ${problems.length - 8}`);
  process.exit(1);
}
console.log('Обе реализации дали одинаковый результат на всех сценариях.');
