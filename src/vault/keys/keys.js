// Ключи сейфа. Здесь два правила, нарушение которых ломает всю модель.
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync, validateMnemonic, generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { secureRandom } = require('./entropy.js');
const { NETWORKS } = require('../network_rules/networks.js');

class KeyError extends Error { constructor(code,msg){super(msg);this.name='KeyError';this.code=code;} }

// ПРАВИЛО 1. main и recovery обязаны происходить из РАЗНЫХ секретных фраз.
// Вся модель держится на том, что кража одной сущности недостаточна.
// Один seed на оба ключа означает, что кража этого seed забирает оба сразу,
// и сейф превращается в обычный кошелёк с лишними шагами.
//
// ПРАВИЛО 2. Ключ burn НИКОГДА не выводится из секретной фразы.
// Если его можно вывести заново — «уничтожение ключа» ничего не значит:
// владелец фразы восстановит его и потратит лист 4 на любой адрес.
// Только случайные байты, только в памяти, только один раз.

function masterOf(mnemonic, netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new KeyError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const phrase = String(mnemonic || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!phrase) throw new KeyError('EMPTY_MNEMONIC', 'пустая секретная фраза');
  if (!validateMnemonic(phrase, wordlist))
    throw new KeyError('BAD_MNEMONIC', 'фраза не проходит проверку — возможна опечатка в слове');
  return { net, master: HDKey.fromMasterSeed(mnemonicToSeedSync(phrase)) };
}
function keyAt(master, net, path, compressed) {
  const hd = master.derive(path);
  if (!hd.privateKey) throw new KeyError('DERIVE_FAILED', `не удалось вывести ключ по пути ${path}`);
  // Отпечаток мастер-ключа нужен дескриптору: без него восстановление из фразы
  // умеет только НАБЛЮДАТЬ, а вывести ключ для подписи — нет.
  const fingerprint = (master.fingerprint >>> 0).toString(16).padStart(8, '0');
  return { priv: hd.privateKey, pub: compressed ? secp256k1.getPublicKey(hd.privateKey, true) : schnorr.getPublicKey(hd.privateKey), path,
           coinType: net.coinType, fingerprint, origin: `${fingerprint}${path.slice(1)}` };
}

// Ключи прежнего вида сейфа (Taproot).
function deriveAuthKey(mnemonic, netKey, { account = 0, index = 0 } = {}) {
  const { net, master } = masterOf(mnemonic, netKey);

  // BIP-86: путь для taproot-ключей. coinType разделяет сети —
  // одна фраза даёт РАЗНЫЕ ключи в BTC и LTC, и это защита:
  // компрометация ключа в одной сети не трогает другую.
  const path = `m/86'/${net.coinType}'/${account}'/0/${index}`;
  return keyAt(master, net, path, false);
}

// КЛЮЧИ НЫНЕШНЕГО ВИДА СЕЙФА (P2WSH): на каждый уровень цепочки отмен — свои main, pult и late.
// Путь — BIP-48 с веткой 2' (P2WSH): m/48'/монета'/счёт'/2'/ветка/уровень. Такие же пути умеют выводить холодные
// кошельки, поэтому сейф останется тем же, когда main однажды переедет на устройство. late — тот же счёт, что main,
// но другая ветка: в одном скрипте ключ не может стоять дважды.
const VAULT_BRANCH = Object.freeze({ main: "0'/2'/0", late: "0'/2'/2", pult: "1'/2'/0" });
function deriveVaultKeys(mnemonic, netKey, levels) {
  if (!Number.isInteger(levels) || levels < 1 || levels > 101) throw new KeyError('BAD_LEVELS', 'число уровней сейфа — от 1 до 101');
  const { net, master } = masterOf(mnemonic, netKey);
  return Array.from({ length: levels }, (_, i) => Object.fromEntries(Object.entries(VAULT_BRANCH)
    .map(([name, branch]) => [name, keyAt(master, net, `m/48'/${net.coinType}'/${branch}/${i}`, true)])));
}

// Одноразовый ключ для предподписания. Невосстановим по построению.
function generateBurnKey() {
  const priv = secureRandom(32);
  return {
    priv, pub: schnorr.getPublicKey(priv),
    ephemeral: true,
    // Затирание — обязательный шаг, а не пожелание. Вызывается сразу
    // после подписания аварийной транзакции и до публикации пополнения.
    destroy() { priv.fill(0); this.destroyed = true; },
  };
}

// Проверка набора ключей перед сборкой сейфа.
// Прямой аналог _validateAuthKeys из AnchorVaultCoin.
function validateKeySet({ main, recovery, pult, burn }) {
  const named = { main, recovery, pult, burn };
  for (const [n, k] of Object.entries(named))
    if (!k || !k.pub) throw new KeyError('MISSING_KEY', `не передан ключ «${n}»`);

  const seen = new Map();
  for (const [n, k] of Object.entries(named)) {
    const h = Buffer.from(k.pub).toString('hex');
    if (seen.has(h))
      throw new KeyError('DUPLICATE_KEY',
        `ключи «${seen.get(h)}» и «${n}» совпадают: сейф теряет смысл, нужны разные ключи`);
    seen.set(h, n);
  }
  if (burn.ephemeral !== true)
    throw new KeyError('BURN_NOT_EPHEMERAL',
      'ключ burn должен быть одноразовым и случайным, выводить его из секретной фразы нельзя');
  return true;
}

// U-12: энтропия фразы — из проверенного источника, не из внутреннего
// генератора библиотеки, чтобы точка отказа была одна.
const { entropyToMnemonic } = require('@scure/bip39');
const newMnemonic = (words = 24) => {
  if (words !== 12 && words !== 24) throw new KeyError('BAD_WORDS', 'фраза — 12 или 24 слова');
  return entropyToMnemonic(secureRandom(words === 24 ? 32 : 16), wordlist);
};

module.exports = { deriveAuthKey, deriveVaultKeys, generateBurnKey, validateKeySet, newMnemonic, KeyError };
