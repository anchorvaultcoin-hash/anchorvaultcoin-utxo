// КОМАНДА КОШЕЛЬКА — восстановление после потери компьютера.
//
// Главный способ потерять деньги, не теряя их: восстановить ВСЛЕПУЮ. Лишний
// пробел в фразе, другой номер счёта или другая сеть дают ДРУГОЙ кошелёк с
// пустым балансом — и отличить это от «монеты пропали» человеку нечем.
// Поэтому при восстановлении можно назвать адрес, который обязан получиться,
// и команда обязана отказаться, если он не выводится.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const CLI = path.join(__dirname, '..', '..', 'scripts', 'wallet_new.js');

const run = (args, password = 'пароль набора') => {
  try {
    return { ok: true, out: execFileSync('node', [CLI, ...args],
      { env: { ...process.env, AV_WALLET_PASSWORD: password }, encoding: 'utf8', timeout: 120000 }) };
  } catch (e) { return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` }; }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-cli-'));
const addrOf = (out) => (out.match(/^ {2}0: (\S+)$/m) || [])[1];
const seedOf = (out) => (out.match(/СЕКРЕТНАЯ ФРАЗА[\s\S]*?\n\n/) ? out : out)
  .split('\n').filter(l => /^\s*\d+\.\s+\S+$/.test(l)).map(l => l.trim().split(/\s+/)[1]).join(' ');

console.log('══ создание и восстановление ══\n');
const made = run(['--dir', path.join(dir, 'a'), '--net', 'btc-signet', '--addresses', '1']);
say(made.ok, 'кошелёк создаётся');
const address = addrOf(made.out);
const phrase = seedOf(made.out);
say(!!address && !!phrase && phrase.split(' ').length === 24, 'команда печатает адрес и фразу из 24 слов', address);

const seedFile = path.join(dir, 'seed.txt');
fs.writeFileSync(seedFile, phrase);

{
  const r = run(['--dir', path.join(dir, 'b'), '--net', 'btc-signet', '--mnemonic-file', seedFile,
                 '--expect-address', address, '--addresses', '1'], 'совсем другой пароль');
  say(r.ok && addrOf(r.out) === address, 'восстановление даёт тот же адрес под НОВЫМ паролем');
  say(/сверка пройдена/.test(r.out), 'и говорит, что сверка пройдена');
}
{
  // Чужой адрес — кошелёк не должен появиться вовсе.
  const target = path.join(dir, 'c');
  const r = run(['--dir', target, '--net', 'btc-signet', '--mnemonic-file', seedFile,
                 '--expect-address', 'tb1pjuyqn246t8zzks38lh5w5nzmncmr2ns0euv247lrdcr3fp6jt98qxau5tm']);
  say(!r.ok && /ADDRESS_MISMATCH/.test(r.out), 'с чужим адресом восстановление отвергается');
  say(!fs.existsSync(path.join(target, 'wallet.json')), 'и файла кошелька после отказа не остаётся');
}
{
  // Другая сеть при той же фразе — другой кошелёк, и сверка это ловит.
  const r = run(['--dir', path.join(dir, 'd'), '--net', 'ltc-testnet4', '--mnemonic-file', seedFile,
                 '--expect-address', address]);
  say(!r.ok && /ADDRESS_MISMATCH/.test(r.out), 'другая сеть при той же фразе ловится сверкой');
}
{
  // Другой номер счёта — тоже другой кошелёк.
  const r = run(['--dir', path.join(dir, 'e'), '--net', 'btc-signet', '--mnemonic-file', seedFile,
                 '--account', '7', '--expect-address', address]);
  say(!r.ok && /ADDRESS_MISMATCH/.test(r.out), 'другой номер счёта ловится сверкой');
}
{
  const r = run(['--dir', path.join(dir, 'f'), '--net', 'btc-signet', '--mnemonic-file', seedFile, '--addresses', '1']);
  say(r.ok && /ВНИМАНИЕ/.test(r.out), 'восстановление без сверки предупреждает об этом прямо');
}
{
  const r = run(['--dir', path.join(dir, 'g'), '--net', 'btc-mainnet']);
  say(!r.ok && /MAINNET_BLOCKED/.test(r.out), 'боевая сеть закрыта и в команде');
}

// R8-1. Команда создания СЕЙФА: порядок действий — это и есть защита.
// Фразы владельца живут только в памяти процесса. Если деньги уходят на адрес
// сейфа раньше, чем фразы показаны, любой сбой в промежутке (а проверка прав
// файла ключа на флешке срабатывает ВСЕГДА) замораживает монету навсегда.
// Живой прогон порядка — в test/integration/cli_lifecycle.regtest.js; здесь
// порядок закреплён по тексту команды, чтобы его видел мутационный набор.
{
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'vault_new.js'), 'utf8');
  const at = (needle) => { const i = src.indexOf(needle); if (i < 0) throw new Error(`в vault_new.js нет: ${needle}`); return i; };
  const iKeyCheck = at("if (m !== 0o600)"), iCreate = at('createVault({'),
        iSecrets = at("box('ЗАПИШИТЕ НА БУМАГУ"), iCore = at("box('ЯДРО РЕЗЕРВА"),
        iAsk = at('Обе фразы записаны на бумагу?'), iFund = at("rpc('sendrawtransaction'");
  say(iKeyCheck < iCreate, 'vault_new: права на файл ключа якоря проверяются ДО создания сейфа');
  say(iSecrets < iFund && iCore < iFund, 'vault_new: фразы и ядро резерва показываются ДО публикации пополнения');
  say(iSecrets < iAsk && iAsk < iFund, 'vault_new: вопрос «фразы записаны?» стоит между показом и публикацией');
  say(src.indexOf("rpc('sendrawtransaction'", iFund + 1) < 0, 'vault_new: публикация пополнения в команде ровно одна');
}

// Команда создания сейфа: боевая сеть закрыта, и лимит вклада называется ДО
// любых действий — без узла, без ключей, без каталога.
{
  const VN = path.join(__dirname, '..', '..', 'scripts', 'vault_new.js');
  const vn = (args) => { try { return { ok: true, out: execFileSync('node', [VN, ...args], { encoding: 'utf8', timeout: 60000 }) }; }
                         catch (e) { return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` }; } };
  // Основная сеть открыта (18.11.2026), но с лимитом вклада: сумма сверх лимита
  // отвергается до узла, до ключей и до каталога.
  const d = path.join(dir, 'vn-main');
  const over = vn(['--dir', d, '--net', 'btc-mainnet', '--amount', '0.02']);
  say(!over.ok && /больше лимита/.test(over.out) && !fs.existsSync(d), 'vault_new: основная сеть — сумма сверх лимита 0.01 BTC отвергнута, каталог не создан');
  const under = vn(['--dir', d, '--net', 'btc-mainnet', '--amount', '0.0005']);
  say(!under.ok && /меньше наименьшей/.test(under.out) && !fs.existsSync(d), 'vault_new: основная сеть — сумма меньше 0.001 BTC отвергнута');
  const ltcOver = vn(['--dir', d, '--net', 'ltc-mainnet', '--amount', '11']);
  say(!ltcOver.ok && /больше лимита/.test(ltcOver.out) && !fs.existsSync(d), 'vault_new: Litecoin — сумма сверх лимита 10 LTC отвергнута');
  const src = fs.readFileSync(VN, 'utf8');
  say(/assertMainnetOpen\(NETKEY, 'vault'\)/.test(src) && !/net\.chain === 'main'/.test(src),
      'vault_new: запрет боевой сети берётся из общей таблицы выпуска, своего условия в команде нет');
  say(src.indexOf('assertVaultAmount(NETKEY') > 0 && src.indexOf('assertVaultAmount(NETKEY') < src.indexOf("rpc('getblockchaininfo')"),
      'vault_new: лимит вклада проверяется до первого обращения к узлу');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
