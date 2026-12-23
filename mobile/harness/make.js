// node mobile/harness/make.js [--test] → mobile/harness/www (страница приложения + заглушки плагинов)
'use strict';
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const H = path.join(__dirname, 'www'), ROOT = path.join(__dirname, '..', '..');
fs.mkdirSync(H, { recursive: true });
execFileSync(process.execPath, [path.join(ROOT, 'mobile', 'make_page.js'), H, ...process.argv.slice(2)], { stdio: 'inherit' });
let s = fs.readFileSync(path.join(H, 'pulse.html'), 'utf8');
s = s.replace('<script src="capacitor.js"></script>', '<script src="mock_capacitor.js"></script>');
if (process.env.STAND_REGTEST) s = s.replace("connect-src 'self' https: wss:", "connect-src 'self' https: wss: http://localhost:18700 http://localhost:18701");
if (process.env.STAND_REGTEST) s = s.replace('<script src="vault_mobile.js"></script>', '<script src="vault_mobile.js"></script>\n<script src="regtest_patch.js"></script>');
// Файловый просмотр в стенде не открывает HTML больше 512 КБ: встроенные скрипты — в файлы.
let n = 0;
s = s.replace(/<script>([\s\S]*?)<\/script>/g, (_, code) => { const f = `inline_${n++}.js`; fs.writeFileSync(path.join(H, f), code); return `<script src="${f}"></script>`; });
fs.writeFileSync(path.join(H, 'pulse.html'), s);
fs.copyFileSync(path.join(__dirname, 'mock_capacitor.js'), path.join(H, 'mock_capacitor.js'));
fs.copyFileSync(path.join(__dirname, 'regtest_patch.js'), path.join(H, 'regtest_patch.js'));
for (const f of ['ethers.min.js', 'ethers.umd.min.js']) if (fs.existsSync(path.join(ROOT, 'docs', f))) fs.copyFileSync(path.join(ROOT, 'docs', f), path.join(H, f));
for (const f of fs.readdirSync(path.join(ROOT, 'docs'))) if (/\.(png|svg|ico|webp|jpg)$/.test(f)) fs.copyFileSync(path.join(ROOT, 'docs', f), path.join(H, f));
console.log('стенд:', H);
