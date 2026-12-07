// Построение и подписание переходов state machine.
//
// Два жёстких правила этого модуля:
//  1. nSequence НИКОГДА не берётся из аргумента. Он читается из байтов того
//     тапскрипта, который реально попадёт в свидетель (закрывает H-02).
//  2. Границы комиссии — hard invariant. Снаружи их не переопределить:
//     в сигнатуре нет параметра limits (закрывает H-03).

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { controlBlockFor, SEQ_NO_TIMELOCK_RBF, seqForBlocks } = require('./covenant.js');
const { csvFromScript, parseLeaf } = require('../tx_parser/parse.js');
const { NETWORKS } = require('../network_rules/networks.js');

class TxError extends Error {
  constructor(code, msg) { super(msg); this.name = 'TxError'; this.code = code; }
}

// ── HARD INVARIANTS. Не аргументы, а константы модуля. ──
const HARD = {
  MAX_FEE_SATS: 100_000n,   // абсолютный потолок комиссии
  MAX_FEE_BPS: 500n,        // и не более 5 % от тратимой суммы
  DUST_P2TR: 330n,
  MAX_MONEY: 21_000_000n * 100_000_000n,
};

// Якорный выход для разгона застрявшей транзакции (CPFP).
//
// ВАЖНО (§10): это механизм управления комиссией, а НЕ причина безопасности.
// Ни одно свойство сейфа не опирается на то, что якорь сработает.
//
// Разгон дочерней транзакцией работает на уровне консенсуса и не требует P2A:
// нужен любой выход, который может потратить кто угодно. P2A дешевле и не
// требует свидетеля, но стандартен только с Bitcoin Core 28. Там, где его нет
// (Litecoin), ставится P2WSH(OP_TRUE) — обычный segwit-выход, тратится
// свидетелем из одного элемента 0x51.
const P2A_SCRIPT = hex.decode('51024e73');
const P2A_VALUE  = 240n;

// P2WSH от скрипта OP_TRUE.
const ANYONE_SCRIPT = Uint8Array.from([0x51]);
const P2WSH_TRUE_SCRIPT = (() => {
  const h = sha256(ANYONE_SCRIPT);
  const out = new Uint8Array(34); out[0] = 0x00; out[1] = 0x20; out.set(h, 2); return out;
})();
const P2WSH_TRUE_VALUE = 330n;      // порог пыли для P2WSH

// Запас над порогом пыли (REPORT_21 §1.7, решение принято в REPORT_22).
// Порог измерен бисекцией на узле и совпадал с номиналом ровно — запас нулевой.
// Транзакции подписываются на годы вперёд, переподписать их нечем: если сеть
// поднимет dustRelayFee хоть на процент, вся цепочка перестаёт ретранслироваться.
// +40 % — это 96 сат на сейф в BTC и 1320 в LTC; номинал не сгорает, ребёнок
// забирает его обратно как вход.
const ANCHOR_MARGIN_BPS = 4000n;
const withMargin = v => v + (v * ANCHOR_MARGIN_BPS) / 10000n;

// Ключевой якорь (docs/RELAY_RBF_DECISION.md, вариант A) — как anchor outputs
// в Lightning до эфемерных якорей:
//   <anchorPub> CHECKSIG IFDUP NOTIF 16 CHECKSEQUENCEVERIFY ENDIF
// Путь ключа: свидетель [sig, script] — только сторож. Путь «кто угодно»:
// [<пусто>, script] — не раньше 16 блоков ПОСЛЕ подтверждения родителя, то есть
// когда пиннинг уже бессмыслен. Атакующему нечего занимать: у него нет ключа.
// Нужно там, где узел не умеет full-RBF (Litecoin Core 0.21).
const KEYED_ANCHOR_CSV = 16;
function keyedAnchorScript(anchorPub) {
  if (!(anchorPub instanceof Uint8Array) || anchorPub.length !== 33 || (anchorPub[0] !== 2 && anchorPub[0] !== 3))
    throw new TxError('BAD_ANCHOR_KEY', 'ключ якоря должен быть сжатым secp256k1-ключом (33 байта)');
  // U-10: точка на кривой, иначе сторож никогда не разгонит.
  try { secp256k1.Point.fromBytes(anchorPub); }
  catch { throw new TxError('BAD_ANCHOR_KEY', 'ключ якоря не является точкой secp256k1'); }
  return btc.Script.encode([anchorPub, 'CHECKSIG', 'IFDUP', 'NOTIF', KEYED_ANCHOR_CSV, 'CHECKSEQUENCEVERIFY', 'ENDIF']);
}
function p2wshOf(script) {
  const h = sha256(script);
  const out = new Uint8Array(34); out[0] = 0x00; out[1] = 0x20; out.set(h, 2); return out;
}

