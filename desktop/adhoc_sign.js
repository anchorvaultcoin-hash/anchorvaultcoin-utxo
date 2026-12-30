// Подпись «для себя» (ad-hoc) сборки под macOS.
//
// У проекта нет платного сертификата Apple, и electron-builder в таком случае
// оставляет приложение вовсе без подписи. На Mac с процессором Apple (arm64)
// неподписанная программа не запускается совсем («повреждена»). Подпись ad-hoc
// бесплатна, не требует учётной записи и делает программу запускаемой; при
// первом запуске macOS всё равно спросит разрешение (см. README).
//
// На Windows убирает из поставки dxcompiler.dll: это сборщик шейдеров для WebGPU, страница пульта его не
// использует, а весит он столько, что установщик не влезал в 100 МиБ и кнопка «Обновить» его не получала
// (см. checksums.js). Что программа без него открывается, проверяет harness/update_real.js на самой Windows.
//
// Зовётся electron-builder после упаковки (afterPack). На Linux ничего не делает.

'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    const dxc = path.join(context.appOutDir, 'dxcompiler.dll');
    if (fs.existsSync(dxc)) { fs.rmSync(dxc); console.log('  • из поставки убран dxcompiler.dll (WebGPU не используется)'); }
    return;
  }
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Расширенные атрибуты файлов («карантин», сведения Finder) codesign не
  // принимает: «resource fork, Finder information, or similar detritus».
  execFileSync('xattr', ['-cr', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--verbose=2', app], { stdio: 'inherit' });
  console.log(`  • подпись ad-hoc поставлена: ${app}`);
};
