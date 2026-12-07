// Двухступенчатый pseudo-covenant: VAULT → UNVAULT → NORMAL / CANCEL / DEVICE-LOSS.
//
// Смысл конструкции (закрытие C-01).
// В старой схеме из VAULT существовал прямой путь main+pult. Атакующий, укравший
// обе подписи, мог построить ЛЮБУЮ трату и выиграть гонку в мемпуле у аварийной
// транзакции. Безопасность держалась на исходе гонки — то есть ни на чём.
//
// Здесь у VAULT ровно один лист, и подписать его может только эфемерный ключ,
// который уничтожается до первого пополнения. После этого множество валидных
// трат VAULT UTXO конечно и зафиксировано на этапе setup: это ровно те
// транзакции, что были подписаны заранее. main+pult не дают ничего.
//
//   VAULT (NUMS internal key, key path непотратим)
//     └── Leaf U: <unvault_auth> CHECKSIG      ← ключ уничтожен после setup
//           │  единственный разрешённый переход = заранее подписанный UNVAULT
//           ▼
//   UNVAULT (NUMS internal key)
//     ├── Leaf A: <N> CSV DROP <main> CHECKSIGVERIFY <pult> CHECKSIG
//     ├── Leaf B: <revault> CHECKSIG                       (сразу, без задержки)
//     └── Leaf C: <P> CSV DROP <main> CHECKSIG             (P > N)

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { requireLevel, PolicyError } = require('./timelocks.js');
const { NETWORKS, requireFullSupport } = require('../network_rules/networks.js');

// BIP-341: точка, для которой никто не знает приватный ключ.
// Внутренний ключ обоих состояний — она, поэтому key path непотратим,
// и потратить выход можно ТОЛЬКО раскрыв лист.
const NUMS = hex.decode('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0');

const LEAF_VERSION = 0xc0;

class CovenantError extends Error {
  constructor(code, msg) { super(msg); this.name = 'CovenantError'; this.code = code; }
}

// Число в кодировке Bitcoin Script. Значения > 16 кодируются как data push,
// и это осознанно: OP_1..OP_16 потребовали бы отдельной ветки при разборе,
// а политика таймлоков всё равно не выдаёт значения меньше 17 нигде,
// кроме заведомо тестовых сетей.
function scriptNum(n) {
  if (!Number.isInteger(n) || n < 0) throw new CovenantError('BAD_NUM', 'scriptNum: только целое >= 0');
  if (n === 0) return new Uint8Array(0);
  const out = [];
  let v = n;
  while (v > 0) { out.push(v & 0xff); v >>>= 8; }
  if (out[out.length - 1] & 0x80) out.push(0x00);  // иначе прочтётся как отрицательное
  return Uint8Array.from(out);
}

// Обратная операция. Нужна фаззеру и разборщику: CSV читается из БАЙТОВ
// скрипта, а не из параметра, которым скрипт строили (§11).
function decodeScriptNum(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new CovenantError('BAD_NUM', 'decodeScriptNum: ожидались байты');
  if (bytes.length === 0) return 0;
  if (bytes.length > 5) throw new CovenantError('BAD_NUM', 'слишком длинное число в скрипте');
  let v = 0;
  for (let i = bytes.length - 1; i >= 0; i--) v = v * 256 + bytes[i];
  if (bytes[bytes.length - 1] & 0x80) throw new CovenantError('BAD_NUM', 'отрицательное число в CSV');
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-07): интерпретатор биткоина читает аргумент
  // CHECKSEQUENCEVERIFY как CScriptNum с fRequireMinimal — неминимальная запись
  // («20 00», «00 00 00 00») это НЕ число 20 и НЕ ноль, это провал скрипта, то
  // есть непригодный лист. Разборщик принимал такую запись и называл число:
  // «источник истины — байты» превращался в «источник истины — наша
  // интерпретация байтов», мягче консенсуса. Теперь запись обязана быть
  // минимальной, как у scriptNum.
  const last = bytes[bytes.length - 1];
  if (last === 0x00 && !(bytes.length > 1 && (bytes[bytes.length - 2] & 0x80)))
    throw new CovenantError('BAD_NUM', 'неминимальная запись числа в скрипте: консенсус такой скрипт отвергнет');
  return v;
}

