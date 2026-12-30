// ПУСКОВОЙ СКРИПТ AppImage: чужая библиотека из текущей папки.
//
// Сборщик (electron-builder 24) кладёт в AppImage скрипт AppRun со строкой
//   export LD_LIBRARY_PATH="${APPDIR}/usr/lib:${LD_LIBRARY_PATH}"
// Переменная почти всегда пуста, путь кончается двоеточием, а пустой элемент пути — это ТЕКУЩАЯ ПАПКА. Запустил
// человек программу из «Загрузок», где уже лежит подброшенный файл libXdamage.so.1, — и чужой код работает внутри
// кошелька, рядом с фразами. Проверено опытом на выпущенной 1.5.0. Там же «./share/» — папка данных рядом с местом
// запуска: из неё берутся программы для открытия ссылок. Установщик .deb этим не страдает.
//
// Ещё сборщик пишет в ярлык AppImage ключ --no-sandbox: запущенная из меню программа работала бы без песочницы.
// Сборщик 26 делает это и в самом скрипте: если система не даёт приложению пространств имён (так настроены Ubuntu 24 и
// новее), он молча добавляет --no-sandbox. Пульт держит ключи, и без песочницы ему работать нельзя: вместо запуска
// человек видит, что поставить (.deb на таких системах песочницу получает).
//
// Здесь исправляется сам результат, какой бы сборщик его ни сделал: готовый AppImage распаковывается, скрипт и ярлык
// правятся, файл собирается обратно тем же инструментом. Не вышло — сборка падает.
// checksums.js проверяет итоговый файл ещё раз: дырявый AppImage в список на подпись не попадёт.
//
// РАЗМЕР. Кнопка «Обновить» в 1.5.0 берёт установщик только из ветки desktop-downloads, а GitHub не принимает туда файл
// больше 100 МиБ (с 1.6.0 так и вышло: «HTTP 404»). Поэтому образ сжимается xz, а не gzip, и образ macOS — LZMA.
// Содержимое программы от этого не меняется; размер проверяет checksums.js.
//
// Зовётся electron-builder в самом конце (afterAllArtifactBuild). На Windows ничего не делает.

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const VARS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'];
const EXPORT_RE = new RegExp(`^export (${VARS.join('|')})=.*$`, 'gm');
// Из унаследованных путей остаются только полные: пустой элемент оставляют и обычная строка «…:$LD_LIBRARY_PATH» в
// настройках человека, и прежняя версия программы, которая перезапускает новую (от неё же приходит «./share/»).
const CLEAN = 'for av_v in LD_LIBRARY_PATH XDG_DATA_DIRS GSETTINGS_SCHEMA_DIR; do av_p=; IFS=: read -ra av_l <<< "${!av_v}"; for av_e in "${av_l[@]}"; do if [[ "$av_e" == /* ]]; then av_p="$av_p:$av_e"; fi; done; printf -v "$av_v" %s "${av_p#:}"; done';
// Каким окружение бывает до запуска: чистым, с пустыми и с относительными элементами.
const BEFORE = [{}, { LD_LIBRARY_PATH: '/opt/a:', XDG_DATA_DIRS: './share/::/opt/b', GSETTINGS_SCHEMA_DIR: '/opt/c::/opt/d' }, { LD_LIBRARY_PATH: ':lib', XDG_DATA_DIRS: '::', GSETTINGS_SCHEMA_DIR: ':' }];

// Что не так с путями, которые скрипт готовит программе. Проверяется не текст, а результат: строки выполняются, и в
// каждом пути ищутся пустые и относительные элементы. Пустой список — всё в порядке.
function flaws(text) {
  const lines = text.split('\n').filter(l => l === CLEAN || l.match(EXPORT_RE));
  if (!lines.some(l => l.startsWith('export LD_LIBRARY_PATH='))) return ['в скрипте нет строки LD_LIBRARY_PATH — это не тот AppRun'];
  const found = BEFORE.flatMap((env) => execFileSync('/bin/bash', ['-c', `${lines.join('\n')}\nfor v in ${VARS.join(' ')}; do printf '%s=%s\\n' "$v" "\${!v}"; done`],
    { env: { PATH: '/usr/bin:/bin', APPDIR: '/appdir', ...env }, encoding: 'utf8' }).trim().split('\n')).flatMap((l) => {
    const i = l.indexOf('='), bad = l.slice(i + 1).split(':').filter(x => !x.startsWith('/'));
    return bad.length && l.length > i + 1 ? [`${l.slice(0, i)}: «${bad.join('», «') || 'пусто'}»`] : [];
  });
  return [...new Set([...found, ...boxless(text)])];
}

