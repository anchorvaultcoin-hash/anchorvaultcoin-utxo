'use strict';
// Только для проверок на Node 18 из Electron (scripts/electron_unit.js).
//
// Библиотеки подписи — ES-модули, а Node 18 через require их не загружает; в самой
// программе эту работу делает сборщик (desktop/prepare.js). Здесь тот же сборщик
// переводит каждый такой файл в CommonJS на лету. Логика библиотек не меняется.
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const UID = process.getuid ? process.getuid() : 0, DIR = path.join(os.tmpdir(), `av-esm-cache-${UID}`);
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
// Временная папка — общая для всех пользователей машины, а код отсюда исполняется: созданную чужими руками не берём.
{ const st = fs.lstatSync(DIR); if (!st.isDirectory() || (process.getuid && (st.uid !== UID || st.mode & 0o022))) throw new Error(`${DIR}: чужая папка — уберите её`); }

const plain = Module._extensions['.js'], kinds = new Map();
const isEsm = (file) => {
  for (let d = path.dirname(file); ;) {
    if (kinds.has(d)) return kinds.get(d);
    const p = path.join(d, 'package.json');
    if (fs.existsSync(p)) { const v = JSON.parse(fs.readFileSync(p, 'utf8')).type === 'module'; kinds.set(d, v); return v; }
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
};

// Поблажка — только тестам. Коду самой программы (desktop/) require() ES-модуля
// запрещён и здесь: в программе он уронил бы запуск, и тест обязан это показать.
const APP = path.join(ROOT, 'desktop') + path.sep, LIBS = `${path.sep}node_modules${path.sep}`;
const asked = Module.prototype.require;
Module.prototype.require = function (id) {
  if (this.filename && this.filename.startsWith(APP) && !this.filename.includes(LIBS)) {
    let to = null;
    try { to = Module._resolveFilename(id, this); } catch { /* пусть ответит сам require */ }
    if (to && path.isAbsolute(to) && to.includes(LIBS) && isEsm(to))
      throw Object.assign(new Error(`require() ES-модуля ${id} из ${path.relative(ROOT, this.filename)}: в программе (Node 18) это не работает`), { code: 'ERR_REQUIRE_ESM' });
  }
  return asked.call(this, id);
};

let esbuild = null;
Module._extensions['.js'] = function (m, file) {
  if (!file.includes(LIBS) || !isEsm(file)) return plain(m, file);
  const src = fs.readFileSync(file, 'utf8');
  const kept = path.join(DIR, crypto.createHash('sha256').update(`${file}\0${src}`).digest('hex').slice(0, 32) + '.js');
  if (!fs.existsSync(kept)) {
    esbuild = esbuild || require(path.join(ROOT, 'desktop', 'node_modules', 'esbuild'));
    const { code } = esbuild.transformSync(src, { format: 'cjs', target: 'node18', loader: 'js' });
    const tmp = `${kept}.${process.pid}`;
    fs.writeFileSync(tmp, code);
    fs.renameSync(tmp, kept);
  }
  m._compile(fs.readFileSync(kept, 'utf8'), file);
  // Сборщик отдаёт имена через геттеры, и старый V8 на них спотыкается: фраза → сид шла
  // 0,5 с вместо 20 мс. Модуль уже выполнен — раздаём готовые значения.
  const got = m.exports;
  if (got && got.__esModule) {
    const flat = Object.defineProperty({}, '__esModule', { value: true });
    for (const k of Object.keys(got)) flat[k] = got[k];
    m.exports = flat;
  }
};
