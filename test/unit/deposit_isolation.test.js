// РАУНД 4, находка R4-09: изоляция ключей слоя депозита BIP-352.
//
// Асимметрия, найденная при разборе итогов раунда 4: `derivedDepositLayer`
// обязан отличаться фразой от ключей сейфа (`SHARED_SEED`), а
// `silentDepositLayer` принимал СЫРЫЕ 32-байтные ключи и не проверял ничего,
// кроме нуля. Значит b_spend, снятый с той же фразы, что main/pult, проходил
// молча — и одна украденная фраза отдавала и сейф, и все непереведённые
// депозиты. Это класс U-13 («один seed — три ключа»), только в другом слое.
//
// Честно о пределах: для сырых ключей доказать «не выведен из фразы» нельзя,
// путей вывода 2^31. Поэтому построение то же, что у revault: сильную гарантию
// даёт ОТДЕЛЬНАЯ ФРАЗА (`silentFromMnemonic`, сверка по отпечатку), а сырые
// ключи получают ловушку на грубую ошибку — перебор стандартных путей — и
// честную пометку `domainVerified: false`.

const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { HDKey } = require('@scure/bip32');
require('../../desktop/lib/webcrypto.js');                       // тест сам зовёт библиотеку, а ей в Node 18 из Electron нужен генератор
const { generateMnemonic, mnemonicToSeedSync } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const sp = require('../../src/bip352/silent_payments.js');
const { silentDepositLayer, silentFromMnemonic, DepositError } = require('../../src/vault/deposit/deposit_layer.js');

const NET = 'btc-regtest';
const SCAN = { netKeys: [NET], scanDepth: 2 };
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const expectCode = (label, fn, code) => {
  try { fn(); say(false, label, 'принято!'); }
  catch (e) { say(e instanceof DepositError && e.code === code, label,
                  e.code === code ? '' : `ожидали ${code}, получили ${e.name}/${e.code}: ${e.message}`); }
};
const rnd = () => hex.encode(Uint8Array.from(randomBytes(32)));

const vaultPhrase = generateMnemonic(wordlist, 256);
const ownPhrase = generateMnemonic(wordlist, 256);
const fromVault = (path) => hex.encode(HDKey.fromMasterSeed(mnemonicToSeedSync(vaultPhrase)).derive(path).privateKey);

console.log('── вырожденные и негодные ключи ──');
{
  const k = rnd();
  expectCode('scan = spend отвергается (сканирующий ключ отдают наружу)',
    () => silentDepositLayer({ scanPriv: k, spendPriv: k, netKey: NET }), 'SAME_KEY');
  expectCode('нулевой ключ отвергается',
    () => silentDepositLayer({ scanPriv: '00'.repeat(32), spendPriv: rnd(), netKey: NET }), 'BAD_KEY');
  expectCode('ключ ≥ N отвергается, а не сворачивается по модулю',
    () => silentDepositLayer({ scanPriv: rnd(), spendPriv: hex.encode(sp.be256(sp.N)), netKey: NET }), 'BAD_KEY');
  expectCode('ключ не 32 байта отвергается',
    () => silentDepositLayer({ scanPriv: 'aabb', spendPriv: rnd(), netKey: NET }), 'BAD_KEY');
}

console.log('\n── R4-09: сырые ключи с той же фразы, что у сейфа ──');
{
  // Самая грубая и самая вероятная ошибка: взять «первый адрес» своего же seed.
  expectCode('R4-09: spend-ключ с пути владельца → SHARED_SEED',
    () => silentDepositLayer({ scanPriv: rnd(), spendPriv: fromVault("m/86'/1'/0'/0/0"),
                               netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN }), 'SHARED_SEED');
  expectCode('R4-09: scan-ключ с пути владельца → SHARED_SEED',
    () => silentDepositLayer({ scanPriv: fromVault("m/84'/1'/1'/1/1"), spendPriv: rnd(),
                               netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN }), 'SHARED_SEED');
  // Независимые сырые ключи проходят — но без доказательства изоляции.
  const raw = silentDepositLayer({ scanPriv: rnd(), spendPriv: rnd(), netKey: NET,
                                   vaultMnemonics: [vaultPhrase], domainScan: SCAN });
  say(raw.kind === 'silent' && raw.domainVerified === true,
      'R4-09: независимые сырые ключи с фразами владельца проходят перебор путей', `${raw.address.slice(0, 24)}…`);
  // P-14: без фраз изоляцию доказать нечем — режим обязан быть ОСОЗНАННЫМ.
  expectCode('P-14: сырые ключи без фраз владельца и без признания — отказ',
    () => silentDepositLayer({ scanPriv: rnd(), spendPriv: rnd(), netKey: NET }), 'UNVERIFIED_KEYS');
  const bare = silentDepositLayer({ scanPriv: rnd(), spendPriv: rnd(), netKey: NET, allowUnverifiedKeys: true });
  say(bare.domainVerified === false, 'P-14: признанный режим работает, но domainVerified = false — честно');
  say(raw.domainVerified === true, 'P-14: с фразами владельца проверка ВЫПОЛНЕНА — domainVerified = true');
}

