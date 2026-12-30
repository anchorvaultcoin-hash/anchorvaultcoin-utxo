// AppImage: чужая библиотека из папки запуска не загружается (desktop/appimage_fix.js), подготовка сборки работает
// в чистом клоне (desktop/prepare.js).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const ROOT = path.join(__dirname, '..', '..'), DESK = path.join(ROOT, 'desktop');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'avai-'));

// Пусковая часть AppRun, которую пишет electron-builder 24.13.3 (из выпущенного AppImage 1.5.0).
const STOCK = `#!/bin/bash
set -e
args=("$@")
NUMBER_OF_ARGS="$#"
export PATH="\${APPDIR}:\${APPDIR}/usr/sbin:\${PATH}"
export XDG_DATA_DIRS="./share/:/usr/share/gnome:/usr/local/share/:/usr/share/:\${XDG_DATA_DIRS}"
export LD_LIBRARY_PATH="\${APPDIR}/usr/lib:\${LD_LIBRARY_PATH}"
export XDG_DATA_DIRS="\${APPDIR}"/usr/share/:"\${XDG_DATA_DIRS}":/usr/share/gnome/:/usr/local/share/:/usr/share/
export GSETTINGS_SCHEMA_DIR="\${APPDIR}/usr/share/glib-2.0/schemas:\${GSETTINGS_SCHEMA_DIR}"
BIN="$APPDIR/anchorvaultcoin-utxo"
exec "$BIN" "\${args[@]}"
`;
// Её же пишет electron-builder 26.18.0: система не дала пространств имён — скрипт сам отключает песочницу.
const STOCK26 = `#!/usr/bin/env bash
set -e
args=("$@")
NUMBER_OF_ARGS="$#"
export PATH="\${APPDIR}:\${APPDIR}/usr/sbin\${PATH:+:\${PATH}}"
export XDG_DATA_DIRS="\${APPDIR}/usr/share/\${XDG_DATA_DIRS:+:\${XDG_DATA_DIRS}}:/usr/share/gnome:/usr/local/share/:/usr/share/"
export LD_LIBRARY_PATH="\${APPDIR}/usr/lib\${LD_LIBRARY_PATH:+:\${LD_LIBRARY_PATH}}"
export GSETTINGS_SCHEMA_DIR="\${APPDIR}/usr/share/glib-2.0/schemas\${GSETTINGS_SCHEMA_DIR:+:\${GSETTINGS_SCHEMA_DIR}}"

BIN="$APPDIR/anchorvaultcoin-utxo"

trap atexit EXIT
HAVE_NO_SANDBOX=0
for arg in "\${args[@]}" ; do
  if [ "$arg" = --no-sandbox ] ; then
    HAVE_NO_SANDBOX=1
    break
  fi
done
NO_SANDBOX=()
if [ $HAVE_NO_SANDBOX -eq 0 ] && ! unshare -Ur true 2>/dev/null ; then
  NO_SANDBOX=(--no-sandbox)
fi
atexit()
{
  if [ $NUMBER_OF_ARGS -eq 0 ] ; then
    exec "$BIN" "\${NO_SANDBOX[@]}"
  else
    exec "$BIN" "\${NO_SANDBOX[@]}" "\${args[@]}"
  fi
}
`;
const LINK = '[Desktop Entry]\nName=AnchorVaultCoin-UTXO\nExec=AppRun --no-sandbox %U\nTerminal=false\n';

