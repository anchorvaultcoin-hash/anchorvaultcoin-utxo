// Разбор ФАКТИЧЕСКИХ артефактов: тапскриптов и сериализованных транзакций.
//
// Правило §11: ожидаемое свойство берётся из того, что реально лежит в байтах,
// а не из параметра, которым эти байты строили. Оракул, читающий тот же вход,
// что и построитель, проверяет только самого себя.

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { decodeScriptNum } = require('../covenant/covenant.js');

class ParseError extends Error {
  constructor(code, msg) { super(msg); this.name = 'ParseError'; this.code = code; }
}

const CSV_TAIL = new Set(['VERIFY', 'DROP']);
const isKey = x => x instanceof Uint8Array && x.length === 32;
const isNum = x => x instanceof Uint8Array;

// Разбор листа сейфа обратно в его смысл. Возвращает форму, которую можно
// сравнить с ожиданием независимо от построителя.
function parseLeaf(script) {
  if (!(script instanceof Uint8Array)) throw new ParseError('BAD_INPUT', 'ожидались байты скрипта');
  let ops;
  try { ops = btc.Script.decode(script); }
  catch (e) { throw new ParseError('UNDECODABLE', `скрипт не разбирается: ${e.message}`); }

  // Leaf U / Leaf B:  <key> CHECKSIG
  if (ops.length === 2 && isKey(ops[0]) && ops[1] === 'CHECKSIG') {
    return { shape: 'KEY', csv: null, keys: [hex.encode(ops[0])], sigCount: 1 };
  }
  // Leaf C:  <n> CSV VERIFY|DROP <key> CHECKSIG
  // Оба идиома распознаются: VERIFY — форма miniscript (наша), DROP — классическая
  // из примеров BIP-112. Семантика одинакова, и разбор не должен зависеть от вкуса.
  if (ops.length === 5 && isNum(ops[0]) && ops[1] === 'CHECKSEQUENCEVERIFY' && CSV_TAIL.has(ops[2])
      && isKey(ops[3]) && ops[4] === 'CHECKSIG') {
    return { shape: 'CSV_KEY', csv: decodeScriptNum(ops[0]), keys: [hex.encode(ops[3])], sigCount: 1 };
  }
  // Leaf A:  <n> CSV VERIFY|DROP <k1> CHECKSIGVERIFY <k2> CHECKSIG
  if (ops.length === 7 && isNum(ops[0]) && ops[1] === 'CHECKSEQUENCEVERIFY' && CSV_TAIL.has(ops[2])
      && isKey(ops[3]) && ops[4] === 'CHECKSIGVERIFY' && isKey(ops[5]) && ops[6] === 'CHECKSIG') {
    return { shape: 'CSV_2KEY', csv: decodeScriptNum(ops[0]),
             keys: [hex.encode(ops[3]), hex.encode(ops[5])], sigCount: 2 };
  }
  throw new ParseError('UNKNOWN_SHAPE',
    `форма листа не распознана (${ops.length} операций): ${hex.encode(script).slice(0, 40)}…`);
}

// CSV, реально записанный в скрипт. Именно это значение — источник истины
// для nSequence, а не аргумент построителя.
function csvFromScript(script) {
  const p = parseLeaf(script);
  return p.csv;                       // null, если у листа нет задержки
}

// Разбор готовой транзакции из hex. Всё, что возвращается, посчитано
// по сериализованным байтам.
function parseTx(rawHex, prevAmounts) {
  // A-2: байты с диска — не транзакция, пока парсер не сказал обратное.
  // Любой сбой разбора — ParseError, а не необработанное исключение.
  let tx;
  try {
    if (typeof rawHex !== 'string' || rawHex.length < 20) throw new Error('слишком коротко для транзакции');
    tx = btc.Transaction.fromRaw(hex.decode(rawHex), { allowUnknownOutputs: true });
  } catch (e) { throw new ParseError('BAD_TX', `транзакция не разбирается: ${e.message}`); }
  if (tx.inputsLength === 0 || tx.outputsLength === 0)
    throw new ParseError('BAD_TX', 'транзакция без входов или выходов');
  const outputs = [];
  let outSum = 0n;
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    outputs.push({ index: i, amount: o.amount, script: hex.encode(o.script) });
    outSum += o.amount;
  }
  const inputs = [];
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    inputs.push({
      index: i,
      txid: hex.encode(inp.txid),
      vout: inp.index,
      sequence: inp.sequence,
      witnessItems: inp.finalScriptWitness ? inp.finalScriptWitness.length : 0,
      witness: inp.finalScriptWitness ? inp.finalScriptWitness.map(w => hex.encode(w)) : [],
    });
  }
  const res = { version: tx.version, locktime: tx.lockTime, inputs, outputs, outSum, vsize: tx.vsize };
  if (prevAmounts !== undefined && prevAmounts !== null) {
    // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-06). Обещание модуля — «любой сбой разбора это
    // ParseError, а не необработанное исключение», но суммы входов не
    // проверялись: BigInt('нет') выбрасывал SyntaxError мимо контракта. Хуже
    // другое — количество сумм не сверялось с количеством входов, и при
    // несовпадении комиссия считалась ТИХО НЕВЕРНО (для одного входа из двух —
    // вдвое меньше входа). Комиссия отсюда идёт в проверку пола ставки, то есть
    // это денежное число.
    if (!Array.isArray(prevAmounts))
      throw new ParseError('BAD_AMOUNTS', 'prevAmounts: ожидался массив сумм входов');
    if (prevAmounts.length !== inputs.length)
      throw new ParseError('AMOUNTS_MISMATCH',
        `prevAmounts: ${prevAmounts.length} сумм на ${inputs.length} входов — комиссию посчитать нечем`);
    let inSum = 0n;
    for (const [i, v] of prevAmounts.entries()) {
      let x;
      if (typeof v === 'bigint') x = v;
      else if (typeof v === 'number' && Number.isSafeInteger(v)) x = BigInt(v);
      else if (typeof v === 'string' && /^\d+$/.test(v)) x = BigInt(v);
      else throw new ParseError('BAD_AMOUNTS', `prevAmounts[${i}]: ожидалось целое число сатоши`);
      if (x < 0n) throw new ParseError('BAD_AMOUNTS', `prevAmounts[${i}]: отрицательная сумма`);
      inSum += x;
    }
    res.inSum = inSum;
    res.fee = inSum - outSum;          // комиссия ВЫЧИСЛЕНА, а не принята на веру
  }
  return res;
}

// Тапскрипт, реально предъявленный в свидетеле входа (предпоследний элемент).
function witnessScriptOf(parsedInput) {
  const w = parsedInput.witness;
  if (w.length < 2) throw new ParseError('NO_SCRIPT', 'в свидетеле нет тапскрипта');
  return hex.decode(w[w.length - 2]);
}

module.exports = { parseLeaf, csvFromScript, parseTx, witnessScriptOf, ParseError };