// Какой якорь ставить в этой сети. Решает карточка сети, не вызывающий код.
// anchorPub нужен только сетям с ключевым якорем; в остальных игнорируется.
// kindOverride — R-4 (REPORT_24): вид якоря — свойство BUNDLE, записанное при
// создании, а не сегодняшней карточки сети. Обновление ПУЛЬТа (P2A → ключевой,
// U-8) делало старые сейфы нечитаемыми при живых деньгах на цепи. Загрузчик
// обязан читать то, что когда-либо писал; новые bundle пишут текущий вид.
function anchorFor(netKey, anchorPub = null, kindOverride = null) {
  const card = NETWORKS[netKey];
  if (!card) throw new TxError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const kind = kindOverride || card.anchor || null;
  if (kind === 'p2a')        return { kind, script: P2A_SCRIPT, value: withMargin(P2A_VALUE), witness: [] };
  if (kind === 'p2wsh-true')
    return { kind, script: P2WSH_TRUE_SCRIPT,
             // Значение якоря обязано быть не ниже порога пыли ЭТОЙ сети.
             value: withMargin(dustThresholdFor(P2WSH_TRUE_SCRIPT, netKey)),
             witness: [ANYONE_SCRIPT] };
  if (kind === 'p2wsh-key') {
    if (!anchorPub) throw new TxError('NO_ANCHOR_KEY', `в сети ${netKey} якорь ключевой: нужен anchorPub`);
    const ws = keyedAnchorScript(anchorPub);
    const script = p2wshOf(ws);
    // witness здесь — путь «кто угодно после 16 блоков»; путь ключа собирает
    // signAnchorInput. Значение — порог пыли P2WSH этой сети с запасом.
    return { kind, script, value: withMargin(dustThresholdFor(script, netKey)),
             witness: [new Uint8Array(0), ws], witnessScript: ws, keyed: true, csv: KEYED_ANCHOR_CSV };
  }
  if (kind === null || kind === 'none') return null;
  throw new TxError('UNKNOWN_ANCHOR', `неизвестный тип якоря: ${kind}`);
}

// Подпись входа ключевого якоря ключом сторожа (P2WSH v0, SIGHASH_ALL).
function signAnchorInput(tx, inputIndex, netKey, { anchorPub, anchorPriv, anchorKind = null }) {
  const spec = anchorFor(netKey, anchorPub, anchorKind);
  if (!spec || !spec.keyed) throw new TxError('NOT_KEYED', `в сети ${netKey} якорь не ключевой`);
  if (hex.encode(secp256k1.getPublicKey(anchorPriv, true)) !== hex.encode(anchorPub))
    throw new TxError('WRONG_ANCHOR_KEY', 'приватный ключ якоря не соответствует anchorPub');
  const msg = tx.preimageWitnessV0(inputIndex, spec.witnessScript, btc.SigHash.ALL, spec.value);
  // prehash: false — preimageWitnessV0 уже отдаёт готовый sighash (double-sha256).
  const sig = secp256k1.sign(msg, anchorPriv, { format: 'der', lowS: true, prehash: false });
  const sigAll = new Uint8Array(sig.length + 1); sigAll.set(sig); sigAll[sig.length] = btc.SigHash.ALL;
  tx.updateInput(inputIndex, { finalScriptWitness: [sigAll, spec.witnessScript] });
  return spec;
}

