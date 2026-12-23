// СТЕНД (не входит в APK): тестовые сети стенда — локальные regtest-узлы вместо signet/testnet4.
(function () {
  const A = window.AVM; if (!A) return;
  const SHIM = { 'btc-regtest': 'http://localhost:18700', 'ltc-regtest': 'http://localhost:18701' };
  const orig = A.W.netKeyOf;
  A.W.netKeyOf = (coin, mainnet) => mainnet ? orig(coin, true) : A.W.COINS[coin].reg;
  const oc = A.createChain; A.createChain = (o) => oc({ ...o, sources: SHIM[o.netKey] ? [SHIM[o.netKey]] : o.sources });
  const orr = A.rpc.explorerRpcs; A.rpc.explorerRpcs = (k, o = {}) => orr(k, { ...o, sources: SHIM[k] ? [SHIM[k]] : o.sources });
  window.__shim = SHIM;
})();
