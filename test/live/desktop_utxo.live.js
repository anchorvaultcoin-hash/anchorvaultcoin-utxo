// Кошелёк BTC/LTC против НАСТОЯЩИХ обозревателей — только чтение, ничего не
// публикуется. Проверяет, что ответы живых mempool.space / blockstream.info /
// litecoinspace.org разбираются, а сбор перевода из реальных монет проходит
// проверку по байтам. Нужна сеть: npm run test:desktop-wallet:live
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js')))
  execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe' });
const W = require('../../desktop/lib/utxo_wallet.js');
const { createChain } = require('../../desktop/lib/utxo_chain.js');
const { createUtxoService } = require('../../desktop/lib/utxo_service.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

// Общеизвестная тестовая фраза: на её адресах в сетях лежит мелочь от разных людей.
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

(async () => {
  await W.init();
  const chains = new Map();
  const chainFor = (nk) => { if (!chains.has(nk)) chains.set(nk, createChain({ netKey: nk, genesis: NETWORKS[nk].genesis })); return chains.get(nk); };
  for (const nk of ['btc-signet', 'btc-mainnet', 'ltc-mainnet', 'ltc-testnet4']) {
    const c = chainFor(nk);
    try {
      const tip = await c.tip();
      say(tip > 1000, `${nk}: высота ${tip} от ${c.sources.join(', ')}`);
      const f = await c.feeRates();
      say(f.fast >= f.slow && f.slow >= 1, `${nk}: ставки ${f.fast}/${f.normal}/${f.slow} сат/вБ`);
    } catch (e) { say(false, `${nk}: обозреватели`, e.message); }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uwl-'));
  const backend = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => Buffer.from(b).toString().slice(4) };
  const store = createWalletStore({ dir: tmp, backend, platform: 'linux', fileName: 'utxo_wallet.json', addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/ });
  let asked = 0;
  const svc = createUtxoService({ store, chainFor, confirm: async () => { asked++; return false; } });
  await svc.login(ABANDON);
  for (const [coin, mainnet] of [['btc', false], ['ltc', false], ['btc', true], ['ltc', true]]) {
    const label = `${coin}${mainnet ? ' основная' : ' тестовая'}`;
    const t0 = Date.now();
    try {
      const b = await svc.scan({ coin, mainnet });
      say(true, `${label}: обход за ${Math.round((Date.now() - t0) / 1000)} с — доступно ${b.confirmed}, ждёт ${b.pending}, монет ${b.coins}, адресов с историей ${b.used}`,
        `источники: ${b.sources.join(', ')}; расхождений ${b.disagree.length}; проблем ${b.problems.length}; получать на ${b.receive}`);
      if (!mainnet && b.coins > 0) {
        const dest = W.makeWatch(W.seedFromMnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow'), W.netKeyOf(coin, false)).at(84, 0, 0).address;
        try {
          const p = await svc.prepare({ coin, mainnet, to: dest, amount: 'max', feeRate: 1 });
          say(p.txid && p.outputs.length === 1, `${label}: из настоящих монет собран и проверен по байтам перевод «всё» (${p.inputs} входов, ${p.vsize} вБ) — НЕ отправлен`);
          let refused = null; try { await svc.send({ id: p.id }); } catch (e) { refused = e; }
          say(refused && /CANCELLED/.test(refused.code) && asked > 0, `${label}: окно подтверждения спросило, ответ «Отмена» — ничего не опубликовано`);
        } catch (e) { say(/FEE_TOO_HIGH|DUST|TOO_MANY/.test(e.code), `${label}: подготовка`, e.message); }
      }
    } catch (e) { say(false, `${label}: обход`, e.message); }
  }
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
