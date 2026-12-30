// Официальные векторы BIP-341 (bitcoin/bips, bip-0341/wallet-test-vectors.json)
// против того же пути, которым сейф строит дерево: btc.p2tr(internal, tree) →
// scriptPubKey, адрес, control block каждого листа. Это независимый оракул —
// векторы сгенерированы Bitcoin Core (feature_taproot.py), не нашей библиотекой.
//
// Что доказывается: tweak, merkle root (в т.ч. несбалансированные деревья
// и деревья из 3+ листов, как у UNVAULT), порядок хэширования, control block.
// Если здесь расходится хоть байт — все адреса сейфов неверны.
//
// Скачать: mkdir -p ~/.av-tools/bip341 && curl -sSfL -o ~/.av-tools/bip341/wallet-test-vectors.json \
//   https://raw.githubusercontent.com/bitcoin/bips/master/bip-0341/wallet-test-vectors.json

const fs = require('fs'), path = require('path'), os = require('os');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');

const FILE = process.env.BIP341_VECTORS || path.join(os.homedir(), '.av-tools', 'bip341', 'wallet-test-vectors.json');
if (!fs.existsSync(FILE)) { console.error(`векторы BIP-341 не найдены: ${FILE}`); process.exit(3); }
const V = JSON.parse(fs.readFileSync(FILE, 'utf8'));

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

// Дерево из векторов: лист {script, leafVersion} или пара [left, right].
function toTree(t) {
  if (!t) return undefined;
  if (Array.isArray(t)) return [toTree(t[0]), toTree(t[1])];
  return { script: hex.decode(t.script), leafVersion: t.leafVersion };
}
function leaves(t, out = []) {
  if (!t) return out;
  if (Array.isArray(t)) { leaves(t[0], out); leaves(t[1], out); return out; }
  out.push(t); return out;
}

console.log(`BIP-341 wallet vectors: ${V.scriptPubKey.length} случаев scriptPubKey\n`);
for (const [i, c] of V.scriptPubKey.entries()) {
  const internal = hex.decode(c.given.internalPubkey);
  const tree = toTree(c.given.scriptTree);
  let p;
  try { p = btc.p2tr(internal, tree, btc.NETWORK, true); }
  catch (e) { say(false, `#${i}: p2tr бросил`, e.message); continue; }
  say(hex.encode(p.script) === c.expected.scriptPubKey, `#${i}: scriptPubKey совпадает`, hex.encode(p.script));
  say(p.address === c.expected.bip350Address, `#${i}: адрес bc1p совпадает`);
  if (c.intermediary.merkleRoot !== null) {
    // tweakedPubkey = x-only выходной ключ = scriptPubKey[2:]
    say(hex.encode(p.script.subarray(2)) === c.intermediary.tweakedPubkey, `#${i}: tweaked pubkey совпадает`);
  }
  const ls = leaves(tree);
  for (const [k, leaf] of ls.entries()) {
    const entry = (p.tapLeafScript || []).find(x => hex.encode(x[1].subarray(0, x[1].length - 1)) === hex.encode(leaf.script));
    if (!entry) { say(false, `#${i}: лист ${k} не найден в tapLeafScript`); continue; }
    const cb = hex.encode(btc.TaprootControlBlock.encode(entry[0]));
    say(cb === c.expected.scriptPathControlBlocks[k], `#${i}: control block листа ${k} совпадает`, cb.length !== c.expected.scriptPathControlBlocks[k].length ? `длина ${cb.length} vs ${c.expected.scriptPathControlBlocks[k].length}` : '');
    say(hex.encode(entry[1]).slice(-2) === leaf.leafVersion.toString(16), `#${i}: версия листа ${k} = ${leaf.leafVersion}`);
  }
}

// Key-path вектор: sighash для каждого входа — тот же preimageWitnessV1, что подписывает наш переход.
console.log('\nBIP-341 keyPathSpending: sighash по входам');
for (const c of V.keyPathSpending) {
  const raw = hex.decode(c.given.rawUnsignedTx);
  const tx = btc.Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  const prevs = c.given.utxosSpent.map(u => ({ script: hex.decode(u.scriptPubKey), amount: BigInt(u.amountSats) }));
  for (const inp of c.inputSpending) {
    const idx = inp.given.txinIndex;
    // key path с деревом или без: sighash от дерева не зависит
    // btc-signer требует witnessUtxo на КАЖДОМ входе для preimageWitnessV1
    for (let j = 0; j < tx.inputsLength; j++) tx.updateInput(j, { witnessUtxo: prevs[j] });
    const ht = inp.given.hashType;
    let got;
    try { got = hex.encode(tx.preimageWitnessV1(idx, prevs.map(p => p.script), ht, prevs.map(p => p.amount))); }
    catch (e) { say(false, `вход ${idx} hashType ${ht}: preimage бросил`, e.message); continue; }
    say(got === inp.intermediary.sigHash, `вход ${idx}, hashType 0x${ht.toString(16)}: sighash совпадает`);
  }
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
