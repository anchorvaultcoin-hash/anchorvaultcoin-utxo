// AV-01 (второе мнение, REPORT_25): подпись перехода КАЖДОГО уровня цепочки
// проверяется при загрузке. Свидетель не входит в txid — значит подмена подписи
// уровня ≥1 не меняет ни outpoint, ни связи, ни контрольную сумму после
// пересчёта; до исправления такой bundle проходил verifyBundle целиком.
// Материал — архивные bundle репетиций (глубина 1).

const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { verifyBundle, checksumOf } = require('../../src/vault/covenant/lifecycle.js');

const FILES = ['docs/signet_rehearsal/bundle.json', 'docs/ltc_testnet4_rehearsal/bundle.json'];
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const reseal = x => { const { checksum, ...rest } = x; return { ...rest, checksum: checksumOf(rest) }; };
const clone = x => JSON.parse(JSON.stringify(x));
const expectCode = (label, b, code) => {
  try { verifyBundle(b); say(false, label, 'принят!'); }
  catch (e) { say(e.code === code, label, e.code === code ? '' : `ожидали ${code}, получили ${e.code}: ${e.message}`); }
};
// Заменить подпись (первую запись свидетеля) прямо в байтах; txid не меняется.
const sigOf = raw => hex.encode(btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).getInput(0).finalScriptWitness[0]);
const withZeroSig = raw => raw.replace(sigOf(raw), '00'.repeat(64));
const withOtherSig = (raw, otherRaw) => raw.replace(sigOf(raw), sigOf(otherRaw));
const txidOf = raw => btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).id;
// AV-R2-03: control block — последняя запись свидетеля. В sighash он не входит
// и txid не меняет, поэтому его подмену не ловят ни подпись, ни связи цепочки;
// узел такой spend отверг бы (leaf не доказан для этого output key), а bundle
// до раунда 2 проходил проверку. Портим один байт внутреннего ключа.
const cbOf = raw => hex.encode(btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).getInput(0).finalScriptWitness.at(-1));
const withBadCb = raw => { const cb = cbOf(raw);
  return raw.replace(cb, cb.slice(0, 2) + (cb.slice(2, 4) === 'aa' ? 'bb' : 'aa') + cb.slice(4)); };

