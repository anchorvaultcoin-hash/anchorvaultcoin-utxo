// PoC 2. Утверждение 9: «Ключ отмены не выводится из секретной фразы».
const R = process.env.AV_ROOT;
const { HDKey } = require(R + '/node_modules/@scure/bip32');
const { mnemonicToSeedSync } = require(R + '/node_modules/@scure/bip39');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { hex } = require(R + '/node_modules/@scure/base');
const { newMnemonic } = require(R + '/src/vault/keys/keys.js');
const { assertRevaultIsolated, DOMAIN } = require(R + '/src/vault/keys/domains.js');

const phrase = newMnemonic(24);
const master = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase));

// Ключ ВЫВЕДЕН ИЗ ФРАЗЫ, но подан как «изолированный»: метка ставится вызывающим
// кодом, а поле path просто не заполняется.
const disguise = (path) => {
  const hd = master.derive(path);
  return { priv: hd.privateKey, pub: schnorr.getPublicKey(hd.privateKey), domain: DOMAIN.ISOLATED };
};

const check = (label, key, mnemonics) => {
  try { assertRevaultIsolated(key, mnemonics); console.log('  ' + label + ': ПРИНЯТ'); }
  catch (e) { console.log('  ' + label + ': отвергнут -> ' + e.code); }
};

console.log('Вариант 1 — вызов по умолчанию (mnemonics не переданы):');
check("m/86'/1'/0'/0/0", disguise("m/86'/1'/0'/0/0"), []);

console.log('\nВариант 2 — фраза передана, ключ в пределах scanDepth=5:');
check("m/86'/1'/0'/0/3", disguise("m/86'/1'/0'/0/3"), [phrase]);

console.log('\nВариант 3 — фраза передана, ключ за пределами scanDepth:');
for (const p of ["m/86'/1'/0'/0/9", "m/86'/1'/7'/0/0", "m/86'/1'/0'/2/0", "m/49'/1'/0'/0/0", "m/86'/1'/0'/0/0/1"])
  check(p, disguise(p), [phrase]);

const victim = disguise("m/86'/1'/0'/0/9");
console.log('\nПоследствие: владелец фразы восстанавливает «изолированный» ключ отмены заново:');
console.log('  revault.pub из bundle      =', hex.encode(victim.pub));
console.log('  выведен из фразы по пути 9 =', hex.encode(schnorr.getPublicKey(master.derive("m/86'/1'/0'/0/9").privateKey)));
