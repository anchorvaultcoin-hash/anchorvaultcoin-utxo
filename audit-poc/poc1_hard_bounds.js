// PoC 1. Утверждения 4 и 5: «задержки и границы комиссии нельзя подменить вызывающим кодом».
const R = process.env.AV_ROOT;
const btc  = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const timelocks = require(R + '/src/vault/covenant/timelocks.js');
const { buildUnvaultState } = require(R + '/src/vault/covenant/covenant.js');
const transitions = require(R + '/src/vault/covenant/transitions.js');
const { parseTx, parseLeaf } = require(R + '/src/vault/tx_parser/parse.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const main = K(), pult = K(), revault = K();
const dest = btc.p2tr(K().pub, undefined, net, true).address;

const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey: NET, level: 'TEST_FAST' });
const utxo = { txid: '11'.repeat(32), vout: 0, amount: 10_000_000n, confirmations: 0 };

const spend = (feeSats) => transitions.buildUnvaultSpend({
  unvaultState: U, path: 'cancel', utxo, toAddress: dest,
  sendAmount: 'all', feeSats, keys: { revault }, network: net });

console.log('=== A. Потолок комиссии ===');
console.log('заявленный потолок HARD.MAX_FEE_SATS =', transitions.HARD.MAX_FEE_SATS.toString());
try { spend(200_000n); console.log('база: комиссия 200000 ПРИНЯТА (неожиданно)'); }
catch (e) { console.log('база: комиссия 200000 отвергнута ->', e.code); }

transitions.HARD.MAX_FEE_SATS = 21_000_000n * 100_000_000n;
transitions.HARD.MAX_FEE_BPS  = 10_000n;
const r = spend(9_000_000n);
const t = parseTx(r.raw, [utxo.amount]);
console.log('после мутации HARD: транзакция построена и подписана');
console.log('  вход ', utxo.amount.toString(), 'сат');
console.log('  выход', t.outputs[0].amount.toString(), 'сат');
console.log('  комиссия майнеру по байтам =', t.fee.toString(), 'сат =',
            (Number(t.fee) * 100 / Number(utxo.amount)).toFixed(1) + '% от суммы');

console.log('\n=== B. Значения задержек ===');
const before = timelocks.requireLevel(NET, 'VAULT');
console.log('политика до мутации: N =', before.N, ' P =', before.P);
timelocks.LEVEL_DAYS.VAULT.normalDays = 0.007;      // -> round(0.007*144) = 1 блок
timelocks.LEVEL_DAYS.VAULT.deviceLossDays = 0.02;   // -> round(0.02*144)  = 3 блока
const after = timelocks.requireLevel(NET, 'VAULT');
console.log('политика после мутации: N =', after.N, ' P =', after.P);
const U2 = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey: NET, level: 'VAULT' });
console.log('CSV, реально записанный в байты тапскрипта leafA:', parseLeaf(U2.scripts.leafA).csv);
console.log('CSV, реально записанный в байты тапскрипта leafC:', parseLeaf(U2.scripts.leafC).csv);
console.log('адрес такого сейфа:', U2.p.address);
