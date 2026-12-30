// КОШЕЛЁК BTC/LTC НАСТОЛЬНОГО ПУЛЬТА: ключи, сбор перевода, подпись, проверка.
//
// Зачем он есть. У человека уже есть свой кошелёк — фраза из 12–24 слов (Trust,
// Exodus, Ledger, Trezor, BlueWallet, Sparrow…). Он вводит её в приложении и
// распоряжается монетами: видит баланс, получает, отправляет. Без своего узла и
// без терминала. Сеть (какие монеты есть, публикация) — обозреватели, см.
// utxo_chain.js; этот модуль в сеть не ходит вообще.
//
// Какие кошельки узнаются. Один и тот же BIP-39 сид разные программы
// раскладывают по разным путям. Мы проходим все распространённые сразу:
//   84 — bc1q… / ltc1q…   (родной segwit, по умолчанию почти везде)
//   86 — bc1p…            (taproot; на Litecoin не используется)
//   49 — 3… / M…          (segwit в обёртке P2SH)
//   44 — 1… / L…          (старые адреса)
// Счёт 0 — как у всех этих программ по умолчанию. Фразы Electrum (свой формат,
// не BIP-39) не подходят: контрольная сумма BIP-39 у них не сходится.
//
// Правила, нарушение которых стоит денег:
//   * сумма и скрипт каждой тратимой монеты берутся из ПРЕДЫДУЩЕЙ транзакции,
//     байты которой сверены с её txid. Число от обозревателя — только подсказка:
//     расхождение — отказ;
//   * собранная транзакция разбирается ЗАНОВО из байтов: получатель ровно один и
//     с ровно той суммой, второй выход — только наша сдача, ничего лишнего;
//     комиссия = входы − выходы, и она в пределах потолков;
//   * тратятся только подтверждённые монеты; награда за блок — после 100 блоков;
//   * адрес получателя — только этой сети и только известного вида;
//   * приватный ключ выводится в момент подписи и затирается сразу после.

'use strict';
require('./webcrypto.js');                                       // подпись taproot берёт случайность из глобального crypto
const crypto = require('crypto');
const { NETWORKS } = require('./vendor/networks.js');

class UtxoError extends Error {
  constructor(code, msg) { super(msg); this.name = 'UtxoError'; this.code = code; }
}

// ── монеты и сети ─────────────────────────────────────────────────────────────
// reg — сеть regtest для проверки подписей на живом узле в тестах. Страница её
// выбрать не может: netKeyOf отдаёт только test или main.
const COINS = Object.freeze({
  btc: Object.freeze({ test: 'btc-signet', main: 'btc-mainnet', reg: 'btc-regtest', purposes: Object.freeze([84, 86, 49, 44]), maxCoins: 21_000_000n }),
  ltc: Object.freeze({ test: 'ltc-testnet4', main: 'ltc-mainnet', reg: 'ltc-regtest', purposes: Object.freeze([84, 49, 44]), maxCoins: 84_000_000n }),
});
const PURPOSE_TYPE = Object.freeze({ 44: 'pkh', 49: 'sh-wpkh', 84: 'wpkh', 86: 'tr' });
const SATS = 100_000_000n;

// Потолки — те же, что у сейфа (transitions.js HARD): комиссия не больше
// 100 000 сат и не больше 5 % отправляемой суммы. Ставку от обозревателя мы не
// проверить не можем, поэтому её ограничивает и этот потолок.
const LIMITS = Object.freeze({
  MIN_RATE: 1, MAX_RATE: 500,              // сат/вБ
  MAX_FEE_SATS: 100_000n, MAX_FEE_BPS: 500n,
  MAX_INPUTS: 100,                         // больше — транзакция слишком тяжёлая
  COINBASE_MATURITY: 100,
  GAP: 20,                                 // BIP-44: столько пустых адресов подряд — конец
  MAX_INDEX: 2000,                         // предохранитель обхода
});
const RBF_SEQUENCE = 0xfffffffd;           // можно ускорить заменой (BIP-125)
// Пополнение СЕЙФА заменять нельзя: новая комиссия — новый txid, и заранее
// подписанные переходы сейфа (они ссылаются на этот txid) станут мёртвыми.
// Движок такое пополнение отвергает (lifecycle.js, FUNDING_REPLACEABLE).
const FINAL_SEQUENCE = 0xfffffffe;

