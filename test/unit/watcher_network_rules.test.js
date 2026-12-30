// РАУНД 4, находка R4-08: requirePackageRelay и сеть, которая пакетов не умеет.
//
// AV-05 (второе мнение, раунд 1) ввёл preflight: узел без `submitpackage` в
// сети, где отмена рассчитана на пакетную ретрансляцию, — это узел, который в
// час X не пронесёт отмену ниже порога мемпула. Проверка встала ЗА гейтом по
// сети, поэтому в Litecoin (пакетов нет вовсе — docs/RELAY_RBF_DECISION.md)
// `requirePackageRelay: true` молча ничего не значил: оператор просил гарантию,
// не получал её и не узнавал об этом. Заодно регрессия AV-05 была написана
// только под BTC, и `npm run test:watcher:ltc` (входит в preflight) был красным
// с момента её появления — раунды 2 и 3 этого не увидели, потому что наборы
// Litecoin не запускались.
//
// Здесь — офлайн, на архивных bundle: у ltc-testnet4 packageRelay = false,
// у btc-signet = true. Узел-макет отвечает «выходов нет» — обход доходит до
// конца, и видно ровно поведение preflight.

require('../finish.js');
const fs = require('fs'), path = require('path');
const { randomBytes } = require('crypto');
const { watchOnce } = require('../../src/vault/watcher/watcher.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8'));
const own = b => ({ main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault });
const feeSrc = () => { const priv = Uint8Array.from(randomBytes(32));
  return { txid: 'cd'.repeat(32), vout: 0, amount: 200_000n, priv, anchorPriv: priv }; };
// Узел без submitpackage; выходов цепочки не видит (сейф давно пройден).
const oldNode = async (m) => {
  if (m === 'help') return 'help: unknown command: submitpackage';
  if (m === 'gettxout') return null;
  throw new Error(`узел-макет не знает ${m}`);
};
const caught = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

(async () => {
  const ltc = load('docs/ltc_testnet4_rehearsal/bundle.json');
  const btc = load('docs/signet_rehearsal/bundle.json');
  say(NETWORKS[ltc.netKey].supports.packageRelay === false && NETWORKS[btc.netKey].supports.packageRelay === true,
      'исходные данные: ltc-testnet4 без пакетной ретрансляции, btc-signet — с ней');

  // Сеть без пакетов: требование невыполнимо по СЕТИ, и это отказ при настройке.
  const e1 = await caught(() => watchOnce({ rpc: oldNode, bundle: ltc, notes: {}, ownerKeys: own(ltc),
                                            feeSource: feeSrc(), bumpFeeSats: 20_000n, requirePackageRelay: true }));
  say(e1 && e1.code === 'NETWORK_NO_PACKAGE_RELAY', 'R4-08: requirePackageRelay в сети без пакетов — отказ',
      e1 ? `${e1.code}: ${e1.message}` : 'прошло молча — это и была находка');
  // И отказ не зависит от того, есть ли UTXO на разгон: дело в сети, не в узле.
  const e2 = await caught(() => watchOnce({ rpc: oldNode, bundle: ltc, notes: {}, requirePackageRelay: true }));
  say(e2 && e2.code === 'NETWORK_NO_PACKAGE_RELAY', 'R4-08: отказ не зависит от feeSource', e2 && e2.code);

  // Без флага обход идёт как раньше, и предупреждения о ВЕРСИИ УЗЛА нет:
  // в этой сети пакетов нет ни у какого узла, пенять узлу не на что.
  const r = await watchOnce({ rpc: oldNode, bundle: ltc, notes: {}, ownerKeys: own(ltc),
                             feeSource: feeSrc(), bumpFeeSats: 20_000n });
  say(!r.warnings.some(w => w.code === 'NODE_NO_PACKAGE_RELAY'),
      'R4-08: без флага предупреждения «узел без пакетов» в такой сети нет', JSON.stringify(r.warnings));

  // Контроль: в сети С пакетами старый узел по-прежнему отвергается — AV-05 цел.
  const e3 = await caught(() => watchOnce({ rpc: oldNode, bundle: btc, notes: {}, ownerKeys: own(btc),
                                            feeSource: feeSrc(), bumpFeeSats: 20_000n, requirePackageRelay: true }));
  say(e3 && e3.code === 'NODE_NO_PACKAGE_RELAY', 'AV-05 цел: в сети с пакетами отвергается узел без submitpackage',
      e3 ? `${e3.code}` : 'прошло!');
  const r2 = await watchOnce({ rpc: oldNode, bundle: btc, notes: {}, ownerKeys: own(btc),
                               feeSource: feeSrc(), bumpFeeSats: 20_000n });
  say(r2.warnings.some(w => w.code === 'NODE_NO_PACKAGE_RELAY'),
      'AV-05 цел: без флага — предупреждение в каждом отчёте', JSON.stringify(r2.warnings.map(w => w.code)));

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
