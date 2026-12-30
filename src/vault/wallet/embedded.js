// ВСТРОЕННЫЙ КОШЕЛЁК BTC/LTC — замена требованию «укажите свой узел с кошельком».
//
// Зачем он есть. Раньше простой перевод из пульта собирал и подписывал КОШЕЛЁК
// УЗЛА: человек обязан был держать свой bitcoind с приватными ключами и вписать
// в страницу строку `http://user:pass@host`. Для нативной сборки (Android,
// Debian, Windows) это неприемлемо: узла у человека нет, а пароль от чужого
// кошелька в поле браузера — худший из возможных способов хранения секрета.
//
// Что делает этот модуль: держит СВОЙ ключ (BIP-39 фраза → BIP-86 taproot),
// сам выбирает монеты, сам считает комиссию, сам подписывает. Узел нужен только
// как ИСТОЧНИК ДАННЫХ ЦЕПИ (какие монеты есть) и как ретранслятор — ключей он
// не видит и кошелька в нём быть не обязано.
//
// Границы, которые модуль держит жёстко:
//   * фраза на диск ложится ТОЛЬКО зашифрованной (scrypt + AES-256-GCM),
//     файл с правами 600; без пароля из неё ничего не достаётся;
//   * боевые сети закрыты (`MAINNET_BLOCKED`) — как и во всём проекте;
//   * потолки комиссии — те же жёсткие инварианты, что у сейфа (`checkFee`),
//     снаружи их не ослабить;
//   * ключ подписи не угадывается, а ПРОВЕРЯЕТСЯ против scriptPubKey выхода
//     (та же функция, что у слоя депозита — второй реализации быть не должно);
//   * собранная транзакция сверяется с намерением по БАЙТАМ (`parseTx`):
//     получатель, сумма, комиссия и принадлежность сдачи — из байтов, а не из
//     переменных, которыми её собирали;
//   * модуль ничего не публикует сам: публикация — отдельный явный вызов.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync, validateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { NETWORKS, normalizeAddress } = require('../network_rules/networks.js');
const { checkFee, dustThresholdFor } = require('../covenant/transitions.js');
const { outputSigningKey } = require('../deposit/deposit_layer.js');
const { parseTx } = require('../tx_parser/parse.js');
const { newMnemonic } = require('../keys/keys.js');
const { seedFingerprint } = require('../keys/domains.js');
const { acquire: lockDir, release: unlockDir, DirLockError } = require('../covenant/dir_lock.js');

class WalletError extends Error {
  constructor(code, msg) { super(msg); this.name = 'WalletError'; this.code = code; }
}

// Контракт модуля: наружу выходит ТОЛЬКО WalletError. Общие функции проекта
// (checkFee, dustThresholdFor, parseTx) бросают свои типы — TxError, ParseError.
// Найдено фаззером: отказ «комиссия выше потолка» приходил как TxError, мост не
// узнавал его и отвечал 500 «внутренняя ошибка» вместо понятного отказа.
// Код ошибки сохраняется: по нему и различают причину.
function own(fn, fallbackCode) {
  try { return fn(); }
  catch (e) {
    if (e instanceof WalletError) throw e;
    throw new WalletError(e && e.code ? e.code : fallbackCode, e && e.message ? e.message : String(e));
  }
}

// Порог пыли берётся ОДНОЙ общей функцией модуля: он зависит и от типа
// выхода, и от сети (Litecoin держит dustRelayFee вдесятеро выше, и там пыль
// начинается с 3300 сат, а не с 330). Захардкоженная биткоиновая константа
// означала бы, что кошелёк спокойно собирает выход, который узел Litecoin
// отвергнет как мусор.
const DUST_P2TR = 330n;                       // только для справочных сообщений
const MAX_MONEY = 21_000_000n * 100_000_000n;
const FILE = 'wallet.json';
const KDF = { N: 1 << 15, r: 8, p: 1, keyLen: 32, maxmem: 96 * 1024 * 1024 };
// GAP — запас адресов «на вырост» (BIP-44 gap limit), SCAN_WINDOW — сколько
// адресов каждой ветки сканируем по умолчанию. Окно намеренно шире GAP: адрес
// сдачи, выданный за пределами окна, стал бы НЕВИДИМЫМ при следующем обходе —
// деньги на нём есть, а кошелёк их не показывает и потратить не может.
const GAP = 20;
const SCAN_WINDOW = 100;
const MAX_WINDOW = 500;
// Зрелость coinbase: consensus-правило обеих сетей. Трата раньше — отказ узла
// (`bad-txns-premature-spend-of-coinbase`), причём уже ПОСЛЕ подписи.
const COINBASE_MATURITY = 100;
// Потолок на число монет в одном переводе. Дело не в пределе сети (он куда
// выше), а во ВРЕМЕНИ: подпись taproot по BIP-341 хеширует данные ВСЕХ входов
// для КАЖДОГО входа, поэтому стоимость растёт квадратично. Замерено: 50 монет —
// 1,2 с, 100 — 3,7 с, 150 — 7,5 с, 300 — около тридцати. Всё это время мост не
// отвечает вообще (подпись — работа процессора, а поток один), то есть кто
// угодно мог бы подвесить кошелёк, прислав на его адрес тысячи мелких монет.
// Сто входов — примерно четыре секунды худшего случая; дальше честный отказ с
// объяснением, как поступить.
const MAX_INPUTS = 100;
// Глубина, после которой перевод считается устоявшимся: узел про него больше не
// спрашивают, и «откат» такой глубины в расчёт не берётся.
const SETTLED_DEPTH = 6;
// Сколько блоков ждём возвращения выпавшего из цепи перевода, прежде чем
// признать его не состоявшимся. Дольше — это уже не откат, а вечная тревога.
const REORG_GIVEUP = 100;
const FEE_ATTEMPTS = 30;                       // сколько раз пересобираем перевод, догоняя комиссию

// ── деньги ───────────────────────────────────────────────────────────────────
// Десятичная запись разбирается СТРОКОЙ: Number('0.1')*1e8 даёт 10000000.000000002,
// и такая ошибка уходит прямо в комиссию.
// Сколько монет вообще существует — у каждой сети СВОЁ. Биткоиновый предел,
// применённый к Litecoin, отвергал бы законные суммы (в Litecoin 84 млн монет,
// а не 21 млн) — и не как «нельзя отправить», а как «узел вернул невозможную
// сумму»: тот же предел стоит на разборе ответа узла, то есть монету выше него
// кошелёк вообще перестал бы видеть. Найдено внешним ревью (NEW-01).
function maxMoneySatsFor(netKey) {
  const card = NETWORKS[netKey];
  const coins = card && Number.isFinite(card.maxMoney) && card.maxMoney > 0 ? card.maxMoney : 21_000_000;
  return BigInt(coins) * 100_000_000n;
}

function btcToSats(v, maxSats = MAX_MONEY) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d+(\.\d{0,8})?$/.test(s)) throw new WalletError('BAD_AMOUNT', `сумма «${v}» не похожа на число с точностью до сатоши`);
  const [whole, frac = ''] = s.split('.');
  const sats = BigInt(whole) * 100_000_000n + BigInt((frac + '00000000').slice(0, 8));
  if (sats > maxSats) throw new WalletError('BAD_AMOUNT', 'сумма больше, чем существует монет');
  return sats;
}
const satsToBtc = (v) => {
  const n = BigInt(v), sign = n < 0n ? '-' : '', a = (n < 0n ? -n : n);
  return `${sign}${a / 100_000_000n}.${String(a % 100_000_000n).padStart(8, '0')}`;
};

// Длина числа в формате varint — ровно как в протоколе.
// ПОСЛЕДНЯЯ СВЕРКА ПЕРЕД ПОДПИСЬЮ — отдельной функцией, потому что проверить её
// иначе нечем. Эти три отказа (TX_DRIFT дважды и CHANGE_NOT_MINE) стояли внутри
// prepareSend, и снаружи до них было не достать: чтобы их вызвать, нужна
// собранная транзакция, которая НЕ совпадает с намерением, а сборщик такую не
// делает. Сверка кодов отказа показала, что ни одного из этих трёх не проверял
// ни один тест — то есть последняя защита перед подписью была недоказуемой.
// Функция чистая: на входе разобранные выходы, на выходе либо ничего, либо отказ.
//   outs        — выходы из РАЗОБРАННЫХ байтов (index, amount, address, mine)
//   to, send    — что собирались отправить и сколько
//   fee         — рассчитанная комиссия, feeInBytes — комиссия из байтов
function assertBytesMatch({ outs, to, send, fee, feeInBytes }) {
  const dest = outs.filter(o => o.address === to);
  if (dest.length !== 1 || dest[0].amount !== String(send))
    throw new WalletError('TX_DRIFT', 'в байтах транзакции получатель или сумма не те, что собирали');
  for (const o of outs)
    if (o.index !== dest[0].index && !o.mine)
      throw new WalletError('CHANGE_NOT_MINE', `выход ${o.index} не получатель и не наш адрес: сдача ушла бы чужому`);
  if (feeInBytes !== fee)
    throw new WalletError('TX_DRIFT', `комиссия в байтах ${feeInBytes} не совпадает с рассчитанной ${fee}`);
}

