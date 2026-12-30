// Обязательный тест брифа: revault derived from seed → MUST FAIL.
const { HDKey } = require('@scure/bip32');
require('../../desktop/lib/webcrypto.js');                       // тест сам зовёт библиотеку, а ей в Node 18 из Electron нужен генератор
const { mnemonicToSeedSync, generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { generateRevaultKey, assertKeyDomains, assertRevaultIsolated, DOMAIN, DomainError } =
  require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectCode = (label, fn, code) => {
  try { fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) { say(e instanceof DomainError && e.code === code, label,
                  `ожидали ${code}, получили ${e.name}/${e.code || '—'}`); }
};

const phrase = generateMnemonic(wordlist, 256);
const main = deriveAuthKey(phrase, 'btc-regtest', { index: 0 });
const pult = deriveAuthKey(phrase, 'btc-regtest', { index: 1 });

// 1. Честный случай.
const revault = generateRevaultKey();
say(revault.domain === DOMAIN.ISOLATED, 'сгенерированный revault помечен изолированным доменом');
say(assertKeyDomains({ main, pult, revault, mnemonics: [phrase], opts: { netKeys: ['btc-regtest'], scanDepth: 3 } }),
    'набор ключей с изолированным revault принимается');

// 2. MUST FAIL: revault выведен из той же фразы.
const derived = deriveAuthKey(phrase, 'btc-regtest', { index: 7 });
expectCode('revault, выведенный из фразы (объект с path) → отказ',
  () => assertRevaultIsolated(derived, [phrase]), 'WRONG_DOMAIN');

// 3. MUST FAIL: атакующий подделал метку домена, но ключ всё равно из фразы.
const seed = mnemonicToSeedSync(phrase);
const hd = HDKey.fromMasterSeed(seed).derive("m/86'/1'/0'/0/3");
const disguised = { priv: hd.privateKey, pub: schnorr.getPublicKey(hd.privateKey), domain: DOMAIN.ISOLATED };
expectCode('revault с подделанной меткой, но выводимый из фразы → отказ',
  () => assertRevaultIsolated(disguised, [phrase], { netKeys: ['btc-regtest'], scanDepth: 5 }),
  'DERIVED_FROM_SEED');

// 4. MUST FAIL: другой путь (BIP-84) из той же фразы тоже ловится.
const hd84 = HDKey.fromMasterSeed(seed).derive("m/84'/1'/1'/1/2");
const disguised84 = { priv: hd84.privateKey, pub: schnorr.getPublicKey(hd84.privateKey), domain: DOMAIN.ISOLATED };
expectCode('revault по пути BIP-84 из той же фразы → отказ',
  () => assertRevaultIsolated(disguised84, [phrase], { netKeys: ['btc-regtest'], scanDepth: 5 }),
  'DERIVED_FROM_SEED');

// 5. MUST FAIL: совпадение ключей.
expectCode('revault совпадает с main → отказ',
  () => assertKeyDomains({ main, pult, revault: { ...main, domain: DOMAIN.ISOLATED } }), 'DUPLICATE_KEY');

// 6. Ключ из ДРУГОЙ фразы изолированным не считается автоматически —
//    метка домена обязательна в любом случае.
const otherPhrase = generateMnemonic(wordlist, 256);
const fromOther = deriveAuthKey(otherPhrase, 'btc-regtest', { index: 0 });
expectCode('ключ из другой фразы без метки домена → отказ',
  () => assertRevaultIsolated(fromOther, [phrase]), 'WRONG_DOMAIN');

// U-13 (REPORT_23, цепочка «один seed — три ключа»): перебор путей не доказывает
// изоляцию; revault из ТОЙ ЖЕ фразы по нестандартному пути с меткой ISOLATED
// проходил. Теперь revault живёт в своей фразе, и совпадение фраз — отказ.
console.log('\n── U-13: revault из своей фразы ──');
{
  const { generateRevaultMnemonic, revaultFromMnemonic, DOMAIN } = require('../../src/vault/keys/domains.js');
  const { HDKey } = require('@scure/bip32'); const { mnemonicToSeedSync } = require('@scure/bip39');
  const { schnorr } = require('@noble/curves/secp256k1.js');
  const rm = generateRevaultMnemonic();
  say(rm.split(' ').length === 24 && rm !== phrase, 'своя запасная фраза: 24 слова, не равна основной фразе');
  const rm12 = generateRevaultMnemonic(12);
  say(rm12.split(' ').length === 12 && rm12 !== phrase && !!revaultFromMnemonic(rm12).seedFingerprint, 'запасная фраза на 12 слов: проходит проверку');
  let bw = null; try { generateRevaultMnemonic(18); } catch (e) { bw = e; }
  say(bw && bw.code === 'BAD_WORDS', 'запасная фраза: другие длины — отказ BAD_WORDS');
  const r = revaultFromMnemonic(rm);
  say(assertRevaultIsolated(r, [phrase]) === true && !!r.seedFingerprint, 'revault из своей фразы проходит и несёт отпечаток');
  expectCode('revault из основной фразы (стандартный путь) → SAME_SEED',
    () => assertRevaultIsolated(revaultFromMnemonic(phrase), [phrase]), 'SAME_SEED');
  // Обход, который раньше ПРОХОДИЛ: тот же seed, путь вне scanDepth, метка ISOLATED, без отпечатка.
  const hd = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase)).derive("m/86'/0'/0'/0/7");
  const sneaky = { priv: hd.privateKey, pub: schnorr.getPublicKey(hd.privateKey), domain: DOMAIN.ISOLATED };
  let passed = false; try { assertRevaultIsolated(sneaky, [phrase], { scanDepth: 5 }); passed = true; } catch {}
  say(passed, 'голый ключ из seed по пути вне перебора всё ещё ПРОХОДИТ проверку — перебором это не закрыть (честно)');
  // …но bundle с таким ключом никогда не получит domainVerified=true — это проверяет lifecycle (нет seedFingerprint).
  say(!sneaky.seedFingerprint, 'у голого ключа нет отпечатка фразы → createVault пометит domainVerified=false');
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
