// ДВИЖОК СЕЙФОВ BTC/LTC ДЛЯ ТЕЛЕФОНА: те же модули src/vault и desktop/lib, собранные
// для WebView. Логика не меняется: заменены только fs (память), child_process (Web Worker),
// crypto (WebCrypto), zlib (pako). Сборка: node mobile/build.js
'use strict';
const memfs = require('./shims/fs.js');
module.exports = {
  E: require('../desktop/engine_entry.js'),
  W: require('../desktop/lib/utxo_wallet.js'),
  createUtxoService: require('../desktop/lib/utxo_service.js').createUtxoService,
  createVaultService: require('../desktop/lib/vault_service.js').createVaultService,
  texts: require('../desktop/lib/texts.js'),
  createTeller: require('../desktop/lib/vault_notes.js').createTeller,
  rpc: require('../desktop/lib/utxo_rpc.js'),
  createChain: require('../desktop/lib/utxo_chain.js').createChain,
  createWalletStore: require('../desktop/lib/wallet_store.js').createWalletStore,
  NETWORKS: require('../desktop/lib/vendor/networks.js').NETWORKS,
  memfs,
};
