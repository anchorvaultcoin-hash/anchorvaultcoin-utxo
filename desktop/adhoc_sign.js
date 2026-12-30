// Подпись «для себя» (ad-hoc) сборки под macOS.
//
// У проекта нет платного сертификата Apple, и electron-builder в таком случае
// оставляет приложение вовсе без подписи. На Mac с процессором Apple (arm64)
// неподписанная программа не запускается совсем («повреждена»). Подпись ad-hoc
// бесплатна, не требует учётной записи и делает программу запускаемой; при
// первом запуске macOS всё равно спросит разрешение (см. README).
//
// Зовётся electron-builder после упаковки (afterPack). На Linux и Windows
// ничего не делает.

'use strict';
const path = require('path');
const { execFileSync } = require('child_process');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Расширенные атрибуты файлов («карантин», сведения Finder) codesign не
  // принимает: «resource fork, Finder information, or similar detritus».
  execFileSync('xattr', ['-cr', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--verbose=2', app], { stdio: 'inherit' });
  console.log(`  • подпись ad-hoc поставлена: ${app}`);
};