const varintLen = (n) => (n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffffffff ? 5 : 9);
// Размер перевода СЧИТАЕТСЯ, а не собирается. Все входы — taproot по ключевому
// пути, подпись Шнорра ровно 64 байта, поэтому формула точна до байта; сверено
// с библиотекой на формах от одного входа до трёхсот, включая границу varint.
// Результат этой формулы всё равно сверяется с настоящим размером подписанной
// транзакции ниже — если предположение когда-нибудь перестанет быть верным,
// перевод не уйдёт с неверной комиссией, а честно откажет.
const vsizeOf = (nIn, outScripts) => {
  const base = 4 + varintLen(nIn) + nIn * 41 + varintLen(outScripts.length)
    + outScripts.reduce((sum, sc) => sum + 8 + varintLen(sc.length) + sc.length, 0) + 4;
  return Math.ceil((base * 4 + (2 + nIn * 66)) / 4);
};

// Сумма из ответа узла (BTC как JSON-число) — через строку, по той же причине.
const nodeAmountToSats = (v, maxSats = MAX_MONEY) => btcToSats(typeof v === 'number' ? v.toFixed(8) : v, maxSats);

// ── хранилище фразы ──────────────────────────────────────────────────────────
// Формат простой и самоописывающийся: расшифровать файл можно и без этого
// репозитория, зная пароль. Ключ шифрования — scrypt от пароля, шифр — AES-GCM
// (он же проверяет целостность: подменённый файл не расшифруется).
// Сеть и номер счёта ВХОДЯТ в аутентифицируемые данные (AAD). Без этого тег
// GCM покрывал только шифртекст фразы, а `netKey` лежал рядом обычным полем:
// правка одной строки в файле — и тот же пароль открывал кошелёк «в другой
// сети», то есть выводил совсем другие ключи. Ни пароля, ни криптоанализа для
// этого не требовалось.
const keystoreAad = (netKey, account) =>
  Buffer.from(JSON.stringify({ v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey, account: account | 0 }), 'utf8');

function encryptKeystore({ mnemonic, netKey, password, account = 0 }) {
  if (typeof password !== 'string' || password.length < 8)
    throw new WalletError('WEAK_PASSWORD', 'пароль кошелька — минимум 8 символов');
  if (!NETWORKS[netKey]) throw new WalletError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(normPassword(password), salt, KDF.keyLen,
                                { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: KDF.maxmem });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(keystoreAad(netKey, account));
  const ct = Buffer.concat([c.update(Buffer.from(mnemonic, 'utf8')), c.final()]);
  key.fill(0);
  return {
    v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey, account: account | 0,
    kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('hex') },
    cipher: 'aes-256-gcm', iv: iv.toString('hex'),
    ct: ct.toString('hex'), tag: c.getAuthTag().toString('hex'),
    created: new Date().toISOString(),
  };
}

// Пароль нормализуется по Unicode: одна и та же фраза, набранная на разных
// системах, может прийти в разных формах записи — и без нормализации дала бы
// разные байты, то есть «неверный пароль» к собственным деньгам.
const normPassword = (password) => Buffer.from(String(password).normalize('NFC'), 'utf8');

// Всё, что приходит из файла, — недоверенный ввод: до работы с ним проверяется
// форма, иначе вместо понятного BAD_KEYSTORE наружу летело сырое исключение
// Node (а мост такие ошибки отдаёт как 500 «внутренняя ошибка»).
const isHex = (v, len) => typeof v === 'string' && /^[0-9a-f]*$/i.test(v) && v.length % 2 === 0 && (len === undefined || v.length === len);

function decryptKeystore(ks, password) {
  if (!ks || typeof ks !== 'object' || ks.kind !== 'anchorvaultcoin-embedded-wallet')
    throw new WalletError('BAD_KEYSTORE', 'это не файл встроенного кошелька');
  if (ks.v !== 1 || ks.cipher !== 'aes-256-gcm' || !ks.kdf || typeof ks.kdf !== 'object' || ks.kdf.name !== 'scrypt')
    throw new WalletError('BAD_KEYSTORE', 'неизвестный формат файла кошелька');
  if (!isHex(ks.kdf.salt) || !ks.kdf.salt.length || !isHex(ks.iv, 24) || !isHex(ks.tag, 32) || !isHex(ks.ct))
    throw new WalletError('BAD_KEYSTORE', 'в файле кошелька испорчены соль, вектор, тег или шифртекст');
  for (const [name, v] of [['N', ks.kdf.N], ['r', ks.kdf.r], ['p', ks.kdf.p]])
    if (!Number.isInteger(v) || v <= 0 || v > 1 << 22)
      throw new WalletError('BAD_KEYSTORE', `в файле кошелька недопустимый параметр kdf.${name}: ${v}`);
  if (typeof ks.netKey !== 'string' || !NETWORKS[ks.netKey])
    throw new WalletError('BAD_KEYSTORE', `в файле кошелька неизвестная сеть: ${ks.netKey}`);
  const account = ks.account === undefined ? 0 : ks.account;
  if (!Number.isInteger(account) || account < 0 || account > 0x7fffffff)
    throw new WalletError('BAD_KEYSTORE', `в файле кошелька недопустимый номер счёта: ${ks.account}`);

  let key;
  try {
    key = crypto.scryptSync(normPassword(password), Buffer.from(ks.kdf.salt, 'hex'),
                            KDF.keyLen, { N: ks.kdf.N, r: ks.kdf.r, p: ks.kdf.p, maxmem: KDF.maxmem });
  } catch (e) { throw new WalletError('BAD_KEYSTORE', `параметры kdf из файла не отработали: ${e.message}`); }
  // Файл мог быть создан ДО того, как сеть и счёт стали частью проверки
  // целостности. Такой кошелёк обязан открываться прежним паролем — иначе
  // обновление программы выглядело бы как потеря денег. Сначала пробуем
  // нынешний формат, затем прежний; какой сработал, видно в поле legacy.
  const attempt = (aad) => {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ks.iv, 'hex'));
    if (aad) d.setAAD(aad);
    d.setAuthTag(Buffer.from(ks.tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(ks.ct, 'hex')), d.final()]);
  };
  let out = null, legacy = false;
  try { out = attempt(keystoreAad(ks.netKey, account)); }
  catch {
    try { out = attempt(null); legacy = true; }
    catch { key.fill(0); throw new WalletError('BAD_PASSWORD', 'пароль не подходит (или файл повреждён либо подменён)'); }
  }
  key.fill(0);
  decryptKeystore.lastWasLegacy = legacy;
  return out.toString('utf8');
}

// Приведение фразы к канонической форме по BIP-39: NFKD, нижний регистр, один
// пробел между словами, без краевых пробелов. Без NFKD одна и та же фраза,
// набранная на разных системах, даёт РАЗНЫЕ байты — то есть другой кошелёк с
// пустым балансом, и отличить это от «деньги пропали» человеку нечем.
const normMnemonic = (m) =>
  String(m == null ? '' : m).normalize('NFKD').trim().toLowerCase().replace(/\s+/g, ' ');

// ── ключи ────────────────────────────────────────────────────────────────────
// BIP-86: m/86'/coin'/account'/chain/index. coinType разделяет сети, поэтому
// одна фраза даёт РАЗНЫЕ ключи в BTC и LTC — компрометация одной сети не
// трогает другую (то же правило, что в keys.js).
function makeKeyring(mnemonic, netKey, account = 0) {
  let ring = null;
  const net = NETWORKS[netKey];
  if (!net) throw new WalletError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const phrase = normMnemonic(mnemonic);
  if (!validateMnemonic(phrase, wordlist))
    throw new WalletError('BAD_MNEMONIC', 'фраза не проходит проверку — возможна опечатка в слове');
  const master = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase));
  const cache = new Map();
  if (!Number.isInteger(account) || account < 0 || account > 0x7fffffff)
    throw new WalletError('BAD_ACCOUNT', `недопустимый номер счёта: ${account}`);
  const at = (chain, index) => {
    if (ring && ring.closed)
      throw new WalletError('CLOSED', 'кошелёк закрыт: ключи затёрты, откройте его заново паролем');
    if (!Number.isInteger(index) || index < 0 || index > 0x7fffffff)
      throw new WalletError('BAD_INDEX', `недопустимый номер адреса: ${index}`);
    const p = `m/86'/${net.coinType}'/${account}'/${chain}/${index}`;
    if (cache.has(p)) return cache.get(p);
    const hd = master.derive(p);
    if (!hd.privateKey) throw new WalletError('DERIVE_FAILED', `не вывелся ключ ${p}`);
    const pub = schnorr.getPublicKey(hd.privateKey);
    const pay = btc.p2tr(pub, undefined, net, true);   // BIP-86: key path, без дерева
    const item = { path: p, chain, index, priv: hd.privateKey, pub, address: pay.address, script: pay.script };
    cache.set(p, item);
    return item;
  };
  ring = { net, netKey, account, at, cache, master, closed: false };
  return ring;
}