// Порог пыли зависит от ТИПА выхода И ОТ СЕТИ.
//
// Базовые значения — GetDustThreshold Bitcoin Core при dustRelayFee 3000 сат/квБ.
// Litecoin держит dustRelayFee вдесятеро выше, и там все пороги в 10 раз больше.
// Захардкоженные биткоиновые константы означали бы, что якорь в 330 сат узел
// Litecoin отвергает как пыль — что живой узел и показал.
// ИСПРАВЛЕНИЕ F3 (REPORT_18): у P2A свой порог, и он НЕ нулевой. Bitcoin Core
// считает пыль по размеру выхода вместе со стоимостью траты: 13 + 67 = 80 байт,
// при dustRelayFee 3000 это ровно 240 сат. Измерено бисекцией на живом узле.
const DUST_BY_TYPE = { tr: 330n, wsh: 330n, wpkh: 294n, pkh: 546n, sh: 540n, ms: 546n, pk: 546n, p2a: 240n };
const BASE_DUST_RELAY_FEE = 3000n;

function dustScale(netKey) {
  // Принимаем и ИМЯ сети, и саму КАРТОЧКУ: у части сборщиков на руках только
  // карточка (tx_builder/builder.js получает `network`), а молча вернуть
  // биткоиновый масштаб на Litecoin — ровно та ошибка, от которой здесь и
  // защищаются (NEW-32: порог, вписанный числом, пропускал выход, который
  // литкоиновый узел отвергал как пыль).
  const card = (netKey && typeof netKey === 'object') ? netKey : NETWORKS[netKey];
  // ПОРОГ ПЫЛИ НЕ УГАДЫВАЕТСЯ. Здесь стоял молчаливый откат на биткоиновые 3000,
  // когда сеть неизвестна или у карточки нет dustRelayFee. Молчаливый откат — это
  // и есть NEW-32: на Litecoin получался биткоиновый порог, выход проходил
  // проверку, а узел отвергал его как пыль. Лучше явный отказ, чем тихо неверный
  // порог на денежном пути.
  if (!card || card.dustRelayFee === undefined || card.dustRelayFee === null)
    throw new TxError('UNKNOWN_NETWORK',
      `не знаю dustRelayFee для сети ${typeof netKey === 'object' ? (netKey.name || '(карточка без имени)') : netKey}: ` +
      'порог пыли угадывать нельзя');
  const fee = BigInt(card.dustRelayFee);
  if (fee <= 0n) throw new TxError('BAD_DUST_FEE', `некорректный dustRelayFee в сети ${netKey}`);
  return fee;
}

function dustThresholdFor(script, netKey) {
  let type;
  try { type = btc.OutScript.decode(script).type; } catch { return 0n; }
  // Нераспознанные выходы оставляем как были; для P2A порог теперь настоящий.
  if (type === 'unknown') return 0n;
  const base = DUST_BY_TYPE[type] !== undefined ? DUST_BY_TYPE[type] : 546n;
  return netKey ? (base * dustScale(netKey)) / BASE_DUST_RELAY_FEE : base;
}

function toSats(v, what) {
  let x;
  if (typeof v === 'bigint') x = v;
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new TxError('BAD_NUMBER', `${what}: не целое в безопасном диапазоне`);
    x = BigInt(v);
  } else if (typeof v === 'string' && /^\d+$/.test(v)) x = BigInt(v);
  else throw new TxError('BAD_NUMBER', `${what}: ожидалось целое, получено ${v === null ? 'null' : typeof v}`);
  if (x < 0n) throw new TxError('BAD_NUMBER', `${what}: отрицательное значение`);
  if (x > HARD.MAX_MONEY) throw new TxError('BAD_NUMBER', `${what}: больше, чем существует монет`);
  return x;
}