// Система песочницу не даёт (вместо unshare — отказ): скрипт запускается целиком, и смотрим, что досталось программе.
function boxless(text) {
  const bin = (/^BIN="\$APPDIR\/([\w.-]+)"$/m.exec(text) || [])[1];
  if (!bin) return /--no-sandbox/.test(text) ? ['--no-sandbox в незнакомом скрипте'] : [];
  return inTmp((d) => {
    const put = (f, s) => fs.writeFileSync(path.join(d, f), s, { mode: 0o755 });
    put('AppRun', text); put(bin, `#!/bin/bash\nprintf '%s\\n' started "$@" > '${d}/got'\n`); put('unshare', '#!/bin/bash\nexit 1\n');
    spawnSync(path.join(d, 'AppRun'), [], { env: { PATH: `${d}:/usr/bin:/bin`, APPDIR: d }, stdio: 'ignore', timeout: 20000 });
    return fs.existsSync(path.join(d, 'got')) && /--no-sandbox/.test(fs.readFileSync(path.join(d, 'got'), 'utf8')) ? ['запуск без песочницы (--no-sandbox)'] : [];
  });
}

const SAFE = {
  XDG_DATA_DIRS: 'export XDG_DATA_DIRS="${APPDIR}/usr/share/${XDG_DATA_DIRS:+:$XDG_DATA_DIRS}:/usr/share/gnome/:/usr/local/share/:/usr/share/"',
  LD_LIBRARY_PATH: 'export LD_LIBRARY_PATH="${APPDIR}/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
  GSETTINGS_SCHEMA_DIR: 'export GSETTINGS_SCHEMA_DIR="${APPDIR}/usr/share/glib-2.0/schemas${GSETTINGS_SCHEMA_DIR:+:$GSETTINGS_SCHEMA_DIR}"',
};
const NO_BOX = /^[ \t]*NO_SANDBOX=\(--no-sandbox\)[ \t]*$/m;
const REFUSE = `  trap - EXIT
  unset LD_LIBRARY_PATH GSETTINGS_SCHEMA_DIR
  case "\${LC_ALL:-\${LC_MESSAGES:-\$LANG}}" in
    ru*) av_m='AnchorVaultCoin не запущен: эта система не даёт файлу AppImage включить защитную оболочку окна, а без неё приложение с ключами не работает. С вашими деньгами и ключами всё в порядке. Установите вместо него файл .deb с сайта anchorvaultcoin.com';;
    zh*) av_m='AnchorVaultCoin 未启动：此系统不允许 AppImage 启用窗口保护沙盒，没有它应用不会处理密钥。您的资金和密钥没有问题。请改为安装 anchorvaultcoin.com 上的 .deb 文件';;
    *) av_m='AnchorVaultCoin did not start: this system does not let an AppImage turn on the protective sandbox around its window, and the app will not handle keys without it. Your money and keys are fine. Install the .deb file from anchorvaultcoin.com instead';;
  esac
  printf '%s\\n' "\$av_m" >&2
  if command -v zenity >/dev/null; then zenity --error --no-markup --width=420 --text "\$av_m" 2>/dev/null || true
  elif command -v kdialog >/dev/null; then kdialog --error "\$av_m" 2>/dev/null || true
  elif command -v xmessage >/dev/null; then xmessage "\$av_m" 2>/dev/null || true; fi
  exit 1`;
function safeAppRun(text) {
  text = text.replace(NO_BOX, () => REFUSE);
  if (!flaws(text).length) return text;
  const done = new Set();
  const out = text.replace(EXPORT_RE, (line, v) => {
    if (!SAFE[v] || done.has(v)) return SAFE[v] ? '#' : line;
    done.add(v);
    return done.size === 1 ? `${CLEAN}\n${SAFE[v]}` : SAFE[v];
  });
  const left = flaws(out);
  if (left.length || done.size !== 3) throw new Error(`AppRun не исправлен: ${left.join('; ') || 'строк с путями не три'}`);
  return out;
}
const safeDesktop = (text) => text.replace(/^(Exec=.*?) --no-sandbox\b/gm, '$1');

// Длина пусковой части (ELF) — после неё в файле начинается squashfs.
function squashOffset(file) {
  const fd = fs.openSync(file, 'r'), h = Buffer.alloc(64), sig = Buffer.alloc(4);
  try {
    fs.readSync(fd, h, 0, 64, 0);
    if (h.toString('latin1', 0, 4) !== '\x7fELF' || h[4] !== 2 || h[5] !== 1) throw new Error(`${file}: не 64-разрядный AppImage`);
    const off = Number(h.readBigUInt64LE(0x28)) + h.readUInt16LE(0x3a) * h.readUInt16LE(0x3c);
    fs.readSync(fd, sig, 0, 4, off);
    if (sig.toString('latin1') !== 'hsqs') throw new Error(`${file}: после пусковой части нет squashfs`);
    return off;
  } finally { fs.closeSync(fd); }
}
function extract(file, dir, only = []) {
  execFileSync(path.resolve(file), ['--appimage-extract', ...only], { cwd: dir, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  return path.join(dir, 'squashfs-root');
}
const inTmp = (fn) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'av-appimage-')); try { return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };
const desktopFile = (root) => fs.readdirSync(root).filter(f => f.endsWith('.desktop'));