// ── кошелёк ──────────────────────────────────────────────────────────────────
function walletFromMnemonic({ mnemonic, netKey, account = 0 }) {
  const ring = makeKeyring(mnemonic, netKey, account);
  const net = ring.net;
  // Предел «столько монет вообще существует» — для ЭТОЙ сети, не биткоиновый.
  const maxSats = maxMoneySatsFor(ring.netKey);

  const receiveAddress = (i = 0) => ring.at(0, i).address;
  const changeAddress  = (i = 0) => ring.at(1, i).address;

  // Все адреса, которые кошелёк считает СВОИМИ. Ими же проверяется сдача:
  // «выход не получателя обязан быть наш» — иначе это утечка, а не сдача.
  const known = (count = GAP) => {
    const m = new Map();
    for (let i = 0; i < count; i++)
      for (const chain of [0, 1]) {
        const k = ring.at(chain, i);
        m.set(hex.encode(k.script), k);
      }
    return m;
  };

  // Один проход scantxoutset по окну адресов. Узлу не нужен ни кошелёк, ни
  // импорт наших адресов, ни перезапуск. Цена — видны только ПОДТВЕРЖДЁННЫЕ
  // монеты; про это честно сказано в ответе, чтобы «баланс не сходится»
  // не выглядело сбоем.
  async function scanWindow(rpc, window) {
    const mine = known(window);
    const descs = [...mine.values()].map(k => `addr(${k.address})`);
    let r;
    try { r = await rpc('scantxoutset', ['start', descs]); }
    catch (e) {
      if (/already in progress|Scan already/i.test(e.message || ''))
        throw new WalletError('SCAN_BUSY', 'узел уже выполняет сканирование UTXO — повторите через минуту');
      throw new WalletError('NODE_FAILED', `узел не смог просканировать выходы: ${e.message}`);
    }
    if (!r || r.success !== true || !Array.isArray(r.unspents))
      throw new WalletError('BAD_NODE_REPLY', 'узел вернул неожиданный ответ на scantxoutset');
    // Высота вершины — не украшение: по ней считается зрелость coinbase.
    // Нет её или она не целая — узел сломан, а не «монеты зрелые».
    const tip = r.height;
    if (!Number.isInteger(tip) || tip < 0)
      throw new WalletError('BAD_NODE_REPLY', 'узел не назвал высоту цепи в ответе на scantxoutset');

    const list = [];
    const seen = new Map();
    for (const u of r.unspents) {
      // Первым делом — что это вообще объект: иначе `u.txid` роняет модуль
      // сырым TypeError мимо контракта «наружу только WalletError».
      if (!u || typeof u !== 'object')
        throw new WalletError('BAD_NODE_REPLY', 'в ответе узла элемент, который не является объектом');
      if (typeof u.txid !== 'string' || !/^[0-9a-f]{64}$/i.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0)
        throw new WalletError('BAD_NODE_REPLY', 'в ответе узла испорченный outpoint');
      if (typeof u.scriptPubKey !== 'string' || !/^[0-9a-f]*$/i.test(u.scriptPubKey) || u.scriptPubKey.length % 2)
        throw new WalletError('BAD_NODE_REPLY', 'в ответе узла испорченный scriptPubKey');
      // Высота монеты управляет решением «можно ли тратить». Отсутствующая,
      // дробная, отрицательная или лежащая ВЫШЕ вершины высота — это сломанный
      // или лгущий узел, и работать по таким данным нельзя.
      if (!Number.isInteger(u.height) || u.height < 0 || u.height > tip)
        throw new WalletError('BAD_NODE_REPLY', `в ответе узла невозможная высота монеты: ${u.height} при вершине ${tip}`);
      const key = mine.get(u.scriptPubKey.toLowerCase());
      if (!key) continue;                       // не наш выход — узел прислал лишнее
      // Один и тот же outpoint дважды — задвоенный баланс и транзакция с
      // дублирующимися входами, которую сеть отвергнет.
      const outpoint = `${u.txid.toLowerCase()}:${u.vout}`;
      const before = seen.get(outpoint);
      if (before !== undefined) {
        if (before !== u.scriptPubKey.toLowerCase())
          throw new WalletError('BAD_NODE_REPLY', `узел отдал outpoint ${outpoint} на двух разных адресах`);
        continue;                               // точный дубликат — просто пропускаем
      }
      seen.set(outpoint, u.scriptPubKey.toLowerCase());
      list.push({ txid: u.txid.toLowerCase(), vout: u.vout, amount: nodeAmountToSats(u.amount, maxSats),
                  script: key.script, address: key.address, path: key.path,
                  chain: key.chain, index: key.index, height: u.height,
                  coinbase: typeof u.coinbase === 'boolean' ? u.coinbase : undefined });
    }
    return { list, height: tip, bestblock: typeof r.bestblock === 'string' ? r.bestblock : null,
             scannedAddresses: descs.length };
  }

  // Coinbase-монета не тратится, пока ей не исполнится 100 блоков: узел
  // отвергнет такую трату (`bad-txns-premature-spend-of-coinbase`) — и сделает
  // это ПОСЛЕ подписи, когда человек уже нажал «Отправить». Поэтому незрелые
  // монеты отделяются здесь и в траты не попадают.
  //
  // Bitcoin Core отдаёт признак `coinbase` прямо в scantxoutset. Litecoin Core
  // 0.21.4 его не отдаёт (проверено на живом узле: txid, vout, scriptPubKey,
  // desc, amount, height — и всё), поэтому там признак берётся из блока:
  // coinbase — всегда ПЕРВАЯ транзакция блока. Спрашиваем только про молодые
  // монеты: всё, что глубже 100 блоков, зрело по определению.
  async function splitByMaturity(rpc, list, tip) {
    const spendable = [], immature = [];
    const blockCache = new Map();
    for (const u of list) {
      // Высота уже проверена при разборе ответа: целая, не отрицательная, не
      // выше вершины. Поэтому глубина здесь всегда считается — «неизвестно»
      // больше не превращается молча в «зрелая».
      const depth = tip - u.height + 1;
      if (depth >= COINBASE_MATURITY) { spendable.push(u); continue; }
      let isCoinbase = u.coinbase;
      if (isCoinbase === undefined) {
        try {
          if (!blockCache.has(u.height)) {
            const hash = await rpc('getblockhash', [u.height]);
            // verbosity указываем явно: при verbosity 2 в `tx` лежат объекты,
            // и сравнение с txid молча давало бы «это не coinbase».
            const block = await rpc('getblock', [hash, 1]);
            const txs = block && block.tx;
            const usable = Array.isArray(txs) && txs.length > 0 && txs.every(t => typeof t === 'string');
            blockCache.set(u.height, usable ? txs : null);
          }
          const txs = blockCache.get(u.height);
          // Узел не дал годного списка транзакций — считаем монету незрелой:
          // подписать заведомо отвергаемую трату хуже, чем на время не
          // показать монету.
          isCoinbase = txs === null ? true : txs[0] === u.txid;
        } catch { isCoinbase = true; }
      }
      if (isCoinbase) immature.push({ ...u, depth, matureIn: COINBASE_MATURITY - depth });
      else spendable.push(u);
    }
    return { spendable, immature };
  }

  // Полный обход: окно расширяется, пока монеты находятся у его края. Без
  // этого адрес сдачи, выданный за пределами окна, стал бы невидимым — деньги
  // на нём есть, а кошелёк их не показывает.
  async function scan(rpc, { count = SCAN_WINDOW, maxWindow = MAX_WINDOW } = {}) {
    if (typeof rpc !== 'function') throw new WalletError('NO_CHAIN_SOURCE', 'не задан источник данных цепи');
    let window = Math.max(1, Math.min(Number(count) || SCAN_WINDOW, maxWindow));
    let r = await scanWindow(rpc, window);
    while (window < maxWindow && r.list.some(u => u.index >= window - GAP)) {
      window = Math.min(window + SCAN_WINDOW, maxWindow);
      r = await scanWindow(rpc, window);
    }
    // Цепь могла перестроиться ПРЯМО во время обхода: часть монет тогда взята
    // из одной версии цепи, часть из другой, и человек увидел бы баланс,
    // которого никогда не существовало. Вершина сверяется после обхода;
    // разошлась — обход повторяется на новой цепи.
    if (r.bestblock) {
      for (let again = 0; again < 3; again++) {
        const check = await scanWindow(rpc, window);
        if (check.bestblock === r.bestblock) { r = check; break; }
        r = check;
        if (again === 2)
          throw new WalletError('CHAIN_MOVING', 'цепь перестраивается прямо сейчас: повторите через минуту');
      }
    }
    const { spendable, immature } = await splitByMaturity(rpc, r.list, r.height);
    const byAmount = (a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0);
    spendable.sort(byAmount); immature.sort(byAmount);
    const total = spendable.reduce((s, u) => s + u.amount, 0n);
    const immatureTotal = immature.reduce((s, u) => s + u.amount, 0n);
    return { utxos: spendable, total, immature, immatureTotal,
             confirmedOnly: true, window, scannedAddresses: r.scannedAddresses, height: r.height };
  }

  // Подписывает ГОТОВЫЙ набор входов. Ключ НЕ берётся из переданного UTXO: он
  // ищется по scriptPubKey среди своих и проверяется против него же
  // (outputSigningKey). Подсунутый в UTXO ключ подписал бы чужой выход мимо
  // всякой проверки, а неверный — обнаружился бы только отказом узла.
  function signAll(tx, ins, mine) {
    const scripts = ins.map(i => i.script), amounts = ins.map(i => i.amount);
    for (let i = 0; i < ins.length; i++) {
      const own = mine.get(hex.encode(ins[i].script));
      if (!own) throw new WalletError('NOT_MINE', `вход ${i} не принадлежит кошельку: подписать его нечем`);
      const msg = tx.preimageWitnessV1(i, scripts, btc.SigHash.DEFAULT, amounts);
      const priv = outputSigningKey(own.priv, ins[i].script);
      const sig = schnorr.sign(msg, priv, crypto.randomBytes(32));
      tx.updateInput(i, { finalScriptWitness: [sig] });
    }
  }

  // `sign: false` собирает ту же транзакцию с ПУСТЫШКАМИ вместо подписей. Это
  // не оптимизация ради красоты: подпись Шнорра всегда ровно 64 байта, поэтому
  // размер (а значит и комиссия) считается точно, БЕЗ подписывания. Раньше цикл
  // подбора комиссии подписывал заново на каждом круге — до тридцати раз все
  // входы. На кошельке, засыпанном пылью, это означало сотни тысяч подписей и
  // минуты работы, во время которых мост не отвечает вообще: кто угодно мог
  // подвесить его, прислав тысячи мелких монет на ваш адрес.
  function assemble({ ins, outScript, send, changeScript, change, mine, sign = true }) {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    for (const i of ins)
      // Без сигнала RBF: то же решение, что у остального модуля (U-5) —
      // комиссия задаётся один раз и txid не меняется под ногами.
      tx.addInput({ txid: hex.decode(i.txid), index: i.vout,
                    witnessUtxo: { script: i.script, amount: i.amount }, sequence: 0xfffffffe });
    tx.addOutput({ script: outScript, amount: send });
    if (change > 0n) tx.addOutput({ script: changeScript, amount: change });
    if (sign) signAll(tx, ins, mine);
    else for (let i = 0; i < ins.length; i++) tx.updateInput(i, { finalScriptWitness: [new Uint8Array(64)] });
    return tx;
  }

  // Подготовка перевода. Ничего не публикует: возвращает байты, которые пульт
  // показывает человеку ДО отправки — разобранными из этих же байтов.
  async function prepareSend({ rpc = null, utxos = null, toAddress, amount, feeRate = null,
                               sendAll = false, changeIndex = null, count = SCAN_WINDOW,
                               verifyInputs = true, avoidChange = [] }) {
    if (net.chain === 'main')
      throw new WalletError('MAINNET_BLOCKED', `сеть ${ring.netKey} боевая: модуль в майнет не выпущен`);
    if (typeof toAddress !== 'string' || !toAddress.trim())
      throw new WalletError('BAD_ADDRESS', 'не указан получатель');
    // Нормализация ОДНА для всех путей денег (normalizeAddress): обрезка пробелов
    // и заглавная запись bech32, допустимая по BIP-173 и штатная для QR-кодов.
    // Дальше везде используется ТОЛЬКО `to`: если сравнивать обратную сборку с
    // ненормализованной строкой, верный адрес из QR получал отказ.
    const to = normalizeAddress(toAddress, net);

    // Получатель обязан разбираться В ЭТОЙ сети и собираться обратно в тот же
    // адрес: адреса BTC и LTC внешне похожи, ошибка здесь = деньги в пустоту.
    let outScript;
    try { outScript = btc.OutScript.encode(btc.Address(net).decode(to)); }
    catch { throw new WalletError('WRONG_NETWORK', `адрес не разбирается в сети ${ring.netKey}: ${toAddress}`); }
    if (btc.Address(net).encode(btc.OutScript.decode(outScript)) !== to)
      throw new WalletError('WRONG_NETWORK', 'адрес получателя не совпадает после обратной сборки');

    const rate = Number(feeRate != null ? feeRate : (net.presignMinFeeRate || 2));
    if (!(rate > 0) || rate > 5000) throw new WalletError('BAD_FEERATE', 'ставка комиссии должна быть от 0 до 5000 сат/вБ');

    const scanned = utxos ? null : await scan(rpc, { count });
    // Порядок монет нормализуется ЗДЕСЬ, а не только после сканирования: тот же
    // набор монет, поданный в другом порядке, давал транзакцию из 51 входа
    // вместо 5 и комиссию в семь с половиной раз больше.
    const pool = [...(utxos || scanned.utxos)]
      .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
    if (!pool.length) {
      // «Монет нет» и «монеты есть, но это незрелая награда за блок» — разные
      // ответы: во втором случае человеку надо сказать, СКОЛЬКО ждать.
      if (scanned && scanned.immature.length) {
        const wait = Math.min(...scanned.immature.map(u => u.matureIn));
        throw new WalletError('IMMATURE_ONLY',
          `монеты есть (${satsToBtc(scanned.immatureTotal)}), но это награда за блок: тратить можно через ${wait} блоков`);
      }
      throw new WalletError('NO_COINS', 'на адресах кошелька нет подтверждённых монет');
    }
    const dustDest = own(() => dustThresholdFor(outScript, ring.netKey), 'BAD_DUST_FEE');
    const want = sendAll ? null : btcToSats(amount, maxSats);
    if (want !== null && want <= 0n) throw new WalletError('BAD_AMOUNT', 'сумма перевода должна быть положительной');
    if (want !== null && want < dustDest)
      throw new WalletError('DUST', `перевод ${want} ниже порога пыли ${dustDest} для этого адреса в сети ${ring.netKey}`);

    const chIdx = changeIndex == null ? nextChangeIndex(pool, count, avoidChange) : changeIndex;
    const changeKey = ring.at(1, chIdx);
    const dustChange = own(() => dustThresholdFor(changeKey.script, ring.netKey), 'BAD_DUST_FEE');
    // Свои адреса выводятся один раз: ими и подписывается, и проверяется сдача.
    // ОКНО «СВОИХ» НЕ МОЖЕТ БЫТЬ УЖЕ ОКНА ОБХОДА (R8-8). Обход сам расширяется,
    // пока монеты лежат у края окна (100 → 200 → …), а «свои» считались по
    // исходному числу. Стоило одной монете найтись на адресе за сотым — она
    // попадала в набор, не находилась среди «своих», и отказ NOT_MINE запрещал
    // ВСЕ переводы кошелька, включая те, которым эта монета не нужна.
    const mine = known(Math.max(count, chIdx + 1, scanned ? scanned.window : 0));
    for (const u of pool)
      if (!mine.has(hex.encode(u.script)))
        throw new WalletError('NOT_MINE', `монета ${u.txid}:${u.vout} не лежит на адресе кошелька`);

    // Монеты сверяются с узлом ПРЯМО ПЕРЕД подписью, а не только при обходе.
    // Между обходом и подписью проходит время: блок мог откатиться, монету мог
    // потратить второй экземпляр кошелька, а узел мог соврать о сумме — и тогда
    // подпись taproot (она фиксирует суммы входов) окажется недействительной, о
    // чём мы узнали бы только от сети, уже после «Отправить».
    //
    // Сверяются именно ВЫБРАННЫЕ монеты, а не весь пул. Раньше проверялись все:
    // одна занятая монета, переводу вовсе не нужная, полностью запрещала
    // отправку — и совет «обновите баланс» не помогал, потому что монета,
    // потраченная транзакцией из мемпула, в наборе подтверждённых остаётся. Для
    // кошелька с сотней монет это ещё и сотня обращений к узлу на каждый перевод.
    const checkCoins = async (coins) => {
      const gone = [];
      for (const u of coins) {
        let live;
        try { live = await rpc('gettxout', [u.txid, u.vout, true]); }
        catch (e) { throw new WalletError('NODE_FAILED', `узел не ответил про монету ${u.txid}:${u.vout}: ${e.message}`); }
        if (live === null || live === undefined) { gone.push(u); continue; }
        if (!live || typeof live !== 'object' || !live.scriptPubKey || typeof live.scriptPubKey.hex !== 'string')
          throw new WalletError('BAD_NODE_REPLY', `узел ответил про монету ${u.txid}:${u.vout} неожиданной формой`);
        if (live.scriptPubKey.hex.toLowerCase() !== hex.encode(u.script))
          throw new WalletError('COIN_MISMATCH', `у монеты ${u.txid}:${u.vout} на цепи другой адрес, чем в обходе`);
        if (nodeAmountToSats(live.value, maxSats) !== u.amount)
          throw new WalletError('COIN_MISMATCH',
            `у монеты ${u.txid}:${u.vout} на цепи другая сумма (${nodeAmountToSats(live.value, maxSats)}), чем в обходе (${u.amount})`);
      }
      return gone;
    };
    // Монета «занята», когда её уже тратит другая транзакция — чаще всего
    // предыдущий перевод этого же кошелька, ещё не попавший в блок. Ждать
    // подтверждения незачем: берём другие монеты и собираем перевод из них.
    const busy = [];
    const busyNote = () => busy.length
      ? ` (монеты ${busy.slice(0, 3).map(u => `${u.txid.slice(0, 12)}…:${u.vout}`).join(', ')}` +
        `${busy.length > 3 ? ` и ещё ${busy.length - 3}` : ''} уже тратит другая транзакция, ` +
        'скорее всего ваш предыдущий перевод, который ещё не в блоке)'
      : '';

    // Комиссию считаем по ФАКТИЧЕСКОМУ размеру подписанной транзакции: подпись
    // Шнорра фиксированной длины, поэтому вторая сборка даёт тот же вес, и
    // цикл сходится за один-два шага. Оценочные формулы здесь не нужны.
    let ins = [], total = 0n, fee = 0n, tx = null, send = 0n, change = 0n, estimated = 0, converged = false;
    let usable = pool;
    // Кругов немного НАРОЧНО. Каждый круг — это новая подпись над другой
    // транзакцией, а решает, какие монеты «заняты», узел. Сломанный или
    // злонамеренный узел, отвечая на каждом круге по-разному, иначе заставлял бы
    // кошелёк подписывать версию за версией и выдавливал бы выбор на нужные ему
    // монеты. Трёх кругов хватает на штатный случай «одна-две монеты в мемпуле»;
    // всё, что дальше, — аномалия, и честнее вернуть отказ со списком занятых
    // монет, чем продолжать переподписывать. Замечание внешнего ревью, раунд 6.
    for (let round = 0; round < 3; round++) {
      ins = []; total = 0n; fee = 0n; tx = null; send = 0n; change = 0n; estimated = 0; converged = false;
      // Каждая добавленная монета сама увеличивает вес транзакции, а значит и
      // комиссию: при пуле из множества мелких монет четырёх попыток не хватало,
      // и кошелёк отказывал там, где решение существует.
      for (let attempt = 0; attempt < FEE_ATTEMPTS; attempt++) {
        ins = []; total = 0n;
        for (const u of usable) {
          ins.push(u); total += u.amount;
          if (!sendAll && total >= want + fee) break;
        }
        // Потолок на число входов. Без него перевод из тысяч мелких монет
        // собирался бы в транзакцию, которую сеть всё равно не примет (её
        // предел — сто тысяч вБ), но подписал бы её кошелёк честно и долго.
        // Отказ с понятной причиной лучше многоминутного молчания.
        if (ins.length > MAX_INPUTS)
          throw new WalletError('TOO_MANY_INPUTS',
            `на такой перевод пришлось бы взять ${ins.length} монет (предел ${MAX_INPUTS}): ` +
            'монет слишком много и они мелкие. Отправьте КОНКРЕТНУЮ сумму вместо «всё»: кошелёк берёт ' +
            'монеты от крупных к мелким, поэтому основная часть денег уходит первым же переводом');
        if (!sendAll && total < want + fee)
          throw new WalletError('INSUFFICIENT',
            `не хватает: есть ${total} сат, нужно ${want + fee} сат (перевод + комиссия)${busyNote()}`);

        send = sendAll ? total - fee : want;
        change = sendAll ? 0n : total - send - fee;
        if (send <= 0n) throw new WalletError('INSUFFICIENT', `после комиссии на перевод ничего не остаётся${busyNote()}`);
        // Сдача ниже пыли — не выход, а комиссия: пылевой выход сеть не примет.
        if (change > 0n && change < dustChange) { fee += change; change = 0n; }

        // Внутри цикла транзакция НЕ СОБИРАЕТСЯ: размер считается формулой.
        // Сборка стоила секунд на сотнях монет (на трёхстах — сорок пять секунд
        // молчания моста), а результат тот же до байта: все входы taproot по
        // ключевому пути, подпись ровно 64 байта.
        estimated = vsizeOf(ins.length, change > 0n ? [outScript, changeKey.script] : [outScript]);
        const need = BigInt(Math.ceil(estimated * rate));
        if (fee >= need) { converged = true; break; }
        fee = need;
      }
      if (!converged) throw new WalletError('FEE_UNSTABLE', `комиссия не сошлась за ${FEE_ATTEMPTS} попыток — попробуйте другую ставку`);
      tx = own(() => assemble({ ins, outScript, send, changeScript: changeKey.script, change, mine }), 'BUILD_FAILED');
      // Пустышка и настоящая подпись обязаны давать ОДИН размер: на нём
      // посчитана комиссия. Разошлось — значит предположение о длине подписи
      // неверно, и считать комиссию по нему нельзя.
      // Посчитанный размер обязан совпасть с настоящим: на нём стоит комиссия.
      if (tx.vsize !== estimated)
        throw new WalletError('TX_DRIFT', `размер после подписи ${tx.vsize} вБ не совпал с расчётным ${estimated} вБ`);

      if (!(rpc && verifyInputs)) break;
      const gone = await checkCoins(ins);
      if (!gone.length) break;
      busy.push(...gone);
      usable = usable.filter(u => !gone.includes(u));
      tx = null;
      if (!usable.length)
        throw new WalletError('COIN_GONE',
          `тратить нечего: все монеты кошелька уже тратит другая транзакция${busyNote()}. ` +
          'Дождитесь подтверждения — второй перевод теми же монетами сеть не примет');
    }
    if (!tx) throw new WalletError('COIN_GONE',
      `монеты кошелька меняются быстрее, чем собирается перевод${busyNote()}: повторите через минуту`);

    if (send < dustDest) throw new WalletError('DUST', `перевод ${send} ниже порога пыли ${dustDest}`);
    // Те же жёсткие потолки, что у всех денежных путей модуля (H-03, R4-07):
    // 100 000 сат и 5 % от тратимой суммы, снаружи не ослабляются.
    own(() => checkFee(fee, total), 'FEE_TOO_HIGH');

    const raw = hex.encode(tx.extract());

    // ── сверка по БАЙТАМ ──
    // Всё, что показывается человеку и возвращается наружу, берётся из
    // разобранной транзакции, а не из переменных сборки. Расхождение означает,
    // что собрали не то, что думали, — и это отказ, а не предупреждение.
    const p = own(() => parseTx(raw, ins.map(i => i.amount)), 'PARSE_FAILED');
    const addrOf = (scriptHex) => {
      try { return btc.Address(net).encode(btc.OutScript.decode(hex.decode(scriptHex))); } catch { return null; }
    };
    const outs = p.outputs.map(o => ({ index: o.index, amount: String(o.amount), script: o.script,
                                       address: addrOf(o.script), mine: mine.has(o.script) }));
    assertBytesMatch({ outs, to, send, fee, feeInBytes: p.fee });

    return {
      ok: true, netKey: ring.netKey, raw, txid: tx.id, vsize: p.vsize,
      fee: String(fee), feeRate: rate, sent: String(send), toAddress: to,
      change: String(change), changeAddress: change > 0n ? changeKey.address : null,
      changeIndex: change > 0n ? chIdx : null,
      inputs: ins.map(i => ({ outpoint: `${i.txid}:${i.vout}`, amount: String(i.amount), address: i.address })),
      outputs: outs,
      source: 'собрано и подписано встроенным кошельком, в сеть НЕ отправлено',
    };
  }

  // Следующий неиспользованный индекс сдачи: адрес, на котором уже лежат
  // монеты, повторно не берём — это лишняя связываемость на цепи.
  // Адрес, на котором уже лежат монеты, повторно не берём — это лишняя
  // связываемость на цепи. Но одного пула мало: как только прошлая сдача
  // потрачена, её монеты из пула исчезают, индекс снова выглядит свободным, и
  // адрес переиспользуется — все переводы кошелька опять связываются. Поэтому
  // сюда же передаются индексы сдачи ПРОШЛЫХ переводов (их помнит журнал).
  function nextChangeIndex(pool, count, avoid = []) {
    const used = new Set(pool.filter(u => u.path && /\/1\/\d+$/.test(u.path))
                             .map(u => Number(u.path.split('/').pop())));
    const holding = new Set(used);
    for (const i of avoid) if (Number.isInteger(i) && i >= 0) used.add(i);
    for (let i = 0; i < count; i++) if (!used.has(i)) return i;
    // ВСЕ ИНДЕКСЫ ОКНА УЖЕ БЫВАЛИ СДАЧЕЙ — ОСТАЁМСЯ ВНУТРИ ОКНА (R8-9).
    // Здесь возвращался `count`: первый индекс ЗА окном обхода. Обход смотрит
    // адреса 0…count-1 и расширяется, только если монеты лежат у края окна. После
    // сотого перевода сдача уходила на адрес №100, прежняя сдача (№99) тратилась —
    // и у края не оставалось ничего: обход адрес №100 не видел, баланс показывал
    // НОЛЬ. Деньги целы, но достать их мог только тот, кто знает про окно; а после
    // восстановления по фразе (журнала нет) не помогла бы и подсказка журнала.
    // Повтор адреса — потеря приватности; монета, которую кошелёк не видит, —
    // потеря денег с точки зрения человека. Выбираем первое: берём адрес, на
    // котором сейчас нет монет.
    for (let i = 0; i < count; i++) if (!holding.has(i)) return i;
    return 0;
  }

  return {
    netKey: ring.netKey, account, net,
    receiveAddress, changeAddress,
    addresses: (count = GAP) => Array.from({ length: count }, (_, i) => ring.at(0, i).address),
    SCAN_WINDOW,
    knownScripts: known,
    scan, prepareSend,
    // Ключи живут в памяти ровно столько, сколько работает процесс.
    // Затирается не только кэш выведенных ключей, но и САМ мастер-ключ: без
    // этого после close() ключи выводились заново, то есть секрет никуда не
    // девался. Метод затирания даёт сама библиотека.
    close() {
      for (const k of ring.cache.values()) if (k.priv) k.priv.fill(0);
      ring.cache.clear();
      try { ring.master.wipePrivateData(); } catch { /* уже затёрт */ }
      ring.closed = true;
    },
  };
}

