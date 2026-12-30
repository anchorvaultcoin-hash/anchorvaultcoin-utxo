// Политика безопасности содержимого (CSP) настольного пульта — в одном месте.
//
// Почему два пути доставки. Страница грузится с диска (file://), а на заголовок
// из session.webRequest.onHeadersReceived для file:// руководство Electron по
// безопасности полагаться не велит. Поэтому политика — в самой странице, тегом
// <meta http-equiv="Content-Security-Policy">. А в браузерной
// версии этот тег разрешает «https: wss:» целиком — там иначе нельзя.
// Поэтому desktop/prepare.js подменяет тег в копии www/ на эту политику, а
// main.js дополнительно ставит её заголовком.

'use strict';
const crypto = require('crypto');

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

/* Слова 'self' в политике компьютера нет. Страница лежит на диске, а для file:// браузер понимает его как «любой
   файл», на Windows — и на чужом сетевом диске: разметка <iframe srcdoc>, попавшая в страницу, запускала оттуда свой
   код рядом с мостом подписи (проверено в окне программы 27.12.2026). Поэтому ethers вшит в страницу (prepare.js), а
   WalletConnect добавляет сама страница: 'strict-dynamic' верит только уже разрешённому скрипту, но не разметке.
   На телефоне страница приходит с http://localhost, и 'self' — это файлы самого приложения. */
const policy = (own, connect, worker) => {
  const self = own ? "'self' " : '';
  return (
    `default-src ${own ? "'self'" : "'none'"}; ` +
    // Чужой код страница не выполняет вовсе: ни встроенный тег <script>, ни onclick="…" из строки, попавшей
    // в разметку. Свои встроенные скрипты названы отпечатками SHA-256 — их вписывает pageCsp при сборке.
    // Разрешения на eval нет: ethers его не требует, а с ним любая инъекция исполняет произвольный код.
    `script-src ${own ? "'self'" : "'strict-dynamic'"}; ` +
    "object-src 'none'; base-uri 'none'; form-action 'none'; " +
    `frame-src 'none'; worker-src ${worker}; ` +
    `connect-src ${self}${[...connect, ...RPC_HOSTS, ...RATE_HOSTS, ...WC_HOSTS].join(' ')}; ` +
    // Шрифты из сети не грузятся: приложение не сообщает Google свой IP при
    // каждом запуске и работает без внешних CDN.
    `style-src ${self}'unsafe-inline'; font-src ${self}data:; ` +
    `img-src ${self}data: blob:`);
};
const CSP = policy(false, [BRIDGE], "'none'");

// Телефон: те же узлы и курсы плюс обозреватели BTC/LTC (там движок сейфов живёт в самой странице) и
// отдельный поток одноразового подписанта. Моста на 127.0.0.1 на телефоне нет.
const { SOURCES } = require('./utxo_chain.js');
const { WITNESSES } = require('./utxo_witness.js');
const EXPLORERS = [...new Set([...Object.values(SOURCES).flat(), ...Object.values(WITNESSES).flat().map((w) => w.base)].map((u) => new URL(u).origin))];
const CSP_MOBILE = policy(true, EXPLORERS, "'self'");

// Встроенные скрипты страницы → их отпечатки. Браузер считает отпечаток от текста между тегами, поэтому
// возврат каретки недопустим: он при разборе исчезает, и отпечаток не сошёлся бы — страница осталась бы мёртвой.
const INLINE_RE = /<script(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
function pageCsp(html, policy = CSP) {
  if (html.includes('\r')) throw new Error('в странице есть возврат каретки — отпечатки скриптов не сойдутся');
  const own = /script-src ('self'|'strict-dynamic');/.exec(policy);
  if (!own) throw new Error('в политике нет места для отпечатков встроенных скриптов');
  const hashes = [...new Set([...html.matchAll(INLINE_RE)].map((m) => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`))];
  return policy.replace(own[0], () => `script-src ${[own[1], ...hashes].join(' ')};`);
}

const META_RE = /<meta\s+http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi;

// Копия страницы с политикой настольной версии вместо браузерной. Тег
// ставится до первого <script>: политика из тега действует только на то,
// что идёт после него.
function applyCspMeta(html, policy = CSP) {
  const tag = `<meta http-equiv="Content-Security-Policy" content="${pageCsp(html, policy)}">`;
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

module.exports = { pageCsp, CSP_MOBILE, EXPLORERS, CSP, RPC_HOSTS, RATE_HOSTS, WC_HOSTS, BRIDGE, applyCspMeta, META_RE };
