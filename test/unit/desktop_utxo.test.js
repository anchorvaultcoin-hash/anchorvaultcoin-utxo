// Кошелёк BTC/LTC настольного пульта: ключи, сбор и проверка перевода,
// обозреватели (поддельная сеть), связка сервиса и каналы приложения.
// Подписи на живом узле — test/integration/desktop_utxo.regtest.js.
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const throwsCode = (fn, code) => { try { fn(); return false; } catch (e) { return e.code === code || (code === undefined); } };
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re ? re.test(`${e.code} ${e.message}`) : true; } };

const ROOT = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js')))
  execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe' });

// В главном процессе Electron 28 глобального crypto нет. Убираем его и здесь: код
// программы обязан сам дать библиотекам подписи генератор, иначе перевод с bc1p… упадёт.
Reflect.deleteProperty(globalThis, 'crypto');
const NO_CRYPTO = typeof globalThis.crypto === 'undefined';
const W = require('../../desktop/lib/utxo_wallet.js');
const OWN_CRYPTO = typeof (globalThis.crypto || {}).getRandomValues === 'function';
const { createChain, SOURCES } = require('../../desktop/lib/utxo_chain.js');
const { createUtxoService } = require('../../desktop/lib/utxo_service.js');
const { createHandlers, CHANNELS } = require('../../desktop/lib/handlers.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');
const seedsMod = require('../../desktop/lib/seeds.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
const VENDOR_NET = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js'), 'utf8');
const SRC_NET = fs.readFileSync(path.join(ROOT, 'src', 'vault', 'network_rules', 'networks.js'), 'utf8');

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

(async () => {
  await W.init();
  const btc = await import('@scure/btc-signer');
  const hex = (b) => Buffer.from(b).toString('hex');

  // Поддельная предыдущая транзакция: платит указанным скриптам.
  function prevTx(outs, { coinbase = false, salt = 1 } = {}) {
    const raw = btc.RawTx.encode({
      version: 2, segwitFlag: false,
      inputs: [{ txid: coinbase ? new Uint8Array(32) : new Uint8Array(32).fill(salt), index: coinbase ? 0xffffffff : 0,
        finalScriptSig: new Uint8Array([0x51, salt]), sequence: 0xffffffff }],
      outputs: outs.map(o => ({ script: Uint8Array.from(Buffer.from(o.script, 'hex')), amount: o.amount })),
      witnesses: [], lockTime: 0,
    });
    const id = btc.Transaction.fromRaw(raw, { allowUnknownOutputs: true, disableScriptCheck: true }).id;
    return { raw: hex(raw), id };
  }
  const seed = W.seedFromMnemonic(ABANDON);

  console.log('══ 1. адреса по эталонам BIP ══\n');
  {
    const m = W.makeWatch(seed, 'btc-mainnet');
    say(m.at(84, 0, 0).address === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'BIP-84 приём №0');
    say(m.at(84, 1, 0).address === 'bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el', 'BIP-84 сдача №0');
    say(m.at(49, 0, 0).address === '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf', 'BIP-49 приём №0');
    say(m.at(44, 0, 0).address === '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA', 'BIP-44 приём №0');
    say(m.at(86, 0, 0).address === 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', 'BIP-86 приём №0');
    await seedsMod.init();
    const wa = seedsMod.walletAddresses(ABANDON, 1);
    say(wa.btc[0] === m.at(84, 0, 0).address && wa.ltc[0] === W.makeWatch(seed, 'ltc-mainnet').at(84, 0, 0).address,
      'совпадает с «Кошельком BTC и LTC» (seeds.walletAddresses)');
    const l = W.makeWatch(seed, 'ltc-mainnet');
    say(JSON.stringify(l.purposes) === '[84,49,44]' && throwsCode(() => l.at(86, 0, 0), 'BAD_PURPOSE'), 'у Litecoin нет taproot-адресов кошелька');
    say(l.at(44, 0, 0).address.startsWith('L') && l.at(49, 0, 0).address.startsWith('M') && l.at(84, 0, 0).address.startsWith('ltc1q'), 'LTC: L…, M…, ltc1q…');
    const s = W.makeWatch(seed, 'btc-signet');
    say(s.at(84, 0, 0).address.startsWith('tb1q') && s.at(84, 0, 0).path === "m/84'/1'/0'/0/0", 'signet: tb1q…, путь с coinType 1');
    say(W.fingerprintOf(seed) === '73c5da0a', 'отпечаток главного ключа (как в Sparrow)');
    say(throwsCode(() => s.at(84, 2, 0), 'BAD_CHAIN') && throwsCode(() => s.at(84, 0, -1), 'BAD_INDEX') && throwsCode(() => s.at(84, 0, 1.5), 'BAD_INDEX'), 'ветка и номер адреса проверяются');
    say(throwsCode(() => W.netKeyOf('doge'), 'BAD_COIN') && W.netKeyOf('btc') === 'btc-signet' && W.netKeyOf('btc', 'yes') === 'btc-signet' && W.netKeyOf('ltc', true) === 'ltc-mainnet',
      'сеть: только btc/ltc; основная — только при mainnet === true; regtest странице не выбрать');
  }

  console.log('\n══ 2. фраза ══\n');
  {
    say(throwsCode(() => W.seedFromMnemonic(ABANDON.replace('about', 'abandon')), 'BAD_MNEMONIC'), 'неверная контрольная сумма — отказ');
    say(throwsCode(() => W.seedFromMnemonic('abandon '.repeat(13).trim()), 'BAD_MNEMONIC'), '13 слов — отказ');
    const p15 = 'abandon '.repeat(14) + 'address';
    let s15 = null; try { s15 = W.seedFromMnemonic(p15); } catch (_) {}
    say(s15 && s15.length === 64, 'фраза из 15 слов принимается');
    say(W.seedFromMnemonic('  ABANDON ' + ABANDON.split(' ').slice(1).join('   ') + ' ').every((b, i) => b === seed[i]), 'регистр и пробелы не мешают');
  }

  console.log('\n══ 3. параметры сети — из одного источника ══\n');
  {
    say(VENDOR_NET === SRC_NET, 'копия networks.js в приложении совпадает с src/');
    for (const nk of ['btc-mainnet', 'btc-signet', 'ltc-mainnet', 'ltc-testnet4']) {
      const n = W.libNet(nk), c = NETWORKS[nk];
      say(n.bech32 === c.bech32 && n.pubKeyHash === c.pubKeyHash && n.scriptHash === c.scriptHash, `${nk}: параметры адресов из карточки сети`);
    }
    const w = W.makeWatch(seed, 'btc-signet'), lw = W.makeWatch(seed, 'ltc-testnet4');
    let same = true;
    for (const [wt, nk, ps] of [[w, 'btc-signet', [84, 86, 49, 44]], [lw, 'ltc-testnet4', [84, 49, 44]]])
      for (const p of ps) {
        const sc = Uint8Array.from(Buffer.from(wt.at(p, 0, 0).script, 'hex'));
        const type = btc.OutScript.decode(sc).type;
        if (W.dustFor(type, nk) !== dustThresholdFor(sc, nk)) same = false;
      }
    say(same, 'порог пыли совпадает с transitions.dustThresholdFor (BTC и LTC, все виды)');
    say(W.dustFor('wpkh', 'ltc-testnet4') === 2940n && W.dustFor('wpkh', 'btc-signet') === 294n, 'пыль Litecoin вдесятеро выше');
  }

  console.log('\n══ 4. адрес получателя и сумма ══\n');
  {
    const ok1 = W.decodeTo('tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'.slice(0, 0) + W.makeWatch(seed, 'btc-signet').at(84, 0, 5).address, 'btc-signet');
    say(ok1.type === 'wpkh', 'свой формат сети принимается');
    say(throwsCode(() => W.decodeTo('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'btc-signet'), 'BAD_ADDRESS'), 'адрес основной сети в тестовой — отказ');
    say(throwsCode(() => W.decodeTo('ltc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'btc-mainnet'), 'BAD_ADDRESS'), 'адрес Litecoin для Bitcoin — отказ');
    say(throwsCode(() => W.decodeTo('bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs', 'btc-mainnet'), 'BAD_ADDRESS'), 'неизвестная версия segwit — отказ (такие монеты мог бы забрать кто угодно)');
    say(W.decodeTo('BC1QCR8TE4KR609GCAWUTMRZA0J4XV80JY8Z306FYU', 'btc-mainnet').address === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'заглавный bech32 (QR-код) принимается');
    say(throwsCode(() => W.decodeTo('bc1QCR8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'btc-mainnet'), 'BAD_ADDRESS'), 'смешанный регистр — отказ');
    say(throwsCode(() => W.decodeTo('', 'btc-mainnet'), 'BAD_ADDRESS') && throwsCode(() => W.decodeTo(null, 'btc-mainnet'), 'BAD_ADDRESS'), 'пустой адрес — отказ');
    say(throwsCode(() => W.decodeTo('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLx', 'ltc-mainnet'), 'BAD_ADDRESS'), 'старый P2SH «3…» для Litecoin — отказ (это может быть адрес Bitcoin)');
    say(W.parseAmount('0.001', 'btc-signet') === 100000n && W.parseAmount('1,5', 'btc-signet') === 150000000n && W.parseAmount(' 2 ', 'btc-signet') === 200000000n, 'сумма разбирается точно, без плавающей точки');
    for (const bad of ['0', '0.000000001', '-1', '1e3', '0x10', '', '1.2.3', '21000001'])
      say(throwsCode(() => W.parseAmount(bad, 'btc-signet'), 'BAD_AMOUNT'), `сумма «${bad}» — отказ`);
    say(W.parseAmount('21000001', 'ltc-testnet4') === 2100000100000000n, 'у Litecoin предел 84 млн');
    say(throwsCode(() => W.parseAmount(0.1, 'btc-signet'), 'BAD_AMOUNT'), 'сумма числом (не строкой) — отказ');
  }

  console.log('\n══ 5. перевод: сбор, подпись, проверка по байтам ══\n');
  const NK = 'btc-signet';
  const watch = W.makeWatch(seed, NK);
  const a84 = watch.at(84, 0, 0), a86 = watch.at(86, 0, 1), a49 = watch.at(49, 0, 0), a44 = watch.at(44, 1, 2);
  const P = prevTx([{ script: a84.script, amount: 100000n }, { script: a86.script, amount: 200000n }, { script: a49.script, amount: 300000n }, { script: a44.script, amount: 400000n }]);
  const coin = (i, a, amount, extra = {}) => ({ txid: P.id, vout: i, value: amount, height: 100, purpose: a.purpose, chain: a.chain, index: a.index, prevRaw: P.raw, ...extra });
  const all4 = [coin(0, a84, 100000n), coin(1, a86, 200000n), coin(2, a49, 300000n), coin(3, a44, 400000n)];
  const DEST = W.makeWatch(W.seedFromMnemonic(OTHER), NK).at(84, 0, 0).address;
  const base = { seed, netKey: NK, tip: 200, to: DEST, feeRate: 2, change: { purpose: 84, index: 3 }, rng: () => 0 };
  {
    const r = W.buildSend({ ...base, coins: all4, amount: '0.0095' });
    say(r.sent === '0.0095' && r.to === DEST, 'получатель и сумма — из байтов');
    say(r.inputs === 4, 'взяты все четыре вида монет (84, 86, 49, 44)');
    // Node 18 внутри Electron: своего глобального crypto нет, генератор подключает сам кошелёк.
    say(NO_CRYPTO && OWN_CRYPTO, 'подпись с bc1p… не зависит от глобального crypto');
    const main = fs.readFileSync(path.join(ROOT, 'desktop', 'main.js'), 'utf8').split('\n').filter(l => l && !l.startsWith('//'));
    say(main[0] === "'use strict';" && /^require\('\.\/lib\/webcrypto\.js'\);/.test(main[1]), 'main.js подключает генератор первой строкой', main.slice(0, 2).join(' '));
    for (const [f, strict] of [['vault_engine.js', true], ['setup_signer_child.js', false]]) {
      const head = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vendor', f), 'utf8').slice(0, 200).split('\n').slice(strict ? 1 : 0)[0];
      say(/^if \(!globalThis\.crypto\) globalThis\.crypto = require\('crypto'\)\.webcrypto;$/.test(head), `пакет ${f}: генератор подключён до библиотек`, head);
    }
    say(/^"use strict";\n/.test(fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js'), 'utf8')), 'строгий режим движка действует: директива — первой строкой');
    const ch = r.outputs.find(o => o.kind === 'change');
    say(ch && ch.address === watch.at(84, 1, 3).address && r.changeAddress === ch.address, 'сдача — на свой адрес ветки 1 с нужным номером');
    say(BigInt(r.feeSats) >= BigInt(r.vsize) * 2n && BigInt(r.feeSats) <= BigInt(r.vsize) * 2n + 10n, `комиссия ≈ размер × ставка (${r.feeSats} сат за ${r.vsize} вБ)`);
    say(1000000n - 950000n - BigInt(r.feeSats) === BigInt(ch.sats), 'входы = получатель + сдача + комиссия до сатоши');
    const tx = btc.Transaction.fromRaw(Buffer.from(r.raw, 'hex'));
    say(tx.id === r.txid, 'txid соответствует байтам');
    let rbf = true; for (let i = 0; i < tx.inputsLength; i++) if (tx.getInput(i).sequence !== 0xfffffffd) rbf = false;
    say(rbf, 'все входы с возможностью ускорения (BIP-125)');
    const r2 = W.buildSend({ ...base, coins: all4, amount: '0.0095', rng: () => 1 });
    say(r2.outputs[0].kind === 'change' && r.outputs[0].kind === 'to', 'место сдачи случайное (не выдаёт её)');
    const small = W.buildSend({ ...base, coins: all4, amount: '0.003' });
    say(small.inputs === 1, 'на малую сумму — одна крупная монета, а не все');
  }
  {
    const r = W.buildSend({ ...base, coins: all4, amount: 'max' });
    say(r.outputs.length === 1 && r.outputs[0].kind === 'to', '«всё»: без сдачи');
    say(BigInt(r.sentSats) + BigInt(r.feeSats) === 1000000n, '«всё»: отправлено = сумма − комиссия');
  }
  {
    // Остаток меньше порога пыли уходит в комиссию, а не в выход-пыль.
    const P1 = prevTx([{ script: a84.script, amount: 100000n }], { salt: 7 });
    const one = [{ txid: P1.id, vout: 0, value: 100000n, height: 50, purpose: 84, chain: 0, index: 0, prevRaw: P1.raw }];
    const r = W.buildSend({ ...base, coins: one, amount: '0.00099700', feeRate: 1 });
    say(r.outputs.length === 1 && BigInt(r.feeSats) === 300n, 'остаток-пыль ушёл в комиссию, лишнего выхода нет');
  }
  {
    // Перевод на собственный адрес сдачи: сдача уходит на следующий номер.
    const own = watch.at(84, 1, 3).address;
    const r = W.buildSend({ ...base, coins: [all4[0]], amount: '0.0005', to: own });
    const ch = r.outputs.find(o => o.kind === 'change');
    say(ch && ch.address === watch.at(84, 1, 4).address, 'сдача никогда не совпадает с получателем');
    const far = W.buildSend({ ...base, coins: [all4[0]], amount: '0.0005', change: { purpose: 84, index: 700 }, to: watch.at(84, 1, 19).address });
    say(far.changeAddress === watch.at(84, 1, 18).address, 'и тогда, когда получатель — самый дальний из допустимых адресов сдачи');
  }

  console.log('\n══ 6. обозреватель врёт — отказ ══\n');
  {
    const Q = prevTx([{ script: a84.script, amount: 100000n }], { salt: 9 });
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 100000n, { prevRaw: Q.raw })], amount: '0.0005' }), 'SOURCE_LIED'), 'байты чужой транзакции — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 900000n)], amount: '0.0005' }), 'SOURCE_LIED'), 'завышенная сумма монеты — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 90000n)], amount: '0.0005' }), 'SOURCE_LIED'), 'заниженная сумма монеты — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a86, 100000n)], amount: '0.0005' }), 'SOURCE_LIED'), 'выход не на наш адрес — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(9, a84, 100000n)], amount: '0.0005' }), 'SOURCE_LIED'), 'несуществующий выход — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 100000n, { height: null })], amount: '0.0005' }), 'UNCONFIRMED'), 'неподтверждённая монета не тратится');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 100000n), coin(0, a84, 100000n)], amount: '0.0005' }), 'BAD_UTXO'), 'одна монета дважды — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [coin(0, a84, 100000n, { prevRaw: 'zz' })], amount: '0.0005' }), 'BAD_UTXO'), 'не hex — отказ');
    const CB = prevTx([{ script: a84.script, amount: 5000000000n }], { coinbase: true });
    const cb = { txid: CB.id, vout: 0, value: 5000000000n, height: 150, purpose: 84, chain: 0, index: 0, prevRaw: CB.raw };
    say(throwsCode(() => W.buildSend({ ...base, coins: [cb], amount: '1', tip: 200 }), 'IMMATURE'), 'награда за блок до 100 подтверждений не тратится');
    let mature = null; try { mature = W.buildSend({ ...base, coins: [cb], amount: '1', tip: 249, feeRate: 1 }); } catch (e) { mature = e; }
    say(mature && mature.txid, 'награда за блок после 100 подтверждений тратится', mature && mature.message);
  }

  console.log('\n══ 7. потолки и ошибки ══\n');
  {
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.001', feeRate: 501 }), 'BAD_FEE_RATE'), 'ставка выше 500 сат/вБ — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.001', feeRate: 0.5 }), 'BAD_FEE_RATE'), 'ставка ниже 1 сат/вБ — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.001', feeRate: NaN }), 'BAD_FEE_RATE'), 'ставка не число — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.00001', feeRate: 50 }), 'FEE_TOO_HIGH'), 'комиссия больше 5 % суммы — отказ');
    const BIG = prevTx([{ script: a44.script, amount: 1000000000n }], { salt: 11 });
    const big = [{ txid: BIG.id, vout: 0, value: 1000000000n, height: 50, purpose: 44, chain: 1, index: 2, prevRaw: BIG.raw }];
    say(throwsCode(() => W.buildSend({ ...base, coins: big, amount: '5', feeRate: 500 }), 'FEE_TOO_HIGH'), 'комиссия выше 100 000 сат — отказ (даже если это меньше 5 %)');
    let under = null; try { under = W.buildSend({ ...base, coins: big, amount: '5', feeRate: 300 }); } catch (e) { under = e; }
    say(under && under.txid && BigInt(under.feeSats) < 100000n, 'под потолком — проходит', under && under.message);
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.02' }), 'NO_FUNDS'), 'не хватает средств — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.00000200' }), 'DUST'), 'сумма меньше порога пыли — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: [], amount: '0.001' }), 'NO_FUNDS'), 'нет монет — отказ');
    say(throwsCode(() => W.buildSend({ ...base, coins: all4, amount: '0.001', to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' }), 'BAD_ADDRESS'), 'адрес другой сети — отказ до подписи');
  }

  console.log('\n══ 8. проверка по байтам ловит подмену ══\n');
  {
    const r = W.buildSend({ ...base, coins: all4, amount: '0.0095' });
    const raw = Buffer.from(r.raw, 'hex');
    const picked = all4.map(c => ({ ...c }));
    const ctx = (over) => ({ netKey: NK, picked, to: W.decodeTo(DEST, NK), changeScript: Uint8Array.from(Buffer.from(watch.at(84, 1, 3).script, 'hex')),
      send: 950000n, fee: BigInt(r.feeSats), sumIn: 1000000n, change: watch.at(84, 1, 3), ...over });
    let good = null; try { good = W.verifySend(raw, ctx({})); } catch (e) { good = e; }
    say(good && good.txid === r.txid, 'честная транзакция проходит повторную проверку', good && good.message);
    say(throwsCode(() => W.verifySend(raw, ctx({ to: W.decodeTo(watch.at(84, 0, 9).address, NK) })), 'VERIFY'), 'выход не тому получателю — отказ');
    say(throwsCode(() => W.verifySend(raw, ctx({ send: 950001n })), 'VERIFY'), 'другая сумма получателю — отказ');
    say(throwsCode(() => W.verifySend(raw, ctx({ changeScript: Uint8Array.from(Buffer.from(watch.at(84, 1, 7).script, 'hex')) })), 'VERIFY'), 'сдача не на наш адрес — отказ');
    say(throwsCode(() => W.verifySend(raw, ctx({ fee: BigInt(r.feeSats) + 1n })), 'VERIFY'), 'комиссия не та — отказ');
    say(throwsCode(() => W.verifySend(raw, ctx({ picked: picked.slice(1) })), 'VERIFY'), 'лишний вход — отказ');
  }

  console.log('\n══ 9. обозреватели (поддельная сеть) ══\n');
  const G = NETWORKS['btc-signet'].genesis;
  function fakeNet(routes, log = []) {
    return async (url, opts) => {
      log.push({ url, opts });
      for (const [re, fn] of routes) if (re.test(url)) {
        const r = await fn(url, opts);
        const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
        return { status: r.status || 200, ok: (r.status || 200) < 400, text: async () => body };
      }
      return { status: 404, ok: false, text: async () => 'not found' };
    };
  }
  const genesisRoute = [/\/block-height\/0$/, () => ({ body: G })];
  {
    const log = [];
    const c = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute, [/tip\/height$/, () => ({ body: '1234' })]], log) });
    say(c.sources.length === 2 && SOURCES['btc-signet'].length === 2, 'у Bitcoin два источника');
    say(await c.tip() === 1234, 'высота от источников');
    say(log.every(x => x.opts.redirect === 'error' && x.opts.credentials === 'omit' && x.opts.signal), 'перенаправления запрещены, куки не шлются, есть тайм-аут');
    say(log.every(x => SOURCES['btc-signet'].some(b => x.url.startsWith(b + '/'))), 'запросы только к зашитым адресам');
  }
  {
    const c = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([[/\/block-height\/0$/, () => ({ body: '00'.repeat(32) })], [/tip\/height$/, () => ({ body: '5' })]]) });
    say(await rejects(c.tip(), /ALL_DOWN.*другая сеть/), 'чужой генезис — источник отвергнут');
  }
  {
    let n = 0;
    const c = createChain({ netKey: 'btc-signet', genesis: G, sources: ['https://a.example/api'], wait: async () => {},
      fetch: fakeNet([genesisRoute, [/tip\/height$/, () => (++n < 3 ? { status: 429, body: 'slow down' } : { body: '7' })]]) });
    say(await c.tip() === 7 && n === 3, 'ответ 429 — повтор с паузой');
  }
  {
    const c = createChain({ netKey: 'btc-signet', genesis: G, sources: ['https://a.example/api'], wait: async () => {},
      fetch: fakeNet([genesisRoute, [/tip\/height$/, () => ({ body: 'x'.repeat((1 << 20) + 1) })]]) });
    say(await rejects(c.tip(), /слишком большой/), 'слишком большой ответ — отказ');
    // Источник принял запрос, отдал заголовки и замолчал: срок действует и на чтение тела.
    const stuck = (seen) => async (url, opts) => { seen.push(url);
      if (/block-height/.test(url)) return { status: 200, ok: true, text: async () => G };
      return { status: 200, ok: true, body: { getReader: () => ({ read: () => new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('оборвано по сроку')))), cancel: async () => {} }) } }; };
    const timed = async (label) => {
      const seen = [], t0 = Date.now();
      const c2 = createChain({ netKey: 'btc-signet', genesis: G, sources: ['https://a.example/api'], wait: async () => {}, timeoutMs: 40, fetch: stuck(seen) });
      let guard; const hung = new Promise((r) => { guard = setTimeout(() => r('висит'), 3000); });   // держит процесс: таймер AbortSignal его не держит
      const bad = await Promise.race([rejects(c2.rawTx('ab'.repeat(32)), /NET.*a\.example: не ответил вовремя/), hung]); clearTimeout(guard);
      say(bad === true && seen.length === 4 && Date.now() - t0 < 2500, label, `${bad}, запросов ${seen.length}, ${Date.now() - t0} мс`);
    };
    await timed('источник замолчал посреди ответа — срок, повторы и честная ошибка, а не вечное ожидание');
    const own = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
    try { delete AbortSignal.timeout; say(AbortSignal.timeout === undefined, 'старый телефон: AbortSignal.timeout нет'); await timed('и там срок действует'); }
    finally { Object.defineProperty(AbortSignal, 'timeout', own); }
    say(await rejects(c.address('bc1q/../../x')), 'путь не подставить через адрес');
    say(await rejects(c.rawTx('zz')), 'txid проверяется');
  }
  {
    const addrJson = (tx, f, sp) => ({ chain_stats: { tx_count: tx, funded_txo_sum: f, spent_txo_sum: sp, funded_txo_count: 0, spent_txo_count: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0, funded_txo_count: 0, spent_txo_count: 0 } });
    const c = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute,
      [/mempool.*\/address\/[^/]+$/, () => ({ body: addrJson(1, 500, 0) })],
      [/blockstream.*\/address\/[^/]+$/, () => ({ body: { chain_stats: { tx_count: 'x' } } })]]) });
    const rs = await c.address('tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    say(rs.length === 2 && rs[0].ok && rs[0].value.confirmed === 500n && !rs[1].ok, 'кривой ответ одного источника не ломает другой');
    const f1 = await c.addressFast('tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    say(f1.ok && f1.value.txCount === 1, 'поиск адреса: при сбое одного источника отвечает другой');
    const dead = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute, [/\/address\//, () => ({ status: 503, body: 'x' })]]) });
    say(await rejects(dead.addressFast('tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'), /ALL_DOWN/), 'поиск адреса: все молчат — отказ, а не «адрес пуст»');
    const bad = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute,
      [/\/utxo$/, () => ({ body: [{ txid: 'ab', vout: 0, value: 1, status: { confirmed: true, block_height: 1 } }] })]]) });
    const u = await bad.utxos('tb1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    say(u.every(r => !r.ok), 'монета с неверным txid — ответ отвергнут');
  }
  {
    const c = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute,
      [/mempool.*fees\/recommended$/, () => ({ body: { fastestFee: 5, halfHourFee: 3, hourFee: 2 } })],
      [/blockstream.*fees\/recommended$/, () => ({ status: 404, body: 'no' })],
      [/blockstream.*fee-estimates$/, () => ({ body: { 1: 9.2, 3: 4.1, 6: 0.1 } })]]) });
    const f = await c.feeRates();
    say(f.fast === 10 && f.normal === 5 && f.slow === 2, 'ставка — наибольшая из источников, округлена вверх, не ниже 1');
  }
  {
    const txid = 'ab'.repeat(32);
    const c = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute,
      [/mempool.*\/tx$/, () => ({ body: txid })], [/blockstream.*\/tx$/, () => ({ status: 400, body: 'sendrawtransaction RPC error: txn-already-known' })]]) });
    const r = await c.broadcast('00ff', txid);
    say(r.accepted.length === 2, 'публикация во все источники; «уже известна» — тоже принята');
    const c2 = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute,
      [/\/tx$/, () => ({ status: 400, body: 'bad-txns-inputs-missingorspent' })]]) });
    say(await rejects(c2.broadcast('00ff', txid), /REJECTED.*missingorspent/), 'отказ сети показывается');
    const c3 = createChain({ netKey: 'btc-signet', genesis: G, wait: async () => {}, fetch: fakeNet([genesisRoute, [/\/tx$/, () => ({ body: 'cd'.repeat(32) })]]) });
    say(await rejects(c3.broadcast('00ff', txid), /REJECTED/), 'ответ с чужим txid — не принято');
    let posts = 0;
    const c4 = createChain({ netKey: 'btc-signet', genesis: G, sources: ['https://a.example/api'], wait: async () => {},
      fetch: fakeNet([genesisRoute, [/\/tx$/, () => { posts++; return { status: 503, body: 'down' }; }]]) });
    await rejects(c4.broadcast('00ff', txid));
    say(posts === 1, 'публикация не повторяется вслепую');
  }

  console.log('\n══ 10. сервис: вход, обход, перевод, окно подтверждения ══\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uw-'));
  const backend = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => Buffer.from(b).toString().slice(4) };
  const mkStore = () => createWalletStore({ dir: tmp, backend, platform: 'linux', fileName: 'utxo_wallet.json', addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/ });
  // Поддельная цепь для сервиса: адрес → монеты; источники могут расходиться.
  function fakeChain(map, { second = null, broadcast = null } = {}) {
    const one = (m) => async (addr) => ({ ok: true, value: m[addr] || null });
    const srcs = [map, second || map];
    return {
      sources: ['a', 'b'], txPage: 'https://mempool.space/signet/tx/', calls: { broadcast: [] },
      tip: async () => 300,
      address: async (addr) => srcs.map((m, i) => { const l = m[addr]; return { src: 'ab'[i], ok: true, value: { txCount: l ? 1 : 0, confirmed: l ? l.reduce((s, u) => s + u.value, 0n) : 0n, pending: 0n } }; }),
      addressFast: async (addr) => { const l = map[addr] || (second && second[addr]); return { src: 'a', ok: true, errors: [], value: { txCount: l != null ? 1 : 0, confirmed: 0n, pending: 0n } }; },
      utxos: async (addr) => srcs.map((m, i) => ({ src: 'ab'[i], ok: true, value: (m[addr] || []).map(u => ({ txid: u.txid, vout: u.vout, value: u.value, height: u.height })) })),
      rawTx: async (txid) => { const r = RAW[txid]; if (!r) throw new Error('нет'); return r; },
      feeRates: async () => ({ fast: 3, normal: 2, slow: 1 }),
      broadcast: async function (raw, txid) { this.calls.broadcast.push({ raw, txid }); if (broadcast) return broadcast(raw, txid); return { txid, accepted: ['a', 'b'], errors: [] }; },
    };
  }
  const RAW = { [P.id]: P.raw };
  const M = {};
  // монеты лежат далеко: приём №25 (за первой пачкой из 20) и сдача №3
  const far = watch.at(84, 0, 25), far86 = watch.at(86, 0, 0);
  const P2 = prevTx([{ script: far.script, amount: 500000n }, { script: far86.script, amount: 250000n }], { salt: 3 });
  RAW[P2.id] = P2.raw;
  M[a84.address] = [{ txid: P.id, vout: 0, value: 100000n, height: 100 }];
  M[far.address] = [{ txid: P2.id, vout: 0, value: 500000n, height: 120 }];
  M[far86.address] = [{ txid: P2.id, vout: 1, value: 250000n, height: 120 }];
  // вид 49: использован №0 (монета истрачена — история есть, монет нет) и монета на №15 — за пределом пробы в 10
  const a49used = watch.at(49, 0, 0), a49far = watch.at(49, 0, 15);
  const P3 = prevTx([{ script: a49far.script, amount: 70000n }], { salt: 5 });
  RAW[P3.id] = P3.raw;
  M[a49used.address] = [];
  M[a49far.address] = [{ txid: P3.id, vout: 0, value: 70000n, height: 130 }];
  let answers = [];
  const confirm = async (title, message, detail) => { answers.push({ title, message, detail }); return answers.next !== false; };
  let chainObj = fakeChain(M);
  const svc = createUtxoService({ store: mkStore(), chainFor: () => chainObj, confirm });
  {
    say(svc.status().fingerprint === null, 'до входа кошелька нет');
    say(await rejects(svc.scan({ coin: 'btc' }), /NO_WALLET/), 'обход без входа — отказ');
    const r = await svc.login(ABANDON);
    say(r.fingerprint === '73c5da0a' && r.btc === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'вход: отпечаток и адреса');
    const file = fs.readFileSync(path.join(tmp, 'utxo_wallet.json'), 'utf8');
    say(!file.includes('abandon') && !file.includes(Buffer.from(seed).toString('hex')) && file.includes('73c5da0a'), 'на диске ни фразы, ни открытого сида — только зашифрованное');
    say(answers.length === 0, 'первый вход — без лишних вопросов');
    answers.next = false;
    say(await rejects(svc.login(OTHER), /CANCELLED/) && svc.status().fingerprint === '73c5da0a', 'замена кошелька спрашивает; «Отмена» — старый остаётся');
    answers.next = true; answers.length = 0;
    const pv = await svc.preview(ABANDON);
    say(pv.btc.length === 4 && pv.ltc.length === 3 && pv.btc[3] === '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA', 'проверка фразы показывает первые адреса всех видов');
    const st = svc.status();
    say(st.coins.btc.main.sendOpen === true && st.coins.ltc.main.sendOpen === true, 'отправка в основной сети открыта (MAINNET_RELEASE, решение Creator)');
    const closedSvc = createUtxoService({ store: mkStore(), chainFor: () => chainObj, confirm, release: {} });
    say(closedSvc.status().coins.btc.main.sendOpen === false, 'без записи в таблице выпуска отправка в основной сети закрыта');
    say(await rejects(closedSvc.prepare({ coin: 'btc', mainnet: true, to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', amount: '0.001' }), /MAINNET_BLOCKED/), 'и подготовка в закрытой основной сети — отказ');
  }
  {
    const b = await svc.scan({ coin: 'btc' });
    say(b.confirmed === '0.0092' && b.coins === 4, `обход нашёл монеты за пределом первых 20 адресов, в taproot и в виде 49 за пробой (${b.confirmed})`);
    say(b.receive === watch.at(84, 0, 0).address, 'адрес для получения — всегда один и тот же (первый, вид 84): не «прыгает», его можно запомнить');
    const b3 = await svc.scan({ coin: 'btc', index: 3 });
    say(b3.receive === watch.at(84, 0, 3).address && b3.receiveIndex === 3 && b3.confirmed === b.confirmed, 'дополнительный адрес №3 — по выбору человека, баланс тот же');
    const r2 = await svc.receive({ coin: 'btc', index: 2 });
    say(r2.receive === watch.at(84, 0, 2).address && r2.index === 2, 'адрес по номеру считается без обозревателя');
    say(await rejects(svc.scan({ coin: 'btc', index: 11 }), /BAD_INDEX/) && await rejects(svc.receive({ coin: 'btc', index: -1 }), /BAD_INDEX/)
      && await rejects(svc.receive({ coin: 'btc', index: 1.5 }), /BAD_INDEX/), 'больше 10 дополнительных, отрицательный и дробный номер — отказ');
    say(b.sendOpen === true && b.disagree.length === 0, 'тестовая сеть: отправка открыта, источники согласны');
    // История операций (только чтение): приход на свой адрес, расход наружу, перевод между своими.
    {
      const ext = 'tb1qexternalxxxxxxxxxxxxxxxxxxxxxxxxx', vlt = 'tb1qvaultaddrxxxxxxxxxxxxxxxxxxxxxxxx';
      const TX = {
        [a84.address]: [
          { txid: 'a'.repeat(64), height: 100, time: 1700000000, fee: 200n, vin: [{ addr: ext, value: 100200n }], vout: [{ addr: a84.address, value: 100000n }] },
          { txid: 'b'.repeat(64), height: 290, time: 1700100000, fee: 300n, vin: [{ addr: a84.address, value: 100000n }], vout: [{ addr: vlt, value: 60000n }, { addr: far.address, value: 39700n }] },
        ],
        [far.address]: [
          { txid: 'b'.repeat(64), height: 290, time: 1700100000, fee: 300n, vin: [{ addr: a84.address, value: 100000n }], vout: [{ addr: vlt, value: 60000n }, { addr: far.address, value: 39700n }] },
          { txid: 'c'.repeat(64), height: null, time: null, fee: 150n, vin: [{ addr: far.address, value: 39700n }], vout: [{ addr: far86.address, value: 39550n }] },
        ],
      };
      const calls = [];
      chainObj = { ...fakeChain(M), addressTxs: async (addr) => { calls.push(addr); return { src: 'a', txs: TX[addr] || [], complete: true, errors: [] }; } };
      const h = await svc.history({ coin: 'btc' });
      const by = Object.fromEntries(h.txs.map(t => [t.txid[0], t]));
      say(h.txs.length === 3 && h.complete === true && h.txPage === 'https://mempool.space/signet/tx/' && h.tip === 300,
        'история: три операции, у каждой ссылка на обозреватель', JSON.stringify(h.txs.map(t => [t.txid[0], t.kind, t.amount])));
      say(by.a.kind === 'in' && by.a.amount === '0.001' && by.a.fee === null && by.a.conf === 201 && by.a.from[0] === ext,
        'приход: сумма, подтверждения от высоты, отправитель; комиссию платил не кошелёк');
      say(by.b.kind === 'out' && by.b.amount === '-0.000603' && by.b.fee === '0.000003' && by.b.to.length === 1 && by.b.to[0] === vlt,
        'расход: минус ушедшее наружу (с комиссией), сдача не считается, получатель — чужой адрес (страница узнаёт в нём сейф)');
      say(by.c.kind === 'self' && by.c.conf === 0 && h.txs[0].txid === 'c'.repeat(64), 'между своими адресами — «свой перевод»; неподтверждённая — сверху, 0 подтверждений');
      say(calls.length === h.addresses && calls.includes(a84.address) && !JSON.stringify(h).match(/[0-9a-f]{128}/), 'спрашиваются только адреса из обхода; в ответе нет ни сида, ни ключей');
      chainObj = fakeChain(M);
    }
    const second = JSON.parse(JSON.stringify(M, (k, v) => typeof v === 'bigint' ? v.toString() : v));
    for (const k of Object.keys(second)) second[k] = second[k].map(u => ({ ...u, value: BigInt(u.value) }));
    second[far.address] = [];
    chainObj = fakeChain(M, { second });
    const d = await svc.scan({ coin: 'btc' });
    say(d.confirmed === '0.0042' && d.disagree.includes(far.address), 'монета, которую видит только один источник, не тратится и показана как расхождение');
    // Кошелёк, у которого использованы все адреса до предела обхода: внятный отказ, а не сбой.
    chainObj = { ...fakeChain(M), addressFast: async () => ({ src: 'a', ok: true, errors: [], value: { txCount: 1, confirmed: 0n, pending: 0n } }), utxos: async () => [{ src: 'a', ok: true, value: [] }] };
    say(await rejects(svc.scan({ coin: 'ltc' }), /TOO_MANY.*адрес/), 'использованы все адреса до предела — понятный отказ');
    chainObj = fakeChain(M);
  }
  {
    await svc.scan({ coin: 'btc' });
    say(await rejects(svc.prepare({ coin: 'btc', mainnet: true, to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', amount: '0.001' }), /NO_FUNDS/), 'основная сеть: подготовка идёт по монетам основной сети (тут их нет)');
    say(await rejects(svc.prepare({ coin: 'btc', mainnet: true, to: DEST, amount: '0.001' }), /BAD_ADDRESS|NO_FUNDS/), 'основная сеть: адрес тестовой сети не принимается');
    const p = await svc.prepare({ coin: 'btc', to: DEST, amount: '0.006' });
    say(p.id && p.sent === '0.006' && p.to === DEST && !('raw' in p), 'подготовка: странице — разбор без байтов и без ключей');
    answers.next = false; answers.length = 0;
    say(await rejects(svc.send({ id: p.id }), /CANCELLED/) && chainObj.calls.broadcast.length === 0, '«Отмена» в окне — ничего не опубликовано');
    say(answers[0] && answers[0].detail.includes(DEST) && answers[0].detail.includes('0.006') && answers[0].detail.includes('сдача себе'), 'окно приложения показывает получателя, сумму и все выходы');
    const p2 = await svc.prepare({ coin: 'btc', to: DEST, amount: '0.006' });
    say(await rejects(svc.send({ id: p.id }), /NOT_PREPARED/), 'старая подготовка недействительна после новой');
    answers.next = true;
    const s = await svc.send({ id: p2.id });
    say(s.txid === p2.txid && chainObj.calls.broadcast.length === 1 && chainObj.calls.broadcast[0].txid === p2.txid, 'после «Отправить» опубликована ровно подготовленная транзакция');
    say(await rejects(svc.send({ id: p2.id }), /NOT_PREPARED/) && chainObj.calls.broadcast.length === 1, 'повторная отправка той же подготовки — отказ');
    const p3 = await svc.prepare({ coin: 'btc', to: DEST, amount: 'max', feeRate: 1 });
    say(p3.outputs.length === 1, '«всё» через сервис');
    say(await rejects(svc.prepare({ coin: 'btc', to: DEST, amount: '0.001', feeRate: 9999 }), /BAD_FEE_RATE/), 'ставку со страницы ограничивает кошелёк');
  }
  {
    // Подмена кошелька между подготовкой и отправкой.
    const p = await svc.prepare({ coin: 'btc', to: DEST, amount: '0.001' });
    answers.next = true;
    await svc.login(OTHER);
    say(await rejects(svc.send({ id: p.id }), /NOT_PREPARED|WALLET_CHANGED/), 'кошелёк сменился — старая подготовка не отправится');
    answers.next = false;
    say(await rejects(svc.logout(), /CANCELLED/) && svc.status().fingerprint !== null, 'выход спрашивает подтверждение');
    answers.next = true;
    const r = await svc.logout();
    say(r.removed === true && svc.status().fingerprint === null, 'выход стирает сид из приложения');
  }

  console.log('\n══ 10а. независимый аудит: адрес сейфа, старые монеты, доплата за отмену ══\n');
  {
    const ownStore = () => createWalletStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'uwa-')), backend, platform: 'linux', fileName: 'utxo_wallet.json', addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/ });
    const V = DEST, svcV = createUtxoService({ store: ownStore(), chainFor: () => fakeChain(M), confirm: async () => true, vaultAddresses: () => new Set([V.toLowerCase()]) });
    await svcV.login(ABANDON);
    say(await rejects(svcV.prepare({ coin: 'btc', to: V, amount: '0.001' }), /VAULT_ADDRESS/) && await rejects(svcV.prepare({ coin: 'btc', to: ' ' + V.toUpperCase() + ' ', amount: '0.001' }), /VAULT_ADDRESS/),
      'обычный перевод на адрес своего сейфа — отказ, в любом регистре');
    const c = await svcV.feeCoin({ netKey: 'btc-signet', minSats: 50000n });
    say(c && c.amount === 100000n && c.txid === P.id && Buffer.from(W.libNet ? svcV.feeCoinKey('btc-signet', c) : []).length === 32, 'монета на доплату — наименьшая достаточная');
    say((await svcV.feeCoin({ netKey: 'btc-signet', minSats: 300000n })).amount === 500000n && await svcV.rateFor('btc-signet') === 3, 'нужна крупнее — берётся крупнее; ставка — «быстрая»');
    const old = watch.at(44, 0, 0), P4 = prevTx([{ script: old.script, amount: 400000n }], { salt: 9 }); RAW[P4.id] = P4.raw;
    const onlyOld = createUtxoService({ store: ownStore(), chainFor: () => fakeChain({ [old.address]: [{ txid: P4.id, vout: 0, value: 400000n, height: 130 }] }), confirm: async () => true });
    await onlyOld.login(ABANDON);
    say(await rejects(onlyOld.fundingTx({ netKey: 'btc-signet', to: DEST, amountSats: 200000n }), /FUNDING_LEGACY/), 'сейф из монет на старых адресах не пополняется');
    const mixed = createUtxoService({ store: ownStore(), chainFor: () => fakeChain({ ...M, [old.address]: [{ txid: P4.id, vout: 0, value: 400000n, height: 130 }] }), confirm: async () => true });
    await mixed.login(ABANDON);
    const f = await mixed.fundingTx({ netKey: 'btc-signet', to: DEST, amountSats: 600000n });
    say(!f.raw.includes(Buffer.from(P4.id, 'hex').reverse().toString('hex')) && !f.raw.includes(P4.id), 'есть и те и другие — старые в пополнение не попадают');
    say(await onlyOld.feeCoin({ netKey: 'btc-signet', minSats: 1000n }) === null, 'старые монеты на доплату не берутся');
    const id = (x) => `${x.txid}:${x.vout}`, next = await svcV.feeCoin({ netKey: 'btc-signet', minSats: 50000n, exclude: [id(c)] });
    say(next && id(next) !== id(c) && next.amount > c.amount, 'монета уже отдана другой доплате — берётся следующая', next && id(next));
    const all = []; for (let i = 0, x; i < 20 && (x = await svcV.feeCoin({ netKey: 'btc-signet', minSats: 1n, exclude: all })); i++) all.push(id(x));
    say(all.length > 1 && new Set(all).size === all.length && await svcV.feeCoin({ netKey: 'btc-signet', minSats: 1n, exclude: all }) === null, 'все монеты отданы — второй раз ни одна не предлагается', all.join());
    const A = (p, ch, i) => watch.at(p, ch, i).address, own = (x, nk = 'btc-signet') => svcV.ownsAddress(nk, x);
    say(await own(A(84, 0, 0)) && await own(A(84, 1, 3)) && await own(A(44, 0, 1)) && await own(' ' + A(84, 0, 5).toUpperCase() + ' '), 'свои адреса узнаются: приём, сдача, старый вид, любой регистр');
    say(!(await own(DEST)) && !(await own('')) && !(await own('ltc1qmusor', 'ltc-testnet4')), 'чужой и пустой адрес — не свой');
  }

  console.log('\n══ 11. каналы приложения ══\n');
  {
    const opened = [];
    const seedWindow = { open(onClosed) { opened.push(onClosed); }, close() { const f = opened.pop(); if (f) f(); } };
    const ethStore = createWalletStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'uwe-')), backend, platform: 'linux' });
    const svc2 = createUtxoService({ store: mkStore(), chainFor: () => fakeChain(M), confirm: async () => true });
    const h = createHandlers({ store: ethStore, seeds: seedsMod, confirm: async () => true, seedWindow, utxo: svc2 });
    say(['utxo-status', 'utxo-login', 'utxo-logout', 'utxo-balance', 'utxo-health', 'utxo-prepare', 'utxo-send'].every(c => CHANNELS.includes(c) && typeof h[c] === 'function'), 'каналы utxo-* есть и обслуживаются');
    say(await rejects(h['utxo-login']({ mnemonic: ABANDON }), /не принимается/), 'фразу со страницы вход не принимает');
    say(await rejects(h['utxo-prepare']({ coin: 'btc', to: DEST, amount: '0.001', mnemonic: 'x' }), /не принимается/), 'и подготовка тоже');
    say(await rejects(h['utxo-balance']({ coin: 'eth' }), /btc или ltc/), 'монета проверяется');
    say(await rejects(h['utxo-balance']({ coin: 'btc', mainnet: 'yes' }), /true или false/), 'признак сети проверяется');
    say(await rejects(h['utxo-health']({ coin: 'eth' }), /btc или ltc/), 'значок сети: монета проверяется');
    const hl = await h['utxo-health']({ coin: 'btc', mainnet: false });
    say(hl && hl.ok === true && hl.tip === 300, 'значок сети: обозреватели ответили — номер блока, без входа и ключей', JSON.stringify(hl));
    say(await rejects(h['utxo-prepare']({ coin: 'btc', to: DEST, amount: 0.001 }), /строкой/), 'сумма числом — отказ');
    const login = h['utxo-login']({ lang: 'ru' });
    await new Promise(r => setTimeout(r, 10));
    const task = await h['seedui-task']();
    say(task.kind === 'import-utxo' && task.replaces === null, 'окно фраз открыто для входа в кошелёк BTC/LTC');
    const v = await h['seedui-validate']({ words: ABANDON.split(' ') });
    say(v.ok && v.wallet && v.wallet.fingerprint === '73c5da0a' && v.wallet.btc.length === 4, 'проверка в окне показывает отпечаток и адреса');
    const v15 = await h['seedui-validate']({ words: ('abandon '.repeat(14) + 'address').split(' ') });
    say(v15.ok === true, 'окно входа принимает 15 слов');
    const bad = await h['seedui-validate']({ words: ABANDON.replace('about', 'abandon').split(' ') });
    say(bad.ok === false, 'неверная контрольная сумма видна сразу');
    say(await rejects(h['utxo-login']({}), /Уже идёт работа/), 'второе окно не открывается');
    await h['seedui-submit']({ words: ABANDON.split(' ') });
    const res = await login;
    say(res.fingerprint === '73c5da0a' && res.btc && !JSON.stringify(res).includes('abandon'), 'странице — отпечаток и адреса, фразы нет');
    say((await h['utxo-status']()).fingerprint === '73c5da0a', 'после входа кошелёк виден');
    const v12 = await (async () => { try { await h['seedui-validate']({ words: ABANDON.split(' ') }); return 'open'; } catch (e) { return 'closed'; } })();
    say(v12 === 'closed', 'после входа окно фраз закрыто для запросов');
    const ethTry = h['sw-importWallet']({ walletId: 'main' });
    await new Promise(r => setTimeout(r, 10));
    const v18 = await h['seedui-validate']({ words: ('abandon '.repeat(14) + 'address').split(' ') });
    say(v18.ok === false, 'ключ Ethereum по-прежнему только 12 или 24 слова');
    await h['seedui-cancel'](); await rejects(ethTry);
  }

  console.log('\n══ 12. единое восстановление: одна фраза → Ethereum, Bitcoin, Litecoin ══\n');
  {
    const ETH_ADDR = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';          // m/44'/60'/0'/0/0 фразы abandon…about
    const ETH_KEY = '0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727';
    const mk = () => {
      const opened = [];
      const seedWindow = { open(onClosed) { opened.push(onClosed); }, close() { const f = opened.pop(); if (f) f(); } };
      const asks = [];
      const conf = { answer: true };
      const confirmFn = async (title, message, detail) => { asks.push({ title, message, detail }); return conf.answer; };
      const ethStore = createWalletStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ra-e-')), backend, platform: 'linux' });
      const uStore = createWalletStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ra-u-')), backend, platform: 'linux', fileName: 'utxo_wallet.json', addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/ });
      const svc3 = createUtxoService({ store: uStore, chainFor: () => fakeChain(M), confirm: confirmFn });
      const h = createHandlers({ store: ethStore, seeds: seedsMod, confirm: confirmFn, seedWindow, utxo: svc3 });
      return { h, ethStore, svc3, asks, conf };
    };
    const run = async (r, words) => {
      const p = r.h['seed-restoreAll']({ lang: 'ru' });
      await new Promise(x => setTimeout(x, 10));
      let err = null; try { await r.h['seedui-submit']({ words }); } catch (e) { err = e; }
      if (err) { await r.h['seedui-cancel']().catch(() => {}); }
      let res = null, perr = null; try { res = await p; } catch (e) { perr = e; }
      return { res, err: err || perr };
    };
    {
      const r = mk();
      const p = r.h['seed-restoreAll']({ lang: 'ru' });
      await new Promise(x => setTimeout(x, 10));
      const task = await r.h['seedui-task']();
      say(task.kind === 'restore-all' && task.replacesEth === null && task.replacesUtxo === null, 'окно фраз открыто для единого восстановления');
      const v = await r.h['seedui-validate']({ words: ABANDON.split(' ') });
      say(v.ok && v.eth === ETH_ADDR, 'кошелёк Ethereum по пути m/44\'/60\'/0\'/0/0 (эталон MetaMask)');
      say(v.wallet.btc[0] === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' && v.wallet.ltc.length === 3 && v.wallet.fingerprint === '73c5da0a', 'Bitcoin и Litecoin: адреса всех видов и отпечаток');
      await r.h['seedui-submit']({ words: ABANDON.split(' ') });
      const res = await p;
      say(res.eth === ETH_ADDR && res.fingerprint === '73c5da0a' && res.btc === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' && res.ltc.startsWith('ltc1q'), 'странице — адреса трёх сетей');
      say(!JSON.stringify(res).includes('abandon') && !JSON.stringify(res).includes(ETH_KEY.slice(2)), 'ни фразы, ни ключа в ответе странице');
      say(r.ethStore.list().some(w => w.walletId === 'owner' && w.address === ETH_ADDR) && r.ethStore.getKey('owner') === ETH_KEY, 'ключ кошелька Ethereum записан в хранилище Ethereum и верен');
      say(r.svc3.status().fingerprint === '73c5da0a', 'кошелёк BTC/LTC записан');
      say(!r.ethStore.list().some(w => w.walletId === 'main' || w.walletId === 'recovery'), 'Main и Recovery из фразы НЕ созданы (у каждого своя фраза)');
      say(r.asks.length === 0, 'пустое приложение — без лишних вопросов');
      const b = await r.svc3.scan({ coin: 'btc' });
      say(b.confirmed === '0.0092', 'после восстановления виден баланс BTC');
    }
    {
      const r = mk();
      const p15 = ('abandon '.repeat(14) + 'address').split(' ');
      const x = await run(r, p15);
      say(x.res && /^0x[0-9a-fA-F]{40}$/.test(x.res.eth) && x.res.fingerprint, 'фраза из 15 слов восстанавливает все три сети', x.err && x.err.message);
    }
    {
      const r = mk();
      r.ethStore.put('owner', '0x1111111111111111111111111111111111111111', '0x' + '11'.repeat(32));
      await r.svc3.login(OTHER);
      r.conf.answer = false;
      const x = await run(r, ABANDON.split(' '));
      say(x.err && /Отмен/.test(x.err.message), 'замена существующих кошельков спрашивает');
      say(r.asks.length === 1 && r.asks[0].detail.includes('0x1111') && r.asks[0].detail.includes('73c5da0a'), 'одно окно на обе замены (Ethereum и BTC/LTC)');
      say(r.ethStore.list().find(w => w.walletId === 'owner').address === '0x1111111111111111111111111111111111111111' && r.svc3.status().fingerprint !== '73c5da0a',
        '«Отмена» — не заменено ничего, ни Ethereum, ни BTC/LTC');
      r.conf.answer = true; r.asks.length = 0;
      const y = await run(r, ABANDON.split(' '));
      say(y.res && r.asks.length === 1 && r.ethStore.getKey('owner') === ETH_KEY && r.svc3.status().fingerprint === '73c5da0a', '«Заменить» — заменено всё одним подтверждением');
    }
    {
      const r = mk();
      r.ethStore.put('main', ETH_ADDR, ETH_KEY);
      const x = await run(r, ABANDON.split(' '));
      say(x.err && /^Это фраза ключа «Основной ключ», а не кошелька Ethereum\. /.test(x.err.message) && !r.ethStore.list().some(w => w.walletId === 'owner') && r.svc3.status().fingerprint === null,
        'фраза основного ключа как кошелёк Ethereum — отказ, ничего не записано');
    }
    {
      const r = mk();
      const x = await run(r, ABANDON.replace('about', 'abandon').split(' '));
      say(x.err && /контрольная сумма/.test(x.err.message), 'неверная фраза — понятная ошибка');
      say(await rejects(r.h['seed-restoreAll']({ mnemonic: ABANDON }), /не принимается/), 'фразу со страницы восстановление не принимает');
    }
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
