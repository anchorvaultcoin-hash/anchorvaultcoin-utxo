#!/usr/bin/env node
// ВОССТАНОВЛЕНИЕ СЕЙФА — новый компьютер, сгоревший диск, потерянный телефон.
//
// Чем UTXO отличается от Ethereum. Там состояние сейфа хранит контракт: ввёл
// фразу в кошелёк — и всё на месте. Здесь контракта нет. «Состояние» сейфа —
// это заранее подписанные транзакции, а ключи, которыми они подписаны,
// УНИЧТОЖЕНЫ сразу после создания (одна подпись на ключ, U-7). Поэтому из одной
// секретной фразы сейф не восстанавливается: нужна ещё строка резерва
// (AVCORE1…) — в ней лежат те самые подписи. Приватных ключей в ней нет, её
// можно держать на бумаге, в QR, в почте себе.
//
// Что нужно для восстановления:
//   1. строка ядра резерва (--core или --core-file);
//   2. фраза владельца (--mnemonic-file) — из неё выводятся main и pult;
//   3. фраза revault (--revault-mnemonic-file) — нужна всегда для сверки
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
const { decodeCore, restoreVault } = require('../src/vault/recovery/core.js');
const { rememberVault } = require('../src/vault/registry.js');
const { revaultFromMnemonic } = require('../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../src/vault/keys/keys.js');
const { loadVault } = require('../src/vault/covenant/lifecycle.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
if (!argv.length || argv.includes('--help')) {
  console.log(`восстановление сейфа из ядра резерва

  --dir <путь>                    куда положить восстановленный сейф
  --core <строка> | --core-file <путь>   ядро резерва (AVCORE1…)
  --mnemonic-file <путь>          файл с фразой владельца
  --revault-mnemonic-file <путь>  файл с фразой revault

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
  const core = decodeCore(coreText.trim().replace(/\s+/g, ''));
  const net = NETWORKS[core.net];
  line(`ядро прочитано: ${net.name}, уровень ${core.level}, отмен в запасе ${core.depth}`);
  line(core.csigs ? 'ядро ПОЛНОЕ: подписи отмен внутри' : 'ядро МИНИМУМ: отмены будут переподписаны ключом revault');

  const ownerPhrase = fs.readFileSync(ownerFile, 'utf8').trim();
  const revaultPhrase = fs.readFileSync(revaultFile, 'utf8').trim();
  const main = deriveAuthKey(ownerPhrase, core.net, { index: 0 });
  const pult = deriveAuthKey(ownerPhrase, core.net, { index: 1 });
  const revault = Object.assign(revaultFromMnemonic(revaultPhrase), { keepPriv: true });

  // Каталог создаём сами: restoreVault пишет в него атомарно и каталога не заводит.
  fs.mkdirSync(DIR, { recursive: true });

  // Привязка к владельцу: ключи берутся из ВАШИХ фраз, а не из бумаги. Ядро с
  // чужими ключами (подменённый QR, чужая распечатка) отвергается — AV-07.
  const expectedKeys = { main: hex.encode(main.pub), pult: hex.encode(pult.pub), revault: hex.encode(revault.pub) };
  const r = await restoreVault({ dir: DIR, core, revaultKey: revault, expectedKeys });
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
  line('Дальше: откройте в пульте раздел «Сейф на Bitcoin (UTXO)» → «Сейф уже есть» →');
  line(`выберите ${path.join(DIR, 'bundle.json')}`);
  line();
  line('Ключ якоря сторожа в ядро не входит (он не открывает деньги сейфа).');
  line('Если он потерян, сторож сможет разогнать отмену только через 16 блоков после');
  line('подтверждения родителя — путь «кто угодно». Заведите новый сейф, когда сможете.');
})().catch((e) => { console.error('\nне получилось: ' + (e.code ? e.code + ': ' : '') + e.message); process.exit(1); });
