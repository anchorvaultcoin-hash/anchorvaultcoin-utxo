// Замок каталога сейфа. U-14 (REPORT_23) + R-1 (REPORT_24) + R-5 (перепроверка R-1).
//
// Зачем: два createVault в один каталог (две копии ПУЛЬТа на общей папке,
// двойной клик) оба отчитывались «успех», а на диске оставался bundle второго;
// первый уходил публиковать своё пополнение на адрес без пути наружу (N-04).
//
// Как: файл LOCK создаётся с O_EXCL — атомарно на POSIX и NTFS. Внутри — pid
// и время захвата.
//
// R-1: замок убитого процесса (kill -9, питание) держал каталог навсегда.
// Мёртвость: pid не существует (ESRCH), содержимое не pid, либо замок старше
// загрузки ОС (pid после перезагрузки мог достаться чужому живому процессу —
// но процесс, поставивший замок, точно мёртв).
//
// R-5: первый вариант R-1 делал unlink + повторный захват. Два процесса,
// увидевшие мёртвый замок одновременно (двойной клик после краха), оба делали
// unlink — второй сносил СВЕЖИЙ замок первого, и гонка U-14 возвращалась
// через чёрный ход. Теперь перехват — под отдельным LOCK.reclaim (тоже O_EXCL):
// перехватывает ровно один; внутри он ПЕРЕЧИТЫВАЕТ LOCK и, если тот уже чужой
// и живой, отступает. LOCK.reclaim сам не перехватывается автоматически —
// окно между его захватом и снятием микросекунды; если процесс убит именно
// там, владелец снимает файл руками (сообщение говорит какой).
//
// Чего это НЕ даёт: гарантий на сетевых дисках (SMB/NFS), где O_EXCL может
// быть не атомарен — там замок совещательный. Сейф на сетевом диске —
// решение владельца, не модуля.

const fs = require('fs');
const path = require('path');

const LOCK = 'LOCK';
const RECLAIM = 'LOCK.reclaim';

class DirLockError extends Error {
  constructor(code, msg) { super(msg); this.name = 'DirLockError'; this.code = code; }
}

// Признак загрузки ОС, не зависящий от часов (Linux). Нет — null, работает
// запасной вариант по настенным часам.
function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

function readHolder(p) {
  let pid = null, at = null, boot = null;
  try {
    const [a, b, c] = fs.readFileSync(p, 'utf8').split('\n');
    pid = parseInt(a, 10); at = parseInt(b, 10); boot = (c || '').trim() || null;
  } catch {}
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, at: Number.isInteger(at) && at > 0 ? at : null, boot };
}

// Мёртв ли держатель замка. Ошибка в сторону «жив»: EPERM (чужой пользователь)
// считается живым — лучше лишний DIR_BUSY, чем два процесса в одном каталоге.
//
// Замок из ПРЕДЫДУЩЕЙ загрузки ОС мёртв независимо от pid: после перезагрузки
// pid мог достаться чужому живому процессу. Признак загрузки — boot_id (Linux,
// не зависит от часов). Без него (Windows, macOS) возраст замка по настенным
// часам НЕ считается доказательством: AV-02 (второе мнение) — прыжок часов
// вперёд делал живой замок «мёртвым», и второй процесс перехватывал каталог
// у живого первого. Там живой pid = DIR_BUSY, а переиспользованный после
// перезагрузки pid снимает владелец руками (сообщение говорит, с какого
// времени замок). Ошибка — только в безопасную сторону.
function holderDead({ pid, boot }) {
  if (pid === null) return true;                                     // мусор вместо pid
  const myBoot = bootId();
  if (boot && myBoot && boot !== myBoot) return true;                // другая загрузка ОС
  if (pid === process.pid) return false;                             // это мы сами (тот же процесс)
  try { process.kill(pid, 0); return false; }
  catch (e) { return e.code === 'ESRCH'; }
}
const since = ({ at }) => at ? new Date(at).toISOString() : 'неизвестно';

// Пишем до конца по той же причине, что в atomicWrite: writeSync вправе
// записать меньше, чем просили, и обрезанная метка замка читается как чужая.
function stamp(fd) {
  const buf = Buffer.from(`${process.pid}\n${Date.now()}\n${bootId() || ''}\n`, 'utf8');
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error(`метка замка записалась не полностью: ${off} из ${buf.length} байт`);
    off += n;
  }
}

// Тестовый крючок: синхронная пауза внутри перехвата, чтобы гонку двух
// перехватчиков можно было воспроизвести детерминированно (dir_lock.test.js).
// В работе переменная не задана — крючок пуст.
function testSlow() {
  const ms = parseInt(process.env.AV_DIR_LOCK_TEST_SLOW_MS || '0', 10);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Захват. Возвращает fd; бросает DirLockError('DIR_BUSY').
function acquire(dir) {
  const lockPath = path.join(dir, LOCK), reclaimPath = path.join(dir, RECLAIM);
  const take = () => { const fd = fs.openSync(lockPath, 'wx'); stamp(fd); return fd; };
  try { return take(); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }

  const seen = readHolder(lockPath);
  if (!holderDead(seen))
    throw new DirLockError('DIR_BUSY', `каталог ${dir} занят другим созданием сейфа (pid ${seen.pid} жив, замок с ${since(seen)}); дождитесь его завершения. Если ПУЛЬТ точно не запущен (например, после перезагрузки на Windows) — удалите файл ${LOCK} вручную`);

  // Мёртвый замок: перехват под собственным замком, ровно один перехватчик.
  let rfd;
  try { rfd = fs.openSync(reclaimPath, 'wx'); stamp(rfd); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const r = readHolder(reclaimPath);
    throw new DirLockError('DIR_BUSY', holderDead(r)
      ? `каталог ${dir}: остался ${RECLAIM} от прерванного перехвата (pid ${r.pid}); убедитесь, что ПУЛЬТ не запущен, и удалите файлы ${RECLAIM} и ${LOCK} вручную`
      : `каталог ${dir}: мёртвый замок уже перехватывает другой процесс (pid ${r.pid}); повторите через секунду`);
  }
  try {
    // Перечитать под замком: пока мы шли сюда, замок мог смениться на живой.
    const again = readHolder(lockPath);
    let missing = false;
    try { fs.statSync(lockPath); } catch (e) { if (e.code === 'ENOENT') missing = true; else throw e; }
    if (!missing) {
      if (!holderDead(again))
        throw new DirLockError('DIR_BUSY', `каталог ${dir} занят другим созданием сейфа (pid ${again.pid} жив, замок с ${since(again)}); дождитесь его завершения`);
      testSlow();
      fs.unlinkSync(lockPath);
    }
    try { return take(); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Между unlink и take кто-то успел обычным путём — он и владелец.
      throw new DirLockError('DIR_BUSY', `каталог ${dir}: замок перехвачен другим процессом; повторите`);
    }
  } finally {
    try { fs.closeSync(rfd); } catch {}
    try { fs.unlinkSync(reclaimPath); } catch {}
  }
}

function release(dir, fd) {
  try { fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(path.join(dir, LOCK)); } catch {}
}

async function withDirLock(dir, fn) {
  const fd = acquire(dir);
  try { return await fn(fd); }
  finally { release(dir, fd); }
}

module.exports = { withDirLock, acquire, release, holderDead, readHolder, LOCK, RECLAIM, DirLockError };
