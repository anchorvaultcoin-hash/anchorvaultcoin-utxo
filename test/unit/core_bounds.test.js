// РАУНД 4: проверка самих исправлений AV-R2-04 и AV-R2-05.
//
// Оба фикса (потолок распакованной нагрузки и потолок depth в ядре резерва)
// были внесены в раунде 3 без регрессии: ни один тест их не трогал, мутанта
// у них не было. То есть удалить любой из них можно было незамеченно.
// Здесь — «бомба» и ядро с depth сверх потолка, обе строки собираются вручную
// (encodeCore такое не выпустит: он сам зовёт checkCoreShape).
//
// AV-R2-04: маленькая строка, разворачивающаяся в огромный буфер. Опасна тем,
//   что inflate идёт ДО checkCoreShape — то есть до любой проверки смысла.
// AV-R2-05: depth управляет длиной массивов auth/tsigs/csigs; без потолка
//   «ядро» на миллион уровней заставляло восстановление молотить вслепую.

const zlib = require('zlib');
const { bech32m, hex } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { decodeCore, encodeCore, CoreError } = require('../../src/vault/recovery/core.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectCode = (label, fn, code) => {
  try { fn(); say(false, label, 'принято!'); }
  catch (e) { say(e instanceof CoreError && e.code === code, label,
                  e.code === code ? '' : `ожидали ${code}, получили ${e.code || e.name}: ${e.message}`); }
};

// Та же упаковка, что в encodeCore, но БЕЗ checkCoreShape — чтобы собрать
// заведомо негодное ядро, которое обязан отбить именно decodeCore.
const wrap = (bytes) => bech32m.encode('avcore', bech32m.toWords(zlib.deflateRawSync(bytes, { level: 9 })), false).toUpperCase();
const asCore = (obj) => {
  const json = new TextEncoder().encode(canonical(obj));
  const payload = new Uint8Array(1 + json.length + 4);
  payload[0] = 1; payload.set(json, 1); payload.set(sha256(json).subarray(0, 4), 1 + json.length);
  return wrap(payload);
};
// Канонический JSON — копия из core.js (порядок ключей влияет на контрольную сумму).
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object')
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

// AV-R2-04: 1 МБ нулей сжимается в ~1 КБ — строка ядра короткая, буфер огромный.
{
  const bomb = wrap(Buffer.alloc(1_000_000));
  say(bomb.length < 20_000, `строка «бомбы» короткая — фильтр по длине её не ловит`, `${bomb.length} символов на 1 МБ нагрузки`);
  expectCode('AV-R2-04: deflate-бомба отбита на распаковке (INFLATE)', () => decodeCore(bomb), 'INFLATE');
}

// Фильтр по длине строки — отдельный, более грубый рубеж.
expectCode('слишком длинная строка ядра отвергается до всякой работы', () => decodeCore('A'.repeat(20_001)), 'TOO_LONG');

// AV-R2-05: ядро, согласованное во всём, кроме depth. Ключи и подписи
// повторяются — это разрешено формой и даёт короткую строку.
const coreAt = (depth) => ({
  v: 1, net: 'btc-regtest', level: 'TEST_FAST', depth, ak: 'p2a',
  keys: { main: 'aa'.repeat(32), pult: 'bb'.repeat(32), revault: 'cc'.repeat(32), anchor: '02' + 'dd'.repeat(32) },
  auth: Array(depth + 1).fill('ee'.repeat(32)),
  funding: { txid: 'ff'.repeat(32), vout: 0, amount: 50_000_000 },
  fees: { t: 3000, c: 3000 },
  tsigs: Array(depth + 1).fill('11'.repeat(64)),
  csigs: Array(depth + 1).fill('22'.repeat(64)).map((s, i) => (i < depth ? s : null)),
  dv: true, dsd: 3, created: '2026-01-01T00:00:00.000Z',
});

