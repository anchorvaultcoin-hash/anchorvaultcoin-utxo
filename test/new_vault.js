// Сейф нынешнего вида (P2WSH, паспорт версии 2) для проверок: фразы, ключи по уровням и создание без сети.
const fs = require('fs'), os = require('os'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { newMnemonic, deriveVaultKeys } = require('../src/vault/keys/keys.js');
const { revaultKeysFromMnemonic, generateRevaultMnemonic } = require('../src/vault/keys/domains.js');
const { createVault } = require('../src/vault/covenant/lifecycle.js');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');
const K = require('../src/vault/covenant/kinds.js');

const hexSet = (k) => Object.fromEntries(K.KINDS.wsh.names.map((n) => [n, hex.encode(k[n].pub)]));
// Человек: две фразы и всё, что из них выводится. keepPriv — ключи revault переживают создание (нужны проверкам).
function person(netKey, depth, { owner = newMnemonic(24), reserve = generateRevaultMnemonic(24) } = {}) {
  const r = revaultKeysFromMnemonic(reserve, netKey, depth + 1).map((k) => Object.assign(k, { keepPriv: true }));
  const keys = deriveVaultKeys(owner, netKey, depth + 1).map((k, i) => ({ ...k, revault: r[i] }));
  const sets = keys.map(hexSet);
  return { owner, reserve, keys, sets, expected: K.expectedOf(sets) };
}
const COIN = { btc: { sum: 1_000_000n, feeSats: 2000n, cancelFee: 2500n }, ltc: { sum: 100_000_000n, feeSats: 9000n, cancelFee: 13000n } };
// Пополнение без сети: сейфу важны только его байты, номер и сумма.
function funding(address, netKey, sum) {
  const t = new btc.Transaction({ allowUnknownOutputs: true });
  t.addInput({ txid: '22'.repeat(32), index: 0, sequence: 0xfffffffe,
               witnessUtxo: { script: btc.p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(5), true)).script, amount: sum + 1000n } });
  t.addOutput({ script: btc.OutScript.encode(btc.Address(NETWORKS[netKey]).decode(address)), amount: sum });
  return { txid: t.id, vout: 0, amount: sum, raw: hex.encode(t.toBytes(true, false)) };
}
async function makeWsh({ netKey = 'btc-regtest', level = 'TEST_FAST', depth = 2, who = null, keys = null,
                         anchorPriv = new Uint8Array(32).fill(9), ...opts } = {}) {
  const me = who || person(netKey, depth), c = COIN[netKey.slice(0, 3)], dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wsh-'));
  const V = await withSetupSigners(depth + 1, (signers) => createVault({
    dir, netKey, level, keys: keys || me.keys, mnemonics: [me.owner], domainScan: { netKeys: [netKey], scanDepth: 3 },
    anchorPub: secp256k1.getPublicKey(anchorPriv, true), signers, chainDepth: depth, feeSats: c.feeSats, cancelFee: c.cancelFee,
    fund: async (a) => funding(a, netKey, c.sum), ...opts }));
  return { dir, V, bundle: V.bundle, who: me, anchorPriv, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
module.exports = { person, makeWsh, funding, hexSet, COIN };
