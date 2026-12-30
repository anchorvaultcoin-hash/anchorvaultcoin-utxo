#!/usr/bin/env node
// ВОССТАНОВЛЕНИЕ СЕЙФА — новый компьютер, сгоревший диск, потерянный телефон.
//
// Чем UTXO отличается от Ethereum. Там состояние сейфа хранит контракт: ввёл
// фразу в кошелёк — и всё на месте. Здесь контракта нет. «Состояние» сейфа —
// это заранее подписанные транзакции, а ключи, которыми они подписаны,
// УНИЧТОЖЕНЫ сразу после создания (одна подпись на ключ, U-7). Поэтому из одной
// секретной фразы сейф не восстанавливается: нужна ещё строка резерва
// (AVCORE1…) — в ней лежат те самые подписи. Приватных ключей в ней нет, но
// чужим её не показывают: с ней можно начинать вывод, пока не кончатся отмены.
// Хранить — вне этого компьютера и отдельно от фраз.
//
// Что нужно для восстановления:
//   1. строка ядра резерва (--core или --core-file);
//   2. основная фраза (--mnemonic-file) — из неё выводятся main и pult;
//   3. запасная фраза (--revault-mnemonic-file) — нужна всегда для сверки
//      «это ваш сейф», а у ядра МИНИМУМ ещё и для переподписания отмен.
//
// Фразы передаются ФАЙЛАМИ, а не аргументами: аргументы видны в списке
// процессов и в истории команд.
//
//   node scripts/vault_restore.js --dir ~/btc-vault --core-file core.txt \
//        --mnemonic-file owner.txt --revault-mnemonic-file revault.txt

const fs = require('fs');
const path = require('path');
const { hex } = require('@scure/base');
const { decodeCore, readSealed, restoreVault } = require('../src/vault/recovery/core.js');
const { rememberVault } = require('../src/vault/registry.js');
const OK = require('../src/vault/keys/owner.js');
const { loadVault } = require('../src/vault/covenant/lifecycle.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
if (!argv.length || argv.includes('--help')) {
  console.log(`восстановление сейфа из ядра резерва

  --dir <путь>                    куда положить восстановленный сейф
  --core <строка> | --core-file <путь>   ядро резерва (AVCORE1…)
  --mnemonic-file <путь>          файл с основной фразой
  --revault-mnemonic-file <путь>  файл с запасной фразой

Фразы читаются из файлов, а не из аргументов: аргументы видны в списке процессов.`);
  process.exit(0);
}

const DIR = arg('dir');
const coreText = arg('core') || (arg('core-file') ? fs.readFileSync(arg('core-file'), 'utf8') : null);
const ownerFile = arg('mnemonic-file');
const revaultFile = arg('revault-mnemonic-file');
const miss = [];
if (!DIR) miss.push('--dir');
if (!coreText) miss.push('--core или --core-file');
if (!ownerFile) miss.push('--mnemonic-file');
if (!revaultFile) miss.push('--revault-mnemonic-file');
if (miss.length) { console.error('не хватает: ' + miss.join(', ') + '\nподсказка: --help'); process.exit(2); }

const line = (s = '') => console.log(s);

(async () => {
  // Сеть и уровень читаются ИЗ ЯДРА: человек не должен их помнить.
  // Файл из приложения начинается с пояснений, а строка в нём последняя.
  const ownerPhrase = fs.readFileSync(ownerFile, 'utf8').trim(), text = (/avcore1[0-9a-z\s]+$/i.exec(coreText) || [coreText])[0].replace(/\s+/g, '');
  const sealed = readSealed(text), core = sealed ? OK.openString(sealed, { owner: ownerPhrase }) : decodeCore(text);
  if (!core) throw new Error('NOT_OWNER: основная фраза не открывает эту строку, они от разных сейфов');
  const net = NETWORKS[core.net];
  line(`ядро прочитано: ${net.name}, уровень ${core.level}, отмен в запасе ${core.depth}`);
  line(core.csigs ? 'ядро ПОЛНОЕ: подписи отмен внутри' : 'ядро МИНИМУМ: отмены будут переподписаны запасной фразой');

  const revaultPhrase = fs.readFileSync(revaultFile, 'utf8').trim();
  // Вид сейфа — тоже из ядра: версия 2 — нынешний (P2WSH), 1 — прежний (Taproot).
  const kind = core.v === 2 ? 'wsh' : 'tr', levels = core.depth + 1;
  const keys = OK.ownerKeys(kind, ownerPhrase, core.net, levels);
  const revault = OK.revaultKeys(kind, revaultPhrase, core.net, levels).map((k) => Object.assign(k, { keepPriv: true }));

  // Каталог создаём сами: restoreVault пишет в него атомарно и каталога не заводит.
  fs.mkdirSync(DIR, { recursive: true });

  // Привязка к владельцу: ключи берутся из ВАШИХ фраз, а не из бумаги. Ядро с
  // чужими ключами (подменённый QR, чужая распечатка) отвергается — AV-07.
  const expectedKeys = OK.expectedKeys(kind, keys, revault);
  const r = await restoreVault({ dir: DIR, core, revaultKey: kind === 'wsh' ? revault : revault[0], expectedKeys });
  const v = loadVault(DIR, { expectedKeys });

  line();
  line(`сейф восстановлен: ${DIR}`);
  line(`  адрес сейфа:     ${r.bundle.vault.address}`);
  line(`  в сейфе:         ${(Number(r.bundle.funding.amount) / 1e8).toFixed(8)} ${net.ticker}`);
  line(`  пополнение:      ${r.bundle.funding.txid}:${r.bundle.funding.vout}`);
  line(`  привязан к вам:  ${v.bound ? 'да' : 'НЕТ — это чужой сейф'}`);
  // Восстановленный сейф — такой же сейф: мост обязан знать его адреса, иначе
  // обычный перевод туда пройдёт, и монета останется там навсегда.
  const remembered = rememberVault(DIR);
  line(`  записан в реестр: ${remembered || 'НЕТ — запускайте мост с --vault ' + DIR}`);
  line();
  line('Дальше: вывод — scripts/vault_withdraw.js, охрана — scripts/watcher.js.');
  line('В самом приложении сейф возвращает кнопка «Восстановить сейф»: нужны эта же строка и основная фраза.');
  line();
  line('Ключ якоря сторожа в ядро не входит (он не открывает деньги сейфа).');
  line('Если он потерян, сторож сможет разогнать отмену только через 16 блоков после');
  line('подтверждения родителя — путь «кто угодно». Заведите новый сейф, когда сможете.');
})().catch((e) => { console.error('\nне получилось: ' + (e.code ? e.code + ': ' : '') + e.message); process.exit(1); });