function checkOutpoint(utxo) {
  if (!utxo || typeof utxo !== 'object') throw new TxError('BAD_UTXO', 'не передан UTXO');
  if (typeof utxo.txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(utxo.txid))
    throw new TxError('BAD_UTXO', 'txid должен быть 64 шестнадцатеричными символами');
  if (!Number.isInteger(utxo.vout) || utxo.vout < 0)
    throw new TxError('BAD_UTXO', 'номер выхода должен быть целым неотрицательным');
}

// Пол ставки для предподписанных транзакций (RELAY_RBF_DECISION, вариант B).
// Задаётся карточкой сети; где не задан — пола нет. vsize берётся у СОБРАННОЙ
// транзакции, а не оценивается.
function checkPresignFeeRate(netKey, fee, vsize, what) {
  const card = NETWORKS[netKey];
  const floor = card && card.presignMinFeeRate ? BigInt(card.presignMinFeeRate) : 0n;
  if (!floor) return;
  if (fee < floor * BigInt(vsize))
    throw new TxError('PRESIGN_FEE_LOW',
      `${what}: ${fee} сат на ${vsize} вБ ниже пола ${floor} сат/вБ для ${netKey} (нужно ≥ ${floor * BigInt(vsize)})`);
}

function checkFee(fee, total) {
  if (fee <= 0n) throw new TxError('BAD_FEE', 'комиссия должна быть положительной');
  if (fee > HARD.MAX_FEE_SATS)
    throw new TxError('FEE_TOO_HIGH', `комиссия ${fee} превышает жёсткий потолок ${HARD.MAX_FEE_SATS}`);
  if (fee * 10000n > total * HARD.MAX_FEE_BPS)
    throw new TxError('FEE_TOO_HIGH',
      `комиссия ${fee} превышает ${Number(HARD.MAX_FEE_BPS) / 100}% от суммы ${total}`);
}

// Финализация входа, тратящего якорь. Ключи не нужны никому: якорь на то и
// якорь. У P2A свидетель ПУСТОЙ, и это отдельный случай — библиотека не
// принимает пустой массив свидетеля, поэтому такой вход финализируется
// пустым scriptSig.
function finalizeAnchorInput(tx, inputIndex, netKey, { anchorPub = null, anchorPriv = null } = {}) {
  const spec = anchorFor(netKey, anchorPub);
  if (!spec) throw new TxError('NO_ANCHOR', `в сети ${netKey} якорь не определён`);
  if (spec.keyed && anchorPriv) return signAnchorInput(tx, inputIndex, netKey, { anchorPub, anchorPriv });
  if (spec.witness.length === 0) tx.updateInput(inputIndex, { finalScriptSig: new Uint8Array(0) });
  else tx.updateInput(inputIndex, { finalScriptWitness: spec.witness });
  return spec;
}

