#!/usr/bin/env node
// ВСТРОЕННЫЙ КОШЕЛЁК — создание и восстановление.
//
// Зачем отдельная команда. Раньше простой перевод BTC/LTC требовал СВОЙ УЗЕЛ с
// кошельком и строку `http://user:pass@host` прямо в браузере. Для нативной
// сборки (Android, Debian, Windows) это не годится: узла у человека нет, а
// пароль от чужого кошелька в поле страницы — худший способ хранить секрет.
// Встроенный кошелёк держит СВОЙ ключ, сам подписывает, а узел нужен только как
// источник данных цепи.
//
// Почему не в браузере: здесь рождается секретная фраза и пишется файл на диск.
// Это работа локального агента, а не страницы, — то же правило, что у vault_new.
//
// Что происходит:
//   1. проверяется сеть; боевая отвергается — майнет закрыт до живого аудита;
//   2. рождается (или принимается из файла) фраза BIP-39;
//   3. фраза шифруется паролем (scrypt + AES-256-GCM) и ложится в
//      <каталог>/wallet.json с правами 600 — в открытом виде на диск не пишется;
//   4. печатается адрес пополнения и, для нового кошелька, фраза — ОДИН раз.
//
// Запуск:
//   node scripts/wallet_new.js --dir ~/btc-wallet --net btc-signet
//   node scripts/wallet_new.js --dir ~/btc-wallet --net btc-signet --mnemonic-file seed.txt
//   AV_WALLET_PASSWORD=… node scripts/wallet_new.js --dir … --net …   (для скриптов)

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { createWallet, openWallet, WalletError } = require('../src/vault/wallet/embedded.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name) => argv.includes('--' + name);

if (has('help') || !argv.length) {
  console.log(`встроенный кошелёк BTC/LTC

  --dir <путь>            каталог кошелька (создаётся)
  --net <сеть>            btc-signet | btc-regtest | ltc-testnet4 | ltc-regtest
  --mnemonic-file <путь>  восстановить из существующей фразы (файл, не аргумент)
  --expect-address <адр>  при восстановлении: адрес, который ОБЯЗАН получиться
  --account <N>           номер счёта в пути BIP-86, по умолчанию 0
  --words 12|24           длина новой фразы, по умолчанию 24
  --addresses <N>         сколько адресов показать, по умолчанию 3

Пароль спрашивается в терминале; для автоматизации — AV_WALLET_PASSWORD.
Боевые сети закрыты: модуль в майнет не выпущен.`);
  process.exit(0);
}

const expand = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

function ask(prompt, { hidden = false } = {}) {
  if (process.env.AV_WALLET_PASSWORD && hidden) return Promise.resolve(process.env.AV_WALLET_PASSWORD);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const onData = (ch) => { if (hidden && !/[\r\n]/.test(String(ch))) process.stdout.write('*'); };
    process.stdout.write(prompt);
    if (hidden) rl.input.on('data', onData);
    rl.question('', (a) => { if (hidden) { rl.input.off('data', onData); process.stdout.write('\n'); } rl.close(); resolve(a); });
  });
}

