// anchorvaultcoin-utxo — прототип шаблона сейфа. Только regtest/testnet.
const btc   = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');

// BIP-341: точка, для которой никто не знает приватный ключ.
// Ставим её внутренним ключом, чтобы key path был заведомо непотратимым:
// единственный способ потратить сейф — раскрыть один из листов.
const NUMS = hex.decode('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0');

const LEVELS = {
  SAFE:     { N: 144,  M: 432  },
  VAULT:    { N: 432,  M: 1008 },
  FORTRESS: { N: 1008, M: 2016 },
};

// Число в кодировке Bitcoin Script (little-endian, знаковый бит).
// Ошибка здесь = скрипт с другим таймлоком, чем задумано.
function scriptNum(n) {
  if (n === 0) return new Uint8Array(0);
  if (n < 0 || !Number.isInteger(n)) throw new Error('scriptNum: только целое >= 0');
  const out = [];
  let v = n;
  while (v > 0) { out.push(v & 0xff); v >>>= 8; }
  if (out[out.length - 1] & 0x80) out.push(0x00); // иначе число прочтётся как отрицательное
  return Uint8Array.from(out);
}

// nSequence для относительного таймлока по блокам (BIP-68).
// Бит 22 = 0 → единица измерения блок, не 512 секунд.
function seqForBlocks(n) {
  if (n > 0xffff) throw new Error('CSV по блокам не больше 65535');
  return n;
}

// levels передаётся из карточки сети: у LTC блоки вчетверо быстрее, и те же
// «трое суток» — это другое число блоков.
// ЗНАЧЕНИЕМ ПО УМОЛЧАНИЮ БЫЛА БИТКОИНОВАЯ ТАБЛИЦА — и это тот же механизм, что
// NEW-35 у порога пыли: сеть-то передана, а величина взята чужая, МОЛЧА. Для
// Litecoin вписанные 144 блока — это шесть часов вместо суток, то есть окно,
// в которое сторож обязан успеть отменить вывод, короче ВЧЕТВЕРО, и владелец
// об этом не узнает. Теперь таблица выводится из сети; переданная явно
// (тесты, особые случаи) используется как есть. Для биткоина выведенная
// таблица совпадает с прежней вписанной до числа — проверено.
function buildVault({ mainPub, pultPub, recoveryPub, burnPub, level, network, levels = null, netKey }) {
  // Второй рубеж: даже если карточку сети подсунули напрямую, минуя проверку,
  // сейф для неполноценной сети не соберётся.
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-04): было `if (netKey)` — гейт сети работал только
  // если вызывающий сам его попросил, то есть не работал. Теперь netKey
  // обязателен: неполноценная сеть отсекается всегда.
  if (!netKey) throw new Error('netKey обязателен: без него проверка пригодности сети не выполняется');
  const nets = require('../network_rules/networks.js');
  nets.requireFullSupport(netKey);
  const table = levels || nets.levelsFor(netKey);
  const lv = table[level];
  if (!lv) throw new Error(`неизвестный уровень: ${level}`);
  const { N, M } = lv;

  // Все четыре ключа обязаны различаться. Совпадение любых двух схлопывает
  // два независимых пути в один и обнуляет смысл дерева.
  // Прямой аналог _validateAuthKeys из AnchorVaultCoin.
  const named = { main: mainPub, pult: pultPub, recovery: recoveryPub, burn: burnPub };
  const seen = new Map();
  for (const [n, k] of Object.entries(named)) {
    if (!k || k.length !== 32) throw new Error(`ключ «${n}» отсутствует или не 32 байта`);
    const h = hex.encode(k);
    if (seen.has(h)) throw new Error(`ключи «${seen.get(h)}» и «${n}» совпадают: пути дерева схлопываются`);
    seen.set(h, n);
  }

  // Лист 1 — обычный вывод. Нужны обе подписи: пользователя и ПУЛЬТА.
  const leafNormal = btc.Script.encode([
    mainPub, 'CHECKSIGVERIFY',
    pultPub, 'CHECKSIG',
  ]);

  // Лист 2 — вывод без ПУЛЬТА после N блоков.
  // Это гарантия против отказа или пропажи сервиса.
  const leafSolo = btc.Script.encode([
    scriptNum(N), 'CHECKSEQUENCEVERIFY', 'DROP',
    mainPub, 'CHECKSIG',
  ]);

  // Лист 3 — аварийный выход по recovery-ключу после M блоков.
  const leafRecovery = btc.Script.encode([
    scriptNum(M), 'CHECKSEQUENCEVERIFY', 'DROP',
    recoveryPub, 'CHECKSIG',
  ]);

  // Лист 4 — путь для заранее подписанной транзакции на аварийный адрес.
  // Ключ burnPub уничтожается сразу после подписания: после этого
  // потратить лист можно ТОЛЬКО той транзакцией, что уже подписана.
  const leafPresigned = btc.Script.encode([
    burnPub, 'CHECKSIG',
  ]);

  const tree = [
    { script: leafNormal,    leafVersion: 0xc0 },
    { script: leafSolo,      leafVersion: 0xc0 },
    { script: leafRecovery,  leafVersion: 0xc0 },
    { script: leafPresigned, leafVersion: 0xc0 },
  ];

  const p = btc.p2tr(NUMS, tree, network, true);
  return { p, tree, N, M, scripts: { leafNormal, leafSolo, leafRecovery, leafPresigned } };
}

module.exports = { buildVault, LEVELS, NUMS, scriptNum, seqForBlocks };

if (require.main === module) {
  const NET = btc.NETWORK; // подменим ниже на regtest
  const regtest = { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };

  // Детерминированные тестовые ключи. Никаких реальных средств.
  const mk = (tag) => {
    const priv = sha256(new TextEncoder().encode('anchorvault-test-' + tag));
    return { priv, pub: schnorr.getPublicKey(priv) };
  };
  const main = mk('main'), pult = mk('pult'), rec = mk('recovery'), burn = mk('burn');

  console.log('Тестовые ключи (x-only, 32 байта):');
  console.log('  main     ', hex.encode(main.pub));
  console.log('  ПУЛЬТ    ', hex.encode(pult.pub));
  console.log('  recovery ', hex.encode(rec.pub));
  console.log('  burn     ', hex.encode(burn.pub), '(уничтожается после предподписания)');
  console.log();

  for (const level of Object.keys(LEVELS)) {
    const v = buildVault({
      mainPub: main.pub, pultPub: pult.pub, recoveryPub: rec.pub, burnPub: burn.pub,
      level, network: regtest,
    });
    console.log(`── ${level}  (N=${v.N} блоков, M=${v.M} блоков) ──`);
    console.log('  адрес       ', v.p.address);
    console.log('  scriptPubKey', hex.encode(v.p.script));
    console.log('  merkle root ', hex.encode(v.p.tapMerkleRoot));
    console.log('  лист 1 normal  ', hex.encode(v.scripts.leafNormal));
    console.log('  лист 2 solo    ', hex.encode(v.scripts.leafSolo));
    console.log('  лист 3 recovery', hex.encode(v.scripts.leafRecovery));
    console.log('  лист 4 presign ', hex.encode(v.scripts.leafPresigned));
    console.log();
  }
}
