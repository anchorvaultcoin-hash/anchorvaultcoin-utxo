// Политика безопасности содержимого (CSP) настольного пульта — в одном месте.
//
// Почему два пути доставки. Страница грузится с диска (file://), а для
// file:// заголовок из session.webRequest.onHeadersReceived не применяется —
// так сказано в руководстве Electron по безопасности. Действует только тег
// <meta http-equiv="Content-Security-Policy"> в самой странице. А в браузерной
// версии этот тег разрешает «https: wss:» целиком — там иначе нельзя.
// Поэтому desktop/prepare.js подменяет тег в копии www/ на эту политику, а
// main.js дополнительно ставит её заголовком (на случай загрузки не с диска).

'use strict';

/* Куда странице можно ходить. Узлы Ethereum — ровно те, что в RPC_LISTS
   пульта (test/unit/desktop_main.test.js сверяет список со страницей), мост
   UTXO на 127.0.0.1:8777 и курсы. Никаких «https:» и «wss:» целиком: с ними
   внедрённый в страницу код отправил бы адреса и подписи куда угодно. */
const RPC_HOSTS = [
  'https://ethereum-rpc.publicnode.com', 'https://1rpc.io', 'https://rpc.mevblocker.io',
  'https://eth.drpc.org', 'https://eth.rpc.blxrbdn.com',
  'https://virginia.rpc.blxrbdn.com', 'https://singapore.rpc.blxrbdn.com',
  'https://eth.blockrazor.xyz', 'https://gateway.tenderly.co',
  'https://public-eth.nownodes.io', 'https://eth-mainnet.public.blastapi.io',
  'https://ethereum-json-rpc.stakely.io', 'https://ethereum-sepolia-rpc.publicnode.com',
  // Sepolia — режим тренировки (проверены 18.11.2026: CORS и eth_call контракта)
  'https://sepolia.gateway.tenderly.co', 'https://eth-sepolia.api.onfinality.io',
  'https://11155111.rpc.thirdweb.com', 'https://ethereum-sepolia-public.nodies.app',
];
// Курс — как в Binance: поток wss, при обрыве — REST. Цена ANCR — DexScreener
// (самая ликвидная пара) с перекрёстной сверкой по GeckoTerminal
const RATE_HOSTS = [
  'https://api.binance.com', 'https://data-api.binance.vision',
  'wss://data-stream.binance.vision', 'wss://stream.binance.com:9443',
  'https://api.geckoterminal.com', 'https://api.dexscreener.com',
];
const BRIDGE = 'http://127.0.0.1:8777';
// WalletConnect («Кошелёк телефона»): ретранслятор зашифрованных сообщений и проверка подлинности. Чтение цепи
// идёт через свои узлы (rpcMap), поэтому RPC самого WalletConnect не нужен.
const WC_HOSTS = [
  'wss://relay.walletconnect.org', 'wss://relay.walletconnect.com',
  'https://verify.walletconnect.org', 'https://verify.walletconnect.com',
];

const CSP =
  // Разрешения на eval нет: ethers его не требует, а с ним любая инъекция
  // в страницу получает исполнение произвольного кода.
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; " +
  "frame-src 'none'; worker-src 'none'; " +
  `connect-src 'self' ${BRIDGE} ${RPC_HOSTS.join(' ')} ${RATE_HOSTS.join(' ')} ${WC_HOSTS.join(' ')}; ` +
  // Шрифты из сети не грузятся: приложение не сообщает Google свой IP при
  // каждом запуске и работает без внешних CDN.
  "style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
  "img-src 'self' data: blob:";

const META_RE = /<meta\s+http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi;

// Копия страницы с политикой настольной версии вместо браузерной. Тег
// ставится до первого <script>: политика из тега действует только на то,
// что идёт после него.
function applyCspMeta(html) {
  const tag = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;
  const found = html.match(META_RE) || [];
  if (found.length > 1) throw new Error('в странице несколько тегов CSP — неясно, какой заменять');
  let out;
  if (found.length === 1) out = html.replace(META_RE, () => tag);
  else {
    const m = html.match(/<meta\s+charset[^>]*>/i) || html.match(/<head[^>]*>/i);
    if (!m) throw new Error('в странице нет <head> — некуда поставить CSP');
    out = html.replace(m[0], () => m[0] + '\n' + tag);
  }
  const at = out.indexOf(tag), firstScript = out.search(/<script\b/i);
  if (firstScript !== -1 && firstScript < at) throw new Error('тег CSP оказался после первого <script>');
  return out;
}

module.exports = { CSP, RPC_HOSTS, RATE_HOSTS, WC_HOSTS, BRIDGE, applyCspMeta, META_RE };
