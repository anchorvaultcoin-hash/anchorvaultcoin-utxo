// Установка проверенного файла обновления — по виду установки.
//
// Сюда приходит только файл, уже сверенный по sha256 из подписанного списка
// (lib/updater.js), и сверка повторяется прямо перед заменой. Внешние команды
// (hdiutil, ditto, установщик) передаются снаружи — так логика проверяется
// тестами на любой системе.

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(p) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(p, 'r'), buf = Buffer.alloc(1 << 20);
  try { for (let k; (k = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, k)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

class InstallError extends Error {
  constructor(code, msg) { super(msg); this.name = 'InstallError'; this.code = code; }
}

// AppImage: новый файл кладётся рядом под временным именем, сверяется ещё раз
// и одним rename встаёт на место старого (тот же путь — ярлыки не ломаются).
// Работающая копия продолжает жить на старом файле до перезапуска.
function installAppImage({ file, target, hash }) {
  // Второй рубеж: заменяем только файл с именем нашего AppImage (суффикс
  // AppImageLauncher «_<md5>» подходит), а не что угодно по пути из окружения.
  if (!/^AnchorVaultCoin-UTXO[^/]*\.AppImage$/i.test(path.basename(String(target || ''))))
    throw new InstallError('NO_TARGET', 'файл AppImage назван иначе — обновите вручную со страницы загрузки');
  let st;
  try { st = fs.statSync(target); } catch (_) { throw new InstallError('NO_TARGET', 'не найден файл AppImage, из которого запущено приложение'); }
  if (!st.isFile()) throw new InstallError('NO_TARGET', 'AppImage — не обычный файл');
  const dir = path.dirname(target);
  try { fs.accessSync(dir, fs.constants.W_OK); } catch (_) { throw new InstallError('NO_WRITE', `нет прав на запись в папку ${dir} — скачайте новую версию вручную`); }
  const tmp = path.join(dir, `.${path.basename(target)}.update-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.copyFileSync(file, tmp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tmp, 0o755);
    if (sha256(tmp) !== hash) throw new InstallError('BAD_HASH', 'копия файла обновления не совпала с подписанной суммой');
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { relaunchExec: target };
}

// Windows (установщик NSIS от electron-builder): запускается отдельно от
// приложения, без окон (/S), с --updated и --force-run — после установки сам
// запускает новую версию. Приложение сразу после этого выходит, чтобы
// установщик мог заменить файлы.
// Выходить можно только когда установщик действительно запустился: иначе
// приложение закрылось бы, а обновления не было бы.
// scope: 'user' — /currentuser (без UAC, обновляется именно эта копия),
// 'machine' — /allusers (Windows спросит разрешение администратора).
async function installWinNsis({ file, hash, spawn, scope = 'user' }) {
  if (sha256(file) !== hash) throw new InstallError('BAD_HASH', 'файл установщика изменился на диске');
  const child = spawn(file, ['--updated', '/S', '--force-run', scope === 'machine' ? '/allusers' : '/currentuser'], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (e) => reject(new InstallError('SPAWN', 'установщик не запустился: ' + (e && e.message || e))));
  });
  child.unref();
  return { exitNow: true };
}

// Путь к .app, из которого запущено приложение: …/AnchorVaultCoin-UTXO.app/Contents/MacOS/…
function macAppPath(execPath) {
  const m = /^(.*?\/[^/]+\.app)\/Contents\/MacOS\/[^/]+$/.exec(String(execPath));
  return m ? m[1] : null;
}

// Можно ли заменить .app на месте — до скачивания (100 МБ впустую не качаем).
// App Translocation: macOS запускает скачанную, но не перемещённую программу
// из временной копии только для чтения — заменять там нечего.
function macPreflight(execPath) {
  const appPath = macAppPath(execPath);
  if (!appPath) return 'NO_TARGET';
  if (appPath.includes('/AppTranslocation/')) return 'TRANSLOCATED';
  let writable = true;
  try { fs.accessSync(path.dirname(appPath), fs.constants.W_OK); } catch (_) { writable = false; }
  // /Volumes — и подключённый .dmg (только чтение), и обычный внешний диск.
  if (!writable) return appPath.startsWith('/Volumes/') ? 'FROM_DMG' : 'NO_WRITE';
  return null;
}

// AppImage — то же, до скачивания: наше ли имя файла и можно ли писать в папку.
function appImagePreflight(target) {
  if (!/^AnchorVaultCoin-UTXO[^/]*\.AppImage$/i.test(path.basename(String(target || '')))) return 'NO_TARGET';
  try { if (!fs.statSync(target).isFile()) return 'NO_TARGET'; } catch (_) { return 'NO_TARGET'; }
  try { fs.accessSync(path.dirname(target), fs.constants.W_OK); } catch (_) { return 'NO_WRITE'; }
  return null;
}

// macOS: .dmg подключается только для чтения, новая .app копируется ditto рядом
// со старой, старая отодвигается, новая встаёт на её место; при любой ошибке —
// откат. Затем .dmg отключается.
async function installMac({ file, hash, execPath, run, mountDir }) {
  const appPath = macAppPath(execPath);
  if (!appPath) throw new InstallError('NO_TARGET', 'не удалось определить папку приложения (.app)');
  const parent = path.dirname(appPath);
  try { fs.accessSync(parent, fs.constants.W_OK); } catch (_) { throw new InstallError('NO_WRITE', `нет прав на запись в ${parent} — скачайте новую версию вручную`); }
  if (sha256(file) !== hash) throw new InstallError('BAD_HASH', 'файл обновления изменился на диске');
  fs.mkdirSync(mountDir, { recursive: true, mode: 0o700 });
  await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountDir, file]);
  const fresh = `${appPath}.new-${process.pid}`, old = `${appPath}.old-${process.pid}`;
  try {
    const src = path.join(mountDir, path.basename(appPath));
    if (!fs.existsSync(path.join(src, 'Contents', 'Info.plist'))) throw new InstallError('BAD_DMG', `в образе нет ${path.basename(appPath)}`);
    fs.rmSync(fresh, { recursive: true, force: true });
    await run('ditto', [src, fresh]);
    fs.renameSync(appPath, old);
    try { fs.renameSync(fresh, appPath); }
    catch (e) { fs.renameSync(old, appPath); throw e; }
    fs.rmSync(old, { recursive: true, force: true });
  } catch (e) {
    fs.rmSync(fresh, { recursive: true, force: true });
    throw e;
  } finally {
    try { await run('hdiutil', ['detach', mountDir, '-force']); } catch (_) { /* отключится при перезагрузке */ }
  }
  return {};
}

module.exports = { InstallError, installAppImage, installWinNsis, installMac, macAppPath, macPreflight, appImagePreflight, sha256 };