// ── журнал исходящих ─────────────────────────────────────────────────────────
// Кошелёк не хранит истории: он видит только текущий набор монет узла. Значит
// после отката блока отправленный перевод исчезает из виду, и человек может
// отправить его ВТОРОЙ раз — а первый потом подтвердится, и получатель получит
// дважды. Журнал — минимальный: по строке на отправку, чтобы было что показать
// и с чем сверить.
const SENT_FILE = 'sent.jsonl';
// mode у append/write действует ТОЛЬКО при создании файла: уже существующий
// журнал с правами 644 так и останется открытым для чтения любому пользователю
// машины. Ключей в журнале нет, но есть суммы, адреса и номера переводов — это
// сведения о владельце. Поджимаем права после каждой записи; не получилось —
// говорим один раз и работаем дальше (терять запись о переводе хуже).
let modeComplained = false;
function tightenMode(file) {
  try {
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  } catch (e) {
    if (!modeComplained) { modeComplained = true; console.error(`не удалось закрыть права на ${file}: ${e.message}`); }
  }
}

const sentFile = (dir) => path.join(dir, SENT_FILE);

// ДОПИСЬ НЕ ДОЛЖНА СКЛЕИВАТЬСЯ С ОБОРВАННОЙ СТРОКОЙ (R8-10).
// Запись, оборванная на середине (выключили питание, кончилось место), оставляет
// файл без перевода строки в конце. Следующая допись ложилась вплотную к обрывку:
// получалась одна нечитаемая строка, чтение её пропускало — и запись о НАСТОЯЩЕМ
// переводе исчезала молча, вместе с предупреждением «прошлый перевод ещё летит».
// Теперь перед дописью проверяется последний байт файла.
function appendJournalLine(file, line) {
  let lead = '';
  try {
    const size = fs.statSync(file).size;
    if (size > 0) {
      const fd = fs.openSync(file, 'r');
      try { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); if (b[0] !== 0x0a) lead = '\n'; }
      finally { fs.closeSync(fd); }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.appendFileSync(file, lead + line, { mode: 0o600 });
}

function recordSent(dir, entry) {
  if (!dir) return;
  const line = JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n';
  try { appendJournalLine(sentFile(dir), line); tightenMode(sentFile(dir)); }
  catch (e) { throw new WalletError('JOURNAL_FAILED', `не удалось записать журнал отправок: ${e.message}`); }
}

// Дополнить уже записанную отправку (например узнанной высотой блока). Время
// отправки НЕ переписывается: строка без поля `at` при слиянии не затирает его.
function markSent(dir, txid, fields) {
  if (!dir || !txid) return;
  try { appendJournalLine(sentFile(dir), JSON.stringify({ txid, ...fields }) + '\n'); tightenMode(sentFile(dir)); }
  catch { /* журнал — подсказка, а не деньги: не смогли дописать, не падаем */ }
}

// Журнал дописывается строками, и строки бывают ДОПОЛНЕНИЯМИ к уже записанной
// отправке (узнали высоту блока). Наружу отдаётся не файл, а записи: по одной на
// перевод, дополнения слиты в неё. Иначе любой читатель журнала видел бы
// полузаписи без потраченных монет и без времени отправки и решал бы, что журнал
// испорчен. Порядок — по первому появлению перевода.
function readSent(dir) {
  const merged = new Map();
  for (const r of readSentRaw(dir)) {
    if (!r || typeof r.txid !== 'string') continue;
    merged.set(r.txid, { ...(merged.get(r.txid) || {}), ...r });
  }
  return [...merged.values()];
}

// Сырые строки файла — как они записаны. Нужны только тому, кто разбирается с
// самим файлом (например проверяет, что дополнение действительно дописано).
function readSentRaw(dir) {
  if (!dir) return [];
  let text;
  try { text = fs.readFileSync(sentFile(dir), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw new WalletError('JOURNAL_FAILED', `журнал отправок не читается: ${e.message}`); }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* испорченную строку пропускаем, а не падаем */ }
  }
  return out;
}

