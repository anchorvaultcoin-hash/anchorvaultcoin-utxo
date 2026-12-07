// Отдельный слой адресов депозита.
//
// Почему он отдельный. Эксперимент §7 показал, что BIP-352 нельзя совместить
// с taproot-деревом сейфа: выход silent payment полностью определён как
// P_k = B_spend + t_k·G, места под коммитмент к дереву в нём нет. Гнуть BIP-352
// под нашу схему запрещено. Значит, адреса депозита живут СВОИМ слоем, а сейф —
// своим, и связывает их операция помещения средств в сейф.
//
//   слой адресов          →   выход под одним ключом   →   свежий сейф
//   (BIP-352 или BIP-32)      (ещё НЕ сейф!)               (новый эфемерный
//                                                           ключ, новый
//                                                           предподписанный
//                                                           переход)
//
// ЧЕСТНО ПРО ОКНО. Между приходом средств на адрес депозита и их помещением в
// сейф деньги лежат под одним ключом. Это ровно то, чего сейф избегает.
// Окно сужается автоматическим переводом при первом подтверждении, но не
// исчезает. Никакая схема адресов его не убирает: предподписанный переход
// привязан к outpoint, а outpoint будущего депозита заранее не существует.

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync, validateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const sp = require('../../bip352/silent_payments.js');
const { NETWORKS } = require('../network_rules/networks.js');
const { derivedCandidates, seedFingerprint } = require('../keys/domains.js');
const { checkFee, dustThresholdFor } = require('../covenant/transitions.js');

class DepositError extends Error {
  constructor(code, msg) { super(msg); this.name = 'DepositError'; this.code = code; }
}

const P = sp.P;
// БОЕВЫЕ СЕТИ ЗАКРЫТЫ — как и во всём проекте, и ОДНОЙ функцией, а не четырьмя
// копиями условия. Слой депозита был единственным местом без этого запрета:
// кошелёк (открытие, создание, подготовка перевода), мост (/prepare-send,
// /broadcast), создание сейфа и создание кошелька майнет отвергают, а здесь
// можно было получить боевой адрес депозита и подписать боевую транзакцию.
// Довести дело до конца всё равно нельзя — создание сейфа откажет, — то есть
// настоящие деньги оказались бы на адресе, с которого их достаёт только ключ
// депозита вручную.
function assertNotMainnet(net, netKey) {
  if (net && net.chain === 'main')
    throw new DepositError('MAINNET_BLOCKED', `сеть ${netKey} боевая: модуль в майнет не выпущен`);
}

const hrpFor = netKey => (NETWORKS[netKey] && NETWORKS[netKey].chain === 'main') ? 'sp' : 'tsp';

// ── Слой 1: детерминированные свежие адреса (BIP-86 taproot key path) ──
// Простейший вариант: каждый депозит получает свой адрес. Никаких третьих
// сторон, никакого сканирования. Минус — адрес нужно выдавать каждый раз.
function derivedDepositLayer({ mnemonic, netKey, account = 0, vaultMnemonics = [] }) {
  const net = NETWORKS[netKey];
  if (!net) throw new DepositError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  assertNotMainnet(net, netKey);
  const phrase = String(mnemonic || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!validateMnemonic(phrase, wordlist))
    throw new DepositError('BAD_MNEMONIC', 'фраза не проходит проверку');

  // Фраза слоя депозита обязана отличаться от фразы ключей сейфа.
  // Иначе компрометация одного секрета отдаёт и непереведённые депозиты,
  // и ключ main — то есть окно финансирования становится дырой в оба конца.
  const norm = m => String(m || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (vaultMnemonics.map(norm).includes(phrase))
    throw new DepositError('SHARED_SEED',
      'фраза слоя депозита совпадает с фразой ключей сейфа: нужны разные секреты');
  const master = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase));

  const at = (index) => {
    const path = `m/86'/${net.coinType}'/${account}'/0/${index}`;
    const hd = master.derive(path);
    if (!hd.privateKey) throw new DepositError('DERIVE_FAILED', `не вывелся ключ ${path}`);
    const pub = schnorr.getPublicKey(hd.privateKey);
    const pay = btc.p2tr(pub, undefined, net, true);
    return { index, path, priv: hd.privateKey, pub, address: pay.address, script: pay.script };
  };
  return { kind: 'derived', netKey, at, addressAt: i => at(i).address,
           // Замечание 6: кто держит непереведённый депозит.
           custodyKey: {
             holder: 'отдельный ключ слоя депозита (BIP-86 из СВОЕЙ фразы)',
             derivedFrom: `m/86'/${net.coinType}'/${account}'/0/i`,
             notMain: true,
             risk: 'до перевода в сейф средства защищены ОДНИМ этим ключом',
           } };
}

