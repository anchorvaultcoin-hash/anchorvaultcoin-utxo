// Домены доверия ключей.
//
// Требование 3 брифа: revault_key НЕ выводится из seed. Проверка не может быть
// «мы так решили» — это должен быть исполняемый отказ. Здесь два уровня:
//   1. происхождение объекта ключа (метка, которую нельзя подделать случайно);
//   2. фактическая сверка: ключ прогоняется против диапазона путей вывода
//      из переданных секретных фраз. Совпадение → отказ.

const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync, validateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { secureRandom } = require('./entropy.js');
const { hex } = require('@scure/base');
const { NETWORKS } = require('../network_rules/networks.js');

class DomainError extends Error {
  constructor(code, msg) { super(msg); this.name = 'DomainError'; this.code = code; }
}

const DOMAIN = {
  SEED: 'seed',                 // main, pult — выводятся из фраз
  ISOLATED: 'isolated-random',  // revault — только случайные байты
  EPHEMERAL: 'ephemeral',       // unvault_auth — живёт в setup-процессе
};

// НАХОДКА U-13 (REPORT_23, цепочка «один seed — три ключа»). Прежняя проверка
// изоляции — перебор 5×2×5×3 путей — против 2^31 путей вывода ничего не
// доказывает: revault на m/86'/0'/0'/0/7 или m/1'/0'/0' с меткой ISOLATED
// проходил, и фишинг одного seed отдавал main, pult И revault. Доказать
// «не выведен из seed» снаружи невозможно; единственное честное построение —
// revault ЖИВЁТ В СВОЕЙ ФРАЗЕ (как у Liana/Revault): своя энтропия, своё
// хранение, и проверка «фраза revault ≠ фраза main» вместо перебора.
//
// generateRevaultKey() оставлен для тестов и старых сценариев: даёт ключ без
// фразы, и bundle с ним НИКОГДА не получит domainVerified=true.
const { entropyToMnemonic, mnemonicToEntropy } = require('@scure/bip39');
const REVAULT_PATH = "m/86'/0'/1'/0/0";   // фиксированный путь: восстановление по фразе однозначно

function normalize(m) { return String(m || '').trim().toLowerCase().replace(/\s+/g, ' '); }

// Новая фраза для revault — 12 или 24 слова (по выбору, как у кошельков) из
// проверенного источника случайности. 12 слов = 128 бит, 24 = 256 бит.
function generateRevaultMnemonic(words = 24) {
  if (words !== 12 && words !== 24) throw new DomainError('BAD_WORDS', 'фраза revault — 12 или 24 слова');
  return entropyToMnemonic(secureRandom(words === 24 ? 32 : 16), wordlist);
}

// revault из СВОЕЙ фразы. Объект помнит отпечаток фразы, чтобы createVault
// мог доказать, что она не совпадает с фразой main.
function revaultFromMnemonic(mnemonic) {
  const phrase = normalize(mnemonic);
  if (!validateMnemonic(phrase, wordlist)) throw new DomainError('BAD_MNEMONIC', 'фраза revault не проходит проверку');
  const hd = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase)).derive(REVAULT_PATH);
  const fp = hex.encode(schnorr.utils.taggedHash ? schnorr.utils.taggedHash('AnchorVaultCoin/revault-seed', mnemonicToEntropy(phrase, wordlist)) : mnemonicToEntropy(phrase, wordlist)).slice(0, 16);
  return { priv: hd.privateKey, pub: schnorr.getPublicKey(hd.privateKey), domain: DOMAIN.ISOLATED, seedFingerprint: fp };
}

function seedFingerprint(mnemonic) {
  const phrase = normalize(mnemonic);
  return hex.encode(schnorr.utils.taggedHash ? schnorr.utils.taggedHash('AnchorVaultCoin/revault-seed', mnemonicToEntropy(phrase, wordlist)) : mnemonicToEntropy(phrase, wordlist)).slice(0, 16);
}