// Что стало с одной отправкой. Спрашивать ТОЛЬКО getrawtransaction нельзя:
// подтверждённый перевод по одному txid находит лишь узел с txindex, а он по
// умолчанию ВЫКЛЮЧЕН — и тогда каждая успешно подтверждённая отправка выглядела
// как «пропала». Мост показывает такие как «перевод ещё летит, можно уйти
// дважды», то есть предупреждение начинало врать навсегда после первой же
// отправки, а человек — не отличать его от настоящего. Поэтому состояние
// выясняется по UTXO-сету: gettxout читает и мемпул, и цепь, txindex ему не нужен.
async function stateOfSend(rpc, r) {
  // 1. Прямой вопрос. Отвечает для мемпула всегда, для цепи — если есть txindex.
  try {
    const tx = await rpc('getrawtransaction', [r.txid, true]);
    const c = Number(tx && tx.confirmations) || 0;
    return { state: c > 0 ? 'confirmed' : 'pending', confirmations: c,
             blockhash: (tx && tx.blockhash) || null };
  } catch { /* узел без txindex — идём по выходам */ }
  // 2. Свой первый выход (получатель). Есть — перевод состоялся, а сколько у
  //    него подтверждений, узел скажет тут же.
  // Сколько у перевода выходов, видно из сохранённых байтов: спрашивать только
  // про нулевой нельзя — им может быть OP_RETURN, которого в UTXO-сете нет.
  let nOut = 1;
  if (typeof r.raw === 'string' && /^[0-9a-fA-F]+$/.test(r.raw))
    try { nOut = btc.Transaction.fromRaw(hex.decode(r.raw), { allowUnknownOutputs: true }).outputsLength || 1; }
    catch { nOut = 1; }
  let out = null;
  for (let i = 0; i < nOut && !out; i++) {
    try { out = await rpc('gettxout', [r.txid, i, true]); } catch { out = null; }
  }
  if (out) {
    const c = Number(out.confirmations) || 0;
    return { state: c > 0 ? 'confirmed' : 'pending', confirmations: c, blockhash: null };
  }
  // 3. Выхода нет. Ответ дают ВХОДЫ: пока все они на месте, перевод не прошёл —
  //    деньги вернулись, и это надо показать. Если же входы истрачены, перевод
  //    почти наверняка прошёл, а его выход уже потратил получатель; отличить это
  //    от вытесненного конфликтом перевода без txindex нельзя, поэтому честный
  //    ответ — «неизвестно», а не выдуманная тревога.
  const ins = Array.isArray(r.inputs) ? r.inputs : [];
  let alive = 0, checked = 0;
  for (const o of ins) {
    const m = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(o));
    if (!m) continue;
    checked++;
    try { if (await rpc('gettxout', [m[1].toLowerCase(), Number(m[2]), true])) alive++; }
    catch { return { state: 'unknown', confirmations: null }; }
  }
  if (checked && alive === checked) return { state: 'lost', confirmations: 0 };
  return { state: 'unknown', confirmations: null };
}