// Порог пыли — те же числа, что в transitions.js (DUST_BY_TYPE), масштаб по
// dustRelayFee сети: у Litecoin он вдесятеро выше. Тест сверяет их с оригиналом.
const DUST_BASE = Object.freeze({ tr: 330n, wsh: 330n, wpkh: 294n, pkh: 546n, sh: 540n });

const TX_RE = /^[0-9a-f]{64}$/;

// ── библиотеки (ES-модули; в старом Electron 28 — только через import) ─────────────────
let L = null, loading = null;
async function init() {
  if (L) return;
  if (!loading) {
    loading = Promise.all([
      import('@scure/btc-signer'), import('@scure/bip32'), import('@scure/bip39'),
      import('@scure/bip39/wordlists/english.js'),
    ]).then(([btc, bip32, bip39, en]) => {
      L = { btc, HDKey: bip32.HDKey, bip39, wordlist: en.wordlist };
    }).catch((e) => { loading = null; throw e; });
  }
  await loading;
}
function lib() { if (!L) throw new UtxoError('NOT_READY', 'кошелёк BTC/LTC не инициализирован (init)'); return L; }

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const eq = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

function netKeyOf(coin, mainnet) {
  const c = COINS[coin];
  if (!c) throw new UtxoError('BAD_COIN', 'монета: только btc или ltc');
  return mainnet === true ? c.main : c.test;
}
function coinOf(netKey) {
  for (const [id, c] of Object.entries(COINS)) if (c.main === netKey || c.test === netKey || c.reg === netKey) return id;
  throw new UtxoError('BAD_NETWORK', `сеть ${netKey} кошельку не известна`);
}
function card(netKey) {
  const c = NETWORKS[netKey];
  if (!c) throw new UtxoError('BAD_NETWORK', `неизвестная сеть: ${netKey}`);
  coinOf(netKey);
  return c;
}
// Параметры адресов для библиотеки — из ОДНОЙ карточки сети проекта.
function libNet(netKey) {
  const c = card(netKey);
  return { bech32: c.bech32, pubKeyHash: c.pubKeyHash, scriptHash: c.scriptHash, wif: c.wif };
}
function dustFor(type, netKey) {
  const base = DUST_BASE[type] !== undefined ? DUST_BASE[type] : 546n;
  return (base * BigInt(card(netKey).dustRelayFee)) / 3000n;
}
function scriptType(script) {
  const t = lib().btc.OutScript.decode(script).type;
  return t;
}

// ── фраза и сид ───────────────────────────────────────────────────────────────
function normalizeMnemonic(phrase) {
  return String(phrase || '').normalize('NFKD').toLowerCase().trim().split(/\s+/).filter(Boolean).join(' ');
}
// Сид BIP-39 (64 байта). Хранится он, а не фраза: из него выводятся все ключи,
// а показать фразу приложению не нужно никогда.
function seedFromMnemonic(phrase) {
  const { bip39, wordlist } = lib();
  const p = normalizeMnemonic(phrase);
  const n = p.split(' ').length;
  if (![12, 15, 18, 21, 24].includes(n)) throw new UtxoError('BAD_MNEMONIC', 'фраза — 12, 15, 18, 21 или 24 слова');
  if (!bip39.validateMnemonic(p, wordlist))
    throw new UtxoError('BAD_MNEMONIC', 'фраза не проходит проверку BIP-39 — опечатка в слове или не тот порядок');
  return bip39.mnemonicToSeedSync(p);
}
function checkSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 64) throw new UtxoError('BAD_SEED', 'сид должен быть 64 байта');
  return seed;
}
// Отпечаток главного ключа BIP-32 (8 hex) — как его показывают Sparrow и Electrum.
function fingerprintOf(seed) {
  const m = lib().HDKey.fromMasterSeed(checkSeed(seed));
  try { return m.fingerprint.toString(16).padStart(8, '0'); } finally { m.wipePrivateData(); }
}

