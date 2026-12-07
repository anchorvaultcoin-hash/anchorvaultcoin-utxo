// ПРЕДФИНАЛЬНЫЙ ПРОХОД, §10: разборщик под злым входом.
//
// Разборщик — единственное место, через которое в модуль попадают ЧУЖИЕ байты:
// bundle с диска, ответ узла, ядро резерва, аргумент ПУЛЬТа. Требования к нему
// формулируются не как «не падает», а как:
//   fail closed — отказ типизированный, с кодом, а не случайный SyntaxError;
//   never hang / never OOM — время ограничено, гигантский вход отвергается;
//   never reinterpret — неминимальная запись числа НЕ становится числом;
//   never silently truncate — лишние байты в конце это отказ, а не «ну и ладно».
//
// Две находки этого прохода зафиксированы здесь:
//   P-06 — `prevAmounts` не проверялся: мусор давал SyntaxError мимо контракта,
//          а несовпадение количества сумм и входов ТИХО давало неверную комиссию;
//   P-07 — `decodeScriptNum` принимал неминимальную запись CSV, которую
//          консенсус отвергает: разборщик был МЯГЧЕ цепи.

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { parseTx, parseLeaf, csvFromScript, witnessScriptOf, ParseError } = require('../../src/vault/tx_parser/parse.js');
const { scriptNum, decodeScriptNum, CovenantError } = require('../../src/vault/covenant/covenant.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const K = () => Uint8Array.from(randomBytes(32));

// Отказ обязан быть типизированным: имя класса И код.
const rejects = (label, fn, klass, code = null, maxMs = 2000) => {
  const t0 = process.hrtime.bigint();
  let e = null, value;
  try { value = fn(); } catch (x) { e = x; }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (!e) { say(false, label, `принято: ${JSON.stringify(value).slice(0, 80)}`); return; }
  const typed = e instanceof klass && (!code || e.code === code);
  say(typed && ms < maxMs, label, `${e.name}/${e.code || '—'} за ${ms.toFixed(1)} мс${typed ? '' : ' — ожидали ' + (code || klass.name)}`);
};

const mkTx = (nIn = 1, nOut = 1) => {
  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  for (let i = 0; i < nIn; i++)
    tx.addInput({ txid: K(), index: i, sequence: 0xfffffffd,
                  witnessUtxo: { script: hex.decode('5120' + hex.encode(K())), amount: 100_000n } });
  for (let i = 0; i < nOut; i++) tx.addOutput({ script: hex.decode('5120' + hex.encode(K())), amount: 10_000n });
  for (let i = 0; i < nIn; i++) tx.updateInput(i, { finalScriptWitness: [Uint8Array.from(randomBytes(64)), hex.decode('51'), Uint8Array.from(randomBytes(33))] });
  return hex.encode(tx.extract());
};

console.log('── fail closed: форма входа ──');
rejects('пустая строка', () => parseTx('', []), ParseError, 'BAD_TX');
rejects('не строка', () => parseTx(Buffer.from('00'), []), ParseError, 'BAD_TX');
rejects('нечётный hex', () => parseTx('abc', []), ParseError, 'BAD_TX');
rejects('не-hex символы', () => parseTx('zz'.repeat(40), []), ParseError, 'BAD_TX');
rejects('обрезанная транзакция', () => parseTx('0200000001'.padEnd(40, '0'), []), ParseError, 'BAD_TX');
rejects('varint 0xff (длина 2^64-1)', () => parseTx('02000000' + 'ff' + 'ff'.repeat(8) + '00'.repeat(20), []), ParseError, 'BAD_TX');
rejects('лишние байты в конце', () => parseTx(mkTx() + 'deadbeef', [100_000n]), ParseError, 'BAD_TX');
rejects('4 МБ нулей — отказ, не OOM и не зависание', () => parseTx('00'.repeat(2_000_000), []), ParseError, 'BAD_TX', 5000);
rejects('100 КБ случайных байт', () => parseTx(hex.encode(Uint8Array.from(randomBytes(100_000))), []), ParseError, 'BAD_TX');

console.log('\n── P-06: суммы входов — тоже внешний вход ──');
const raw1 = mkTx(1, 1), raw2 = mkTx(2, 2);
rejects('строка вместо суммы', () => parseTx(raw1, ['нет']), ParseError, 'BAD_AMOUNTS');
rejects('null в массиве сумм', () => parseTx(raw1, [null]), ParseError, 'BAD_AMOUNTS');
rejects('дробное число', () => parseTx(raw1, [1.5]), ParseError, 'BAD_AMOUNTS');
rejects('отрицательная сумма', () => parseTx(raw1, [-1n]), ParseError, 'BAD_AMOUNTS');
rejects('не массив', () => parseTx(raw1, 100_000), ParseError, 'BAD_AMOUNTS');
rejects('P-06: 0 сумм на 1 вход — комиссия НЕ считается тихо', () => parseTx(raw1, []), ParseError, 'AMOUNTS_MISMATCH');
rejects('P-06: 1 сумма на 2 входа', () => parseTx(raw2, [100_000n]), ParseError, 'AMOUNTS_MISMATCH');
{
  const p = parseTx(raw2, [100_000n, 100_000n]);
  say(p.inSum === 200_000n && p.fee === 200_000n - p.outSum, 'верные суммы: комиссия посчитана по байтам', `fee=${p.fee}`);
  const q = parseTx(raw1);                       // без сумм — комиссии нет вовсе
  say(q.fee === undefined && q.inSum === undefined, 'без сумм комиссия не выдумывается', JSON.stringify({ fee: q.fee }));
  say(q.inputs.length === 1 && q.inputs[0].sequence === 0xfffffffd, 'nSequence читается из байтов');
  say(witnessScriptOf(q.inputs[0]) instanceof Uint8Array, 'тапскрипт свидетеля извлекается');
}

console.log('\n── P-07: неминимальная запись числа = отказ, как в консенсусе ──');
{
  const leaf = (numBytes) => btc.Script.encode([numBytes, 'CHECKSEQUENCEVERIFY', 'VERIFY', K(), 'CHECKSIG']);
  say(csvFromScript(leaf(scriptNum(20))) === 20, 'минимальная запись 20 читается как 20');
  say(csvFromScript(leaf(scriptNum(432))) === 432, 'минимальная запись 432 читается как 432');
  rejects('P-07: «20 00» — не 20, а провал скрипта', () => csvFromScript(leaf(Uint8Array.from([20, 0]))), CovenantError, 'BAD_NUM');
  rejects('P-07: «00 00 00 00» — не ноль', () => csvFromScript(leaf(Uint8Array.from([0, 0, 0, 0]))), CovenantError, 'BAD_NUM');
  rejects('P-07: «80» (минус ноль)', () => decodeScriptNum(Uint8Array.from([0x80])), CovenantError, 'BAD_NUM');
  rejects('шесть байт числа', () => decodeScriptNum(Uint8Array.from([1, 2, 3, 4, 5, 6])), CovenantError, 'BAD_NUM');
  say(decodeScriptNum(Uint8Array.from([])) === 0, 'пустой push — это честный ноль');
  say(decodeScriptNum(Uint8Array.from([0x80, 0x00])) === 128, 'запись «80 00» минимальна для 128 и принимается');
}

console.log('\n── форма листа ──');
rejects('пустой скрипт', () => parseLeaf(new Uint8Array(0)), ParseError, 'UNKNOWN_SHAPE');
rejects('100 КБ случайных байт', () => parseLeaf(Uint8Array.from(randomBytes(100_000))), ParseError);
rejects('ключ 33 байта', () => parseLeaf(btc.Script.encode([Uint8Array.from(randomBytes(33)), 'CHECKSIG'])), ParseError, 'UNKNOWN_SHAPE');
rejects('строка вместо байтов', () => parseLeaf('5120aa'), ParseError, 'BAD_INPUT');
rejects('свидетель без тапскрипта', () => witnessScriptOf({ witness: ['aa'] }), ParseError, 'NO_SCRIPT');

console.log('\n── свойство: разбор сериализации возвращает то же ──');
{
  let same = 0;
  for (let i = 1; i <= 25; i++) {
    const nIn = 1 + (i % 3), nOut = 1 + (i % 4);
    const r = mkTx(nIn, nOut);
    const p = parseTx(r, Array(nIn).fill(100_000n));
    const tx = btc.Transaction.fromRaw(hex.decode(r), { allowUnknownOutputs: true });
    const okShape = p.inputs.length === nIn && p.outputs.length === nOut
      && p.outputs.every((o, k) => o.amount === tx.getOutput(k).amount && o.script === hex.encode(tx.getOutput(k).script))
      && p.inputs.every((inp, k) => inp.txid === hex.encode(tx.getInput(k).txid) && inp.vout === tx.getInput(k).index)
      && p.vsize === tx.vsize;
    if (okShape) same++;
  }
  say(same === 25, 'parse(serialize(x)) даёт те же входы, выходы, суммы и vsize', `${same}/25`);
}

console.log('\n── мутация байтов: отказ либо ДРУГОЙ разбор, но не тишина ──');
{
  const r = mkTx(1, 1);
  let rejected = 0, changed = 0, silent = 0;
  for (let i = 0; i < 120; i++) {
    const pos = 2 * (1 + Math.floor(Math.random() * (r.length / 2 - 2)));
    const ch = '0123456789abcdef'[Math.floor(Math.random() * 16)];
    if (r[pos] === ch) continue;
    const m = r.slice(0, pos) + ch + r.slice(pos + 1);
    let p = null;
    try { p = parseTx(m, [100_000n]); } catch { rejected++; continue; }
    // Принято — значит это ДРУГАЯ транзакция: хоть одно поле обязано отличаться.
    const base = parseTx(r, [100_000n]);
    if (JSON.stringify(p, (k, v) => typeof v === 'bigint' ? String(v) : v)
        !== JSON.stringify(base, (k, v) => typeof v === 'bigint' ? String(v) : v)) changed++;
    else silent++;
  }
  say(silent === 0, 'ни одна мутация байтов не разобралась как исходная транзакция',
      `отвергнуто ${rejected}, разобрано как другое ${changed}, «молча то же» ${silent}`);
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