// Что стало с каждой отправкой: подтверждена, ещё летит, или подтверждалась и
// пропала (откат блока). Спрашивается у узла; без узла честно «неизвестно».
// Журнал растёт без предела, а вызывается это на каждой подготовке перевода,
// поэтому опрашивается хвост — последние отправки, а не вся история.
async function reviewSent(rpc, dir, { limit = 50 } = {}) {
  const tail = readSent(dir).slice(-Math.max(1, limit | 0));
  const out = [];
  // Высота вершины спрашивается не больше одного раза за обход и только если
  // она действительно понадобилась.
  let tip = null;
  const tipHeight = async () => {
    if (tip !== null) return tip;
    try { tip = Number(await rpc('getblockcount', [])) || 0; } catch { tip = 0; }
    return tip;
  };
  for (const r of tail) {
    let state = 'unknown', confirmations = null, height = r.height || null;
    // Перевод, закопанный глубоко, узел можно больше не спрашивать: откат на
    // такую глубину — не тот риск, ради которого стоит ходить в сеть на КАЖДОЙ
    // подготовке и отправке. Иначе журнал из полусотни записей стоил бы сотню
    // обращений к узлу на каждое движение денег.
    // Класс «состояние, которое выглядит завершённым». Пометка
    // `settled` живёт в ФАЙЛЕ и полностью отключает опрос узла — то есть одна
    // испорченная строка журнала могла бы навсегда объявить неушедший перевод
    // подтверждённым и снять предупреждение о двойной отправке. Поэтому пометке
    // верим только вместе с правдоподобной высотой: она должна быть целой,
    // положительной и достаточно глубокой относительно нынешней вершины.
    if (r.settled && typeof rpc === 'function') {
      const t = await tipHeight();
      // Высота обязана быть правдоподобной, а глубина — достаточной. Но если
      // вершину спросить НЕ У КОГО (узел молчит), выбрасывать уже записанное
      // наблюдение незачем: пока узла нет, перевод всё равно не отправить —
      // подготовка без узла не работает вовсе. Иначе отключённый узел
      // превращал бы все прошлые переводы в «неизвестно» на пустом месте.
      const plausible = Number.isInteger(height) && height > 0;
      if (plausible && (t === 0 || t - height >= SETTLED_DEPTH)) {
        out.push({ ...r, state: 'confirmed', confirmations: null, height }); continue;
      }
    }
    if (typeof rpc === 'function') {
      const s = await stateOfSend(rpc, r);
      state = s.state; confirmations = s.confirmations;
      // ВАЖНО: высоту первого подтверждения надо ЗАПОМНИТЬ. Пока её никто не
      // записывал, состояние 'reorged' было недостижимо — код обещал различать
      // «перевод не прошёл» и «перевод был в блоке, а блок отменили», но на
      // деле не различал никогда. Высота считается от вершины: у подтверждённой
      // транзакции c подтверждениями её блок — это (вершина - c + 1).
      if (state === 'confirmed' && !height && confirmations > 0) {
        const t = await tipHeight();
        if (t > 0) {
          height = t - confirmations + 1;
          markSent(dir, r.txid, { height, blockhash: s.blockhash || null });
        }
      }
      // Закопан глубоко — отмечаем это в журнале и больше не спрашиваем.
      if (state === 'confirmed' && confirmations !== null && confirmations >= SETTLED_DEPTH)
        markSent(dir, r.txid, { settled: true });
      // Была в блоке, а теперь её там нет — это откат блока, а не «не прошла».
      // ВАЖНО различать два «нет»:
      //   в мемпуле  — узел её ВИДИТ, подтвердиться она может в любую секунду,
      //                значит это откат и предупреждать надо всегда;
      //   нигде      — её нет ни в цепи, ни в мемпуле, а монеты целы.
      // Сдаваться можно только во втором случае. Первую версию этой правки
      // поймал фаззер журнала: перевод, лежащий в мемпуле, через сотню блоков
      // объявлялся «не прошёл» — то есть выдуманная потеря, прямой путь ко
      // второй оплате того же получателя.
      if (height && state === 'pending') state = 'reorged';
      else if (height && state === 'lost') {
        // «Откат» не может длиться вечно: если перевода нигде нет уже сотню
        // блоков, вернуться в цепь он по-настоящему не может, а вечное
        // предупреждение только мешает работать.
        const t = await tipHeight();
        state = (t > 0 && t - height > REORG_GIVEUP) ? 'lost' : 'reorged';
      }
    }
    out.push({ ...r, state, confirmations, height });
  }
  return out;
}