// nSequence для относительного таймлока по блокам (BIP-68).
// Бит 31 сброшен → правило применяется; бит 22 сброшен → единица измерения блок.
function seqForBlocks(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff)
    throw new CovenantError('BAD_SEQ', `CSV по блокам: допустимо 0..65535, получено ${n}`);
  return n;
}
// Последовательность без относительного таймлока, но с сигналом RBF.
// Бит 31 УСТАНОВЛЕН, поэтому BIP-68 к такому входу не применяется вовсе.
const SEQ_NO_TIMELOCK_RBF = 0xfffffffd;

// НАХОДКА U-10 (REPORT_23): длина — не доказательство, что это ключ. 32 байта,
// не лежащие на кривой, проходили в скрипт; CHECKSIG под таким ключом не
// проходит НИКОГДА, и путь (отмена, потеря ПУЛЬТа, вход в сейф) оказывался
// мёртвым — обнаружить это можно было только в момент, когда путь нужен.
// Источник: опечатка при вводе холодного revault, порча bundle на диске.
function checkXOnly(name, k) {
  if (!(k instanceof Uint8Array) || k.length !== 32)
    throw new CovenantError('BAD_KEY', `ключ «${name}» должен быть x-only, 32 байта`);
  try { schnorr.utils.lift_x(BigInt('0x' + hex.encode(k))); }
  catch { throw new CovenantError('KEY_NOT_ON_CURVE', `ключ «${name}» не является точкой secp256k1 — подписать им нельзя`); }
}

// Ключи должны лежать в РАЗНЫХ доменах доверия. Совпадение любых двух
// схлопывает два независимых пути в один и обнуляет смысл дерева.
function checkDistinct(named) {
  const seen = new Map();
  for (const [n, k] of Object.entries(named)) {
    checkXOnly(n, k);
    const h = hex.encode(k);
    if (seen.has(h))
      throw new CovenantError('DUPLICATE_KEY',
        `ключи «${seen.get(h)}» и «${n}» совпадают: пути дерева схлопываются`);
    seen.set(h, n);
  }
}

function netCard(netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new CovenantError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  return net;
}

// ───────────────────────── UNVAULT state ─────────────────────────
// Три листа. CSV стоит ЗДЕСЬ, а не на VAULT: именно на этом состоянии
// возникает реальное окно реакции, в течение которого работает CANCEL.
// anchorPub — ключ якоря сторожа (33 байта). Нужен сетям с ключевым якорём
// (docs/RELAY_RBF_DECISION.md); в остальных не участвует ни в одном скрипте
// сейфа — только в якорном выходе транзакций.
function buildUnvaultState({ mainPub, pultPub, revaultPub, netKey, level, anchorPub = null }) {
  const net = netCard(netKey);
  const { N, P } = requireLevel(netKey, level);   // ← ни N, ни P снаружи не задаются
  checkDistinct({ main: mainPub, pult: pultPub, revault: revaultPub });

  // Leaf A — обычный вывод: обе подписи И выдержка N блоков.
  // Идиом «CSV VERIFY», а не «CSV DROP»: семантика та же (CSV оставляет число
  // на стеке, VERIFY снимает его и требует истинности — а N всегда > 0), но
  // именно этот вариант эмитит miniscript. Благодаря этому весь сейф
  // выражается стандартным дескриптором и восстанавливается обычным
  // Bitcoin Core без нашего кода. Совпадение проверяется дифференциально.
  const leafA = btc.Script.encode([
    scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY',
    mainPub, 'CHECKSIGVERIFY',
    pultPub, 'CHECKSIG',
  ]);

  // Leaf B — CANCEL. Без CSV: доступен немедленно и весь период ожидания,
  // как для Leaf A, так и для Leaf C.
  const leafB = btc.Script.encode([
    revaultPub, 'CHECKSIG',
  ]);

  // Leaf C — восстановление при потере ПУЛЬТА: только main, но ждать P > N.
  // Осознанный trade-off, см. бриф. Компенсация — Leaf B доступен весь период P.
  const leafC = btc.Script.encode([
    scriptNum(P), 'CHECKSEQUENCEVERIFY', 'VERIFY',
    mainPub, 'CHECKSIG',
  ]);

  const tree = [
    { script: leafA, leafVersion: LEAF_VERSION },
    { script: leafB, leafVersion: LEAF_VERSION },
    { script: leafC, leafVersion: LEAF_VERSION },
  ];
  const p = btc.p2tr(NUMS, tree, net, true);

  if (anchorPub !== null) {
    if (!(anchorPub instanceof Uint8Array && anchorPub.length === 33))
      throw new CovenantError('BAD_ANCHOR_KEY', 'anchorPub должен быть сжатым ключом из 33 байт');
    // U-10: и точка на кривой — иначе сторож никогда не разгонит.
    try { secp256k1.Point.fromBytes(anchorPub); }
    catch { throw new CovenantError('BAD_ANCHOR_KEY', 'anchorPub не является точкой secp256k1'); }
  }
  return {
    kind: 'UNVAULT', netKey, level, N, P, anchorPub,
    p, tree,
    scripts: { leafA, leafB, leafC },
    // Порядок ключей в свидетеле: вершина стека потребляется первой.
    paths: {
      normal:      { leaf: 'leafA', keys: ['main', 'pult'], csv: N,    seq: seqForBlocks(N) },
      cancel:      { leaf: 'leafB', keys: ['revault'],      csv: null, seq: SEQ_NO_TIMELOCK_RBF },
      deviceLoss:  { leaf: 'leafC', keys: ['main'],         csv: P,    seq: seqForBlocks(P) },
    },
  };
}

