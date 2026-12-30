// НАСТОЛЬНЫЙ ПУЛЬТ: секретные фразы (desktop/lib/seeds.js).
//
// Генерация ключей живёт только в настольной версии, поэтому ошибка здесь —
// это ключ, который не восстанавливается в другом кошельке, или фраза
// UTXO-сейфа, которую не примет vault_new. Проверяется:
//   * ключ Ethereum по фразе совпадает с известными векторами (Hardhat, BIP-39);
//   * 12/24 слова и ничего другого;
//   * опечатка и перестановка слов отличаются и называются по-человечески;
//   * фраза UTXO — 24 слова, тот же отпечаток мастер-ключа, что у keys.js;
//   * случайность идёт через копию src/vault/keys/entropy.js, и копия не отстала.

require('../finish.js');
require('../../desktop/lib/webcrypto.js');                       // тест сам зовёт библиотеку, а ей в Node 18 из Electron нужен генератор
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

const ROOT = path.join(__dirname, '..', '..');
const SRC_ENTROPY = path.join(ROOT, 'src', 'vault', 'keys', 'entropy.js');
const VENDOR = path.join(ROOT, 'desktop', 'lib', 'vendor', 'entropy.js');
const SEEDS = path.join(ROOT, 'desktop', 'lib', 'seeds.js');

const HARDHAT = 'test test test test test test test test test test test junk';
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

