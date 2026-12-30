// КАЖДЫЙ БИТ ФАЙЛА КОШЕЛЬКА.
//
// Файл кошелька — единственное, что стоит между паролем и деньгами. Он лежит на
// диске, ездит в бэкапах, синхронизируется облаками, копируется флешками. Любой
// из этих путей способен изменить один бит.
//
// Здесь перебираются ВСЕ биты файла — каждая позиция, все восемь бит — и для
// каждого изменения проверяется ровно одно свойство:
//
//     либо файл открывается и даёт ТОТ ЖЕ кошелёк (тот же первый адрес),
//     либо он не открывается и говорит об этом понятным отказом.
//
// Третьего быть не должно НИКОГДА: ни другого кошелька (это деньги, ушедшие на
// чужие адреса), ни сырого исключения (это 500 «внутренняя ошибка» вместо
// объяснения). Параметры KDF в файле нарочно слабые — иначе полный перебор
// занял бы часы вместо секунд; на свойство это не влияет.
//
// Запуск: node test/fuzz/keystore_bits.fuzz.js [шаг по байтам]

const crypto = require('crypto');
const { decryptKeystore, walletFromMnemonic, WalletError } = require('../../src/vault/wallet/embedded.js');

const STEP = Math.max(1, Number(process.argv[2] || 1));
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal will';
const PASS = 'пароль для перебора битов';
const NETKEY = 'btc-regtest';
const KDF = { N: 1 << 10, r: 8, p: 1 };

const aad = (netKey, account) =>
  Buffer.from(JSON.stringify({ v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey, account: account | 0 }), 'utf8');

function makeKeystore() {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(Buffer.from(PASS.normalize('NFC'), 'utf8'), salt, 32, { ...KDF, maxmem: 96 * 1024 * 1024 });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(NETKEY, 0));
  const ct = Buffer.concat([c.update(Buffer.from(PHRASE, 'utf8')), c.final()]);
  return {
    v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey: NETKEY, account: 0,
    kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('hex') },
    cipher: 'aes-256-gcm', iv: iv.toString('hex'),
    ct: ct.toString('hex'), tag: c.getAuthTag().toString('hex'),
  };
}

const expected = walletFromMnemonic({ mnemonic: PHRASE, netKey: NETKEY }).receiveAddress(0);

// Открыть «как openWallet»: расшифровать, затем вывести первый адрес по сети и
// счёту ИЗ ФАЙЛА — именно так подменённая сеть и дала бы другой кошелёк.
function openLike(text) {
  const ks = JSON.parse(text);                       // бросит SyntaxError — это тоже результат
  const phrase = decryptKeystore(ks, PASS);
  return walletFromMnemonic({ mnemonic: phrase, netKey: ks.netKey, account: ks.account || 0 }).receiveAddress(0);
}

const base = Buffer.from(JSON.stringify(makeKeystore(), null, 2) + '\n', 'utf8');
const problems = [];
let opened = 0, refused = 0, broken = 0;
const codes = new Map();

console.log(`файл кошелька: ${base.length} байт, проверяется ${Math.ceil(base.length / STEP) * 8} изменений (каждый бит)`);
const t0 = Date.now();
for (let i = 0; i < base.length; i += STEP) {
  for (let bit = 0; bit < 8; bit++) {
    const buf = Buffer.from(base);
    buf[i] ^= (1 << bit);
    const where = `байт ${i} (${JSON.stringify(String.fromCharCode(base[i]))}), бит ${bit}`;
    let got;
    try { got = openLike(buf.toString('utf8')); }
    catch (e) {
      if (e instanceof WalletError) { refused++; codes.set(e.code, (codes.get(e.code) || 0) + 1); continue; }
      if (e instanceof SyntaxError) { broken++; codes.set('JSON', (codes.get('JSON') || 0) + 1); continue; }
      problems.push(`${where}: наружу вышло НЕ WalletError — ${e.name}: ${String(e.message).slice(0, 60)}`);
      continue;
    }
    if (got === expected) { opened++; continue; }
    problems.push(`${where}: открылся ДРУГОЙ кошелёк — ${got}`);
  }
}

console.log(`изменений: ${opened + refused + broken + problems.length}, за ${((Date.now() - t0) / 1000).toFixed(1)} с`);
console.log(`  тот же кошелёк: ${opened}`);
console.log(`  понятный отказ: ${refused + broken}`);
console.log('  по кодам:', [...codes.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', '));
if (problems.length) {
  console.log(`\nПРОБЛЕМЫ (${problems.length}):`);
  for (const p of problems.slice(0, 20)) console.log('  ' + p);
  process.exit(1);
}
console.log('проблем не найдено: ни одного бита, который открыл бы ЧУЖОЙ кошелёк или уронил модуль');