// R4-09: ловушка на грубую ошибку — ключ слоя депозита, снятый с той же фразы,
// что ключи сейфа. Перебор стандартных путей ничего не ДОКАЗЫВАЕТ (2^31 путей),
// и это та же честная формулировка, что у revault в domains.js: доказательство
// даёт отдельная фраза, а не перебор. Без vaultMnemonics проверять нечем —
// возвращаем false, и слой остаётся с domainVerified=false.
function assertSilentIsolated({ bScan, bSpend }, vaultMnemonics = [], opts = {}) {
  if (!Array.isArray(vaultMnemonics) || !vaultMnemonics.length) return false;
  const xonly = v => hex.encode(schnorr.getPublicKey(sp.be256(v)));
  const mine = new Map([[xonly(bScan), 'scan'], [xonly(bSpend), 'spend']]);
  for (const m of vaultMnemonics) {
    const cand = derivedCandidates(m, opts);
    for (const [k, name] of mine)
      if (cand.has(k))
        throw new DepositError('SHARED_SEED',
          `${name}-ключ слоя депозита выводится из фразы ключей сейфа: одна украденная фраза отдаёт и сейф, и непереведённые депозиты`);
  }
  return true;
}

// Слой BIP-352 из СВОЕЙ секретной фразы — рекомендуемый способ.
// Пути по BIP-352: scan = m/352'/coin'/account'/1'/0, spend = …/0'/0.
// Сильная гарантия здесь та же, что у revault: фраза слоя обязана отличаться от
// фраз владельца, и это сверяется по отпечатку, а не «мы так решили».
const SILENT_SCAN_PATH  = (coin, account) => `m/352'/${coin}'/${account}'/1'/0`;
const SILENT_SPEND_PATH = (coin, account) => `m/352'/${coin}'/${account}'/0'/0`;

function silentFromMnemonic({ mnemonic, netKey, account = 0, vaultMnemonics = [], domainScan = {} }) {
  const net = NETWORKS[netKey];
  if (!net) throw new DepositError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  assertNotMainnet(net, netKey);
  const phrase = String(mnemonic || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!validateMnemonic(phrase, wordlist))
    throw new DepositError('BAD_MNEMONIC', 'фраза слоя депозита не проходит проверку');
  const fp = seedFingerprint(phrase);
  for (const m of vaultMnemonics) {
    if (seedFingerprint(m) === fp)
      throw new DepositError('SHARED_SEED',
        'фраза слоя депозита совпадает с фразой ключей сейфа: нужны разные секреты');
  }
  const master = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase));
  const at = (path) => {
    const hd = master.derive(path);
    if (!hd.privateKey) throw new DepositError('DERIVE_FAILED', `не вывелся ключ ${path}`);
    return hex.encode(hd.privateKey);
  };
  const scanPath = SILENT_SCAN_PATH(net.coinType, account), spendPath = SILENT_SPEND_PATH(net.coinType, account);
  const layer = silentDepositLayer({ scanPriv: at(scanPath), spendPriv: at(spendPath),
                                     netKey, vaultMnemonics, domainScan });
  return { ...layer, domainVerified: vaultMnemonics.length > 0, seedFingerprint: fp,
           paths: { scan: scanPath, spend: spendPath },
           custodyKey: { ...layer.custodyKey, derivedFrom: `${scanPath} (scan), ${spendPath} (spend) из СВОЕЙ фразы` } };
}