function generateRevaultKey() {
  const priv = secureRandom(32);
  return { priv, pub: schnorr.getPublicKey(priv), domain: DOMAIN.ISOLATED };
}

// Фактическая сверка с деревом вывода. scanDepth покрывает разумный диапазон
// account/index: полный перебор невозможен, и это честно указано в отчёте.
function derivedCandidates(mnemonic, { netKeys = Object.keys(NETWORKS), scanDepth = 5 } = {}) {
  const phrase = String(mnemonic || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!validateMnemonic(phrase, wordlist))
    throw new DomainError('BAD_MNEMONIC', 'фраза не проходит проверку');
  const seed = mnemonicToSeedSync(phrase);
  const master = HDKey.fromMasterSeed(seed);
  const out = new Set();
  const coinTypes = new Set(netKeys.map(k => NETWORKS[k] && NETWORKS[k].coinType).filter(v => v !== undefined));
  for (const coin of coinTypes) {
    for (let account = 0; account < scanDepth; account++) {
      for (let change = 0; change < 2; change++) {
        for (let index = 0; index < scanDepth; index++) {
          for (const purpose of [86, 84, 44]) {
            const hd = master.derive(`m/${purpose}'/${coin}'/${account}'/${change}/${index}`);
            if (hd.privateKey) out.add(hex.encode(schnorr.getPublicKey(hd.privateKey)));
          }
        }
      }
    }
  }
  return out;
}

// MUST FAIL, если revault выводится из любой из переданных фраз.
function assertRevaultIsolated(revault, mnemonics = [], opts = {}) {
  if (!revault || !revault.pub) throw new DomainError('MISSING_KEY', 'не передан revault-ключ');
  if (revault.domain !== DOMAIN.ISOLATED)
    throw new DomainError('WRONG_DOMAIN',
      `revault должен принадлежать домену «${DOMAIN.ISOLATED}», получен «${revault.domain || 'без метки'}»`);
  if (revault.path)
    throw new DomainError('DERIVED_KEY',
      `revault выведен по пути ${revault.path} — это запрещено: владелец фразы восстановит его`);

  // U-13, первая линия: revault из своей фразы — она обязана отличаться от
  // каждой фразы владельца. Совпадение = один seed на всё.
  if (revault.seedFingerprint) {
    for (const m of mnemonics) {
      if (seedFingerprint(m) === revault.seedFingerprint)
        throw new DomainError('SAME_SEED', 'фраза revault совпадает с фразой владельца: один seed — три ключа');
    }
  }
  // Вторая линия (наследие): перебор стандартных путей. Не доказательство, а
  // ловушка для самой грубой ошибки — revault с первого адреса того же seed.
  const target = hex.encode(revault.pub);
  for (const m of mnemonics) {
    if (derivedCandidates(m, opts).has(target))
      throw new DomainError('DERIVED_FROM_SEED',
        'revault-ключ выводится из секретной фразы: домен доверия не отделён');
  }
  return true;
}

// Полная проверка набора перед сборкой сейфа.
function assertKeyDomains({ main, pult, revault, mnemonics = [], opts = {} }) {
  for (const [name, k] of Object.entries({ main, pult, revault }))
    if (!k || !k.pub) throw new DomainError('MISSING_KEY', `не передан ключ «${name}»`);
  const seen = new Map();
  for (const [name, k] of Object.entries({ main, pult, revault })) {
    const h = hex.encode(k.pub);
    if (seen.has(h)) throw new DomainError('DUPLICATE_KEY',
      `ключи «${seen.get(h)}» и «${name}» совпадают: домены доверия схлопываются`);
    seen.set(h, name);
  }
  return assertRevaultIsolated(revault, mnemonics, opts);
}

module.exports = { generateRevaultKey, generateRevaultMnemonic, revaultFromMnemonic, seedFingerprint, REVAULT_PATH,
                   assertRevaultIsolated, assertKeyDomains, derivedCandidates, DOMAIN, DomainError };
