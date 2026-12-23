// Подготовка сборки настольного пульта.
//
// Источник правды остаётся в docs/ и src/: страница пульта и генератор
// случайности живут там и проверяются своими тестами. Сюда кладутся только
// копии — иначе настольная версия тихо расходилась бы с браузерной, а
// исправление энтропии в src/ не доходило бы до ключей, созданных здесь.
//
// Что копируется:
//   docs/pulse_test_utxo.html        → desktop/www/  (с одной правкой: тег CSP
//     браузерной версии, где разрешено «https: wss:» целиком, заменён на
//     политику настольной версии из lib/csp.js — для file:// действует только тег)
//   всё, что страница грузит локально тегом <script src> (ethers.min.js)
//                                    → desktop/www/
//   src/vault/keys/entropy.js        → desktop/lib/vendor/entropy.js
//   desktop/icon.png                 → desktop/build/icons/512x512.png
//     (electron-builder 24 по одиночному png пишет значок в hicolor/0x0, где
//      его не находит ни одна тема, — проверено dpkg-deb -c; каталог с
//      размером в имени файла кладёт его в hicolor/512x512)
//
// Запуск: node desktop/prepare.js (из любого каталога).

'use strict';
const fs = require('fs');
const path = require('path');
const { applyCspMeta } = require('./lib/csp.js');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const WWW = path.join(__dirname, 'www');
const VENDOR = path.join(__dirname, 'lib', 'vendor');
const PAGE = 'pulse_test_utxo.html';

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  console.log(`  ${path.relative(ROOT, from)} → ${path.relative(ROOT, to)}`);
}

// Локальные скрипты страницы. Внешние (http/https) здесь не копируются и
// не допускаются: CSP настольной версии их всё равно не пустит, а страница
// без них сломается молча — лучше узнать при сборке.
function localScripts(html) {
  const out = [];
  const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const src = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//'))
      throw new Error(`страница грузит внешний скрипт ${src} — в настольной версии его не будет`);
    // Только файлы рядом со страницей: путь с «..» вывел бы копию за пределы www/
    if (src.includes('..') || path.isAbsolute(src))
      throw new Error(`недопустимый путь скрипта: ${src}`);
    out.push(src.split(/[?#]/)[0]);
  }
  return [...new Set(out)];
}

// Движок сейфа (src/vault) — одним CommonJS-файлом для Node 18 внутри Electron 28,
// и отдельно — процесс-подписант (его запускает setup_signer.js через fork).
// Источник — те же файлы src/vault, что у команд и тестов: правка там доходит сюда
// при следующей сборке.
function bundleEngine() {
  const esbuild = require('esbuild');
  // nodePaths: на сервере сборки зависимости стоят только в desktop/node_modules
  // (корневой npm ci там не выполняется) — сборщик ищет библиотеки движка и там.
  // Версии те же, что в корневом package.json (их сверяет тест).
  const common = { bundle: true, platform: 'node', target: 'node18', format: 'cjs', logLevel: 'error',
                   legalComments: 'none', absWorkingDir: ROOT, nodePaths: [path.join(__dirname, 'node_modules')] };
  esbuild.buildSync({ ...common, entryPoints: [path.join(__dirname, 'engine_entry.js')], outfile: path.join(VENDOR, 'vault_engine.js') });
  esbuild.buildSync({ ...common, entryPoints: [path.join(ROOT, 'src', 'vault', 'signer', 'setup_signer_child.js')],
                      outfile: path.join(VENDOR, 'setup_signer_child.js') });
  console.log('  src/vault → desktop/lib/vendor/vault_engine.js, setup_signer_child.js (esbuild)');
}

function main() {
  console.log('── подготовка desktop/ ──');
  const pageSrc = path.join(DOCS, PAGE);
  const html = fs.readFileSync(pageSrc, 'utf8');

  // www/ собирается заново: файл, удалённый из docs/, не должен пережить
  // в сборке как устаревшая копия.
  fs.rmSync(WWW, { recursive: true, force: true });
  fs.mkdirSync(WWW, { recursive: true });
  fs.writeFileSync(path.join(WWW, PAGE), applyCspMeta(html));
  console.log(`  ${path.relative(ROOT, pageSrc)} → ${path.relative(ROOT, path.join(WWW, PAGE))} (CSP настольной версии)`);
  for (const s of localScripts(html)) {
    const from = path.join(DOCS, s);
    if (!fs.existsSync(from)) throw new Error(`страница ссылается на ${s}, но в docs/ его нет`);
    copy(from, path.join(WWW, s));
  }
  // WalletConnect («Кошелёк телефона») — страница подгружает его по нажатию, тегом <script src> не ссылается.
  copy(path.join(DOCS, 'walletconnect-provider.min.js'), path.join(WWW, 'walletconnect-provider.min.js'));

  copy(path.join(ROOT, 'src', 'vault', 'keys', 'entropy.js'), path.join(VENDOR, 'entropy.js'));
  // Карточки сетей и запрет боевых сетей — ОДИН файл на весь проект: кошелёк
  // BTC/LTC приложения берёт параметры адресов и MAINNET_RELEASE отсюда же.
  copy(path.join(ROOT, 'src', 'vault', 'network_rules', 'networks.js'), path.join(VENDOR, 'networks.js'));
  bundleEngine();
  // Открытый ключ выпуска — для проверки обновлений (lib/updater.js). Нет его в
  // docs/ — нет и в сборке: старая копия не должна пережить смену ключа.
  const PUB = path.join(VENDOR, 'release_pubkey.txt');
  if (fs.existsSync(path.join(DOCS, 'RELEASE_PUBKEY.txt'))) copy(path.join(DOCS, 'RELEASE_PUBKEY.txt'), PUB);
  else { fs.rmSync(PUB, { force: true }); console.log('  docs/RELEASE_PUBKEY.txt нет — обновления по кнопке в этой сборке выключены'); }
  copy(path.join(__dirname, 'icon.png'), path.join(__dirname, 'build', 'icons', '512x512.png'));
  console.log('готово');
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('ОШИБКА подготовки: ' + e.message); process.exit(1); }
}

module.exports = { main, localScripts };