// ── Слой 2: один публикуемый адрес BIP-352 ──
// Адрес статичен и публикуется навсегда, но каждый платёж ложится в отдельный
// on-chain выход. Это НЕ делает адрес сейфа многоразовым — выходы обычные,
// одноключевые, и их всё равно надо помещать в сейф по одному.
// РАУНД 4 (R4-09). Асимметрия, которую нашли при разборе раунда 4:
// `derivedDepositLayer` обязан отличаться фразой от ключей сейфа (SHARED_SEED),
// а этот слой принимал СЫРЫЕ ключи и не проверял ничего, кроме нуля. То есть
// b_spend, снятый с того же seed, что main/pult, проходил молча — и компрометация
// одной фразы отдавала и сейф, и все непереведённые депозиты (класс U-13).
//
// Честно о пределах: доказать «ключ не выведен из фразы» для сырых 32 байт
// нельзя — путей вывода 2^31. Поэтому здесь ровно то же построение, что у
// revault (domains.js): сильная гарантия даётся ФРАЗОЙ (см. silentFromMnemonic
// ниже), а для сырых ключей остаётся ловушка на грубую ошибку — перебор
// стандартных путей владельца. Плюс два решаемых вопроса: ключ обязан быть в
// диапазоне кривой, и scan ≠ spend (сканирующий ключ отдают наружу — совпадение
// означает, что сканер может тратить).
function silentDepositLayer({ scanPriv, spendPriv, netKey, vaultMnemonics = [], domainScan = {},
                              allowUnverifiedKeys = false }) {
  const net = NETWORKS[netKey];
  if (!net) throw new DepositError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  assertNotMainnet(net, netKey);
  const scalar = (h, what) => {
    let bytes;
    try { bytes = hex.decode(h); } catch { throw new DepositError('BAD_KEY', `${what}: не hex`); }
    if (bytes.length !== 32) throw new DepositError('BAD_KEY', `${what}: нужно ровно 32 байта, получено ${bytes.length}`);
    const v = sp.toInt(bytes);
    if (v === 0n || v >= sp.N) throw new DepositError('BAD_KEY', `${what}: вне диапазона секретных ключей secp256k1`);
    return v;
  };
  const bScan = scalar(scanPriv, 'scan-ключ');
  const bSpend = scalar(spendPriv, 'spend-ключ');
  if (bScan === bSpend)
    throw new DepositError('SAME_KEY',
      'scan-ключ совпадает со spend-ключом: сканирующий ключ публикуется или отдаётся сервису — тогда он же и тратит');
  const verified = assertSilentIsolated({ bScan, bSpend }, vaultMnemonics, domainScan);
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-14). «Мы предполагаем, что оператор дал независимый
  // ключ» — не security guarantee. Если фраз владельца не передали, изоляцию
  // доказать нечем (сырые байты не несут происхождения), и такой режим обязан
  // быть ОСОЗНАННЫМ выбором вызывающего, а не молчаливым значением по умолчанию.
  // Проверяемый путь — silentFromMnemonic (своя фраза, сверка отпечатка).
  if (!verified && !allowUnverifiedKeys)
    throw new DepositError('UNVERIFIED_KEYS',
      'изоляцию сырых scan/spend ключей от ключей сейфа доказать нечем: передайте vaultMnemonics, ' +
      'используйте silentFromMnemonic (фраза слоя) либо признайте режим явно — allowUnverifiedKeys: true');
  const Bscan = P.BASE.multiply(bScan), Bspend = P.BASE.multiply(bSpend);
  const address = sp.encodeAddress(Bscan, Bspend, hrpFor(netKey));

  // tx — ответ узла getrawtransaction(verbose) плюс prevout по каждому входу.
  //
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-16, класс A-3 «ответ узла — внешний вход»). Раньше
  // эти данные уходили в реализацию BIP-352 без проверки формы: отсутствующий
  // `prevout`, не-hex в свидетеле или объект вместо строки в `outputs` давали
  // сырой TypeError из глубины библиотеки. Для сторожа этот класс закрыли (A-3),
  // а слой депозита остался: скомпрометированный или просто сломанный RPC ронял
  // сканирование, то есть приём депозитов, и отличить «сломанный узел» от
  // «депозита нет» было нечем.
  const isHex = (v, n = null) => typeof v === 'string' && v.length % 2 === 0
    && /^[0-9a-fA-F]*$/.test(v) && (n === null || v.length === n);
  function checkScanInput(vin, outputs) {
    if (!Array.isArray(vin) || !vin.length)
      throw new DepositError('BAD_NODE_REPLY', 'vin: ожидался непустой массив входов');
    vin.forEach((i, k) => {
      if (!i || typeof i !== 'object') throw new DepositError('BAD_NODE_REPLY', `vin[${k}]: ожидался объект`);
      const spk = i.prevout && i.prevout.scriptPubKey && i.prevout.scriptPubKey.hex;
      if (!isHex(spk)) throw new DepositError('BAD_NODE_REPLY', `vin[${k}].prevout.scriptPubKey.hex: нет hex-скрипта предыдущего выхода`);
      // outpoint участвует в inputHash по BIP-352 — без него сканирование
      // бессмысленно, и именно на нём раньше падал сырой «hex: string expected».
      if (!isHex(i.txid, 64)) throw new DepositError('BAD_NODE_REPLY', `vin[${k}].txid: ожидался txid (32 байта hex)`);
      if (!Number.isInteger(i.vout) || i.vout < 0) throw new DepositError('BAD_NODE_REPLY', `vin[${k}].vout: ожидалось целое ≥ 0`);
      if (i.txinwitness !== undefined && i.txinwitness !== null) {
        if (Array.isArray(i.txinwitness)) {
          if (!i.txinwitness.every(w => isHex(w))) throw new DepositError('BAD_NODE_REPLY', `vin[${k}].txinwitness: не hex`);
        } else if (!isHex(i.txinwitness)) throw new DepositError('BAD_NODE_REPLY', `vin[${k}].txinwitness: не hex`);
      }
      const ss = i.scriptSig && typeof i.scriptSig === 'object' ? i.scriptSig.hex : i.scriptSig;
      if (ss !== undefined && ss !== null && ss !== '' && !isHex(ss))
        throw new DepositError('BAD_NODE_REPLY', `vin[${k}].scriptSig: не hex`);
    });
    if (!Array.isArray(outputs)) throw new DepositError('BAD_NODE_REPLY', 'outputs: ожидался массив x-only ключей');
    outputs.forEach((o, k) => {
      if (!isHex(o, 64)) throw new DepositError('BAD_NODE_REPLY', `outputs[${k}]: ожидался x-only ключ (32 байта hex)`);
    });
  }
  function scanTx({ vin, outputs }) {
    checkScanInput(vin, outputs);
    let res;
    try {
      res = sp.scanOutputs({ vin, outputs, scanPriv, spendPub: hex.encode(Bspend.toBytes(true)) });
    } catch (e) {
      // Форма проверена выше — значит это отказ самой реализации BIP-352
      // (невалидная точка, ключ вне кривой и т. п.). Наружу он идёт типизированно.
      throw new DepositError('SCAN_FAILED', `сканирование не выполнено: ${e.message}`);
    }
    return res.found.map(f => {
      // Приватный ключ найденного выхода: b_spend + t_k, с поправкой чётности.
      let d = sp.modN(bSpend + sp.modN(sp.toInt(hex.decode(f.tweak))));
      if (!P.BASE.multiply(d).hasEvenY()) d = sp.modN(sp.N - d);
      const pub = hex.decode(f.output);
      return { pub, priv: sp.be256(d), tweak: f.tweak,
               script: btc.OutScript.encode({ type: 'tr', pubkey: pub }) };
    });
  }
  return { kind: 'silent', netKey, address, scanTx, Bscan, Bspend,
           // domainVerified — ПРОВЕРЕНО здесь: сверка с фразами владельца прошла.
           // У сырых ключей без фраз доказательства изоляции нет и быть не может.
           domainVerified: verified,
           // Замечание 6: кто держит непереведённый депозит.
           custodyKey: {
             holder: 'spend-ключ слоя депозита: b_spend + t_k для каждого выхода',
             derivedFrom: 'b_spend слоя (сканирование требует ещё и b_scan)',
             notMain: true,
             risk: 'компрометация b_spend отдаёт ВСЕ непереведённые депозиты сразу',
           } };
}