{
  // Контроль: ровно на потолке (100) ядро разбирается — значит отбивает именно
  // потолок, а не форма массивов.
  const at100 = asCore(coreAt(100));
  let okAt100 = null;
  try { okAt100 = decodeCore(at100); } catch (e) { okAt100 = e; }
  say(okAt100 && okAt100.depth === 100, 'AV-R2-05: depth ровно 100 — принимается', okAt100 instanceof Error ? `${okAt100.code}: ${okAt100.message}` : `${at100.length} символов`);
  expectCode('AV-R2-05: depth 101 — SHAPE (потолок)', () => decodeCore(asCore(coreAt(101))), 'SHAPE');
  expectCode('AV-R2-05: depth 1 000 000 — SHAPE, массивы даже не строятся', () => decodeCore(asCore({ ...coreAt(0), depth: 1_000_000 })), 'SHAPE');
  // encodeCore тоже не выпускает такое наружу.
  expectCode('AV-R2-05: encodeCore не выпускает depth сверх потолка', () => encodeCore(coreAt(101)), 'SHAPE');
}

// ── ВТОРАЯ КОНТРОЛЬНАЯ СУММА И ВЕРСИЯ: у обеих не было ни одного теста ──
// Найдено пробными мутантами M187/M188 раунда 7: снять любую из этих двух
// проверок можно было НЕЗАМЕЧЕННО. Обе стоят на пути восстановления сейфа из
// резерва — то есть там, где владелец достаёт деньги, когда каталог сейфа
// потерян.
//
// Внутренний sha256 — это ВТОРАЯ, независимая проверка целостности: bech32m
// ловит опечатки в тексте, а этот хвост ловит порчу уже РАСПАКОВАННЫХ байтов
// (например, сбой памяти или диска между упаковкой и чтением). Чтобы проверялась
// именно она, порча вносится в полезную нагрузку и упаковывается заново — тогда
// внешняя контрольная сумма сходится, а внутренняя обязана не сойтись.
{
  const good = { v: 1, net: 'btc-signet', depth: 1,
                 auth: ['02' + 'aa'.repeat(32)], tsigs: ['bb'.repeat(64)], csigs: ['cc'.repeat(64)],
                 keys: { main: 'dd'.repeat(32), pult: 'ee'.repeat(32), revault: 'ff'.repeat(32) },
                 fund: { txid: '11'.repeat(32), vout: 0, amount: '100000' } };
  // Собираем нагрузку так же, как encodeCore, и трогаем ОДИН байт внутри JSON.
  const json = new TextEncoder().encode(canonical(good));
  const mk = (mutate) => {
    const payload = new Uint8Array(1 + json.length + 4);
    payload[0] = 1; payload.set(json, 1); payload.set(sha256(json).subarray(0, 4), 1 + json.length);
    mutate(payload);
    return wrap(payload);
  };
  // 1. Целое ядро этой формы хотя бы доходит до проверки смысла (не падает на
  //    целостности) — иначе следующие два пункта проверяли бы не то.
  let baseCode = null;
  try { decodeCore(mk(() => {})); } catch (e) { baseCode = e.code; }
  say(baseCode !== 'INNER_CHECKSUM' && baseCode !== 'VERSION',
      'целое ядро проходит обе проверки целостности', `дальше: ${baseCode || 'принято'}`);

  // 2. Один изменённый байт ВНУТРИ распакованной нагрузки — внутренняя сумма
  //    обязана его поймать, хотя внешняя сходится.
  expectCode('внутренняя контрольная сумма ловит порчу распакованных байтов',
    () => decodeCore(mk((pl) => { pl[5] = pl[5] ^ 0xff; })), 'INNER_CHECKSUM');

  // 3. Испорченный ХВОСТ — то же самое с другой стороны.
  expectCode('внутренняя контрольная сумма ловит подменённый хвост',
    () => decodeCore(mk((pl) => { pl[pl.length - 1] = pl[pl.length - 1] ^ 0xff; })), 'INNER_CHECKSUM');

  // 4. Незнакомая версия — ОТКАЗ, а не попытка разобрать наугад. Байт версии не
  //    входит в хвост sha256, поэтому здесь сработать может ТОЛЬКО эта проверка.
  expectCode('незнакомая версия ядра отвергается, а не разбирается наугад',
    () => decodeCore(mk((pl) => { pl[0] = 4; })), 'VERSION');
  expectCode('нулевая версия тоже отвергается',
    () => decodeCore(mk((pl) => { pl[0] = 0; })), 'VERSION');
}