// ── адреса ────────────────────────────────────────────────────────────────────
function paymentFor(purpose, pub33, netKey) {
  const { btc } = lib(), net = libNet(netKey);
  switch (purpose) {
    case 84: return btc.p2wpkh(pub33, net);
    case 49: return btc.p2sh(btc.p2wpkh(pub33, net), net);
    case 44: return btc.p2pkh(pub33, net);
    case 86:
      if (coinOf(netKey) !== 'btc') throw new UtxoError('BAD_PURPOSE', 'taproot-адреса кошелька — только у Bitcoin');
      return btc.p2tr(pub33.slice(1), undefined, net);
    default: throw new UtxoError('BAD_PURPOSE', `неизвестный вид адресов: ${purpose}`);
  }
}
const pathOf = (purpose, netKey, chain, index) => `m/${purpose}'/${card(netKey).coinType}'/0'/${chain}/${index}`;

// Наблюдатель: только ОТКРЫТЫЕ ключи счетов. Из него выводятся адреса для
// обхода цепи; потратить через него ничего нельзя.
function makeWatch(seed, netKey) {
  const { HDKey } = lib();
  card(netKey);
  const purposes = COINS[coinOf(netKey)].purposes;
  const master = HDKey.fromMasterSeed(checkSeed(seed));
  const accounts = {};
  try {
    for (const p of purposes) {
      const acct = master.derive(`m/${p}'/${card(netKey).coinType}'/0'`);
      accounts[p] = HDKey.fromExtendedKey(acct.publicExtendedKey);   // без приватной части
      acct.wipePrivateData();
    }
  } finally { master.wipePrivateData(); }
  const cache = new Map();
  const at = (purpose, chain, index) => {
    if (!accounts[purpose]) throw new UtxoError('BAD_PURPOSE', `вид адресов ${purpose} не для этой монеты`);
    if (chain !== 0 && chain !== 1) throw new UtxoError('BAD_CHAIN', 'ветка адресов: 0 (приём) или 1 (сдача)');
    if (!Number.isInteger(index) || index < 0 || index > LIMITS.MAX_INDEX) throw new UtxoError('BAD_INDEX', `недопустимый номер адреса: ${index}`);
    const k = `${purpose}/${chain}/${index}`;
    if (cache.has(k)) return cache.get(k);
    const pub = accounts[purpose].deriveChild(chain).deriveChild(index).publicKey;
    const pay = paymentFor(purpose, pub, netKey);
    const item = Object.freeze({ purpose, chain, index, path: pathOf(purpose, netKey, chain, index),
      address: pay.address, script: hex(pay.script), type: PURPOSE_TYPE[purpose] });
    cache.set(k, item);
    return item;
  };
  return Object.freeze({ netKey, purposes, at });
}

// Приватный ключ одного адреса — только на время подписи.
function privAt(seed, netKey, purpose, chain, index) {
  const { HDKey } = lib();
  const master = HDKey.fromMasterSeed(checkSeed(seed));
  try {
    const k = master.derive(pathOf(purpose, netKey, chain, index));
    const out = { priv: Uint8Array.from(k.privateKey), pub: Uint8Array.from(k.publicKey) };
    k.wipePrivateData();
    return out;
  } finally { master.wipePrivateData(); }
}

// ── адрес получателя и сумма ──────────────────────────────────────────────────
const ALLOWED_TO = new Set(['pkh', 'sh', 'wpkh', 'wsh', 'tr']);
function decodeTo(address, netKey) {
  const { btc } = lib();
  if (typeof address !== 'string') throw new UtxoError('BAD_ADDRESS', 'адрес получателя не указан');
  let a = address.trim();
  if (!a || a.length > 100) throw new UtxoError('BAD_ADDRESS', 'адрес получателя не указан');
  // Заглавная запись bech32 по BIP-173 допустима (её пишут QR-коды); смешанная — нет.
  const hrp = card(netKey).bech32;
  if (hrp && a.toLowerCase().startsWith(hrp + '1') && a === a.toUpperCase()) a = a.toLowerCase();
  let decoded;
  try { decoded = btc.Address(libNet(netKey)).decode(a); }
  catch (e) {
    throw new UtxoError('BAD_ADDRESS', `адрес не подходит для сети ${card(netKey).name}: проверьте монету и сеть (${String(e.message).slice(0, 80)})`);
  }
  if (!ALLOWED_TO.has(decoded.type)) throw new UtxoError('BAD_ADDRESS', `адрес вида «${decoded.type}» не поддерживается`);
  const script = btc.OutScript.encode(decoded);
  return { address: btc.Address(libNet(netKey)).encode(decoded), script, type: decoded.type };
}

