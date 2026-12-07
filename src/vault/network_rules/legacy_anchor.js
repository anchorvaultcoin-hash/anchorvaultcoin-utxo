// R-4 (REPORT_24): вид якоря, который сети имели ДО U-8 (ключевой якорь везде).
// Нужен, чтобы bundle и ядра резерва, созданные старыми версиями, читались и
// восстанавливались побайтово. Менять нельзя: это история, не настройка.
module.exports = Object.freeze({
  'btc-mainnet': 'p2a', 'btc-signet': 'p2a', 'btc-regtest': 'p2a',
  'ltc-mainnet': 'p2wsh-true', 'ltc-testnet4': 'p2wsh-key', 'ltc-regtest': 'p2wsh-true',
});
