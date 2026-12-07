// Секретные фразы настольного пульта: генерация и разбор.
//
// Два вида фраз, и путать их нельзя:
//   * фраза Ethereum — из неё выводится ключ main или recovery для подписи
//     EIP-712 в ETH-контракте (путь m/44'/60'/0'/0/0, как у MetaMask);
//   * фраза UTXO — фраза владельца BTC/LTC-сейфа. Её читает
//     scripts/vault_new.js --mnemonic-file и vault_withdraw.js; ключи из неё
//     выводит src/vault/keys/keys.js, здесь она только создаётся и опознаётся.
//
//   * фраза кошелька для приёма — отдельный кошелёк BTC/LTC (например, для
//     комиссии проекта): адреса segwit по BIP84, подходит к Electrum, Sparrow и
//     другим кошелькам. С фразой владельца сейфа не смешивается.
//
// Чистый Node, без electron: так модуль проверяется обычным node в test/unit.
//
// Почему init(): @scure/* и @noble/* версии 2 — только ES-модули. В Electron 28
// внутри Node 18.18, и require() ES-модуля там падает с ERR_REQUIRE_ESM
// (проверено запуском electron с ELECTRON_RUN_AS_NODE=1). import() работает и
// там, и в Node 22, поэтому библиотеки грузятся один раз асинхронно, а все
// функции после init() синхронные.

'use strict';

// Случайность — только из копии src/vault/keys/entropy.js (её кладёт
// desktop/prepare.js). Одна точка получения байтов на весь проект: исправление
// или ужесточение самопроверки в src/ доходит и до ключей, созданных здесь.
const { secureRandom } = require('./vendor/entropy.js');

const ETH_PATH = "m/44'/60'/0'/0/0";

let L = null;
let loading = null;

async function init() {
  if (L) return;
  if (!loading) {
    loading = Promise.all([
      import('@scure/bip39'),
      import('@scure/bip39/wordlists/english.js'),
      import('@scure/bip32'),
      import('@noble/curves/secp256k1.js'),
      import('@noble/hashes/sha3.js'),
      import('@noble/hashes/sha2.js'),
      import('@noble/hashes/legacy.js'),
      import('@scure/base'),
    ]).then(([bip39, en, bip32, curves, sha3, sha2, legacy, base]) => {
      const wordlist = en.wordlist;
      L = {
        entropyToMnemonic: bip39.entropyToMnemonic,
        validate: bip39.validateMnemonic,
        toSeed: bip39.mnemonicToSeedSync,
        wordlist,
        wordset: new Set(wordlist),
        HDKey: bip32.HDKey,
        secp256k1: curves.secp256k1,
        keccak_256: sha3.keccak_256,
        sha256: sha2.sha256,
        ripemd160: legacy.ripemd160,
        bech32: base.bech32,
      };
    }).catch((e) => { loading = null; throw e; });
  }
  await loading;
}

function lib() {
  if (!L) throw new Error('seeds.js: библиотеки не загружены — сначала await init()');
  return L;
}

const hex = (b) => Buffer.from(b).toString('hex');

// Та же нормализация, что в src/vault/keys/keys.js: регистр и любые пробелы
// (включая неразрывные из копирования) не делают фразу «другой».
function normalizeMnemonic(phrase) {
  return String(phrase == null ? '' : phrase).trim().toLowerCase().replace(/\s+/g, ' ');
}

const wordsOf = (phrase) => {
  const n = normalizeMnemonic(phrase);
  return n ? n.split(' ') : [];
};

// Индексы слов не из словаря BIP-39 — по ним пульт подсвечивает опечатку.
function badWords(phrase) {
  const { wordset } = lib();
  const out = [];
  wordsOf(phrase).forEach((w, i) => { if (!wordset.has(w)) out.push(i); });
  return out;
}