function parseAmount(v, netKey) {
  if (typeof v !== 'string') throw new UtxoError('BAD_AMOUNT', 'сумма — строкой, например 0.001');
  const s = v.trim().replace(',', '.');
  if (!/^\d{1,9}(\.\d{1,8})?$/.test(s)) throw new UtxoError('BAD_AMOUNT', 'сумма: число, не больше 8 знаков после точки');
  const [i, f = ''] = s.split('.');
  const sats = BigInt(i) * SATS + BigInt(f.padEnd(8, '0'));
  if (sats <= 0n) throw new UtxoError('BAD_AMOUNT', 'сумма должна быть больше нуля');
  if (sats > COINS[coinOf(netKey)].maxCoins * SATS) throw new UtxoError('BAD_AMOUNT', 'сумма больше, чем монет существует');
  return sats;
}
function fmt(sats) {
  const v = BigInt(sats), neg = v < 0n, a = neg ? -v : v;
  const f = String(a % SATS).padStart(8, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + (a / SATS).toString() + (f ? '.' + f : '');
}
// Ставка в милли-сат/вБ целым числом: никакой плавающей точки в деньгах.
function rateMilli(feeRate) {
  const r = Number(feeRate);
  if (!Number.isFinite(r) || r < LIMITS.MIN_RATE || r > LIMITS.MAX_RATE)
    throw new UtxoError('BAD_FEE_RATE', `ставка комиссии: от ${LIMITS.MIN_RATE} до ${LIMITS.MAX_RATE} сат/вБ`);
  return BigInt(Math.round(r * 1000));
}
const feeFor = (vsize, milli) => (BigInt(vsize) * milli + 999n) / 1000n;

// ── монеты: проверка по байтам предыдущей транзакции ──────────────────────────
// u = { txid, vout, value (от обозревателя), height, purpose, chain, index, prevRaw (hex) }
function verifiedCoin(u, watch, tip) {
  const { btc } = lib();
  if (!u || typeof u.txid !== 'string' || !TX_RE.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0)
    throw new UtxoError('BAD_UTXO', 'монета описана неверно');
  if (typeof u.prevRaw !== 'string' || !/^([0-9a-f]{2})+$/.test(u.prevRaw))
    throw new UtxoError('BAD_UTXO', `нет байтов транзакции ${u.txid.slice(0, 12)}…`);
  const raw = unhex(u.prevRaw);
  let prev;
  try { prev = btc.Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true }); }
  catch (e) { throw new UtxoError('BAD_PREV_TX', `байты транзакции ${u.txid.slice(0, 12)}… не разбираются`); }
  if (prev.id !== u.txid) throw new UtxoError('SOURCE_LIED', `обозреватель прислал не ту транзакцию вместо ${u.txid.slice(0, 12)}…`);
  if (u.vout >= prev.outputsLength) throw new UtxoError('SOURCE_LIED', `в транзакции ${u.txid.slice(0, 12)}… нет выхода ${u.vout}`);
  const out = prev.getOutput(u.vout);
  const mine = watch.at(u.purpose, u.chain, u.index);
  if (hex(out.script) !== mine.script) throw new UtxoError('SOURCE_LIED', `выход ${u.txid.slice(0, 12)}…:${u.vout} не на наш адрес`);
  if (typeof u.value !== 'bigint' || out.amount !== u.value)
    throw new UtxoError('SOURCE_LIED', `обозреватель назвал другую сумму монеты ${u.txid.slice(0, 12)}…:${u.vout}`);
  if (!Number.isInteger(u.height) || u.height < 1) throw new UtxoError('UNCONFIRMED', 'монета ещё не подтверждена');
  const coinbase = prev.inputsLength === 1 && eq(prev.getInput(0).txid, new Uint8Array(32));
  if (coinbase && (!Number.isInteger(tip) || tip - u.height + 1 < LIMITS.COINBASE_MATURITY))
    throw new UtxoError('IMMATURE', 'награда за блок тратится только через 100 блоков');
  return { ...u, amount: out.amount, script: out.script, raw, coinbase, type: mine.type };
}