console.log('\n── R4-09: слой из СВОЕЙ фразы (рекомендуемый путь) ──');
{
  const L = silentFromMnemonic({ mnemonic: ownPhrase, netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN });
  say(L.domainVerified === true && !!L.seedFingerprint,
      'R4-09: фраза слоя отличается от фразы сейфа — изоляция ПРОВЕРЕНА', `${L.paths.scan} / ${L.paths.spend}`);
  const again = silentFromMnemonic({ mnemonic: ownPhrase, netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN });
  say(again.address === L.address, 'адрес восстанавливается из фразы побайтово — иначе слой бесполезен для резерва');
  const dec = sp.decodeAddress(L.address);
  say(hex.encode(dec.Bscan.toBytes(true)) === hex.encode(L.Bscan.toBytes(true))
      && hex.encode(dec.Bspend.toBytes(true)) === hex.encode(L.Bspend.toBytes(true)),
      'адрес несёт именно эти scan/spend ключи');
  say(typeof L.scanTx === 'function', 'сканирование доступно так же, как у сырого слоя');
  expectCode('R4-09: фраза слоя = основная фраза сейфа → SHARED_SEED',
    () => silentFromMnemonic({ mnemonic: vaultPhrase, netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN }), 'SHARED_SEED');
  expectCode('негодная фраза отвергается',
    () => silentFromMnemonic({ mnemonic: 'not a real mnemonic', netKey: NET }), 'BAD_MNEMONIC');
}

console.log('\n── P-16: ответ узла для сканирования — внешний вход (класс A-3) ──');
{
  const L = silentFromMnemonic({ mnemonic: ownPhrase, netKey: NET, vaultMnemonics: [vaultPhrase], domainScan: SCAN });
  const goodVin = [{ txid: 'dd'.repeat(32), vout: 0,
                     prevout: { scriptPubKey: { hex: '5120' + 'aa'.repeat(32) } }, txinwitness: ['bb'.repeat(64)] }];
  expectCode('P-16: пустой vin — типизированный отказ, не TypeError',
    () => L.scanTx({ vin: [], outputs: [] }), 'BAD_NODE_REPLY');
  expectCode('P-16: вход без prevout',
    () => L.scanTx({ vin: [{}], outputs: ['aa'.repeat(32)] }), 'BAD_NODE_REPLY');
  expectCode('P-16: не-hex в свидетеле',
    () => L.scanTx({ vin: [{ ...goodVin[0], txinwitness: ['zz'] }], outputs: ['aa'.repeat(32)] }), 'BAD_NODE_REPLY');
  expectCode('P-16: объект вместо ключа в outputs',
    () => L.scanTx({ vin: goodVin, outputs: [{}] }), 'BAD_NODE_REPLY');
  expectCode('P-16: outputs не массив',
    () => L.scanTx({ vin: goodVin, outputs: 'aa'.repeat(32) }), 'BAD_NODE_REPLY');
  expectCode('P-16: ключ выхода не 32 байта',
    () => L.scanTx({ vin: goodVin, outputs: ['aa'] }), 'BAD_NODE_REPLY');
  expectCode('P-16: вход без outpoint (txid/vout) — он входит в inputHash BIP-352',
    () => L.scanTx({ vin: [{ prevout: goodVin[0].prevout, txinwitness: goodVin[0].txinwitness }], outputs: ['cc'.repeat(32)] }), 'BAD_NODE_REPLY');
  // Контроль: корректная форма проходит и возвращает результат (пусто — это ответ).
  let okRes = null;
  try { okRes = L.scanTx({ vin: goodVin, outputs: ['cc'.repeat(32)] }); } catch (e) { okRes = e; }
  say(Array.isArray(okRes), 'P-16: корректная форма сканируется (найдено ничего — это тоже ответ)',
      Array.isArray(okRes) ? `найдено ${okRes.length}` : `${okRes.name}/${okRes.code}: ${okRes.message}`);
}


// ── БОЕВЫЕ СЕТИ ЗАКРЫТЫ И ЗДЕСЬ ──
// Слой депозита был ЕДИНСТВЕННЫМ местом без этого запрета: кошелёк (открытие,
// создание, подготовка перевода), мост (/prepare-send, /broadcast), создание
// сейфа и создание кошелька майнет отвергают, а здесь можно было получить боевой
// адрес депозита и подписать боевую транзакцию. Довести дело до конца всё равно
// нельзя (создание сейфа откажет), то есть настоящие деньги оказались бы на
// адресе, с которого их достаёт только ключ депозита вручную.
{
  const { derivedDepositLayer: ddl, silentFromMnemonic: sfm, fundFromDeposit: ffd } =
    require('../../src/vault/deposit/deposit_layer.js');
  const M12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
  const dep = { txid: 'ab'.repeat(32), vout: 0, amount: 100000n, script: new Uint8Array(34), priv: Buffer.alloc(32, 1) };
  for (const netKey of ['btc-mainnet', 'ltc-mainnet']) {
    say(codeOf(() => ddl({ mnemonic: M12, netKey })) === 'MAINNET_BLOCKED',
        `${netKey}: выведенный слой депозита отвергнут`, String(codeOf(() => ddl({ mnemonic: M12, netKey }))));
    say(codeOf(() => sfm({ mnemonic: M12, netKey })) === 'MAINNET_BLOCKED',
        `${netKey}: тихий слой депозита из фразы отвергнут`, String(codeOf(() => sfm({ mnemonic: M12, netKey }))));
    say(codeOf(() => ffd({ deposit: dep, netKey, feeSats: 1000n })) === 'MAINNET_BLOCKED',
        `${netKey}: пополнение сейфа из депозита отвергнуто`, String(codeOf(() => ffd({ deposit: dep, netKey, feeSats: 1000n }))));
  }
  // Тестовые сети работают как раньше — иначе проверка выше ничего не значила.
  say(codeOf(() => ddl({ mnemonic: M12, netKey: 'btc-regtest' })) === null,
      'на тестовой сети слой депозита по-прежнему строится');
  say(codeOf(() => ffd({ deposit: dep, netKey: 'btc-regtest', feeSats: 1000n })) === null,
      'на тестовой сети пополнение по-прежнему собирается');
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
