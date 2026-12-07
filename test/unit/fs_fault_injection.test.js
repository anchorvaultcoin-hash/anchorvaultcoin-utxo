// ПРЕДФИНАЛЬНЫЙ ПРОХОД, §18: инъекция сбоев файловой системы.
//
// В отчёте 27 я написал, что сбой между `rename` и `fsync(каталог)` «средствами
// Node не выражается». Это было слишком сильное утверждение: `atomicWrite` зовёт
// именно `fs.renameSync` и `fs.fsyncSync`, и их можно подменить. Здесь ровно это
// и делается — по одной точке отказа за раз:
//
//   write(tmp) → СБОЙ           : основного файла нет, остался только tmp;
//   write(tmp) → rename → СБОЙ  : rename не состоялся, основного файла нет;
//   write → rename → fsync(dir) → СБОЙ : файл на месте, но вызов считается
//                                 неудачным — и вызывающий обязан это увидеть.
//
// Требование ко всем трём: никакого «ложного READY», никакого битого bundle,
// следующая загрузка каталога даёт понятный VaultInvalid, а не мусор.

const fs = require('fs'), os = require('os'), path = require('path');
const { atomicWrite, loadVault, VaultInvalid, BUNDLE, READY } = require('../../src/vault/covenant/lifecycle.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmpdir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `av-fsfault-${tag}-`));
const TMP = 'bundle.json.tmp';

// Подмена одной функции fs на время одного вызова.
function withBroken(name, dir, fn) {
  const real = fs[name];
  fs[name] = (...args) => { const e = new Error(`смоделированный сбой ${name}`); e.code = 'EIO'; throw e; };
  try { return fn(); } finally { fs[name] = real; }
}

console.log('── сбой на rename: основного файла быть не должно ──');
{
  const d = tmpdir('rename');
  let err = null;
  try { withBroken('renameSync', d, () => atomicWrite(d, BUNDLE, '{"a":1}')); } catch (e) { err = e; }
  say(!!err && /renameSync/.test(err.message), 'сбой rename проброшен вызывающему, а не проглочен', err && err.message);
  say(!fs.existsSync(path.join(d, BUNDLE)), 'основного bundle.json нет');
  say(fs.existsSync(path.join(d, TMP)), 'данные остались только во временном файле');
  say(!fs.existsSync(path.join(d, READY)), 'ложного READY не появилось');
  let le = null; try { loadVault(d); } catch (e) { le = e; }
  say(le instanceof VaultInvalid, 'каталог грузится как INVALID с понятным кодом', le && le.code);
}

console.log('\n── сбой на fsync каталога: файл на месте, но вызов НЕ успешен ──');
{
  const d = tmpdir('fsyncdir');
  // fsyncSync ломается только для дескриптора каталога: первый вызов (файл) — настоящий.
  const real = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = (fd) => { calls++; if (calls === 1) return real(fd); const e = new Error('смоделированный сбой fsync каталога'); e.code = 'EIO'; throw e; };
  let err = null;
  try { atomicWrite(d, BUNDLE, '{"a":1}'); } catch (e) { err = e; }
  fs.fsyncSync = real;
  say(!!err && /fsync/.test(err.message), 'сбой fsync каталога проброшен вызывающему', err && err.message);
  say(fs.existsSync(path.join(d, BUNDLE)), 'файл после rename на диске (это нормально: rename уже прошёл)');
  say(!fs.existsSync(path.join(d, READY)), 'ложного READY не появилось — READY пишется отдельным atomicWrite');
  let le = null; try { loadVault(d); } catch (e) { le = e; }
  say(le instanceof VaultInvalid && le.code === 'NOT_READY',
      'каталог считается НЕ готовым: bundle есть, отметки READY нет', le && le.code);
}

console.log('\n── сбой на записи в tmp: ни основного файла, ни READY ──');
{
  const d = tmpdir('write');
  const real = fs.writeSync;
  fs.writeSync = () => { const e = new Error('смоделированный сбой writeSync'); e.code = 'ENOSPC'; throw e; };
  let err = null;
  try { atomicWrite(d, BUNDLE, '{"a":1}'); } catch (e) { err = e; }
  fs.writeSync = real;
  say(!!err && /writeSync/.test(err.message), 'сбой записи проброшен вызывающему', err && err.message);
  say(!fs.existsSync(path.join(d, BUNDLE)) && !fs.existsSync(path.join(d, READY)),
      'ни bundle.json, ни READY не созданы');
}

console.log('\n── дескриптор каталога закрывается даже при сбое fsync ──');
{
  const d = tmpdir('fdleak');
  const before = fs.readdirSync('/proc/self/fd').length;
  const real = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = (fd) => { calls++; if (calls === 1) return real(fd); throw new Error('сбой fsync'); };
  for (let i = 0; i < 20; i++) { calls = 0; try { atomicWrite(d, `f${i}.json`, '{}'); } catch {} }
  fs.fsyncSync = real;
  const after = fs.readdirSync('/proc/self/fd').length;
  say(after - before < 5, 'дескрипторы не утекают при повторяющихся сбоях fsync',
      `было ${before}, стало ${after}`);
}


// ── ЧАСТИЧНАЯ ЗАПИСЬ: обрезанный файл НЕ должен заменить исправный ──
// fs.writeSync возвращает число записанных байт и вправе записать меньше, чем
// просили: сигнал, заканчивающееся место (на ENOSPC Linux отдаёт частичную
// запись БЕЗ ошибки). Возврат игнорировался — и обрезанный паспорт сейфа
// проходил fsync и rename, заменяя исправный. Обратное чтение это ловит, но
// исправного файла уже нет.
{
  const fsx = require('fs');
  const { atomicWrite } = require('../../src/vault/covenant/lifecycle.js');
  const dir = fsx.mkdtempSync(require('path').join(require('os').tmpdir(), 'av-short-'));
  const name = 'bundle.json';
  const good = JSON.stringify({ ключ: 'исправное содержимое', длинное: 'x'.repeat(5000) });
  atomicWrite(dir, name, good);
  const before = fsx.readFileSync(require('path').join(dir, name), 'utf8');
  say(before === good, 'обычная запись кладёт файл целиком', `${before.length} байт`);

  // Подменяем writeSync так, чтобы он писал ПОЛОВИНУ и честно сообщал об этом.
  const real = fsx.writeSync;
  let calls = 0;
  fsx.writeSync = function (fd, buf, off, len) {
    calls++;
    const half = Math.max(1, Math.floor((len === undefined ? buf.length : len) / 2));
    return real.call(fsx, fd, buf, off === undefined ? 0 : off, half);
  };
  let err = null;
  try { atomicWrite(dir, name, JSON.stringify({ новое: 'y'.repeat(5000) })); }
  catch (e) { err = e; }
  fsx.writeSync = real;

  // Дописывание порциями — законное поведение: важно, что файл получился ЦЕЛЫМ.
  const after = fsx.readFileSync(require('path').join(dir, name), 'utf8');
  let whole = false;
  try { JSON.parse(after); whole = true; } catch { whole = false; }
  say(whole, 'при частичных записях файл всё равно получается целым (дописывается по кускам)',
      err ? `${err.code}` : `${after.length} байт, вызовов writeSync: ${calls}`);
  say(after !== before || err !== null, 'запись не была молча пропущена', err ? String(err.code) : 'файл обновлён');

  // А если writeSync перестаёт двигаться совсем — отказ, а не обрезанный файл.
  fsx.writeSync = function () { return 0; };
  let stalled = null;
  try { atomicWrite(dir, name, JSON.stringify({ ещё: 'z'.repeat(100) })); }
  catch (e) { stalled = e.code; }
  fsx.writeSync = real;
  say(stalled === 'WRITE_STALLED', 'если запись не двигается — типизированный отказ, файл не заменён', String(stalled));
  const survived = fsx.readFileSync(require('path').join(dir, name), 'utf8');
  let ok2 = false; try { JSON.parse(survived); ok2 = true; } catch {}
  say(ok2, 'прежний файл остался разбираемым', `${survived.length} байт`);
  fsx.rmSync(dir, { recursive: true, force: true });
}


// ── ИСПОРЧЕННАЯ ОТМЕТКА READY: типизированный отказ, а не сырая ошибка ──
// Найдено разбором (раунд 7): bundle читался под защитой (BUNDLE_CORRUPT), а
// READY рядом — голым JSON.parse. Вызывающий ловит VaultInvalid по instanceof или
// code, поэтому один такой сейф валил обход сторожа целиком — вместе с защитой
// всех остальных сейфов. И это ровно то состояние, которое требует внимания:
// незавершённая запись.
{
  const fsx = require('fs'), osx = require('os'), pathx = require('path');
  const { loadVault, VaultInvalid } = require('../../src/vault/covenant/lifecycle.js');
  const src = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
  const mk = (readyContent) => {
    const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-ready-'));
    fsx.writeFileSync(pathx.join(d, 'bundle.json'), JSON.stringify(src));
    fsx.writeFileSync(pathx.join(d, 'READY'), readyContent);
    return d;
  };
  const codeOf = (d) => { try { loadVault(d); return 'ПРИНЯТ'; } catch (e) { return `${e.name}/${e.code || 'без кода'}`; } };
  for (const [label, content, want] of [
    ['обрезанная отметка', '{"readyAt":"2026', 'READY_CORRUPT'],
    ['пустая отметка', '', 'READY_CORRUPT'],
    ['мусор вместо JSON', 'не json вовсе', 'READY_CORRUPT'],
    ['JSON без контрольной суммы', '{"readyAt":"2026-01-01"}', 'READY_CORRUPT'],
    ['отметка — массив', '[1,2,3]', 'READY_CORRUPT'],
  ]) {
    const d = mk(content);
    const got = codeOf(d);
    say(got === `VaultInvalid/${want}`, `${label} → ${want}, а не сырая ошибка`, got);
    fsx.rmSync(d, { recursive: true, force: true });
  }
  // Правильная отметка, но от другой версии — прежний отказ сохранён.
  {
    const d = mk(JSON.stringify({ readyAt: 'x', checksum: 'ff'.repeat(32) }));
    say(codeOf(d) === 'VaultInvalid/READY_MISMATCH', 'отметка от другой версии bundle → READY_MISMATCH', codeOf(d));
    fsx.rmSync(d, { recursive: true, force: true });
  }
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