// Причина, по которой фраза не годится, по-русски; null — фраза в порядке.
// Порядок проверок важен для человека: сначала число слов, потом словарь, и
// только потом контрольная сумма — «контрольная сумма не сходится» при
// опечатке в слове ничего не объясняет.
// lengths — допустимые длины: ключи Ethereum приложения — 12 или 24 слова;
// чужой кошелёк BTC/LTC при входе может быть и 15, 18, 21 слово.
const ETH_LENGTHS = Object.freeze([12, 24]);
const ANY_LENGTHS = Object.freeze([12, 15, 18, 21, 24]);
function describeMnemonicError(phrase, lengths = ETH_LENGTHS) {
  const { validate, wordlist } = lib();
  const words = wordsOf(phrase);
  if (!words.length) return 'пустая секретная фраза';
  if (!lengths.includes(words.length))
    return `в фразе ${words.length} слов — нужно ${lengths.join(', ').replace(/, (\d+)$/, ' или $1')}`;
  const bad = badWords(phrase);
  if (bad.length)
    return 'слова не из словаря BIP-39: ' + bad.map(i => `№${i + 1} «${words[i]}»`).join(', ');
  if (!validate(words.join(' '), wordlist))
    return 'контрольная сумма не сходится — слова переставлены местами или одно заменено другим словом из словаря';
  return null;
}

function validateMnemonic(phrase) {
  return describeMnemonicError(phrase) === null;
}

// Словарь BIP-39 (2048 слов) — окну фраз, для подсветки слов при вводе.
// Копия: получатель не испортит словарь, по которому проверяет главный процесс.
function wordlist() {
  return lib().wordlist.slice();
}

/* Разбор введённых слов для окна фраз (поля сетки, по слову в поле): номера
   с 1 слов не из словаря и сходится ли контрольная сумма. Пустое поле — «ещё
   не заполнено», а не ошибка словаря. checksum считается только у полной
   фразы из 12 или 24 слов словаря; ok — только когда она сошлась. */
function inspectWords(words, lengths = ETH_LENGTHS) {
  const { wordset, validate, wordlist: list } = lib();
  const ws = (Array.isArray(words) ? words : []).map(normalizeMnemonic);
  const bad = [];
  ws.forEach((w, i) => { if (w && !wordset.has(w)) bad.push(i + 1); });
  const full = lengths.includes(ws.length) && ws.every(w => wordset.has(w));
  const checksum = full && validate(ws.join(' '), list);
  return { ok: checksum, bad, checksum };
}

function assertMnemonic(phrase, lengths = ETH_LENGTHS) {
  const why = describeMnemonicError(phrase, lengths);
  if (why) throw new Error('Фраза не принята: ' + why);
  return normalizeMnemonic(phrase);
}

// Фраза Ethereum: 12 слов (128 бит) или 24 (256 бит). Других вариантов нет —
// постороннее число раньше молча превращалось в 12 слов.
function generateEthMnemonic(words) {
  const n = Number(words);
  if (n !== 12 && n !== 24) throw new Error('число слов должно быть 12 или 24');
  const { entropyToMnemonic, wordlist } = lib();
  const ent = secureRandom(n === 24 ? 32 : 16);
  try { return entropyToMnemonic(ent, wordlist); } finally { ent.fill(0); }
}

// EIP-55: регистр букв адреса несёт контрольную сумму — опечатку в адресе,
// скопированном отсюда, кошелёк получателя заметит.
function toChecksumAddress(addrHex) {
  const { keccak_256 } = lib();
  const lower = String(addrHex).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(lower)) throw new Error('адрес должен быть 20 байт в hex');
  const h = keccak_256(Buffer.from(lower, 'ascii'));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const nib = (h[i >> 1] >> (i % 2 ? 0 : 4)) & 0xf;
    out += nib >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