(async () => {
  console.log('══ 0. копия генератора случайности ══\n');
  // Копию кладёт desktop/prepare.js; в свежем клоне её нет (desktop/lib/vendor/
  // в .gitignore) — делаем её сами тем же скриптом, а не пропускаем проверку.
  if (!fs.existsSync(VENDOR)) {
    try { execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe' }); }
    catch (e) { say(false, 'desktop/prepare.js отработал', String(e.stderr || e.message)); }
  }
  if (!fs.existsSync(VENDOR)) {
    say(false, 'копия entropy.js существует', 'запустите: node desktop/prepare.js');
    console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
    process.exit(1);
  }
  say(Buffer.compare(fs.readFileSync(VENDOR), fs.readFileSync(SRC_ENTROPY)) === 0,
      'desktop/lib/vendor/entropy.js совпадает с src/vault/keys/entropy.js байт в байт',
      'если нет — запустите node desktop/prepare.js');

  const src = fs.readFileSync(SEEDS, 'utf8');
  const code = src.replace(/\/\/.*$/gm, '');
  say(/require\('\.\/vendor\/entropy\.js'\)/.test(code) && !/randomBytes|getRandomValues|generateMnemonic\(/.test(code),
      'seeds.js берёт байты только из копии entropy.js (randomBytes и generateMnemonic напрямую не зовёт)');

  console.log('\n══ 1. до init() функции честно отказывают ══\n');
  {
    delete require.cache[require.resolve(SEEDS)];
    const fresh = require(SEEDS);
    const e = throws(() => fresh.generateEthMnemonic(12));
    say(!!e && /init\(\)/.test(e.message), 'вызов до init() — понятная ошибка, а не TypeError', e && e.message);
  }

  const seeds = require(SEEDS);
  await seeds.init();

  console.log('\n══ 2. известные векторы Ethereum (m/44\'/60\'/0\'/0/0) ══\n');
  {
    const a = seeds.ethFromMnemonic(HARDHAT);
    say(a.address === '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'Hardhat: адрес в EIP-55', a.address);
    say(a.privateKey === '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', 'Hardhat: приватный ключ');
    const b = seeds.ethFromMnemonic(ABANDON);
    say(b.address === '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', 'BIP-39 «abandon … about»: адрес', b.address);
    say(b.privateKey === '0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727', 'BIP-39 «abandon … about»: ключ');
    const c = seeds.ethFromMnemonic('  TEST test test test test test test test test test\ttest   junk ');
    say(c.address === a.address, 'регистр, табуляция и неразрывные пробелы не меняют ключ');
    say(seeds.toChecksumAddress('0x52908400098527886e0f7030069857d2e4169ee7') === '0x52908400098527886E0F7030069857D2E4169EE7',
        'EIP-55: вектор из спецификации (все буквы заглавные)');
    say(seeds.toChecksumAddress('0xde709f2102306220921060314715629080e2fb77') === '0xde709f2102306220921060314715629080e2fb77',
        'EIP-55: вектор из спецификации (все строчные)');
  }

  console.log('\n══ 3. генерация Ethereum: только 12 или 24 слова ══\n');
  {
    const m12 = seeds.generateEthMnemonic(12), m24 = seeds.generateEthMnemonic(24);
    say(m12.split(' ').length === 12 && seeds.validateMnemonic(m12), '12 слов, проходит проверку');
    say(m24.split(' ').length === 24 && seeds.validateMnemonic(m24), '24 слова, проходит проверку');
    say(seeds.generateEthMnemonic(12) !== m12, 'две генерации дают разные фразы');
    const k = seeds.ethFromMnemonic(m24);
    say(/^0x[0-9a-fA-F]{40}$/.test(k.address) && /^0x[0-9a-f]{64}$/.test(k.privateKey), 'из новой фразы выводится ключ');
    for (const bad of [15, 18, 0, -12, '12abc', undefined, null, 12.5]) {
      const e = throws(() => seeds.generateEthMnemonic(bad));
      say(!!e && /12 или 24/.test(e.message), `отказ на ${JSON.stringify(bad)}`);
    }
  }

  console.log('\n══ 4. проверка фразы и подсветка опечаток ══\n');
  {
    say(seeds.validateMnemonic(HARDHAT) && seeds.badWords(HARDHAT).length === 0, 'верная фраза: проходит, плохих слов нет');
    const typo = HARDHAT.replace(/junk$/, 'junc').replace(/^test/, 'tset');
    say(!seeds.validateMnemonic(typo), 'опечатка: фраза не проходит');
    say(JSON.stringify(seeds.badWords(typo)) === '[0,11]', 'опечатка: badWords указывает слова №1 и №12', JSON.stringify(seeds.badWords(typo)));
    const why = seeds.describeMnemonicError(typo);
    say(/словаря/.test(why) && /«tset»/.test(why) && /«junc»/.test(why), 'опечатка: объяснение называет слова', why);

    const swapped = HARDHAT.split(' '); [swapped[10], swapped[11]] = [swapped[11], swapped[10]];
    const sw = swapped.join(' ');
    say(!seeds.validateMnemonic(sw) && seeds.badWords(sw).length === 0, 'перестановка: все слова из словаря, но фраза не проходит');
    say(/контрольная сумма/.test(seeds.describeMnemonicError(sw)), 'перестановка: объяснение — контрольная сумма', seeds.describeMnemonicError(sw));

    say(/13 слов/.test(seeds.describeMnemonicError(HARDHAT + ' test')), '13 слов: названо число слов');
    say(/пустая/.test(seeds.describeMnemonicError('   ')), 'пустая фраза названа пустой');
    say(seeds.badWords('').length === 0 && seeds.badWords(null).length === 0, 'badWords на пустом — пустой список');
    const e = throws(() => seeds.ethFromMnemonic(sw));
    say(!!e && /не принята/.test(e.message), 'ethFromMnemonic на неверной фразе — отказ, а не «какой-то» ключ');
    // 15 слов с верной контрольной суммой — валидны по BIP-39, но не для пульта
    const m15 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon address';
    say(!seeds.validateMnemonic(m15) && /12 или 24/.test(seeds.describeMnemonicError(m15)), '15 слов отвергнуты, даже с верной контрольной суммой');
  }

  console.log('\n══ 5. фраза UTXO-сейфа ══\n');
  {
    const u = seeds.generateUtxoMnemonic();
    say(u.split(' ').length === 24 && seeds.validateMnemonic(u), '24 слова, проходит проверку');
    say(seeds.generateUtxoMnemonic() !== u, 'две генерации дают разные фразы');
    const f1 = seeds.utxoFingerprint(u), f2 = seeds.utxoFingerprint(u.toUpperCase());
    say(/^[0-9a-f]{8}$/.test(f1) && f1 === f2, 'отпечаток: 8 hex, детерминирован и не зависит от регистра', f1);
    say(seeds.utxoFingerprint(seeds.generateUtxoMnemonic()) !== f1, 'другая фраза — другой отпечаток');
    say(seeds.utxoFingerprint(ABANDON) === '73c5da0a', 'отпечаток «abandon … about» — известный 73c5da0a', seeds.utxoFingerprint(ABANDON));
    // Фраза обязана подходить сейфу: её принимает тот же код, что у vault_new,
    // и отпечаток совпадает с тем, что попадёт в дескриптор.
    const { deriveAuthKey } = require(path.join(ROOT, 'src', 'vault', 'keys', 'keys.js'));
    for (const net of ['btc-mainnet', 'ltc-mainnet', 'btc-regtest']) {
      const k = deriveAuthKey(u, net);
      say(k.fingerprint === f1, `keys.js принимает фразу (${net}), отпечаток тот же`);
    }
  }

  console.log('\n══ 5а. кошелёк BTC и LTC ══\n');
  {
    const AB = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const a = seeds.walletAddresses(AB, 3);
    say(a.btc[0] === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'образец BIP84 из спецификации: первый адрес BTC совпадает');
    say(a.btc.length === 3 && a.ltc.length === 3 && a.btc.every(x => /^bc1q[a-z0-9]{38}$/.test(x)) && a.ltc.every(x => /^ltc1q[a-z0-9]{38}$/.test(x)), 'три адреса BTC (bc1q…) и три LTC (ltc1q…), нужной длины');
    say(new Set([...a.btc, ...a.ltc]).size === 6, 'все шесть адресов разные');
    // независимая реализация: btc-signet и сетевые параметры проекта
    const bip39 = require('@scure/bip39'), { wordlist: wl } = require('@scure/bip39/wordlists/english.js');
    const { HDKey } = require('@scure/bip32'), btcs = require('@scure/btc-signer');
    const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
    let same = 0, total = 0, first = '';
    for (let i = 0; i < 100; i++) {
      const ph = bip39.generateMnemonic(wl, i % 2 ? 128 : 256), r = seeds.walletAddresses(ph, 2);
      const m = HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(ph));
      for (const [id, coin, net] of [['btc', 0, 'btc-mainnet'], ['ltc', 2, 'ltc-mainnet']])
        for (let k = 0; k < 2; k++) { total++; const want = btcs.p2wpkh(m.derive(`m/84'/${coin}'/0'/0/${k}`).publicKey, NETWORKS[net]).address; if (r[id][k] === want) same++; else if (!first) first = `${id}[${k}] ${r[id][k]} ≠ ${want}`; }
    }
    say(same === total, `адреса совпадают с независимой реализацией (${same} из ${total}: BTC и LTC, 12 и 24 слова)`, first);
    const w12 = seeds.generateWalletMnemonic(), w24 = seeds.generateWalletMnemonic(24);
    say(w12.split(' ').length === 12 && w24.split(' ').length === 24 && seeds.validateMnemonic(w12) && seeds.validateMnemonic(w24), 'фраза кошелька: по умолчанию 12 слов, можно 24; контрольная сумма верна');
    say(!!throws(() => seeds.generateWalletMnemonic(15)) && !!throws(() => seeds.generateWalletMnemonic(18)), 'другое число слов — отказ');
    const bad = [() => seeds.walletAddresses('abandon abandon about'), () => seeds.walletAddresses(AB, 0), () => seeds.walletAddresses(AB, 21), () => seeds.walletAddresses(AB, 1.5)];
    say(bad.every(fn => !!throws(fn)), 'плохая фраза или число адресов вне 1–20 — отказ');
  }

  console.log('\n══ 6. сломанный генератор — ключа нет ══\n');
  {
    // Генератор ломается намеренно: ожидается отказ, а не тихий слабый ключ.
    const real = crypto.randomBytes;
    crypto.randomBytes = (n) => Buffer.alloc(n, 0);
    delete require.cache[require.resolve(VENDOR)];
    delete require.cache[require.resolve(SEEDS)];
    try {
      const broken = require(SEEDS);
      await broken.init();
      const e1 = throws(() => broken.generateEthMnemonic(12));
      say(!!e1 && e1.code === 'DEGENERATE', 'фраза Ethereum на нулевом генераторе не создаётся', e1 && e1.message);
      const e2 = throws(() => broken.generateUtxoMnemonic());
      say(!!e2 && e2.code === 'DEGENERATE', 'фраза UTXO на нулевом генераторе не создаётся', e2 && e2.message);
    } finally {
      crypto.randomBytes = real;
      delete require.cache[require.resolve(VENDOR)];
      delete require.cache[require.resolve(SEEDS)];
    }
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