// ── файлы ────────────────────────────────────────────────────────────────────
function walletFile(dir) { return path.join(dir, FILE); }

function createWallet({ dir, netKey, password, mnemonic = null, words = 24, account = 0, vaultMnemonics = [] }) {
  if (!NETWORKS[netKey]) throw new WalletError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (NETWORKS[netKey].chain === 'main')
    throw new WalletError('MAINNET_BLOCKED', `сеть ${netKey} боевая: модуль в майнет не выпущен`);
  if (typeof password !== 'string' || password.length < 8)
    throw new WalletError('WEAK_PASSWORD', 'пароль кошелька — минимум 8 символов');
  fs.mkdirSync(dir, { recursive: true });
  const file = walletFile(dir);
  if (fs.existsSync(file)) throw new WalletError('EXISTS', `кошелёк уже есть: ${file}`);
  const phrase = mnemonic ? normMnemonic(mnemonic) : newMnemonic(words === 12 ? 12 : 24);
  if (!validateMnemonic(phrase, wordlist))
    throw new WalletError('BAD_MNEMONIC', 'фраза не проходит проверку — возможна опечатка в слове');
  // Кошелёк для повседневных переводов и сейф — разные деньги и разные риски.
  // Одна фраза на оба означает, что кража фразы кошелька (а он живёт на
  // рабочей машине и подписывает каждый день) забирает и сейф. Это тот же
  // класс U-13, что и «один seed на все ключи сейфа».
  for (const m of (Array.isArray(vaultMnemonics) ? vaultMnemonics : []))
    if (seedFingerprint(normMnemonic(m)) === seedFingerprint(phrase))
      throw new WalletError('SHARED_SEED',
        'фраза кошелька совпадает с основной фразой сейфа: нужны РАЗНЫЕ секреты, иначе кража одной забирает и сейф');
  const ks = encryptKeystore({ mnemonic: phrase, netKey, password, account });
  // Файл появляется сразу с правами 600, и флаг 'wx' делает создание
  // АТОМАРНЫМ: без него между проверкой «файла нет» и записью было окно, в
  // которое второй вызов молча затирал чужой кошелёк вместе с его деньгами.
  try {
    fs.writeFileSync(file, JSON.stringify(ks, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e && e.code === 'EEXIST') throw new WalletError('EXISTS', `кошелёк уже есть: ${file}`);
    throw new WalletError('WRITE_FAILED', `не удалось записать кошелёк: ${e.message}`);
  }
  const w = walletFromMnemonic({ mnemonic: phrase, netKey, account });
  return { file, netKey, account, mnemonic: phrase, address: w.receiveAddress(0), wallet: w };
}

// Два кошелька с одной фразой, запущенные разом (две машины, общая папка,
// двойной клик), не знают друг о друге: они выберут одни и те же монеты, и один
// перевод сеть отвергнет, а адреса сдачи совпадут. Замок каталога — тот же, что
// у сейфа (U-14/R-1/R-5), и берётся на всё время работы кошелька.
// Обновление файла кошелька до формата, где сеть и счёт защищены от подмены.
// Порядок нарочно осторожный: новый файл сначала пишется РЯДОМ, затем читается
// обратно и расшифровывается, и только если фраза сошлась — заменяет старый
// одним переименованием. Не вышло на любом шаге — остаётся прежний файл, а
// человек получает предупреждение. Потерять кошелёк при обновлении нельзя.
// `hooks.afterWrite` существует ради проверки: испорченную запись на диск иначе
// не воспроизвести, а именно от неё и защищает сверка перед заменой файла.
function upgradeKeystore(file, { mnemonic, netKey, account, password }, hooks = {}) {
  const tmp = `${file}.новый`;
  try {
    const fresh = encryptKeystore({ mnemonic, netKey, password, account });
    // mode действует только при СОЗДАНИИ файла: если `tmp` остался от прошлой
    // прерванной перезаписи с правами 644, кошелёк ляжет в него как есть, а
    // rename перенесёт эти права на сам файл кошелька — проверено.
    fs.writeFileSync(tmp, JSON.stringify(fresh, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    {
      const m = fs.statSync(tmp).mode & 0o777;
      if (m !== 0o600) {
        try { fs.unlinkSync(tmp); } catch { /* уже нет */ }
        throw new WalletError('BAD_FILE_MODE',
          `у временного файла кошелька права ${m.toString(8)}, нужно 600 — перезапись отменена`);
      }
    }
    if (typeof hooks.afterWrite === 'function') hooks.afterWrite(tmp);
    const back = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    const phrase = decryptKeystore(back, password);
    if (phrase !== mnemonic || decryptKeystore.lastWasLegacy)
      throw new Error('новый файл не проверился');
    // СНАЧАЛА НА ДИСК, ПОТОМ ЗАМЕНА (R8-11). Переименование без сброса данных при
    // отключении питания оставляет на месте кошелька файл нулевой длины: имя уже
    // новое, а байты ещё в памяти системы. Сверка выше этого не ловит — она
    // читает из той же памяти.
    { const fd = fs.openSync(tmp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
    fs.renameSync(tmp, file);
    console.log(`файл кошелька обновлён: сеть и счёт теперь защищены от подмены (${file})`);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* его и не было */ }
    console.warn(`не удалось обновить файл кошелька (${e.message}) — он остался прежним, ` +
                 'сеть и счёт в нём по-прежнему не защищены от подмены');
    return false;
  }
}

function openWallet({ dir, password, allowLoosePermissions = false, lock = true }) {
  const file = walletFile(dir);
  if (!fs.existsSync(file)) throw new WalletError('NO_WALLET', `кошелька нет: ${file}`);
  // Права проверяются не только при создании: файл мог приехать из бэкапа,
  // облачной папки или неаккуратного cp и стать читаемым для всех.
  const mode = fs.statSync(file).mode & 0o777;
  if ((mode & 0o077) && !allowLoosePermissions)
    throw new WalletError('LOOSE_PERMISSIONS',
      `файл кошелька доступен не только вам (права 0${mode.toString(8)}): исправьте chmod 600 ${file}`);
  let ks;
  try { ks = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new WalletError('BAD_KEYSTORE', `файл кошелька не разбирается: ${e.message}`); }
  const mnemonic = decryptKeystore(ks, password);
  // Кошелёк прежнего формата открылся, но сеть и счёт в нём не защищены от
  // подмены: тот, кто может писать в файл, поменяет сеть — и тем же паролем
  // откроется кошелёк с ДРУГИМИ адресами. Раньше здесь было только
  // предупреждение с просьбой перезаписать файл вручную, то есть почти никогда.
  // Теперь файл обновляется сам, ниже, под замком каталога — окно закрывается
  // первым же открытием.
  const wasLegacy = decryptKeystore.lastWasLegacy === true;
  // Боевая сеть закрыта и на ОТКРЫТИИ, а не только при создании и трате.
  if (NETWORKS[ks.netKey].chain === 'main')
    throw new WalletError('MAINNET_BLOCKED', `кошелёк заявляет боевую сеть ${ks.netKey}: модуль в майнет не выпущен`);
  let fd = null;
  if (lock) {
    try { fd = lockDir(dir); }
    catch (e) {
      if (e instanceof DirLockError)
        throw new WalletError('WALLET_BUSY', `${e.message} (кошелёк уже открыт другим процессом)`);
      throw e;
    }
  }
  // Обновляем только удерживая замок каталога: иначе два процесса могли бы
  // переписывать один файл одновременно.
  if (wasLegacy) {
    if (fd !== null) upgradeKeystore(file, { mnemonic, netKey: ks.netKey, account: ks.account || 0, password });
    else console.warn(`внимание: ${file} прежнего формата — сеть и счёт в нём не защищены от подмены`);
  }
  const w = walletFromMnemonic({ mnemonic, netKey: ks.netKey, account: ks.account || 0 });
  const closeKeys = w.close;
  w.close = () => { closeKeys(); if (fd !== null) { try { unlockDir(dir, fd); } catch { /* уже снят */ } fd = null; } };
  return w;
}

// Публикация — ОТДЕЛЬНЫМ вызовом. Так «подготовить» гарантированно ничего не
// отправляет, а между показом байтов и их отправкой стоит решение человека.
// Отказы узла при публикации переводятся на человеческий язык. Найдено своей
// же проверкой: две подготовки подряд тратят одни монеты, и вторая публикация
// получает от узла «insufficient fee, rejecting replacement» — человек читает
// это как проблему с комиссией, хотя причина в другом: монеты уже ушли.
const NODE_REFUSALS = [
  [/already in (block ?chain|mempool)|txn-already-known|txn-already-in-mempool/i, 'ALREADY_KNOWN',
   'этот перевод уже известен сети — повторять его не нужно'],
  [/insufficient fee, rejecting replacement|txn-mempool-conflict|bad-txns-inputs-missingorspent|Missing inputs/i, 'ALREADY_SPENT',
   'монеты этого перевода уже потрачены другим переводом: подготовьте перевод заново'],
  [/premature-spend-of-coinbase/i, 'IMMATURE',
   'в переводе награда за блок, которой ещё нет 100 подтверждений'],
  [/min relay fee not met|mempool min fee not met|fee-too-low|min-relay-fee/i, 'FEE_TOO_LOW',
   'комиссия ниже того, что сеть сейчас принимает: поднимите ставку'],
  [/dust/i, 'DUST', 'сеть считает один из выходов пылью'],
  [/non-final|non-BIP68-final/i, 'NOT_FINAL', 'перевод ещё нельзя опубликовать по времени блокировки'],
];

async function broadcast(rpc, raw) {
  if (typeof rpc !== 'function') throw new WalletError('NO_CHAIN_SOURCE', 'не задан источник данных цепи');
  if (typeof raw !== 'string' || !/^[0-9a-fA-F]+$/.test(raw))
    throw new WalletError('BAD_TX', 'ожидались hex-байты подписанной транзакции');
  // txid считается ИЗ БАЙТОВ, а не берётся со слов узла: «успех» от узла,
  // который вернул что угодно, успехом не является (тот же урок, что AV-R2-06
  // у сторожа: ответ одного узла — не доказательство публикации).
  let ours, parsed;
  try { parsed = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }); ours = parsed.id; }
  catch (e) { throw new WalletError('BAD_TX', `байты не разбираются как транзакция: ${e.message}`); }
  try {
    const said = await rpc('sendrawtransaction', [raw]);
    if (typeof said !== 'string' || said.toLowerCase() !== ours)
      throw new WalletError('BROADCAST_UNCONFIRMED',
        `узел ответил не тем txid: ждали ${ours}, получили ${typeof said === 'string' ? said : JSON.stringify(said)}`);
    // Слова «принято» мало: узел может ответить успехом и ничего не
    // опубликовать. Спрашиваем ОТДЕЛЬНО, видит ли он транзакцию у себя — тот
    // же приём, что у сторожа (AV-R2-06: ответ одного узла не доказательство).
    let seen = false;
    try { seen = !!(await rpc('getmempoolentry', [ours])); }
    catch {
      // Перевод мог попасть в блок ПРЯМО В ЭТОТ МОМЕНТ — тогда в мемпуле его
      // уже нет. По одному txid подтверждённый перевод найдёт только узел с
      // txindex, а он по умолчанию ВЫКЛЮЧЕН: без третьей попытки узел «принял и
      // не показывает», человек читает ложную тревогу об уже ушедшем переводе,
      // а мост не пишет его в журнал — и предупреждение о неподтверждённом
      // переводе для него потом не сработает. gettxout читает UTXO-сет и
      // мемпул, txindex ему не нужен.
      try { const tx = await rpc('getrawtransaction', [ours, true]); seen = !!(tx && (tx.txid === ours || tx.hex)); }
      catch { seen = false; }
      // Спрашиваем про КАЖДЫЙ выход, а не только нулевой: эта же функция
      // публикует любые байты (например отмену сейфа), а нулевым выходом у
      // транзакции может оказаться OP_RETURN — его в UTXO-сете нет вовсе, и
      // ответ «выхода нет» ничего не значил бы.
      for (let i = 0; i < parsed.outputsLength && !seen; i++) {
        try { seen = !!(await rpc('gettxout', [ours, i, true])); }
        catch { seen = false; }
      }
    }
    if (!seen)
      throw new WalletError('BROADCAST_UNCONFIRMED',
        `узел сказал «принято», но самой транзакции у себя не показывает (${ours})`);
    return ours;
  }
  catch (e) {
    if (e instanceof WalletError) throw e;
    const msg = (e && e.message) || String(e);
    for (const [re, code, human] of NODE_REFUSALS)
      if (re.test(msg)) throw new WalletError(code, `${human} (узел: ${msg})`);
    throw new WalletError('BROADCAST_FAILED', `узел не принял транзакцию: ${msg}`);
  }
}

module.exports = {
  createWallet, openWallet, upgradeKeystore, walletFromMnemonic, broadcast,
  encryptKeystore, decryptKeystore, walletFile,
  recordSent, markSent, readSent, readSentRaw, reviewSent, sentFile,
  btcToSats, satsToBtc, maxMoneySatsFor, WalletError, DUST_P2TR, assertBytesMatch, GAP, SCAN_WINDOW, MAX_WINDOW, COINBASE_MATURITY,
};