// Ключ Ethereum из фразы: тот же путь и та же схема, что у MetaMask и ethers,
// поэтому фраза, записанная здесь, восстанавливается в любом кошельке.
// lengths: ключи, созданные приложением, — 12 или 24 слова; при едином
// восстановлении чужая фраза бывает и 15, 18, 21 слово (как в MetaMask).
function ethFromMnemonic(phrase, lengths = ETH_LENGTHS) {
  const p = assertMnemonic(phrase, lengths);
  const { toSeed, HDKey, secp256k1, keccak_256 } = lib();
  const seed = toSeed(p);
  try {
    const hd = HDKey.fromMasterSeed(seed).derive(ETH_PATH);
    if (!hd.privateKey) throw new Error('не удалось вывести ключ по пути ' + ETH_PATH);
    const pub = secp256k1.getPublicKey(hd.privateKey, false);       // 65 байт, 0x04‖X‖Y
    const address = toChecksumAddress(hex(keccak_256(pub.subarray(1)).subarray(-20)));
    return { address, privateKey: '0x' + hex(hd.privateKey) };
  } finally { seed.fill(0); }
}

// Фраза владельца UTXO-сейфа — 12 или 24 слова (по умолчанию 24), английский
// словарь, как в scripts/vault_new.js (--words 12|24); обе длины подходят к
// vault_new --mnemonic-file.
function generateUtxoMnemonic(n = 24) {
  if (n !== 12 && n !== 24) throw new Error('фраза UTXO — 12 или 24 слова');
  const { entropyToMnemonic, wordlist } = lib();
  const ent = secureRandom(n === 24 ? 32 : 16);
  try { return entropyToMnemonic(ent, wordlist); } finally { ent.fill(0); }
}

// Отпечаток мастер-ключа BIP32 (8 hex) — тот же, что пишет в дескриптор
// src/vault/keys/keys.js. По нему человек опознаёт фразу, не показывая её:
// «записанная на бумаге фраза — та же, что в сейфе».
function utxoFingerprint(phrase) {
  const p = assertMnemonic(phrase);
  const { toSeed, HDKey } = lib();
  const seed = toSeed(p);
  try {
    return (HDKey.fromMasterSeed(seed).fingerprint >>> 0).toString(16).padStart(8, '0');
  } finally { seed.fill(0); }
}

// Кошелёк для приёма BTC и LTC: адреса «родные segwit» (BIP84), v0, P2WPKH:
//   BTC  m/84'/0'/0'/0/N  → bc1q…
//   LTC  m/84'/2'/0'/0/N  → ltc1q…
// Без пароля к фразе. Тот же адрес получится при восстановлении в Electrum
// (BTC), Electrum-LTC и Sparrow — это и проверяется перед тем, как пользоваться.
const WALLET_COINS = Object.freeze([
  { id: 'btc', hrp: 'bc', coinType: 0 },
  { id: 'ltc', hrp: 'ltc', coinType: 2 },
]);
function walletAddresses(phrase, count = 1) {
  const p = assertMnemonic(phrase);
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('число адресов: от 1 до 20');
  const { toSeed, HDKey, sha256, ripemd160, bech32 } = lib();
  const seed = toSeed(p);
  try {
    const master = HDKey.fromMasterSeed(seed);
    const out = {};
    for (const c of WALLET_COINS) {
      out[c.id] = Array.from({ length: count }, (_, i) => {
        const key = master.derive(`m/84'/${c.coinType}'/0'/0/${i}`);
        const h160 = ripemd160(sha256(key.publicKey));
        return bech32.encode(c.hrp, [0, ...bech32.toWords(h160)]);
      });
    }
    return out;
  } finally { seed.fill(0); }
}

// Фраза кошелька — 12 или 24 слова (как у ключа Ethereum), из того же источника
// случайности, что и остальные. 12 слов — 128 бит, 24 — 256 бит.
function generateWalletMnemonic(words = 12) { return generateEthMnemonic(words); }

module.exports = {
  init, ETH_PATH,
  walletAddresses, generateWalletMnemonic, WALLET_COINS,
  normalizeMnemonic, validateMnemonic, badWords, describeMnemonicError, ETH_LENGTHS, ANY_LENGTHS,
  wordlist, inspectWords,
  generateEthMnemonic, ethFromMnemonic, toChecksumAddress,
  generateUtxoMnemonic, utxoFingerprint,
};