for (const f of FILES) {
  const b = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8'));
  console.log(`── ${f} ──`);
  try { verifyBundle(b); say(true, 'исходный bundle проходит'); } catch (e) { say(false, 'исходный bundle проходит', e.message); continue; }
  const L1 = b.presigned.chain.levels[1];

  { const m = clone(b); m.presigned.chain.levels[1].transition.raw = withZeroSig(L1.transition.raw);
    say(m.presigned.chain.levels[1].transition.raw !== L1.transition.raw && txidOf(m.presigned.chain.levels[1].transition.raw) === L1.transition.txid,
        'подмена подписи уровня 1 не меняет txid (потому и опасна)');
    expectCode('уровень 1: нулевая подпись перехода → BAD_SIGNATURE', reseal(m), 'BAD_SIGNATURE'); }
  { const m = clone(b); m.presigned.chain.levels[1].transition.raw = withOtherSig(L1.transition.raw, b.presigned.unvault.raw);
    expectCode('уровень 1: подпись от уровня 0 (другой ключ) → BAD_SIGNATURE', reseal(m), 'BAD_SIGNATURE'); }
  { const m = clone(b); m.presigned.chain.levels[0].transition.raw = withZeroSig(b.presigned.unvault.raw); m.presigned.unvault.raw = m.presigned.chain.levels[0].transition.raw;
    expectCode('уровень 0: нулевая подпись → BAD_SIGNATURE (как и раньше)', reseal(m), 'BAD_SIGNATURE'); }
  { const m = clone(b); const bad = withBadCb(L1.transition.raw);
    m.presigned.chain.levels[1].transition.raw = bad;
    say(bad !== L1.transition.raw && txidOf(bad) === L1.transition.txid,
        'AV-R2-03: подмена control block не меняет txid (потому и опасна)');
    expectCode('AV-R2-03: уровень 1, control block перехода не из дерева → WITNESS_SCRIPT', reseal(m), 'WITNESS_SCRIPT'); }
  { const m = clone(b); const L0c = b.presigned.chain.levels[0].cancel;
    m.presigned.chain.levels[0].cancel.raw = withBadCb(L0c.raw);
    expectCode('AV-R2-03: уровень 0, control block отмены не из дерева → CANCEL_WITNESS', reseal(m), 'CANCEL_WITNESS'); }
  // Подмена делается ПОСТОРОННИМ ключом, а не ключом соседнего уровня: иначе
  // получается ПОВТОР эфемерного ключа, и его раньше ловит своя сверка
  // (EPHEMERAL_REUSED), а эти две проверки перестают проверять то, ради чего
  // написаны. Посторонний ключ — валидный x-only, не из этого паспорта.
  const OUTSIDER = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  { const m = clone(b); m.presigned.chain.levels[1].vault.authPub = OUTSIDER;
    expectCode('уровень 1: чужой authPub в метаданных → VAULT не собирается', reseal(m), 'VAULT_MISMATCH'); }
  { const m = clone(b); m.presigned.chain.levels[0].vault.authPub = OUTSIDER;
    expectCode('уровень 0: authPub расходится с keys.unvaultAuth', reseal(m), 'KEY_MISMATCH'); }
  // P-13 (предфинальный проход): связность цепочки проверялась по outpoint, но
  // НЕ по сумме, а сумма входа идёт в расчёт комиссии следующего уровня.
  { const m = clone(b); m.presigned.chain.levels[1].from.amount = String(BigInt(b.presigned.chain.levels[1].from.amount) + 1n);
    expectCode('P-13: сумма входа уровня 1 ≠ сумма выхода отмены уровня 0 → LINK_BROKEN', reseal(m), 'LINK_BROKEN'); }
  // P-13: сумма пополнения сверяется с БАЙТАМИ пополнения, когда они есть.
  { const m = clone(b); m.funding.amount = String(BigInt(b.funding.amount) + 1n);
    expectCode('P-13: сумма пополнения не сходится с его байтами → FUNDING_MISMATCH', reseal(m), 'FUNDING_MISMATCH'); }
  { const m = clone(b); m.funding.vout = 9;
    expectCode('P-13: в байтах пополнения нет выхода с таким номером', reseal(m), 'FUNDING_MISMATCH'); }
}
// ── ПОДМЕНА ЧИСЕЛ И СВЯЗЕЙ ЦЕПОЧКИ, с ТОЧНЫМ кодом отказа ──
// Сверка по всему проекту показала: из 177 кодов отказа 65 не упоминал ни один
// тест. Среди них были AMOUNT_MISMATCH, CANCEL_ANCHOR и другие проверки цепочки —
// то есть числа и связи предподписанного материала проверялись кодом, но не
// проверялось, что эти проверки работают.
//
// Подмена идёт с ПЕРЕСЧЁТОМ контрольной суммы: так поступит тот, кто может писать
// файл. Код отказа сверяется ТОЧНО — «отказал хоть как-нибудь» ничего не пиннит:
// снимешь одну проверку, откажет соседняя, и снятие останется незамеченным.
// Заодно записано, КАКАЯ проверка срабатывает первой: структурные подмены ловит
// схема (BUNDLE_SCHEMA), то есть CHAIN_SHAPE и часть проверок формы — задние
// рубежи за ней, и это правильный порядок.
{
  const b0 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
  const lv = (m) => m.presigned.chain.levels;
  const cases = [
    ['у последнего уровня появилась отмена', m => { const L = lv(m); L[L.length - 1].cancel = clone(L[0].cancel); }, 'BUNDLE_SCHEMA'],
    ['у уровня 0 убрали отмену', m => { delete lv(m)[0].cancel; }, 'BUNDLE_SCHEMA'],
    ['уровней не осталось вовсе', m => { m.presigned.chain.levels = []; }, 'BUNDLE_SCHEMA'],
    ['сумма отмены уменьшена на сатоши', m => { const c = lv(m)[0].cancel; c.amount = String(BigInt(c.amount) - 1n); }, 'LINK_BROKEN'],
    ['комиссия отмены увеличена', m => { const c = lv(m)[0].cancel; c.fee = String(BigInt(c.fee) + 1n); }, 'FEE_MISMATCH'],
    ['перенесённая сумма перехода уменьшена', m => { const t = lv(m)[0].transition; t.carried = String(BigInt(t.carried) - 1n); }, 'AMOUNT_MISMATCH'],
    ['комиссия перехода увеличена', m => { const t = lv(m)[0].transition; t.fee = String(BigInt(t.fee) + 1n); }, 'FEE_MISMATCH'],
    ['номер якорного выхода отмены сдвинут', m => { lv(m)[0].cancel.anchorVout = 0; }, 'CANCEL_ANCHOR'],
    ['txid отмены подменён', m => { lv(m)[0].cancel.txid = 'ff'.repeat(32); }, 'TXID_MISMATCH'],
    ['адрес возврата отмены (cancel.to) подменён — его показывает пульт', m => { lv(m)[0].cancel.to = lv(m)[0].vault.address; }, 'CANCEL_TO_MISMATCH'],
    ['txid перехода подменён', m => { lv(m)[0].transition.txid = 'ff'.repeat(32); }, 'TXID_MISMATCH'],
    ['вход уровня 1 сдвинут на другой выход', m => { const L = lv(m); if (L[1]) L[1].from.vout = 5; }, 'LINK_BROKEN'],
    // НАЙДЕНО РАЗБОРОМ (раунд 7): у связанных уровней несовпадение записанного
    // txid с байтами ловилось ПОБОЧНО — следующий уровень ссылается на выход
    // предыдущей отмены. У ПОСЛЕДНЕГО уровня следующего нет, и подменённый
    // transition.txid проходил verifyBundle насквозь. Сторож ищет переход именно
    // по этому номеру: неверный номер — переход «не найден», состояние читается
    // как IDLE, и ALERT о вскрытии сейфа НЕ поднимается. Ключи при этом сходятся,
    // поэтому ни expectedKeys, ни ownerKeys такую подмену не видят.
    ['txid перехода ПОСЛЕДНЕГО уровня подменён',
     m => { const L = lv(m); L[L.length - 1].transition.txid = 'ff'.repeat(32); }, 'TXID_MISMATCH'],
    ['txid presigned.unvault подменён', m => { m.presigned.unvault.txid = 'ff'.repeat(32); }, 'TXID_MISMATCH'],
    // НАЙДЕНО РАЗБОРОМ (раунд 7): эфемерный ключ сейфа нигде не сверялся с
    // ключами владельца. leafU — это «<ключ> CHECKSIG» без ограничения выходов и
    // БЕЗ таймлока: совпади эфемерный ключ с main — и один этот ключ тратит выход
    // сейфа куда угодно и немедленно. Ни двух подписей, ни срока, ни возможности
    // сторожу вмешаться: защита сейфа схлопывается в один ключ.
    // validateKeySet сверяет между собой main/pult/recovery/burn, но эфемерный
    // ключ приходит ПОЗЖЕ, от подписанта, и не сверялся ни с чем.
    ['эфемерный ключ уровня 1 = pult владельца',
     m => { const L = lv(m); if (L[1]) L[1].vault.authPub = m.keys.pult; }, 'EPHEMERAL_IS_OWNER_KEY'],
    ['эфемерный ключ уровня 1 = revault владельца',
     m => { const L = lv(m); if (L[1]) L[1].vault.authPub = m.keys.revault; }, 'EPHEMERAL_IS_OWNER_KEY'],
    // U-7: один ключ — одна подпись. Один эфемерный ключ на два уровня означает,
    // что один подписант подписал два перехода.
    ['оба уровня с ОДНИМ эфемерным ключом',
     m => { const L = lv(m); if (L[1]) L[1].vault.authPub = L[0].vault.authPub; }, 'EPHEMERAL_REUSED'],
    // Лишнее имя скрипта давало СЫРОЙ TypeError без кода: вызывающий ловит
    // типизированный отказ, поэтому один подложенный паспорт валил обход сторожа
    // целиком — вместе с защитой всех остальных сейфов.
    ['лишний скрипт в unvault.scripts', m => { m.unvault.scripts.выдуманный = 'ab'.repeat(20); }, 'SCRIPT_UNKNOWN'],
    // НАЙДЕНО РАЗБОРОМ (раунд 7): у байтов пополнения сверялась только СУММА.
    // Паспорт, у которого пополнение ушло на ЧУЖОЙ адрес, проходил проверку и
    // помечался READY: владелец считал сейф пополненным, а деньги на чужом
    // адресе. Подпись перехода это не ловит — sighash считается по скрипту,
    // который подставляет ПРОВЕРЯЮЩИЙ, а не по байтам пополнения.
    ['скрипт выхода пополнения подменён на чужой',
     m => { m.funding.raw = m.funding.raw.replace(m.vault.script, '5120' + 'a7'.repeat(32)); }, 'FUNDING_MISMATCH'],
    // НАЙДЕНО РАЗБОРОМ (раунд 7): у пути С цепочкой перенесённая сумма сверялась
    // с байтами, а у паспорта БЕЗ цепочки — нет. Одно правило, два пути, разная
    // строгость. Всё, что читает это поле (экспорт резервного ядра, отчёты
    // сторожа, показ на странице), видело бы сумму, которой в байтах нет.
    ['перенесённая сумма занижена (с цепочкой)',
     m => { m.presigned.unvault.carried = String(BigInt(m.presigned.unvault.carried) - 1000n); }, 'AMOUNT_MISMATCH'],
    ['перенесённая сумма занижена БЕЗ цепочки',
     m => { delete m.presigned.chain; m.presigned.unvault.carried = String(BigInt(m.presigned.unvault.carried) - 1000n); },
     'AMOUNT_MISMATCH'],
  ];
  for (const [name, mut, want] of cases) {
    const m = clone(b0);
    let skip = false;
    try { mut(m); } catch { skip = true; }
    if (skip) { say(false, `${name}: подмену не удалось внести`); continue; }
    expectCode(`${name} → ${want}`, reseal(m), want);
  }
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