// ── ИСПРАВЛЕНИЕ B-1 (аудит REPORT_15) ──────────────────────────────────────
// Тапвик BIP-341: d' = d + taggedHash('TapTweak', x(P)), с поправкой чётности.
function taprootTweakPriv(priv) {
  let d = sp.modN(sp.toInt(priv));
  const pub = sp.P.BASE.multiply(d);
  if (!pub.hasEvenY()) d = sp.modN(sp.N - d);
  const t = sp.modN(sp.toInt(sp.taggedHash('TapTweak', pub.toBytes(true).slice(1))));
  return sp.be256(sp.modN(d + t));
}

// Возвращает ключ, которым РЕАЛЬНО тратится этот выход, и отказывается
// подписывать, если ни один вариант не соответствует scriptPubKey.
// Раньше здесь всегда подписывался внутренний ключ, и узел отвергал трату
// с BIP-86-адреса как `Invalid Schnorr signature` — вход в сейф не работал.
function outputSigningKey(priv, script) {
  if (!(script instanceof Uint8Array) || script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20)
    throw new DepositError('BAD_SCRIPT', 'выход депозита не является P2TR');
  const outKey = hex.encode(script.slice(2));
  if (hex.encode(schnorr.getPublicKey(priv)) === outKey) return priv;      // BIP-352: ключ уже выходной
  const tweaked = taprootTweakPriv(priv);
  if (hex.encode(schnorr.getPublicKey(tweaked)) === outKey) return tweaked; // BIP-86: нужен тапвик
  throw new DepositError('KEY_MISMATCH',
    'приватный ключ не соответствует выходу депозита ни напрямую, ни через тапвик');
}

