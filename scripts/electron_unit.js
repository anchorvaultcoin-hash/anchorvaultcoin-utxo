'use strict';
// Юнит-тесты на том движке, на котором работает настольная программа: Node 18 и
// BoringSSL внутри Electron. Обычный Node 22 прощает то, чего в программе нет:
// так незамеченным оставалось отсутствие глобального crypto — перевод с bc1p… в
// окне программы падал, а все тесты были зелёными.
//
//   node scripts/electron_unit.js [имена тестов…]
//
// AV_ELECTRON — путь к программе Electron, если она стоит не в desktop/node_modules;
// AV_JOBS — сколько тестов сразу (по умолчанию 2).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist');
const EXE = process.env.AV_ELECTRON
  || ['electron', 'electron.exe', 'Electron.app/Contents/MacOS/Electron'].map(f => path.join(DIST, f)).find(f => fs.existsSync(f));
if (!EXE) { console.error('Electron не найден: npm ci в desktop/ или AV_ELECTRON=/путь'); process.exit(2); }

const all = fs.readdirSync(path.join(ROOT, 'test', 'unit')).filter(f => f.endsWith('.test.js')).map(f => f.slice(0, -8)).sort();
// Этих проверок движок программы не касается: они про страницу для браузера (docs/), в программу она не
// входит, а сотни фраз через переводчик модулей (esm_hook.js) считались бы здесь минутами.
const WEB = ['offline_wallet'];
const names = process.argv.slice(2).length ? process.argv.slice(2) : all.filter(n => !WEB.includes(n));
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'esm_hook.js'))}` };

const run = (name) => new Promise((resolve) => {
  const p = spawn(EXE, [path.join('test', 'unit', `${name}.test.js`)], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  const end = setTimeout(() => { out += '\nне закончился за 5 минут'; p.kill('SIGKILL'); }, 300_000);
  p.on('error', e => { out += e.message; });
  p.on('close', (code) => { clearTimeout(end); resolve({ name, code, out }); });
});

(async () => {
  const queue = names.slice(), bad = [];
  const worker = async () => {
    for (let n = queue.shift(); n; n = queue.shift()) {
      const r = await run(n);
      const last = r.out.trim().split('\n').pop().trim().slice(0, 160);
      if (r.code === 0) console.log(`OK   ${n}: ${last}`);
      else { bad.push(n); console.log(`FAIL ${n} (код ${r.code})\n${r.out.split('\n').filter(l => l.trim() && !/^OK /.test(l)).slice(-40).map(l => l.slice(0, 300)).join('\n')}`); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(process.env.AV_JOBS) || 2) }, worker));
  console.log(`\nИТОГ на движке Electron: ${names.length - bad.length} из ${names.length}${bad.length ? `; не прошли: ${bad.join(', ')}` : ''}.`);
  process.exit(bad.length ? 1 : 0);
})();