function inputFor(c, sequence = RBF_SEQUENCE) {
  const base = { txid: c.txid, index: c.vout, sequence };
  const wu = { script: c.script, amount: c.amount };
  switch (c.type) {
    case 'wpkh': return { ...base, witnessUtxo: wu };
    case 'sh-wpkh': return { ...base, witnessUtxo: wu, redeemScript: c.redeemScript };
    case 'pkh': return { ...base, nonWitnessUtxo: c.raw };
    case 'tr': return { ...base, witnessUtxo: wu, tapInternalKey: c.tapInternalKey };
    default: throw new UtxoError('BAD_UTXO', `вид монеты ${c.type} не поддерживается`);
  }
}
// Оценка размера входа (вБ) — для выбора монет; точный размер даёт подпись.
const IN_VB = { wpkh: 68, 'sh-wpkh': 91, pkh: 148, tr: 58 };
const outVb = (script) => 9 + script.length;
const CHANGE_VB = 43;                      // самый большой выход сдачи (bc1p…)

// Адрес сдачи — свой, ветки 1. Какие адреса заняты, говорят обозреватели, а соврать может и один: сдача ушла бы на
// адрес №1960 или на вид адресов, которым кошелёк не пользовался, и следующий обход её не нашёл бы — он идёт подряд
// и останавливается через GAP пустых. Настоящими точно являются лишь тратимые монеты (с выдуманной перевод
// недействителен), поэтому сдача остаётся на их виде адресов и не дальше GAP от них.
function changeAt(asked, picked, watch, to) {
  const own = picked.some(c => asked && c.purpose === asked.purpose);
  const purpose = own ? asked.purpose : picked[0].purpose;
  const said = own ? asked.index : asked && asked.next && asked.next[purpose];
  const far = LIMITS.GAP + Math.max(-1, ...picked.filter(c => c.purpose === purpose && c.chain === 1).map(c => c.index));
  const i = Math.min(Number.isInteger(said) && said >= 0 ? said : 0, far);
  const at = watch.at(purpose, 1, i);
  // Совпасть с получателем сдаче нельзя: выходы не различить, и проверка по байтам потеряла бы смысл.
  return at.script === hex(to.script) ? watch.at(purpose, 1, i < far ? i + 1 : i - 1) : at;
}