// Сериализация транзакции, тратящей якорь.
//
// У P2A свидетель ПУСТОЙ. Библиотека пустой свидетель не принимает и считает
// такой вход неподписанным, поэтому ставим заглушку, извлекаем байты и убираем
// её уже на уровне сериализации. Требование: в транзакции должен быть хотя бы
// один вход с непустым свидетелем (иначе segwit-флаг становится невалидным) —
// у разгоняющей транзакции это вход, оплачивающий комиссию.
// anchorKind — вид якоря ТОЙ транзакции, которую разгоняем (раунд 4, R4-06):
// у архивного bundle он может отличаться от вида в сегодняшней карточке сети,
// и тогда собранный по карточке ребёнок тратит не тот выход (см. anchorKindOf).
function extractWithAnchor(tx, anchorIndex, netKey, { anchorPub = null, anchorPriv = null, anchorKind = null } = {}) {
  const spec = anchorFor(netKey, anchorPub, anchorKind);
  if (!spec) throw new TxError('NO_ANCHOR', `в сети ${netKey} якорь не определён`);
  if (spec.keyed) {
    if (anchorPriv) signAnchorInput(tx, anchorIndex, netKey, { anchorPub, anchorPriv, anchorKind });
    else {
      // Путь «кто угодно после CSV». AV-04 (второе мнение): скрипт требует
      // CHECKSEQUENCEVERIFY, а nSequence с флагом отключения (0xfffffffd/0xffffffff)
      // BIP-68 выключает — такая трата невалидна на цепи. Менять sequence здесь
      // нельзя (сломает уже поставленные подписи других входов) — отказ.
      const seq = tx.getInput(anchorIndex).sequence;
      if (!Number.isInteger(seq) || (seq & 0x80000000) !== 0 || (seq & 0x0000ffff) < spec.csv || (seq & 0x00400000) !== 0)
        throw new TxError('ANCHOR_CSV_SEQUENCE',
          `путь якоря «кто угодно» требует nSequence ≥ ${spec.csv} блоков без флага отключения, а стоит 0x${(seq >>> 0).toString(16)}`);
      tx.updateInput(anchorIndex, { finalScriptWitness: spec.witness });
    }
    return hex.encode(tx.extract());
  }
  if (spec.witness.length) {
    tx.updateInput(anchorIndex, { finalScriptWitness: spec.witness });
    return hex.encode(tx.extract());
  }
  tx.updateInput(anchorIndex, { finalScriptWitness: [Uint8Array.from([0x51])] });
  const raw = btc.RawTx.decode(tx.extract());
  if (!raw.witnesses.some((w, i) => i !== anchorIndex && w && w.length))
    throw new TxError('ANCHOR_ONLY',
      'у транзакции с пустым свидетелем якоря должен быть ещё вход со свидетелем');
  raw.witnesses[anchorIndex] = [];
  raw.inputs[anchorIndex].finalScriptSig = new Uint8Array(0);
  return hex.encode(btc.RawTx.encode(raw));
}

// Единственное место, где вычисляется nSequence входа.
// Источник истины — байты тапскрипта.
function sequenceForLeaf(state, leafName) {
  const script = state.scripts[leafName];
  if (!script) throw new TxError('UNKNOWN_LEAF', `нет листа «${leafName}»`);
  const csv = csvFromScript(script);
  return csv === null ? SEQ_NO_TIMELOCK_RBF : seqForBlocks(csv);
}

// Подпись script-path входа. Порядок элементов свидетеля обратный порядку
// проверки в скрипте: вершина стека потребляется первой.
function finalizeScriptPath(tx, inputIndex, state, leafName, prevScript, amount, signerPrivs) {
  const script = state.scripts[leafName];
  const shape = parseLeaf(script);
  if (signerPrivs.length !== shape.sigCount)
    throw new TxError('SIG_COUNT',
      `лист «${leafName}» требует ${shape.sigCount} подписей, передано ${signerPrivs.length}`);

  // Проверка соответствия ключей: подписываем тем, что реально записано в скрипт.
  signerPrivs.forEach((priv, i) => {
    const pub = hex.encode(schnorr.getPublicKey(priv));
    if (pub !== shape.keys[i])
      throw new TxError('WRONG_KEY',
        `подписант №${i + 1} не соответствует ключу в скрипте листа «${leafName}»`);
  });

  const cb = controlBlockFor(state, leafName);
  const msg = tx.preimageWitnessV1(inputIndex, [prevScript], btc.SigHash.DEFAULT, [amount],
                                   undefined, script, 0xc0);
  const sigs = signerPrivs.map(priv => schnorr.sign(msg, priv, randomBytes(32)));
  tx.updateInput(inputIndex, { finalScriptWitness: [...sigs.reverse(), script, cb] });
}