// ── У ЗАПИСИ И ЧТЕНИЯ ЯДРА ОДИН ПРЕДЕЛ ДЛИНЫ ──
// Найдено разбором (раунд 7): decodeCore отказывается читать строку длиннее
// MAX_CORE_TEXT, а encodeCore потолка не имел вовсе. Измерено на СЛУЧАЙНЫХ
// подписях (однообразные сжимаются до неправдоподобно малого): с глубины 64 текст
// переваливает за 20 000 символов, и владелец записал бы на бумагу «резерв»,
// который потом НЕ ЧИТАЕТСЯ. Это хуже отсутствия резерва: человек считает себя
// защищённым. Библиотека допускает глубину до 100, поэтому отказ обязан быть при
// ЗАПИСИ, а не при чтении через годы.
{
  const { randomBytes: rb } = require('crypto');
  const rh = (n) => rb(n).toString('hex');
  const deep = (depth) => {
    const cs = Array.from({ length: depth + 1 }, () => rh(64));
    cs[depth] = null;                                    // терминальный уровень без отмены
    return { v: 1, net: 'btc-signet', level: 'SAFE', depth, created: '2026-09-30T00:00:00.000Z',
             keys: { main: rh(32), pult: rh(32), revault: rh(32), anchor: null }, ak: 'p2a',
             auth: Array.from({ length: depth + 1 }, () => rh(32)),
             tsigs: Array.from({ length: depth + 1 }, () => rh(64)), csigs: cs,
             funding: { txid: rh(32), vout: 0, amount: '100000' }, fees: { t: '1000', c: '1200' } };
  };
  const roundTrip = (depth) => {
    let text;
    try { text = encodeCore(deep(depth)); } catch (e) { return { wrote: false, code: e.code }; }
    try { decodeCore(text); return { wrote: true, read: true, len: text.length }; }
    catch (e) { return { wrote: true, read: false, code: e.code, len: text.length }; }
  };
  // Помещающаяся глубина: записалась И прочиталась.
  const okDepth = roundTrip(50);
  say(okDepth.wrote && okDepth.read, 'глубина 50: ядро записано и прочитано обратно', `${okDepth.len} символов`);
  // Не помещающаяся: отказ ПРИ ЗАПИСИ, а не «записалось, но не читается».
  // Где именно граница, зависит от сжатия (у Node и у Electron оно своё), поэтому
  // около неё годится любой из двух честных исходов, а запись без чтения — никогда.
  const seen = [];
  for (const d of [58, 60, 62, 64, 66, 70, 100]) {
    const r = roundTrip(d);
    seen.push({ d, good: r.wrote ? r.read : r.code === 'TOO_LONG', text: `${d}: ${r.wrote ? `${r.len} символов, чтение ${r.read ? 'ок' : r.code}` : r.code}` });
    if (d === 100) say(!r.wrote && r.code === 'TOO_LONG', 'глубина 100: отказ при ЗАПИСИ, а не нечитаемый резерв на бумаге', String(r.code));
  }
  say(seen.every(x => x.good), 'около предела: либо отказ при записи, либо записанное читается', seen.map(x => x.text).join('; '));
}

// ── ВОССТАНОВЛЕНИЕ ИДЁТ ПОД ЗАМКОМ КАТАЛОГА ──
// Найдено разбором (раунд 7): createVault берёт замок каталога (U-14/N-04 —
// именно от двух писателей он и заведён), а restoreVault писал тот же
// bundle.json в тот же каталог БЕЗ замка. Два восстановления подряд или
// восстановление на фоне создания (а создание ПУБЛИКУЕТ пополнение) затирали
// паспорт друг друга, и предподписанный материал для денег, которые уже на цепи,
// исчезал. Одно правило, два пути, разная строгость.
{
  const fsx = require('fs'), osx = require('os'), pathx = require('path');
  const dl = require('../../src/vault/covenant/dir_lock.js');
  const { restoreVault } = require('../../src/vault/recovery/core.js');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-restore-lock-'));
  // Замок держит «другой процесс».
  const fd = dl.acquire(dir);
  let code = null;
  restoreVault({ dir, core: 'AVCORE1QQQQ' })
    .then(() => { code = 'ПРОШЛО'; })
    .catch((e) => { code = e.code; })
    .finally(() => {
      dl.release(dir, fd);
      say(code === 'DIR_BUSY', 'восстановление в занятый каталог отвергнуто (DIR_BUSY), а не пишет поверх',
          String(code));
      fsx.rmSync(dir, { recursive: true, force: true });
      console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
      process.exit(fail ? 1 : 0);
    });
}

