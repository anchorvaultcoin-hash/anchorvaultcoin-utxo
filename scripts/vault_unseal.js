#!/usr/bin/env node
// ОТКРЫТЬ ЗАШИФРОВАННЫЕ ФАЙЛЫ СЕЙФА ФРАЗОЙ СЕЙФА.
//
// Настольное приложение хранит паспорт и аварийный вывод под шифром (desktop/lib/vault_files.js).
// Нужно это, если приложение или хранилище ключей системы потеряны, а каталог сейфа уцелел: дальше
// с открытым паспортом работают vault_withdraw.js и watcher.js.
//
// Сейф под паролем открывается так же: фраза с бумаги заменяет пароль, и в новом каталоге лежит полный паспорт.
//
//   node scripts/vault_unseal.js --dir <каталог сейфа> --mnemonic-file owner.txt --out <новый каталог>
//
// Фраза читается из файла: аргументы видны в списке процессов. Исходный каталог не меняется.
'use strict';
const fs = require('fs'), path = require('path');
const VF = require('../desktop/lib/vault_files.js');
const { loadVault, unlockTransitions } = require('../src/vault/covenant/lifecycle.js');
const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
const dir = arg('dir'), phraseFile = arg('mnemonic-file'), out = arg('out');
if (!dir || !phraseFile || !out) { console.error('нужны --dir <каталог сейфа> --mnemonic-file <файл с основной фразой сейфа> --out <новый каталог>'); process.exit(2); }
const abs = path.resolve(dir), id = path.basename(abs), netKey = path.basename(path.dirname(abs));
if (!/^[0-9a-f]{16}$/.test(id)) { console.error('каталог сейфа называется 16 hex-символами и лежит в каталоге своей сети, например btc-mainnet/0123456789abcdef'); process.exit(2); }
if (fs.existsSync(out) && fs.readdirSync(out).length) { console.error(`каталог ${out} не пуст — укажите новый`); process.exit(2); }
const phrase = fs.readFileSync(phraseFile, 'utf8').trim();
const ios = [false, true].map((locked) => VF.ioForKey(VF.keyFor(phrase, netKey, id, locked), netKey, id));
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const put = (name, text) => fs.writeFileSync(path.join(out, name), text, { mode: 0o600 });
let done = 0;
for (const name of ['bundle.json', 'reserve.json', 'READY', 'unvault-notes.json', 'meta.json']) {
  let text = null, why = null;
  for (const from of [path.join(abs, name), path.join(abs, 'copy', name)]) {
    if (!fs.existsSync(from)) continue;
    for (const io of ios) { try { text = io.unwrap(name, fs.readFileSync(from, 'utf8')); break; } catch (e) { why = e.message; } }
    if (text !== null) break;
  }
  if (text === null) { if (why) console.error(`${name}: ${why} (не та фраза или файл испорчен)`); continue; }
  put(name, text); done++;
}
// Закрытая паролем часть: подписи переходов и переводы на аварийный адрес возвращаются на свои места.
async function withLocked() {
  let secret = null;
  for (const from of [path.join(abs, 'locked.json'), path.join(abs, 'copy', 'locked.json')]) {
    if (secret || !fs.existsSync(from)) continue;
    try { secret = JSON.parse(await VF.openBox(fs.readFileSync(from, 'utf8'), { phrase }, netKey, id)); } catch (e) { console.error(`${path.relative(abs, from)}: ${e.message}`); }
  }
  if (!secret) return;
  const read = (name) => JSON.parse(fs.readFileSync(path.join(out, name), 'utf8')), text = (o) => JSON.stringify(o, null, 2) + '\n';
  const bundle = unlockTransitions(read('bundle.json'), secret.t), ready = read('READY'), raws = new Map(secret.r.map((x) => [x.i, x.raw]));
  put('bundle.json', text(bundle)); put('READY', JSON.stringify({ ...ready, checksum: bundle.checksum }));
  if (fs.existsSync(path.join(out, 'reserve.json'))) { const r = read('reserve.json'); put('reserve.json', text({ ...r, levels: r.levels.map((x) => (raws.has(x.i) ? { ...x, raw: raws.get(x.i) } : x)) })); }
}
(async () => {
await withLocked();
try { const v = loadVault(out); console.log(`готово: файлов ${done}, сейф ${v.bundle.vault.address} (${v.bundle.netKey}, ${v.bundle.level}) — каталог ${out}`); }
catch (e) { console.error(`паспорт не открылся: ${e.message}`); process.exit(1); }
})().catch((e) => { console.error(e.message); process.exit(1); });
