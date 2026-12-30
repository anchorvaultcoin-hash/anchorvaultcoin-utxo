// node mobile/harness/make.js [--test] [--cycle] → mobile/harness/www (страница приложения + заглушки плагинов)
'use strict';
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const H = path.join(__dirname, 'www'), ROOT = path.join(__dirname, '..', '..');
fs.mkdirSync(H, { recursive: true });
execFileSync(process.execPath, [path.join(ROOT, 'mobile', 'make_page.js'), H, ...process.argv.slice(2)], { stdio: 'inherit' });
let s = fs.readFileSync(path.join(H, 'pulse.html'), 'utf8');
s = s.replace('<script src="capacitor.js"></script>', '<script src="mock_capacitor.js"></script>');
if (process.env.STAND_REGTEST) s = s.replace("connect-src 'self' ", "connect-src 'self' http://localhost:18700 http://localhost:18701 ");
if (process.env.STAND_REGTEST) s = s.replace('<script src="vault_mobile.js"></script>', '<script src="vault_mobile.js"></script>\n<script src="regtest_patch.js"></script>');
// Файловый просмотр в стенде не открывает HTML больше 512 КБ: встроенные скрипты — в файлы.
let n = 0;
s = s.replace(/<script>([\s\S]*?)<\/script>/g, (_, code) => { const f = `inline_${n++}.js`; fs.writeFileSync(path.join(H, f), code); return `<script src="${f}"></script>`; });
fs.writeFileSync(path.join(H, 'pulse.html'), s);
fs.copyFileSync(path.join(__dirname, 'mock_capacitor.js'), path.join(H, 'mock_capacitor.js'));
fs.copyFileSync(path.join(__dirname, 'regtest_patch.js'), path.join(H, 'regtest_patch.js'));
for (const f of ['ethers.min.js', 'ethers.umd.min.js']) if (fs.existsSync(path.join(ROOT, 'docs', f))) fs.copyFileSync(path.join(ROOT, 'docs', f), path.join(H, f));
for (const f of fs.readdirSync(path.join(ROOT, 'docs'))) if (/\.(png|svg|ico|webp|jpg)$/.test(f)) fs.copyFileSync(path.join(ROOT, 'docs', f), path.join(H, f));
// --cycle: страницы cycle_test.html и cycle_main.html — программа сама проходит весь путь сейфа (phone_cycle.js).
if (process.argv.includes('--cycle')) for (const [name, args] of [['cycle_test', ['--test']], ['cycle_main', []]]) {
  const T = path.join(H, name); fs.mkdirSync(T, { recursive: true });
  execFileSync(process.execPath, [path.join(ROOT, 'mobile', 'make_page.js'), T, ...args], { stdio: 'pipe' });
  const p = fs.readFileSync(path.join(T, 'pulse.html'), 'utf8'), marks = ['<script src="capacitor.js"></script>', '<script src="vault_mobile.js"></script>'];
  for (const m of marks) if (p.split(m).length !== 2) throw new Error('нет места: ' + m);
  fs.writeFileSync(path.join(H, name + '.html'), p.replace(marks[0], '<script src="mock_capacitor.js"></script>').replace(marks[1], marks[1] + '\n<script src="fake_net.js"></script>\n' + (args.length ? '<script src="pc_side.js"></script>\n' : '') + '<script src="phone_cycle.js"></script>'));
  fs.rmSync(T, { recursive: true, force: true });
  if (args.length) execFileSync(process.execPath, [path.join(__dirname, 'pc_side.js'), path.join(H, 'pc_side.js')], { stdio: 'inherit' });   // «компьютер» — для ?phase=4
  for (const f of ['fake_net.js', 'phone_cycle.js']) fs.copyFileSync(path.join(__dirname, f), path.join(H, f));
}
console.log('стенд:', H);