// ───────────── VAULT → UNVAULT (подписывается эфемерным ключом) ─────────────
// Транзакция привязана к КОНКРЕТНОМУ outpoint. Новый депозит требует нового
// предподписанного материала (§6) — это ограничение, а не недоработка.
//
// Построение и подписание разделены НАМЕРЕННО: эфемерный ключ живёт в отдельном
// процессе (см. signer/setup_signer.js), и сюда он не попадает вообще.
// Сюда приходит только готовая подпись.

function prepareUnvaultTransition({ vaultState, unvaultState, utxo, feeSats, withAnchor = null }) {
  checkOutpoint(utxo);
  // Тип якоря выбирает карточка сети. Якорь есть всегда, где сеть его
  // ретранслирует, — отсутствие P2A на Litecoin не значит отсутствия CPFP.
  const anchorSpec = anchorFor(vaultState.netKey, unvaultState.anchorPub || null, unvaultState.anchorKind || null);
  if (withAnchor === null) withAnchor = anchorSpec !== null;
  if (withAnchor && !anchorSpec)
    throw new TxError('NO_ANCHOR', `в сети ${vaultState.netKey} якорь не определён`);
  const total = toSats(utxo.amount, 'сумма VAULT UTXO');
  const fee = toSats(feeSats, 'комиссия перехода');
  checkFee(fee, total);

  const anchor = withAnchor ? anchorSpec.value : 0n;
  const carried = total - fee - anchor;
  const dustUnvault = dustThresholdFor(unvaultState.p.script, vaultState.netKey);
  if (carried < dustUnvault)
    throw new TxError('DUST', `в UNVAULT переносится ${carried} — ниже порога пыли ${dustUnvault}`);

  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({
    txid: hex.decode(utxo.txid), index: utxo.vout,
    witnessUtxo: { script: vaultState.p.script, amount: total },
    sequence: sequenceForLeaf(vaultState, 'leafU'),
  });
  tx.addOutput({ script: unvaultState.p.script, amount: carried });
  if (withAnchor) tx.addOutput({ script: anchorSpec.script, amount: anchorSpec.value });

  const leaf = vaultState.scripts.leafU;
  const sighash = tx.preimageWitnessV1(0, [vaultState.p.script], btc.SigHash.DEFAULT, [total],
                                       undefined, leaf, 0xc0);
  return { tx, sighash, total, carried, fee, anchor, leaf,
           anchorKind: withAnchor ? anchorSpec.kind : null,
           anchorVout: withAnchor ? 1 : null };
}

// Приложить готовую подпись. Подпись ПРОВЕРЯЕТСЯ здесь же, до сериализации:
// невалидную подпись нельзя записать в bundle даже случайно.
function finalizeUnvaultTransition({ prepared, vaultState, signature }) {
  const shape = parseLeaf(prepared.leaf);
  const pubHex = shape.keys[0];
  if (!schnorr.verify(signature, prepared.sighash, hex.decode(pubHex)))
    throw new TxError('BAD_SIGNATURE', 'подпись перехода не проходит проверку против ключа из скрипта');
  const cb = controlBlockFor(vaultState, 'leafU');
  prepared.tx.updateInput(0, { finalScriptWitness: [signature, prepared.leaf, cb] });
  return {
    raw: hex.encode(prepared.tx.extract()),
    txid: prepared.tx.id,
    carried: prepared.carried, fee: prepared.fee, anchor: prepared.anchor,
    anchorKind: prepared.anchorKind, anchorVout: prepared.anchorVout,
    unvaultVout: 0,
  };
}

// Синхронная обёртка для тестов, где ключ уже в руках.
function buildUnvaultTransition({ vaultState, unvaultState, utxo, feeSats, ephemeralPriv, withAnchor = null }) {
  const prepared = prepareUnvaultTransition({ vaultState, unvaultState, utxo, feeSats, withAnchor });
  const signature = schnorr.sign(prepared.sighash, ephemeralPriv, randomBytes(32));
  return finalizeUnvaultTransition({ prepared, vaultState, signature });
}