// ── Мост к сейфу ──
// Возвращает функцию fund(), пригодную для createVault: она строит и подписывает
// перевод депозита на адрес нового сейфа, но НЕ публикует его. Публикация
// произойдёт только после того, как переход предподписан и bundle отмечен READY.
function fundFromDeposit({ deposit, netKey, feeSats = 1000n }) {
  const net = NETWORKS[netKey];
  if (!net) throw new DepositError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  assertNotMainnet(net, netKey);
  const amount = BigInt(deposit.amount);
  const fee = BigInt(feeSats);
  if (fee <= 0n) throw new DepositError('BAD_FEE', 'комиссия должна быть положительной');
  // РАУНД 4 (R4-07): потолок комиссии. Это был ЕДИНСТВЕННЫЙ денежный путь
  // модуля без него: остальные сборщики зовут checkFee (жёсткие инварианты
  // 100 000 сат и 5 % от суммы, transitions.js). Здесь же защитой была только
  // проверка на пыль — то есть опечатка в feeSats или подставленное ПУЛЬТОМ
  // значение сжигало майнеру почти весь депозит, и отозвать это нечем:
  // пополнение подписывается без RBF (U-5) специально.
  checkFee(fee, amount);
  // Порог пыли проверяется НИЖЕ, по настоящему выходу. Здесь стояло вписанное
  // 330 — биткоиновая величина для taproot; Litecoin держит dustRelayFee
  // вдесятеро выше, и настоящий порог там 3300. Пополнение на сумму между этими
  // числами собиралось успешно, а литкоиновый узел отвергал его как пыль — а
  // пополнение подписывается без RBF (U-5), значит сменить комиссию нельзя и
  // сейф остаётся непополненным. Тот же класс, что NEW-32 у разгона сторожа.
  // Проверка переехала внутрь fund(), потому что порог зависит от ТИПА выхода, а
  // адрес сейфа известен только там.
  if (amount <= fee)
    throw new DepositError('DUST', `после комиссии не остаётся ничего: ${amount} минус ${fee}`);

  return async function fund(vaultAddress) {
    const outScript = btc.OutScript.encode(btc.Address(net).decode(vaultAddress));
    const dust = dustThresholdFor(outScript, netKey);
    if (amount - fee <= dust)
      throw new DepositError('DUST',
        `после комиссии остаётся ${amount - fee} — ниже порога пыли ${dust} для сети ${netKey}`);
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    // U-5: пополнение не сигналит RBF — замена комиссии сменила бы txid и
    // обесточила предподписанный материал. Комиссия задаётся один раз, здесь.
    tx.addInput({ txid: hex.decode(deposit.txid), index: deposit.vout,
                  witnessUtxo: { script: deposit.script, amount }, sequence: 0xfffffffe });
    tx.addOutput({ script: outScript, amount: amount - fee });

    // Deposit-выход — taproot key path. Подписывать надо ключом ВЫХОДА, а не
    // внутренним: у BIP-86-адреса выходной ключ тапвикнут (Q = P + t·G), у
    // BIP-352 выходной ключ уже готов. Ключ не угадывается — он ПРОВЕРЯЕТСЯ
    // против того, что реально записано в scriptPubKey.
    const msg = tx.preimageWitnessV1(0, [deposit.script], btc.SigHash.DEFAULT, [amount]);
    const sig = schnorr.sign(msg, outputSigningKey(deposit.priv, deposit.script),
                             Uint8Array.from(require('crypto').randomBytes(32)));
    tx.updateInput(0, { finalScriptWitness: [sig] });

    const raw = hex.encode(tx.extract());
    return { txid: tx.id, vout: 0, amount: amount - fee, raw };
  };
}

// Слабый режим — ОТДЕЛЬНЫМ ИМЕНЕМ, а не флагом внутри объекта параметров.
// Так он виден в точке вызова и находится грепом при ревью: «кто у нас вообще
// строит слой депозита на недоказуемых ключах». Механика та же.
function silentDepositLayerUnverified(args) {
  return silentDepositLayer({ ...args, allowUnverifiedKeys: true });
}

// outputSigningKey экспортируется НЕ ради удобства: встроенный кошелёк тратит
// такие же taproot-выходы, и вторая реализация правила «ключ проверяется против
// scriptPubKey, а не угадывается» разошлась бы с этой — на деньгах.
module.exports = { derivedDepositLayer, silentDepositLayer, silentDepositLayerUnverified,
                   silentFromMnemonic, assertSilentIsolated, outputSigningKey, taprootTweakPriv,
                   fundFromDeposit, DepositError, hrpFor, SILENT_SCAN_PATH, SILENT_SPEND_PATH };
