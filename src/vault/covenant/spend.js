// Трата входа сейфа: что подписывают, как проверяют подпись и как собирают свидетеля.
// Два вида сейфа живут рядом, и различаются они ТОЛЬКО здесь, в covenant.js и в разборе скриптов:
//
//   'tr'  — прежний вид (Taproot, паспорт версии 1): отдельный лист на каждый путь, подпись Шнорра 64 байта;
//   'wsh' — нынешний (P2WSH, паспорт версии 2): в сети виден только хеш скрипта, открытые ключи появляются
//           лишь в самой трате; подпись ECDSA (BIP-143), всегда ровно 71 байт вместе с видом подписи.
//
// Таймлок и ключи пути читаются из БАЙТОВ скрипта, а не из описания состояния (§11).

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { controlBlockFor, SEQ_NO_TIMELOCK_RBF, seqForBlocks, hash160 } = require('./covenant.js');
const { parseLeaf, parseUnvaultScript, parseVaultScript } = require('../tx_parser/parse.js');

class TxError extends Error {
  constructor(code, msg) { super(msg); this.name = 'TxError'; this.code = code; }
}

// Подпись ECDSA в свидетеле: DER ровно 70 байт (r и s по 32 байта без добавочного нуля) + байт вида подписи.
const ECDSA_LEN = 71;
const ONE = Uint8Array.from([0x01]), NONE = new Uint8Array(0);
// Какой выбор IF/ELSE ведёт к пути (верх стека — последним).
const BRANCH = { cancel: [ONE], normal: [ONE, NONE], deviceLoss: [NONE, NONE] };

const isWsh = (state) => state.family === 'wsh';
function specOf(state, path) {
  const spec = state.paths[path];
  if (!spec) throw new TxError('UNKNOWN_PATH', `неизвестный путь: ${path}`);
  return spec;
}

// Что записано в скрипте для этого пути: { csv, keys: [открытые ключи по порядку проверки] }.
// Ключ, стоящий в скрипте хешем, берётся из состояния и сверяется с этим хешем.
function pathInScript(state, path) {
  const spec = specOf(state, path);
  if (!isWsh(state)) { const s = parseLeaf(state.scripts[spec.leaf]); return { csv: s.csv, keys: s.keys }; }
  if (state.kind === 'VAULT') return { csv: null, keys: [parseVaultScript(state.scripts.ws).key] };
  const s = parseUnvaultScript(state.scripts.ws)[path];
  const keys = s.keys || [state.pubs[spec.keys[0]]];
  if (s.hash && hash160(keys[0]) !== s.hash) throw new TxError('WRONG_KEY', `ключ пути «${path}» не сходится с хешем в скрипте`);
  return { csv: s.csv, keys };
}
const csvOf = (state, path) => pathInScript(state, path).csv;
// Единственное место, где вычисляется nSequence входа.
function sequenceOf(state, path) {
  const csv = csvOf(state, path);
  return csv === null ? SEQ_NO_TIMELOCK_RBF : seqForBlocks(csv);
}

function sighashOf(tx, i, state, path, amount) {
  if (isWsh(state)) { specOf(state, path); return tx.preimageWitnessV0(i, state.scripts.ws, btc.SigHash.ALL, amount); }
  return tx.preimageWitnessV1(i, [state.p.script], btc.SigHash.DEFAULT, [amount], undefined, state.scripts[specOf(state, path).leaf], 0xc0);
}