// ────────────────────────── VAULT state ──────────────────────────
// Ровно один лист. Никакого main+pult здесь нет и быть не может.
function buildVaultState({ unvaultAuthPub, netKey }) {
  const net = netCard(netKey);
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-01): гейт «сеть даёт все четыре пути» стоял только
  // на UNVAULT (covenantLevels → requireLevel) — там он нужен для таймлоков.
  // VAULT таймлоков не имеет, поэтому строился для ЛЮБОЙ карточки, включая те,
  // что проект отклонил (bch/dash/doge: без taproot). Сегодня такой вызов падал
  // случайно — внутри чужой bech32-функции с сообщением «prefix: string
  // expected», потому что у отклонённых карточек bech32 = null. Достаточно
  // добавить карточку без taproot, но с bech32 — и модуль выдал бы адрес
  // taproot в сети, которая его не исполняет, то есть сжёг бы деньги. Отказ
  // обязан быть решением политики, а не побочным эффектом чужой библиотеки.
  requireFullSupport(netKey);
  checkXOnly('unvault_auth', unvaultAuthPub);

  const leafU = btc.Script.encode([unvaultAuthPub, 'CHECKSIG']);
  const tree = [{ script: leafU, leafVersion: LEAF_VERSION }];
  const p = btc.p2tr(NUMS, tree, net, true);

  return {
    kind: 'VAULT', netKey,
    p, tree,
    scripts: { leafU },
    paths: { unvault: { leaf: 'leafU', keys: ['unvaultAuth'], csv: null, seq: SEQ_NO_TIMELOCK_RBF } },
  };
}

// Control block для конкретного листа — берётся из фактического дерева,
// а не собирается вручную.
function controlBlockFor(state, leafName) {
  const script = state.scripts[leafName];
  if (!script) throw new CovenantError('UNKNOWN_LEAF', `в состоянии ${state.kind} нет листа «${leafName}»`);
  const entry = state.p.tapLeafScript.find(
    x => hex.encode(x[1].slice(0, -1)) === hex.encode(script));
  if (!entry) throw new CovenantError('LEAF_NOT_IN_TREE', `лист «${leafName}» не найден в дереве taproot`);
  return btc.TaprootControlBlock.encode(entry[0]);
}

module.exports = {
  buildVaultState, buildUnvaultState, controlBlockFor,
  scriptNum, decodeScriptNum, seqForBlocks,
  NUMS, LEAF_VERSION, SEQ_NO_TIMELOCK_RBF, CovenantError,
};
