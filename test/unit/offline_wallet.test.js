// АВТОНОМНЫЙ ГЕНЕРАТОР АДРЕСОВ (tools/offline_wallet.html).
//
// Ядро страницы (фраза → адреса BTC и LTC) сверяется с НЕЗАВИСИМОЙ реализацией —
// библиотеками проекта (@scure/bip39, @scure/bip32, @scure/btc-signer): на
// сотнях случайных фраз адреса обязаны совпасть до символа. Плюс: известный
// образец BIP84, поломки фразы, отсутствие сети и внешних адресов на странице.

let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });

require('../../desktop/lib/webcrypto.js');                       // тест сам зовёт библиотеку, а ей в Node 18 из Electron нужен генератор
const fs = require('fs'), path = require('path'), vm = require('vm');
const { webcrypto } = require('crypto');
const bip39 = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { HDKey } = require('@scure/bip32');
const btc = require('@scure/btc-signer');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const FILE = path.join(__dirname, '..', '..', 'tools', 'offline_wallet.html');
const html = fs.readFileSync(FILE, 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

// Страница в изолированном окружении без DOM: нужны только ядро и ethers.
const stub = () => ({ getElementById: () => ({ addEventListener() {}, appendChild() {}, replaceChildren() {}, style: {}, set className(v) {}, set textContent(v) {}, disabled: false }),
                       createElement: () => ({ appendChild() {}, setAttribute() {}, addEventListener() {}, style: {} }), createTextNode: () => ({}) });
const win = { addEventListener() {}, crypto: webcrypto };
const ctx = { window: win, document: stub(), navigator: { onLine: false }, crypto: webcrypto, console, TextEncoder, TextDecoder, setTimeout, clearTimeout, Uint8Array, ArrayBuffer, BigInt, Symbol, Object, Array, Math, JSON, Error, Promise };
ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);
for (const s of scripts) vm.runInContext(s, ctx);
const OW = ctx.window.OW;

(async () => {
  say(scripts.length === 2 && !!OW, 'страница содержит два скрипта (ethers и свой) и открывает ядро');
  say(OW.selfTest().length === 0, 'самопроверка страницы проходит', OW.selfTest().join('; '));

  // Известный образец BIP84 (из самой спецификации)
  const AB = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  say(OW.addresses(AB, 1)[0].list[0].address === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'образец BIP84: первый адрес BTC совпадает со спецификацией');

  // Независимая реализация
  const other = (phrase, coin, i) => {
    const seed = bip39.mnemonicToSeedSync(phrase);
    const key = HDKey.fromMasterSeed(seed).derive(`m/84'/${coin === 'btc' ? 0 : 2}'/0'/0/${i}`);
    const net = NETWORKS[coin === 'btc' ? 'btc-mainnet' : 'ltc-mainnet'];
    return btc.p2wpkh(key.publicKey, net).address;
  };
  let same = 0, total = 0, first = '';
  for (let n = 0; n < 150; n++) {
    const phrase = n % 3 === 0 ? bip39.generateMnemonic(wordlist, 128) : bip39.generateMnemonic(wordlist, 256);
    const r = OW.addresses(phrase, 3);
    for (const c of r) for (let i = 0; i < 3; i++) { total++; const want = other(phrase, c.coin.id, i); if (c.list[i].address === want) same++; else if (!first) first = `${c.coin.id}[${i}] ${c.list[i].address} ≠ ${want}`; }
  }
  say(same === total, `адреса страницы совпадают с независимой реализацией (${same} из ${total}: 150 фраз по 12 и 24 слова, BTC и LTC, три адреса)`, first);
  say(OW.addresses(AB, 1)[1].list[0].address.startsWith('ltc1q') && OW.addresses(AB, 1)[0].list[0].address.startsWith('bc1q'), 'BTC начинается с bc1q, LTC — с ltc1q');

  // Контрольная сумма адреса
  const a0 = OW.addresses(AB, 1)[0].list[0].address;
  const broken = a0.slice(0, -1) + (a0.endsWith('q') ? 'p' : 'q');
  say(OW.bech32Valid(a0) && !OW.bech32Valid(broken) && !OW.bech32Valid(a0.toUpperCase()), 'проверка контрольной суммы адреса: верный проходит, с испорченным знаком — нет');

  // Генератор
  const ps = Array.from({ length: 200 }, () => OW.newPhrase());
  say(ps.every(p => p.split(' ').length === 24 && bip39.validateMnemonic(p, wordlist)), 'новые фразы: 24 слова, контрольная сумма верна по независимой проверке (200 штук)');
  say(new Set(ps).size === 200, '200 фраз подряд — все разные');
  const sl = (n) => { const m = new Map(); for (const p of ps) for (const w of p.split(' ')) m.set(w, (m.get(w) || 0) + 1); return m; };
  say(sl().size > 1000, 'слова берутся по всему словарю, а не из узкого куска', 'разных слов: ' + sl().size);

  // Ввод с бумаги
  say(OW.unknownWords('abandon qqq about').length === 1 && OW.unknownWords('abandon qqq about')[0][1] === 2, 'слово не из словаря находится по номеру');
  let threw = false; try { OW.addresses('abandon '.repeat(11) + 'abandon', 1); } catch (e) { threw = true; }
  say(threw, 'фраза с неверной контрольной суммой не превращается в адреса');
  let threw2 = false; try { OW.addresses('abandon ability able', 1); } catch (e) { threw2 = true; }
  say(threw2, 'фраза из трёх слов — отказ');

  // Страница: без сети и внешних адресов
  const own = scripts[1];
  const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
  say(/default-src 'none'/.test(csp) && /connect-src 'none'/.test(csp) && !/script-src[^;]*https?:/.test(csp), 'политика страницы: по умолчанию ничего, сети нет');
  say(!/\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|navigator\.clipboard|document\.cookie)\b/.test(own), 'собственный код страницы: ни сети, ни хранилищ, ни буфера обмена');
  say(!/(<link|<img|<iframe|<form|src=|href=)/i.test(html.replace(scripts[0], '')), 'в разметке нет внешних файлов, ссылок и форм');
  say(/Math\.random/.test(own) === false && /ethers\.randomBytes\(32\)/.test(own), 'случайность — только ethers.randomBytes (системный генератор), не Math.random');

  FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