// ── перевод ───────────────────────────────────────────────────────────────────
// args: { seed, netKey, coins: [u…], tip, to, amount: 'max' | строка, feeRate,
//         change: { purpose, index, next: { вид: номер } }, rng? }
function buildSend(args) {
  const { btc } = lib();
  const { seed, netKey, tip } = args;
  checkSeed(seed);
  const watch = args.watch || makeWatch(seed, netKey);
  const to = decodeTo(args.to, netKey);
  const milli = rateMilli(args.feeRate);
  const max = args.amount === 'max';
  const want = max ? null : parseAmount(args.amount, netKey);
  const rng = typeof args.rng === 'function' ? args.rng : (n) => crypto.randomInt(n);
  const sequence = args.rbf === false ? FINAL_SEQUENCE : RBF_SEQUENCE;

  // Монеты — только проверенные по байтам и подтверждённые, без повторов.
  const seen = new Set(), pool = [];
  for (const u of Array.isArray(args.coins) ? args.coins : []) {
    const k = `${u && u.txid}:${u && u.vout}`;
    if (seen.has(k)) throw new UtxoError('BAD_UTXO', `монета ${k} указана дважды`);
    seen.add(k);
    pool.push(verifiedCoin(u, watch, tip));
  }
  if (!pool.length) throw new UtxoError('NO_FUNDS', 'нет подтверждённых монет для отправки');
  pool.sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1));

  // Выбор монет: крупные вперёд, пока хватает на сумму и комиссию с выходом сдачи.
  let picked;
  if (max) {
    if (pool.length > LIMITS.MAX_INPUTS)
      throw new UtxoError('TOO_MANY_INPUTS', `монет больше ${LIMITS.MAX_INPUTS} — «всё» одной транзакцией не отправить, отправьте частями`);
    picked = pool.slice();
  }
  else {
    picked = []; let sum = 0n;
    for (const c of pool) {
      if (picked.length >= LIMITS.MAX_INPUTS) break;
      picked.push(c); sum += c.amount;
      const vb = 11 + picked.reduce((s, x) => s + IN_VB[x.type], 0) + outVb(to.script) + CHANGE_VB;
      if (sum >= want + feeFor(vb, milli)) break;
    }
  }
  const change = changeAt(args.change, picked, watch, to);
  const changeScript = unhex(change.script);
  const sumIn = picked.reduce((s, c) => s + c.amount, 0n);
  if (!max && sumIn < want) {
    const total = pool.reduce((s, c) => s + c.amount, 0n);
    throw new UtxoError('NO_FUNDS', total < want
      ? `не хватает средств: доступно ${fmt(total)}, нужно ${fmt(want)} и комиссия`
      : `сумма требует больше ${LIMITS.MAX_INPUTS} монет — отправьте её частями`);
  }

  // Данные для подписи каждого входа.
  for (const c of picked) {
    if (c.type === 'sh-wpkh' || c.type === 'tr') {
      const { pub, priv } = privAt(seed, netKey, c.purpose, c.chain, c.index);
      priv.fill(0);
      const pay = paymentFor(c.purpose, pub, netKey);
      if (c.type === 'sh-wpkh') c.redeemScript = pay.redeemScript; else c.tapInternalKey = pay.tapInternalKey;
    }
  }

  // Порядок выходов случайный: сдачу не узнать по месту.
  const changeFirst = rng(2) === 1;
  const assemble = (send, chg) => {
    const tx = new btc.Transaction({ lowR: true });
    for (const c of picked) tx.addInput(inputFor(c, sequence));
    const outs = [{ script: to.script, amount: send }];
    if (chg !== null) outs[changeFirst ? 'unshift' : 'push']({ script: changeScript, amount: chg });
    for (const o of outs) tx.addOutput(o);
    for (let i = 0; i < picked.length; i++) {
      const c = picked[i];
      const { priv } = privAt(seed, netKey, c.purpose, c.chain, c.index);
      try { tx.signIdx(priv, i); } finally { priv.fill(0); }
    }
    tx.finalize();
    return tx;
  };

  // Комиссия догоняет настоящий размер подписанной транзакции.
  let fee = feeFor(11 + picked.reduce((s, c) => s + IN_VB[c.type], 0) + outVb(to.script) + (max ? 0 : outVb(changeScript)), milli);
  let tx = null, send = 0n, chg = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (max) { send = sumIn - fee; chg = null; }
    else {
      send = want;
      const rest = sumIn - want - fee;
      if (rest < 0n) throw new UtxoError('NO_FUNDS', `не хватает на комиссию: доступно ${fmt(sumIn)}, нужно ${fmt(want + fee)}`);
      chg = rest >= dustFor(scriptType(changeScript), netKey) ? rest : null;
    }
    if (send < dustFor(to.type, netKey)) throw new UtxoError('DUST', `сумма ${fmt(send)} меньше порога пыли сети — её не примут`);
    tx = assemble(send, chg);
    const need = feeFor(tx.vsize, milli);
    const actual = sumIn - send - (chg === null ? 0n : chg);
    if (actual >= need) { fee = actual; break; }
    fee = need;
    tx = null;
  }
  if (!tx) throw new UtxoError('FEE_LOOP', 'не удалось подобрать комиссию');

  const out = verifySend(tx.extract(), { netKey, picked, to, changeScript, send, fee, sumIn, change: chg === null ? null : change });
  // Номер выхода получателя — из байтов: он нужен сейфу как точка пополнения.
  const parsed = btc.Transaction.fromRaw(tx.extract());
  for (let i = 0; i < parsed.outputsLength; i++) if (eq(parsed.getOutput(i).script, to.script)) out.toVout = i;
  out.rbf = sequence === RBF_SEQUENCE;
  return out;
}