const pubOf = (state, priv) => hex.encode(isWsh(state) ? secp256k1.getPublicKey(priv, true) : schnorr.getPublicKey(priv));
function signHash(state, hash, priv) {
  if (!isWsh(state)) return schnorr.sign(hash, priv, randomBytes(32));
  // Длина подписи известна заранее: комиссии заранее подписанных транзакций считаются точно, а место подписи
  // под паролем занимает ровно столько же нулей. В среднем хватает двух попыток.
  for (let k = 0; k < 256; k++) {
    const der = secp256k1.sign(hash, priv, { format: 'der', lowS: true, prehash: false, extraEntropy: randomBytes(32) });
    if (der.length !== ECDSA_LEN - 1) continue;
    const out = new Uint8Array(ECDSA_LEN); out.set(der); out[ECDSA_LEN - 1] = btc.SigHash.ALL;
    return out;
  }
  throw new TxError('SIGN_FAILED', 'подпись нужной длины не получилась');
}
function checkSig(state, hash, sig, pubHex) {
  try {
    if (!(sig instanceof Uint8Array)) return false;
    if (!isWsh(state)) return sig.length === 64 && schnorr.verify(sig, hash, hex.decode(pubHex));
    return sig.length === ECDSA_LEN && sig[ECDSA_LEN - 1] === btc.SigHash.ALL &&
      secp256k1.verify(sig.subarray(0, ECDSA_LEN - 1), hash, hex.decode(pubHex), { format: 'der', lowS: true, prehash: false });
  } catch { return false; }
}

// Свидетель целиком. sigs — в порядке проверки ключей; вершина стека потребляется первой, поэтому они кладутся наоборот.
function witnessOf(state, path, sigs) {
  const spec = specOf(state, path);
  if (!isWsh(state)) return [...sigs].reverse().concat([state.scripts[spec.leaf], controlBlockFor(state, spec.leaf)]);
  if (state.kind === 'VAULT') return [...sigs, state.scripts.ws];
  const { keys } = pathInScript(state, path), hashed = path !== 'normal';
  return [...sigs].reverse().concat(hashed ? [hex.decode(keys[0])] : [], BRANCH[path], [state.scripts.ws]);
}

// Подписать вход: ключи обязаны быть теми, что записаны в скрипте.
function signInput(tx, i, state, path, amount, privs) {
  const { keys } = pathInScript(state, path);
  if (privs.length !== keys.length) throw new TxError('SIG_COUNT', `путь «${path}» требует ${keys.length} подписей, передано ${privs.length}`);
  privs.forEach((priv, n) => {
    if (pubOf(state, priv) !== keys[n]) throw new TxError('WRONG_KEY', `подписант №${n + 1} не соответствует ключу в скрипте пути «${path}»`);
  });
  const hash = sighashOf(tx, i, state, path, amount);
  tx.updateInput(i, { finalScriptWitness: witnessOf(state, path, privs.map((priv) => signHash(state, hash, priv))) });
}

// Свидетель из готовых байт: тот ли скрипт, те ли ключи и выбор пути, верна ли каждая подпись.
// Всё, кроме самих подписей, обязано совпасть побайтно с тем, что собрали бы мы. Ответ — что не так, или null.
// hash === null: подписи не проверяются (они под паролем), но место их занимают нули нужной длины.
function witnessProblem(state, path, witness, hash) {
  const { keys } = pathInScript(state, path), n = keys.length, len = isWsh(state) ? ECDSA_LEN : 64;
  if (!Array.isArray(witness) || witness.length < n) return 'witness';
  const sigs = witness.slice(0, n).reverse(), want = witnessOf(state, path, sigs);
  if (want.length !== witness.length || want.some((x, k) => hex.encode(x) !== hex.encode(witness[k]))) return 'witness';
  if (hash === null) return sigs.every((s) => s.length === len && s.every((x) => x === 0)) ? null : 'signature';
  return sigs.every((s, k) => checkSig(state, hash, s, keys[k])) ? null : 'signature';
}

// Скрипт, предъявленный в свидетеле: у Taproot за ним ещё стоит доказательство листа.
const scriptInWitness = (family, items) => items[items.length - (family === 'wsh' ? 1 : 2)];

module.exports = { sequenceOf, csvOf, pathInScript, sighashOf, signHash, checkSig, witnessOf, signInput, witnessProblem,
                   scriptInWitness, pubOf, isWsh, ECDSA_LEN, TxError };