try {
  console.log('══ 1. чистый клон ══\n');
  {
    // Копий из src/ (desktop/lib/vendor) в клоне нет — так работает сервер сборки.
    for (const d of ['desktop', 'src', 'docs']) fs.cpSync(path.join(ROOT, d), path.join(T, 'clone', d), { recursive: true, filter: (s) => !/\/(node_modules|dist|vendor|www|build)$|\.(pdf|md)$/.test(s) });
    for (const d of ['', 'desktop']) { const m = path.join(ROOT, d, 'node_modules'); if (fs.existsSync(m)) fs.symlinkSync(fs.realpathSync(m), path.join(T, 'clone', d, 'node_modules')); }
    const r = spawnSync(process.execPath, [path.join(T, 'clone', 'desktop', 'prepare.js')], { encoding: 'utf8' });
    say(r.status === 0 && ['lib/vendor/networks.js', 'lib/vendor/entropy.js', 'lib/vendor/vault_engine.js', 'www/pulse_test_utxo.html'].every(f => fs.existsSync(path.join(T, 'clone', 'desktop', f))),
      'подготовка сборки проходит в чистом клоне', (r.stderr || r.stdout).slice(0, 400));
  }

  console.log('\n══ 2. сборка чинит AppImage и проверяет его перед подписью ══\n');
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(DESK, 'package.json'), 'utf8')), sums = fs.readFileSync(path.join(DESK, 'checksums.js'), 'utf8');
    const step = require('../../desktop/appimage_fix.js');
    say(pkg.build.afterAllArtifactBuild === 'appimage_fix.js' && typeof step === 'function', 'починка включена в сборку');
    say(/endsWith\('\.AppImage'\)\) require\('\.\/appimage_fix\.js'\)\.check\(/.test(sums) && sums.indexOf('.check(') < sums.indexOf('writeFileSync'), 'список сумм без проверки AppImage не пишется');
  }

  if (process.platform === 'linux') {
    const A = require('../../desktop/appimage_fix.js');
    console.log('\n══ 3. пусковой скрипт ══\n');
    say(A.flaws(STOCK).some(x => x.startsWith('LD_LIBRARY_PATH')) && A.flaws(STOCK).some(x => /\.\/share/.test(x)), 'скрипт сборщика: в путях есть текущая папка — проверка её видит', A.flaws(STOCK).join('; '));
    const good = A.safeAppRun(STOCK);
    say(A.flaws(good).length === 0 && A.safeAppRun(good) === good, 'после починки путей к текущей папке нет; исправный скрипт не трогается', A.flaws(good).join('; '));
    say(throws(() => A.safeAppRun(STOCK.replace(/^export GSETTINGS.*\n/m, '')), /не исправлен/) && A.flaws('#!/bin/bash\nexec x\n').length === 1, 'незнакомый скрипт — ошибка сборки, а не молчаливый пропуск');

    // Запуск по-настоящему: вместо программы — сценарий, который печатает, что ей досталось.
    const app = path.join(T, 'app'); fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, 'AppRun'), good, { mode: 0o755 });
    fs.writeFileSync(path.join(app, 'anchorvaultcoin-utxo'), '#!/bin/bash\nprintf "%s\\n" "$LD_LIBRARY_PATH" "$XDG_DATA_DIRS" "$GSETTINGS_SCHEMA_DIR" "$#" "$2"\nexit 7\n', { mode: 0o755 });
    const run = (env) => { const r = spawnSync(path.join(app, 'AppRun'), ['--a', 'с пробелом'], { env: { PATH: '/usr/bin:/bin', APPDIR: app, ...env }, encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim().split('\n') }; };
    const bare = run({}), own = run({ LD_LIBRARY_PATH: '/opt/x', XDG_DATA_DIRS: '/opt/y', GSETTINGS_SCHEMA_DIR: '/opt/z' });
    say(bare.out[0] === `${app}/usr/lib` && bare.out.slice(0, 3).join(':').split(':').every(x => x.startsWith('/')), 'переменные не заданы — все пути полные', bare.out.join(' | '));
    say(own.out[0] === `${app}/usr/lib:/opt/x` && own.out[1].includes(':/opt/y:') && own.out[2].endsWith(':/opt/z'), 'заданные человеком пути сохранены', own.out.join(' | '));
    const old = run({ LD_LIBRARY_PATH: '/tmp/.mount_old/usr/lib:', XDG_DATA_DIRS: './share/::/opt/y', GSETTINGS_SCHEMA_DIR: ':' });
    say(old.out[0] === `${app}/usr/lib:/tmp/.mount_old/usr/lib` && old.out[1].split(':').every(x => x.startsWith('/')) && old.out[1].includes(':/opt/y:') && old.out[2] === `${app}/usr/share/glib-2.0/schemas`, 'пустые и относительные пути, доставшиеся от прежней версии или из настроек, убраны', old.out.join(' | '));
    say(bare.code === 7 && bare.out[3] === '2' && bare.out[4] === 'с пробелом', 'параметры и код выхода доходят как раньше');
    say(A.safeDesktop(LINK).includes('Exec=AppRun %U') && !A.safeDesktop(LINK).includes('no-sandbox'), 'ярлык запускает программу с песочницей');

    // Сборщик 26: система не даёт песочницу → приложение не запускается вовсе и говорит, что поставить.
    const good26 = A.safeAppRun(STOCK26), at26 = (name, text, unshare) => {
      const d = path.join(T, name); fs.mkdirSync(d);
      for (const [f, s] of Object.entries({ AppRun: text, 'anchorvaultcoin-utxo': '#!/bin/bash\nprintf "%s\\n" started "$@"\nexit 7\n', unshare: `#!/bin/bash\nexit ${unshare}\n` })) fs.writeFileSync(path.join(d, f), s, { mode: 0o755 });
      return (args = [], env = {}) => { const r = spawnSync(path.join(d, 'AppRun'), args, { env: { PATH: `${d}:/usr/bin:/bin`, APPDIR: d, ...env }, encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr }; };
    };
    say(A.flaws(STOCK26).join().includes('без песочницы') && at26('raw', STOCK26, 1)().out === 'started\n--no-sandbox' && A.flaws(good26).length === 0 && A.safeAppRun(good26) === good26, 'скрипт сборщика 26 сам отключал песочницу — проверка это видит, починка убирает', A.flaws(STOCK26).join('; '));
    const shut = at26('shut', good26, 1), open = at26('open', good26, 0), ru = shut([], { LANG: 'ru_RU.UTF-8' }), en = shut(['x'], { LANG: 'en_US.UTF-8' }), zh = shut([], { LC_ALL: 'zh_CN.UTF-8' });
    say([ru, en, zh].every((x) => x.code === 1 && x.out === '') && /не запущен.*деньгами.*\.deb/.test(ru.err) && /did not start.*money.*\.deb/.test(en.err) && /未启动.*资金.*\.deb/.test(zh.err), 'песочницы нет → приложение не запущено, человек видит причину и что поставить (RU/EN/ZH)', JSON.stringify([ru, en, zh]));
    say(open().out === 'started' && open(['--a', 'с пробелом']).out === 'started\n--a\nс пробелом' && open().code === 7, 'песочница есть → запуск как обычно, ничего не отключено');
    say(A.flaws(STOCK26.replace('BIN="$APPDIR/anchorvaultcoin-utxo"', 'BIN=$(ls)')).join().includes('--no-sandbox'), 'незнакомый скрипт с --no-sandbox проверку не проходит');

    // Где лежит инструмент сборки: сборщик 24, сборщик 26, прямо названная папка.
    const homes = { b24: ['cache24', 'appimage', 'appimage-12.0.1'], b26: ['cache26', 'appimage-12.0.1', 'appimage-12.0.1-qkv17'], own: ['named'] }, saved = { ...process.env }, seen = {};
    for (const [k, p] of Object.entries(homes)) { const d = path.join(T, ...p, `linux-${process.arch}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'mksquashfs'), k); }
    fs.mkdirSync(path.join(T, 'cache-none'));
    for (const [k, cache, own] of [['b24', 'cache24'], ['b26', 'cache26'], ['own', 'cache-none', 'named']]) {
      delete process.env.APPIMAGE_TOOLS_PATH; process.env.ELECTRON_BUILDER_CACHE = path.join(T, cache); if (own) process.env.APPIMAGE_TOOLS_PATH = path.join(T, own);
      try { seen[k] = fs.readFileSync(A.mksquashfs(), 'utf8'); } catch (e) { seen[k] = e.message; }
    }
    delete process.env.APPIMAGE_TOOLS_PATH; process.env.ELECTRON_BUILDER_CACHE = path.join(T, 'cache-none');
    const lost = throws(() => A.mksquashfs(), /не найден/);
    for (const k of ['APPIMAGE_TOOLS_PATH', 'ELECTRON_BUILDER_CACHE']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    say(Object.keys(homes).every((k) => seen[k] === k) && lost, 'инструмент сборки находится у сборщика 24, у сборщика 26 и в названной папке; нет его — ошибка', JSON.stringify(seen));

    // Целый файл — инструментами сборщика, если он их уже скачал (на сервере тестов их нет, там это делает сама сборка).
    let tool = null; try { tool = A.mksquashfs(); } catch (_) { /* нет */ }
    const runtime = tool && path.join(path.dirname(path.dirname(tool)), 'runtime-x64');
    if (tool && fs.existsSync(runtime)) {
      const src = path.join(T, 'src'), file = path.join(T, 'x-1.0.0.AppImage'), size = fs.statSync(runtime).size;
      fs.mkdirSync(path.join(src, 'usr'), { recursive: true });
      fs.writeFileSync(path.join(src, 'AppRun'), STOCK, { mode: 0o755 }); fs.writeFileSync(path.join(src, 'a.desktop'), LINK);
      fs.writeFileSync(path.join(src, 'usr', 'data'), 'данные', { mode: 0o640 }); fs.symlinkSync('usr/data', path.join(src, '.DirIcon'));
      execFileSync(tool, [src, file, '-offset', String(size), '-all-root', '-noappend', '-no-progress', '-quiet', '-no-xattrs', '-no-fragments'], { stdio: 'ignore' });
      const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, fs.readFileSync(runtime), 0, size, 0); fs.closeSync(fd); fs.chmodSync(file, 0o755);
      say(throws(() => A.check(file), /LD_LIBRARY_PATH.*no-sandbox/), 'файл сборщика проверку перед подписью не проходит');
      A.fix(file);
      const out = path.join(T, 'out'); fs.mkdirSync(out); execFileSync(file, ['--appimage-extract'], { cwd: out, stdio: 'ignore' });
      const at = (f) => path.join(out, 'squashfs-root', f);
      say(!throws(() => A.check(file), /./) && fs.readFileSync(at('usr/data'), 'utf8') === 'данные' && (fs.statSync(at('usr/data')).mode & 0o777) === 0o640
        && fs.readlinkSync(at('.DirIcon')) === 'usr/data' && (fs.statSync(at('AppRun')).mode & 0o111) !== 0, 'починенный — проходит; остальное содержимое, права и ссылки те же');
      fs.writeFileSync(path.join(T, 'bad.AppImage'), 'не программа');
      say(throws(() => A.fix(path.join(T, 'bad.AppImage')), /не 64-разрядный/), 'не AppImage — понятная ошибка');
    } else console.log('инструментов сборщика на этой машине нет: целый файл проверяет сама сборка (checksums.js)');
  }
  // Кнопка «Обновить» в 1.5.0 знает одно место, и файл больше 100 МиБ туда не положить (так 1.6.0 дала людям HTTP 404).
  const S = require(path.join(DESK, 'checksums.js')), F = require(path.join(DESK, 'appimage_fix.js')), pkg = require(path.join(DESK, 'package.json')).build, at = (name, size) => S.tooBig([{ name, size }]).length;
  const byButton = ['anchorvaultcoin-utxo_9.0.0_amd64.deb', 'AnchorVaultCoin-UTXO-9.0.0.AppImage', 'AnchorVaultCoin-UTXO-9.0.0-win-x64.exe', 'AnchorVaultCoin-UTXO-9.0.0-mac-arm64.dmg'];
  say(S.LIMIT === 104857600 && byButton.every((n) => at(n, S.LIMIT) === 0 && at(n, S.LIMIT + 1) === 1), 'установщик, который не достанется кнопке, сборку останавливает');
  say(['AnchorVaultCoin-UTXO-9.0.0-win-x64.zip', 'AnchorVaultCoin-UTXO-9.0.0-mac-x64.dmg'].every((n) => at(n, S.LIMIT * 2) === 0), 'переносной архив и образ для Intel могут быть больше');
  say(pkg.nsis.differentialPackage === false && pkg.deb.fpm.includes('--deb-compression-level=9'), 'установщики Windows и Linux сжимаются плотно, а не кусками по 1 МиБ');
  const pack = (os) => { const d = fs.mkdtempSync(path.join(T, 'pack-')); for (const f of ['dxcompiler.dll', 'd3dcompiler_47.dll', 'a.exe']) fs.writeFileSync(path.join(d, f), 'x'); require(path.join(DESK, 'adhoc_sign.js'))({ electronPlatformName: os, appOutDir: d }); return fs.readdirSync(d).sort().join(); };
  say(pack('win32') === 'a.exe,d3dcompiler_47.dll' && pack('linux') === 'a.exe,d3dcompiler_47.dll,dxcompiler.dll', 'из поставки Windows убран только dxcompiler.dll, из других ничего');
  const gpu = [path.join(ROOT, 'docs', 'pulse_test_utxo.html'), ...fs.readdirSync(DESK).filter((f) => f.endsWith('.js') && f !== 'adhoc_sign.js').map((f) => path.join(DESK, f))].filter((f) => /navigator\.gpu|webgpu/i.test(fs.readFileSync(f, 'utf8')));
  say(gpu.length === 0, 'ни страница, ни программа WebGPU не просят', gpu.join());
  const dmg = path.join(T, 'a.dmg'), squeeze = (to) => { const seen = []; fs.writeFileSync(dmg, 'x'.repeat(100)); F.squeezeDmg(dmg, (a) => { seen.push(a[0]); if (a[0] === 'convert') fs.writeFileSync(a[a.length - 1], 'y'.repeat(to)); }); return `${seen} ${fs.statSync(dmg).size} ${fs.existsSync(`${dmg}.ulmo.dmg`)}`; };
  say(squeeze(60) === 'convert,verify 60 false' && squeeze(140) === 'convert,verify 100 false', 'образ macOS заменяется, только если стал меньше и проверен');
  say(throws(() => F.squeezeDmg(dmg, (a) => { if (a[0] === 'verify') throw new Error('битый'); fs.writeFileSync(a[a.length - 1], 'z'); }), /битый/) && fs.statSync(dmg).size === 100, 'битый образ на место хорошего не встаёт');

  // Помощники сборки на GitHub — точный код, а не метка: метку можно переставить на чужой код, и он собрал бы программу.
  const wf = path.join(ROOT, '.github', 'workflows'), used = fs.readdirSync(wf).flatMap((f) => fs.readFileSync(path.join(wf, f), 'utf8').match(/uses:\s*\S+/g) || []);
  say(used.length >= 4 && used.every((u) => /^uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u)), 'сборка на GitHub берёт помощников по точному коду, а не по метке', used.join(' '));
} finally { fs.rmSync(T, { recursive: true, force: true }); }
console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