// Повторный разбор ГОТОВЫХ байтов. Окно подтверждения показывает то, что здесь
// получилось, а не переменные, которыми транзакцию собирали.
function verifySend(raw, ctx) {
  const { btc } = lib();
  const { netKey, picked, to, changeScript, send, fee, sumIn } = ctx;
  const tx = btc.Transaction.fromRaw(raw, { allowUnknownOutputs: false });
  if (tx.inputsLength !== picked.length) throw new UtxoError('VERIFY', 'число входов не совпало с выбранными монетами');
  const want = new Set(picked.map(c => `${c.txid}:${c.vout}`));
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    const k = `${hex(inp.txid)}:${inp.index}`;
    if (!want.delete(k)) throw new UtxoError('VERIFY', `вход ${k} не из выбранных монет`);
    if (!(inp.finalScriptWitness && inp.finalScriptWitness.length) && !(inp.finalScriptSig && inp.finalScriptSig.length))
      throw new UtxoError('VERIFY', `вход ${i} не подписан`);
  }
  const net = libNet(netKey);
  let sumOut = 0n, toCount = 0, changeCount = 0;
  const outputs = [];
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    sumOut += o.amount;
    const address = btc.Address(net).encode(btc.OutScript.decode(o.script));
    if (eq(o.script, to.script)) {
      toCount++;
      if (o.amount !== send) throw new UtxoError('VERIFY', 'сумма получателю в байтах не та');
      outputs.push({ address, amount: fmt(o.amount), sats: o.amount.toString(), kind: 'to' });
    } else if (eq(o.script, changeScript)) {
      changeCount++;
      outputs.push({ address, amount: fmt(o.amount), sats: o.amount.toString(), kind: 'change' });
    } else throw new UtxoError('VERIFY', `в транзакции чужой выход ${address}`);
    if (o.amount < dustFor(scriptType(o.script), netKey)) throw new UtxoError('VERIFY', `выход ${address} меньше порога пыли`);
  }
  if (toCount !== 1 || changeCount > 1) throw new UtxoError('VERIFY', 'выходы транзакции не совпали с намерением');
  const realFee = sumIn - sumOut;
  if (realFee !== fee) throw new UtxoError('VERIFY', 'комиссия в байтах не совпала с расчётом');
  if (realFee <= 0n) throw new UtxoError('VERIFY', 'комиссия должна быть положительной');
  if (realFee > LIMITS.MAX_FEE_SATS)
    throw new UtxoError('FEE_TOO_HIGH', `комиссия ${fmt(realFee)} выше потолка ${fmt(LIMITS.MAX_FEE_SATS)} — уменьшите ставку`);
  if (realFee * 10000n > send * LIMITS.MAX_FEE_BPS)
    throw new UtxoError('FEE_TOO_HIGH', `комиссия ${fmt(realFee)} больше 5 % суммы ${fmt(send)} — отправьте больше или снизьте ставку`);
  const vsize = tx.vsize;
  if (realFee * 1000n < BigInt(vsize) * BigInt(LIMITS.MIN_RATE * 1000)) throw new UtxoError('VERIFY', 'ставка ниже 1 сат/вБ — сеть не примет');
  return {
    netKey, txid: tx.id, raw: hex(raw), vsize,
    to: to.address, sent: fmt(send), sentSats: send.toString(),
    fee: fmt(realFee), feeSats: realFee.toString(), feeRate: Math.round(Number(realFee) * 100 / vsize) / 100,
    total: fmt(send + realFee), inputs: picked.length, inputSum: fmt(sumIn), outputs,
    changeAddress: ctx.change ? ctx.change.address : null,
  };
}

module.exports = {
  init, COINS, PURPOSE_TYPE, LIMITS, IN_VB, UtxoError,
  netKeyOf, coinOf, libNet, dustFor,
  normalizeMnemonic, seedFromMnemonic, fingerprintOf, makeWatch,
  decodeTo, parseAmount, fmt, buildSend, verifySend, checkCoin: verifiedCoin, keyAt: (...a) => privAt(...a).priv,
};
