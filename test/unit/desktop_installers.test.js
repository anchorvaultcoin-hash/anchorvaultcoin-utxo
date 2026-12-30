// НАСТОЛЬНЫЙ ПУЛЬТ: установка проверенного обновления (desktop/lib/installers.js).
// AppImage — на настоящих файлах; Windows и macOS — с подделанными внешними
// командами (установщик, hdiutil, ditto), файловые операции настоящие.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const I = require('../../desktop/lib/installers.js');
const { tr, total } = require('./desktop_update_i18n.js');   // AV_TEST_LANG=en — подписи по-английски

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${tr(l)}`); if (d) console.log(`       ${d}`); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
async function code(fn) { try { await fn(); return 'не бросило'; } catch (e) { return e.code || e.message; } }

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-inst-'));
  try {
    console.log(tr('══ 1. AppImage ══\n'));
    const dir = path.join(tmp, 'apps'); fs.mkdirSync(dir);
    const target = path.join(dir, 'AnchorVaultCoin-UTXO-1.3.1.AppImage');
    fs.writeFileSync(target, 'старая версия'); fs.chmodSync(target, 0o755);
    const neu = path.join(tmp, 'new.AppImage'); fs.writeFileSync(neu, 'новая версия 1.3.2');
    const r = I.installAppImage({ file: neu, target, hash: sha(Buffer.from('новая версия 1.3.2')) });
    say(fs.readFileSync(target, 'utf8') === 'новая версия 1.3.2' && r.relaunchExec === target, 'AppImage заменён по тому же пути, перезапуск — из него');
    say((fs.statSync(target).mode & 0o777) === 0o755, 'новый AppImage исполняемый (755)');
    say(fs.readdirSync(dir).length === 1, 'временных файлов рядом не осталось');
    say(await code(() => I.installAppImage({ file: neu, target, hash: 'f'.repeat(64) })) === 'BAD_HASH' && fs.readFileSync(target, 'utf8') === 'новая версия 1.3.2' && fs.readdirSync(dir).length === 1,
        'сумма не сходится → AppImage не тронут, мусора нет');
    say(await code(() => I.installAppImage({ file: neu, target: path.join(dir, 'AnchorVaultCoin-UTXO-нет.AppImage'), hash: 'f'.repeat(64) })) === 'NO_TARGET', 'нет исходного AppImage → отказ');
    const foreign = path.join(dir, 'OtherApp.AppImage'); fs.writeFileSync(foreign, 'чужая программа');
    say(await code(() => I.installAppImage({ file: neu, target: foreign, hash: sha(Buffer.from('новая версия 1.3.2')) })) === 'NO_TARGET' && fs.readFileSync(foreign, 'utf8') === 'чужая программа',
        'файл с чужим именем (не AnchorVaultCoin-UTXO*.AppImage) не перезаписывается');
    fs.unlinkSync(foreign);
    fs.chmodSync(dir, 0o555);
    const roDenied = (() => { try { fs.writeFileSync(path.join(dir, 'probe'), 'x'); fs.unlinkSync(path.join(dir, 'probe')); return false; } catch (_) { return true; } })();
    if (roDenied) say(await code(() => I.installAppImage({ file: neu, target, hash: sha(Buffer.from('новая версия 1.3.2')) })) === 'NO_WRITE', 'папка AppImage без права записи → понятный отказ');
    else console.log(tr('     (запуск от root — проверка «нет права записи» пропущена)'));
    fs.chmodSync(dir, 0o755);

    console.log(tr('\n══ 2. Windows (установщик NSIS) ══\n'));
    const exe = path.join(tmp, 'AnchorVaultCoin-UTXO-1.3.2-win-x64.exe'); fs.writeFileSync(exe, 'MZ установщик');
    const calls = [];
    const spawnOk = (f, a, o) => { calls.push({ f, a, o }); const c = new EventEmitter(); c.unref = () => { c.unrefd = true; }; setImmediate(() => c.emit('spawn')); calls.child = c; return c; };
    const w = await I.installWinNsis({ file: exe, hash: sha(Buffer.from('MZ установщик')), spawn: spawnOk });
    say(calls.length === 1 && calls[0].f === exe && calls[0].a.join(' ') === '--updated /S --force-run /currentuser', 'установщик запущен: --updated /S --force-run /currentuser', calls[0] && calls[0].a.join(' '));
    say(calls[0].o.detached === true && calls[0].o.stdio === 'ignore' && calls.child.unrefd === true && w.exitNow === true, 'отдельно от приложения (detached), затем приложение выходит');
    calls.length = 0;
    await I.installWinNsis({ file: exe, hash: sha(Buffer.from('MZ установщик')), spawn: spawnOk, scope: 'machine' });
    say(calls[0] && calls[0].a[3] === '/allusers', 'установка «для всех» → /allusers (Windows спросит администратора)');
    const spawnFail = () => { const c = new EventEmitter(); c.unref = () => {}; setImmediate(() => c.emit('error', new Error('ENOENT'))); return c; };
    say(await code(() => I.installWinNsis({ file: exe, hash: sha(Buffer.from('MZ установщик')), spawn: spawnFail })) === 'SPAWN', 'установщик не запустился → ошибка, приложение не закрывается');
    let spawned = false;
    say(await code(() => I.installWinNsis({ file: exe, hash: 'f'.repeat(64), spawn: () => { spawned = true; } })) === 'BAD_HASH' && !spawned, 'файл изменился на диске → установщик не запускается');

    console.log(tr('\n══ 3. macOS (.dmg → .app) ══\n'));
    const apps = path.join(tmp, 'Applications'); fs.mkdirSync(apps);
    const app = path.join(apps, 'AnchorVaultCoin-UTXO.app');
    const mkApp = (root, ver) => { fs.mkdirSync(path.join(root, 'Contents', 'MacOS'), { recursive: true }); fs.writeFileSync(path.join(root, 'Contents', 'Info.plist'), 'ver ' + ver); fs.writeFileSync(path.join(root, 'Contents', 'MacOS', 'AnchorVaultCoin-UTXO'), 'bin ' + ver); };
    mkApp(app, '1.3.1');
    const execPath = path.join(app, 'Contents', 'MacOS', 'AnchorVaultCoin-UTXO');
    say(I.macAppPath(execPath) === app && I.macAppPath('/usr/bin/x') === null, 'путь к .app определяется по пути запуска');
    say(I.macPreflight(execPath) === null, 'проверка до скачивания: папка записываемая → можно обновлять');
    say(I.macPreflight('/private/var/folders/x/T/AppTranslocation/ABC/d/AnchorVaultCoin-UTXO.app/Contents/MacOS/AnchorVaultCoin-UTXO') === 'TRANSLOCATED', 'App Translocation (не перемещено в «Программы») → понятный отказ до скачивания');
    say(I.macPreflight('/Volumes/AnchorVaultCoin-UTXO/AnchorVaultCoin-UTXO.app/Contents/MacOS/AnchorVaultCoin-UTXO') === 'FROM_DMG', 'запуск прямо из .dmg → отказ до скачивания');
    say(I.macPreflight('/usr/bin/x') === 'NO_TARGET', 'не из .app → отказ до скачивания');
    const dmg = path.join(tmp, 'u.dmg'); fs.writeFileSync(dmg, 'dmg 1.3.2');
    const H = sha(Buffer.from('dmg 1.3.2'));
    const mnt = path.join(tmp, 'mnt');
    const log = [];
    const runMk = (opts = {}) => async (cmd, args) => {
      log.push(cmd + ' ' + args[0]);
      if (cmd === 'hdiutil' && args[0] === 'attach') { if (!opts.noApp) mkApp(path.join(mnt, 'AnchorVaultCoin-UTXO.app'), '1.3.2'); return ''; }
      if (cmd === 'hdiutil' && args[0] === 'detach') { fs.rmSync(mnt, { recursive: true, force: true }); return ''; }
      if (cmd === 'ditto') { if (opts.dittoFail) throw new Error('ditto: нет места'); fs.cpSync(args[0], args[1], { recursive: true }); return ''; }
      throw new Error('неожиданная команда ' + cmd);
    };
    await I.installMac({ file: dmg, hash: H, execPath, run: runMk(), mountDir: mnt });
    say(fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8') === 'ver 1.3.2', '.app заменён новой версией из образа');
    say(fs.readdirSync(apps).join(',') === 'AnchorVaultCoin-UTXO.app', 'старой и временной копий не осталось');
    say(log.join(' | ') === 'hdiutil attach | ditto ' + path.join(mnt, 'AnchorVaultCoin-UTXO.app') + ' | hdiutil detach', 'порядок: подключить образ → ditto → отключить', log.join(' | '));
    log.length = 0;
    say(await code(() => I.installMac({ file: dmg, hash: H, execPath, run: runMk({ noApp: true }), mountDir: mnt })) === 'BAD_DMG' && fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8') === 'ver 1.3.2' && log.includes('hdiutil detach'),
        'в образе нет .app → отказ, приложение цело, образ отключён');
    say(await code(() => I.installMac({ file: dmg, hash: H, execPath, run: runMk({ dittoFail: true }), mountDir: mnt })) === 'ditto: нет места' && fs.readdirSync(apps).join(',') === 'AnchorVaultCoin-UTXO.app',
        'ditto упал → приложение цело, временной копии нет');
    // Замена сорвалась на втором rename → старая версия возвращается на место.
    const realRename = fs.renameSync; let n = 0;
    fs.renameSync = function (a, b) { if (++n === 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return realRename.call(this, a, b); };
    let rb; try { rb = await code(() => I.installMac({ file: dmg, hash: H, execPath, run: runMk(), mountDir: mnt })); } finally { fs.renameSync = realRename; }
    say(rb === 'EBUSY' && fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8') === 'ver 1.3.2' && fs.readdirSync(apps).join(',') === 'AnchorVaultCoin-UTXO.app',
        'замена сорвалась → откат: прежняя .app на месте, лишних копий нет', fs.readdirSync(apps).join(','));
    log.length = 0;
    say(await code(() => I.installMac({ file: dmg, hash: 'f'.repeat(64), execPath, run: runMk(), mountDir: mnt })) === 'BAD_HASH' && log.length === 0, 'файл изменился на диске → образ даже не подключается');
    say(await code(() => I.installMac({ file: dmg, hash: H, execPath: '/usr/bin/x', run: runMk(), mountDir: mnt })) === 'NO_TARGET', 'запуск не из .app → отказ');
  } catch (e) {
    say(false, 'тест упал: ' + (e && e.stack || e));
  } finally {
    try { fs.chmodSync(path.join(tmp, 'apps'), 0o755); } catch (_) { /* */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(total(ok, fail) || `\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})();