(async () => {
  const dir = expand(arg('dir'));
  const netKey = arg('net');
  if (!dir) throw new WalletError('NO_DIR', 'не указан --dir');
  if (!netKey || !NETWORKS[netKey]) throw new WalletError('UNKNOWN_NETWORK', `--net: укажите одну из сетей: ${Object.keys(NETWORKS).filter(k => NETWORKS[k].chain !== 'main').join(', ')}`);
  if (NETWORKS[netKey].chain === 'main') throw new WalletError('MAINNET_BLOCKED', `сеть ${netKey} боевая: модуль в майнет не выпущен`);

  const mnFile = expand(arg('mnemonic-file'));
  const mnemonic = mnFile ? fs.readFileSync(mnFile, 'utf8').trim() : null;
  const words = Number(arg('words', '24')) === 12 ? 12 : 24;
  const show = Math.max(1, Math.min(Number(arg('addresses', '3')) || 3, 20));
  const account = Number(arg('account', '0'));
  if (!Number.isInteger(account) || account < 0 || account > 0x7fffffff)
    throw new WalletError('BAD_ACCOUNT', '--account: целое число от 0');
  const expectAddress = arg('expect-address');
  // Восстановление вслепую — главный способ потерять деньги не теряя их:
  // лишний пробел в фразе, другой номер счёта или другая сеть дают ДРУГОЙ
  // кошелёк с пустым балансом, и человек решит, что монеты пропали. Поэтому
  // при восстановлении можно (и нужно) назвать адрес, который обязан получиться.
  if (mnemonic && !expectAddress)
    console.log('ВНИМАНИЕ: восстановление без --expect-address. Если фраза, --net или --account\n' +
                'отличаются от исходных, получится ДРУГОЙ кошелёк с пустым балансом,\n' +
                'и отличить это от «деньги пропали» будет нечем.\n');

  const pass = await ask(`придумайте пароль кошелька (минимум 8 символов): `, { hidden: true });
  if (!process.env.AV_WALLET_PASSWORD) {
    const again = await ask('повторите пароль: ', { hidden: true });
    if (again !== pass) throw new WalletError('PASSWORD_MISMATCH', 'пароли не совпали — кошелёк не создан');
  }

  const made = createWallet({ dir, netKey, password: pass, mnemonic, words, account });
  const w = openWallet({ dir, password: pass });     // открываем заново: проверяем, что файл читается

  // Сверка с известным адресом: считается по тому же окну, что сканирует
  // кошелёк, и по ОБЕИМ веткам — получение и сдача.
  if (expectAddress) {
    const want = String(expectAddress).trim();
    let found = null;
    for (const [, k] of w.knownScripts(w.SCAN_WINDOW || 100))
      if (k.address === want) { found = k; break; }
    if (!found) {
      fs.rmSync(made.file, { force: true });
      throw new WalletError('ADDRESS_MISMATCH',
        `адрес ${want} не выводится из этой фразы для сети ${netKey} и счёта ${account}: ` +
        'кошелёк НЕ восстановлен. Проверьте фразу, --net и --account');
    }
    console.log(`сверка пройдена: ${want} выводится из этой фразы (${found.path})`);
  }

  console.log(`\n── кошелёк создан ──`);
  console.log(`сеть:    ${netKey} (${NETWORKS[netKey].name}), счёт ${account}`);
  console.log(`файл:    ${made.file}  (права 600, фраза внутри зашифрована)`);
  console.log(`адреса пополнения:`);
  for (let i = 0; i < show; i++) console.log(`  ${i}: ${w.receiveAddress(i)}`);

  if (!mnemonic) {
    console.log(`\n── СЕКРЕТНАЯ ФРАЗА (показывается ОДИН раз) ──`);
    console.log(made.mnemonic.trim().split(/\s+/).map((x, i) => `${String(i + 1).padStart(2)}. ${x}`).join('\n'));
    console.log(`\nЗапишите её на бумаге. Файл кошелька без пароля бесполезен, а пароль без файла —`);
    console.log(`тоже: восстановить деньги можно ТОЛЬКО по этой фразе.`);
  } else {
    console.log(`\nкошелёк восстановлен из переданной фразы — она на диск в открытом виде не писалась.`);
  }

  console.log(`\nдальше:`);
  console.log(`  npm run pult -- --allow-send --wallet ${dir} --rpc http://user:pass@127.0.0.1:${netKey.startsWith('btc') ? (netKey.includes('regtest') ? 18443 : 38332) : (netKey.includes('regtest') ? 19443 : 19332)}/`);
  console.log(`  затем откройте пульт и раздел «Простые переводы»`);
  w.close();
})().catch((e) => {
  console.error(`\nне вышло: ${e.code || ''} ${e.message}`);
  process.exit(1);
});
