// ДВИЖОК UTXO-СЕЙФА ДЛЯ НАСТОЛЬНОГО ПРИЛОЖЕНИЯ.
//
// Это не вторая реализация: файл только собирает ТЕ ЖЕ модули src/vault в один
// пакет (esbuild, desktop/prepare.js → lib/vendor/vault_engine.js). Зачем сборка:
// Старый Electron 28 — это был Node 18, а библиотеки движка (@scure, @noble) — ES-модули,
// которые Node 18 через require не загружает. Сборщик переводит их в один
// CommonJS-файл, логика при этом не меняется ни на строку.
'use strict';
module.exports = {
  lifecycle: require('../src/vault/covenant/lifecycle.js'),
  setupSigner: require('../src/vault/signer/setup_signer.js'),
  keys: require('../src/vault/keys/keys.js'),
  domains: require('../src/vault/keys/domains.js'),
  owner: require('../src/vault/keys/owner.js'),
  core: require('../src/vault/recovery/core.js'),
  kinds: require('../src/vault/covenant/kinds.js'),
  transitions: require('../src/vault/covenant/transitions.js'),
  watcher: require('../src/vault/watcher/watcher.js'),
  parse: require('../src/vault/tx_parser/parse.js'),
  networks: require('../src/vault/network_rules/networks.js'),
  fee: require('../src/vault/fee_control/ancr_fee.js'),
  entropy: require('../src/vault/keys/entropy.js'),
  // библиотеки — те же версии, что у движка (корневой package.json)
  btc: require('@scure/btc-signer'),
  hex: require('@scure/base').hex,
  secp256k1: require('@noble/curves/secp256k1.js').secp256k1,
};