// Готовый файл: бросает, если пусковой скрипт или ярлык небезопасны.
function check(file) {
  inTmp((d) => {
    const root = extract(file, d), bad = flaws(fs.readFileSync(path.join(root, 'AppRun'), 'utf8'));
    for (const f of desktopFile(root)) if (/--no-sandbox/.test(fs.readFileSync(path.join(root, f), 'utf8'))) bad.push(`${f}: --no-sandbox`);
    if (bad.length) throw new Error(`${path.basename(file)}: небезопасный запуск — ${bad.join('; ')} (см. appimage_fix.js)`);
  });
}

// Инструмент сборки squashfs — тот, которым electron-builder только что собрал этот файл.
function mksquashfs() {
  // Сборщик 24 кладёт его в appimage/<версия>/, сборщик 26 — в appimage-<версия>/<имя>/; папку можно и назвать прямо.
  const dir = process.env.ELECTRON_BUILDER_CACHE || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'electron-builder');
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(d, e.name)).sort(); } catch (_) { return []; } };
  const homes = [...ls(dir).filter(d => /^appimage/.test(path.basename(d))).flatMap(ls), process.env.APPIMAGE_TOOLS_PATH || ''];
  const found = homes.filter(Boolean).map(d => path.join(d, `linux-${process.arch}`, 'mksquashfs')).filter(f => fs.existsSync(f));
  if (!found.length) throw new Error(`mksquashfs не найден в ${dir}`);
  return found.pop();
}

const XZ = ['-comp', 'xz', '-b', '1M', '-Xdict-size', '100%', ...(process.arch === 'x64' ? ['-Xbcj', 'x86'] : [])];

// Образ macOS: electron-builder умеет не лучше bzip2, а LZMA (ULMO) понимают все macOS начиная с 10.15.
function squeezeDmg(file, run = (args) => execFileSync('hdiutil', args, { stdio: ['ignore', 'ignore', 'inherit'] })) {
  const out = `${file}.ulmo.dmg`;
  fs.rmSync(out, { force: true });
  run(['convert', file, '-quiet', '-format', 'ULMO', '-o', out]);
  run(['verify', '-quiet', out]);
  if (fs.statSync(out).size < fs.statSync(file).size) fs.renameSync(out, file); else fs.rmSync(out);
}

function fix(file) {
  inTmp((d) => {
    const off = squashOffset(file), root = extract(file, d), run = path.join(root, 'AppRun'), out = path.join(d, 'out.AppImage');
    fs.writeFileSync(run, safeAppRun(fs.readFileSync(run, 'utf8')));   // права файла сохраняются
    for (const f of desktopFile(root)) { const p = path.join(root, f); fs.writeFileSync(p, safeDesktop(fs.readFileSync(p, 'utf8'))); }
    execFileSync(mksquashfs(), [root, out, '-offset', String(off), '-all-root', '-noappend', '-no-progress', '-quiet', '-no-xattrs', '-no-fragments', ...XZ], { stdio: ['ignore', 'ignore', 'inherit'] });
    const src = fs.openSync(file, 'r'), dst = fs.openSync(out, 'r+'), head = Buffer.alloc(off);
    try { fs.readSync(src, head, 0, off, 0); fs.writeSync(dst, head, 0, off, 0); } finally { fs.closeSync(src); fs.closeSync(dst); }
    fs.chmodSync(out, 0o755);
    check(out);
    fs.copyFileSync(out, file); fs.chmodSync(file, 0o755);
  });
}

module.exports = async function afterAllArtifactBuild(result) {
  for (const f of (result && result.artifactPaths) || []) if (f.endsWith('.AppImage')) { fix(f); console.log(`  • пусковой скрипт исправлен: ${path.basename(f)}`); }
  for (const f of (result && result.artifactPaths) || []) if (f.endsWith('.dmg')) { squeezeDmg(f); console.log(`  • образ сжат LZMA: ${path.basename(f)}`); }
  return [];
};
Object.assign(module.exports, { flaws, boxless, safeAppRun, safeDesktop, squashOffset, check, fix, squeezeDmg, mksquashfs });
