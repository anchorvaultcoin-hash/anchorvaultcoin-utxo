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

function main() {
  const files = fs.readdirSync(DIST).filter(f => isCurrent(f, version)).sort();
  if (!files.length) throw new Error(`в dist/ нет установочных файлов версии ${version}`);
  // Последняя проверка перед подписью: AppImage с дырявым пусковым скриптом в список не попадает (appimage_fix.js).
  if (process.platform === 'linux') for (const f of files) if (f.endsWith('.AppImage')) require('./appimage_fix.js').check(path.join(DIST, f));
  const lines = files.map(f => crypto.createHash('sha256').update(fs.readFileSync(path.join(DIST, f))).digest('hex') + '  ' + f);
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), lines.join('\n') + '\n');
  console.log(`версия ${version}\n` + lines.join('\n'));
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('ОШИБКА: ' + e.message); process.exit(1); }
}
module.exports = { isCurrent };