// ───────────── трата из UNVAULT: normal / cancel / deviceLoss ─────────────
// withAnchor — добавить якорный выход для CPFP (см. anchorFor). Нужен там, где
// транзакция подписывается заранее и переподписать её нечем: предподписанные
// отмены цепочки. Без якоря комиссия отмены зафиксирована на setup навсегда.
function buildUnvaultSpend({ unvaultState, path, utxo, toAddress, sendAmount, feeSats, keys, network, withAnchor = false, projectFee = null }) {
  checkOutpoint(utxo);
  const spec = unvaultState.paths[path];
  if (!spec) throw new TxError('UNKNOWN_PATH', `неизвестный путь: ${path}`);

  const total = toSats(utxo.amount, 'сумма UNVAULT UTXO');
  const fee = toSats(feeSats, 'комиссия');
  checkFee(fee, total);
  const anchorSpec = withAnchor ? anchorFor(unvaultState.netKey, unvaultState.anchorPub || null, unvaultState.anchorKind || null) : null;
  if (withAnchor && !anchorSpec)
    throw new TxError('NO_ANCHOR', `в сети ${unvaultState.netKey} якорь не определён`);
  const anchor = anchorSpec ? anchorSpec.value : 0n;

  // КОМИССИЯ ПРОЕКТА В МОНЕТЕ (fee_control/ancr_fee.js, режим coin) — отдельный
  // выход сразу за получателем. Не на адрес UNVAULT (иначе это «сдача», и деньги
  // снова заперты под CSV) и не ниже порога пыли (иначе сеть отвергнет весь вывод).
  let pf = null;
  if (projectFee) {
    const pfAmount = toSats(projectFee.amount, 'комиссия проекта');
    const pfScript = typeof projectFee.script === 'string' ? hex.decode(projectFee.script) : projectFee.script;
    if (!(pfScript instanceof Uint8Array) || !pfScript.length || pfAmount <= 0n)
      throw new TxError('BAD_PROJECT_FEE', 'комиссия проекта задана неверно');
    if (hex.encode(pfScript) === hex.encode(unvaultState.p.script))
      throw new TxError('BAD_PROJECT_FEE', 'комиссия проекта на адрес UNVAULT — деньги остались бы под таймлоком');
    const pfDust = dustThresholdFor(pfScript, unvaultState.netKey);
    if (pfAmount < pfDust)
      throw new TxError('DUST_PROJECT_FEE', `комиссия проекта ${pfAmount} ниже порога пыли ${pfDust}`);
    pf = { script: pfScript, amount: pfAmount };
  }
  const projectAmt = pf ? pf.amount : 0n;

  // Получатель обязан принадлежать этой сети.
  let outScript;
  try { outScript = btc.OutScript.encode(btc.Address(network).decode(toAddress)); }
  catch { throw new TxError('WRONG_NETWORK', `адрес получателя не разбирается в этой сети: ${toAddress}`); }
  if (btc.Address(network).encode(btc.OutScript.decode(outScript)) !== toAddress)
    throw new TxError('WRONG_NETWORK', 'адрес получателя не совпал после обратной сборки');

  // Зрелость: понятный отказ до подписи, а не после публикации.
  const csv = csvFromScript(unvaultState.scripts[spec.leaf]);
  if (csv !== null) {
    if (!Number.isInteger(utxo.confirmations) || utxo.confirmations < 0)
      throw new TxError('NO_CONFIRMATIONS', 'нужно целое неотрицательное число подтверждений UNVAULT UTXO');
    if (utxo.confirmations < csv)
      throw new TxError('IMMATURE',
        `путь «${path}» доступен через ${csv} блоков, сейчас подтверждений ${utxo.confirmations}`);
  }

  let send;
  if (sendAmount === 'all') send = total - fee - anchor - projectAmt;
  else send = toSats(sendAmount, 'сумма перевода');
  if (send <= 0n) throw new TxError('BAD_AMOUNT', 'сумма перевода должна быть положительной');
  const change = total - send - fee - anchor - projectAmt;
  if (change < 0n) throw new TxError('INSUFFICIENT', `не хватает: есть ${total}, нужно ${send + fee + projectAmt}`);

  const dustDest = dustThresholdFor(outScript, unvaultState.netKey);
  if (send < dustDest)
    throw new TxError('DUST_DESTINATION',
      `перевод ${send} ниже порога пыли ${dustDest} для этого типа адреса получателя`);

  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({
    txid: hex.decode(utxo.txid), index: utxo.vout,
    witnessUtxo: { script: unvaultState.p.script, amount: total },
    sequence: sequenceForLeaf(unvaultState, spec.leaf),   // ← из байтов скрипта
  });
  tx.addOutput({ script: outScript, amount: send });
  if (pf) tx.addOutput({ script: pf.script, amount: pf.amount });

  // Сдача возвращается только на адрес UNVAULT — и заново попадает под CSV.
  if (change > 0n) {
    const dustChange = dustThresholdFor(unvaultState.p.script, unvaultState.netKey);
    if (change < dustChange)
      throw new TxError('DUST_CHANGE', `сдача ${change} ниже порога пыли ${dustChange}`);
    tx.addOutput({ script: unvaultState.p.script, amount: change });
  }
  // Якорь — всегда последним выходом.
  const anchorVout = anchorSpec ? tx.outputsLength : null;
  if (anchorSpec) tx.addOutput({ script: anchorSpec.script, amount: anchorSpec.value });

  // Пересчёт по собранной транзакции, а не по намерению.
  let outSum = 0n, changeOuts = 0;
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    outSum += o.amount;
    if (hex.encode(o.script) === hex.encode(unvaultState.p.script)) changeOuts++;
  }
  if (outSum + fee !== total) throw new TxError('UNBALANCED', `выходы ${outSum} + комиссия ${fee} != вход ${total}`);
  if (changeOuts > 1) throw new TxError('MULTIPLE_CHANGE', `выходов сдачи ${changeOuts}, допустим один`);

  const privs = spec.keys.map(name => {
    const k = keys[name];
    if (!k || !k.priv) throw new TxError('NO_KEY', `для пути «${path}» нужен ключ «${name}»`);
    return k.priv;
  });
  finalizeScriptPath(tx, 0, unvaultState, spec.leaf, unvaultState.p.script, total, privs);

  return { raw: hex.encode(tx.extract()), txid: tx.id, fee, send, change, vsize: tx.vsize,
           anchor, anchorVout, anchorKind: anchorSpec ? anchorSpec.kind : null, projectFee: projectAmt };
}


// ── ИСПРАВЛЕНИЕ B-5 (аудит REPORT_15) ──────────────────────────────────────
// Экспортируемые таблицы замораживаются НАВСЕГДА. Без этого любой код в том же
// процессе — зависимость, плагин, будущая сборка внутри ПУЛЬТа — двумя
// присваиваниями поднимает потолок комиссии или сжимает окно отмены до одного
// блока. Проверено на живом узле: комиссия 90 % от суммы и N=1 вместо 432.
function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}
deepFreeze(HARD);

module.exports = {
  prepareUnvaultTransition, finalizeUnvaultTransition,
  buildUnvaultTransition, buildUnvaultSpend, finalizeScriptPath, sequenceForLeaf,
  HARD, P2A_SCRIPT, P2A_VALUE, P2WSH_TRUE_SCRIPT, P2WSH_TRUE_VALUE, ANYONE_SCRIPT, ANCHOR_MARGIN_BPS,
  anchorFor, finalizeAnchorInput, extractWithAnchor, signAnchorInput, keyedAnchorScript, KEYED_ANCHOR_CSV,
  checkPresignFeeRate, TxError, toSats, dustThresholdFor, dustScale, checkFee, checkOutpoint,
};
