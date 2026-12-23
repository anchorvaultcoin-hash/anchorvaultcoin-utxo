// Ретранслятор WalletConnect и окно пульта настольной версии.
//
// Ретранслятор пускает только адреса страниц, разрешённые проекту: сайт
// anchorvaultcoin.com и localhost (приложение Android). Пульт настольной
// версии загружен с file:// — Chromium шлёт Origin «file://» или «null», и
// ретранслятор отвечает 403 «origin not allowed»: в 1.4.0 QR оставался
// пустым. Для запросов окна пульта к ретранслятору — и только для них —
// Origin ставится адресом сайта проекта: это тот же пульт. Чужие адреса,
// другие окна и главный процесс не трогаются.

'use strict';

const WC_RELAYS = ['wss://relay.walletconnect.org', 'wss://relay.walletconnect.com'];
const WC_ORIGIN = 'https://anchorvaultcoin.com';
const WC_RELAY_PATTERNS = WC_RELAYS.map(r => r + '/*');

// Разбор адреса, а не startsWith: «wss://relay.walletconnect.org.evil.com»
// и «wss://relay.walletconnect.org@evil.com» — чужие узлы.
function isRelayUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch (_) { return false; }
  return u.protocol === 'wss:' && !u.username && !u.password && WC_RELAYS.includes(u.origin);
}

// Заголовки запроса окна пульта (pultId — номер его webContents) к
// ретранслятору; null — запрос не наш, ничего не менять.
function relayRequestHeaders(details, pultId) {
  if (!details || pultId == null || details.webContentsId !== pultId || !isRelayUrl(details.url)) return null;
  const h = {};
  for (const [k, v] of Object.entries(details.requestHeaders || {}))
    if (!/^origin$/i.test(k)) h[k] = v;
  h.Origin = WC_ORIGIN;
  return h;
}

module.exports = { WC_RELAYS, WC_ORIGIN, WC_RELAY_PATTERNS, isRelayUrl, relayRequestHeaders };
