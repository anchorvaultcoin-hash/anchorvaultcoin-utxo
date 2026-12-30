// Контрольные суммы сборки: dist/SHA256SUMS в формате sha256sum.
//
// В список попадают только установочные файлы ТЕКУЩЕЙ версии (из package.json).
// Старая сборка, оставшаяся в dist/, в список не попадает: иначе свежая подпись
// владельца (scripts/release_sign.js) ручалась бы и за устаревший файл.

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIST = path.join(__dirname, 'dist');
const { version } = require('./package.json');

// Имя файла текущей версии: «…_1.1.0_amd64.deb», «…-1.1.0.AppImage»,
// «…-1.1.0-win-x64.exe», «…-1.1.0-win-x64.zip» (переносная), «…-1.1.0-mac-arm64.dmg».
function isCurrent(name, ver) {
  if (!/\.(deb|AppImage|exe|zip|dmg)$/.test(name)) return false;
  const v = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`[_-]${v}[_.-]`).test(name);
}

// Установщики, которые скачивает кнопка «Обновить». Программа 1.5.0 ищет их только в ветке desktop-downloads, а файл
// больше 100 МиБ GitHub туда не примет — человек увидит «HTTP 404». Не влез — сборка падает здесь, а не у людей.
// Нет в списке: .zip (переносную копию кнопка не ставит) и .dmg для Intel (не влезает; часть таких Mac не обновить до
// macOS 13, которую требует движок, и кнопка заменила бы рабочую программу неработающей).
const LIMIT = 100 * 1024 * 1024;
const BUTTON = /(_amd64\.deb|\.AppImage|-win-x64\.exe|-mac-arm64\.dmg)$/;
const tooBig = (files) => files.filter(({ name, size }) => BUTTON.test(name) && size > LIMIT).map(({ name, size }) => `${name}: ${size} байт, предел ${LIMIT}`);

function main() {
  const files = fs.readdirSync(DIST).filter(f => isCurrent(f, version)).sort();
  if (!files.length) throw new Error(`в dist/ нет установочных файлов версии ${version}`);
  // Последняя проверка перед подписью: AppImage с дырявым пусковым скриптом в список не попадает (appimage_fix.js).
  if (process.platform === 'linux') for (const f of files) if (f.endsWith('.AppImage')) require('./appimage_fix.js').check(path.join(DIST, f));
  const big = tooBig(files.map(f => ({ name: f, size: fs.statSync(path.join(DIST, f)).size })));
  if (big.length) throw new Error(`не влезет в ветку, и кнопка «Обновить» в старых версиях его не получит — ${big.join('; ')}`);
  const lines = files.map(f => crypto.createHash('sha256').update(fs.readFileSync(path.join(DIST, f))).digest('hex') + '  ' + f);
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), lines.join('\n') + '\n');
  console.log(`версия ${version}\n` + lines.join('\n'));
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('ОШИБКА: ' + e.message); process.exit(1); }
}
module.exports = { isCurrent, tooBig, LIMIT };
