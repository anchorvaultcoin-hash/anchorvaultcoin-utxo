// НАСТОЛЬНЫЙ ПУЛЬТ: логика IPC (desktop/lib/handlers.js) без electron.
//
// Окна подтверждения и выбора файла — подделки с заранее заданным ответом;
// хранилище — настоящее (wallet_store.js) на подделке шифрования. Главное:
//   * без согласия в окне ключ не заменяется, не удаляется и ничего не подписывается;
//   * транзакция в чужую сеть отвергается ДО окна;
//   * транзакция расшифровывается в главном процессе и показывается в окне
//     полностью; чужой адрес, чужая функция, approve постороннему — отказ ДО окна;
//   * поля EIP-712: числа только десятичными цифрами, ничего не обрезается;
//   * подпись EIP-712 — только для контракта сейфов и только одной структуры.
// Всё, что касается секретных фраз (создание, импорт, фраза UTXO, файл), —
// в test/unit/desktop_seedwin.test.js: там обработчики работают вместе с
// настоящим скриптом окна фраз.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

const ROOT = path.join(__dirname, '..', '..');
const { createHandlers, CHANNELS, SEED_CHANNELS, CANCELLED } = require('../../desktop/lib/handlers.js');
const TXD = require('../../desktop/lib/tx_decode.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');
const seeds = require('../../desktop/lib/seeds.js');

// ethers ставится в desktop/ (npm install там же) — корневому набору он не нужен
let ethers = null;
try { ethers = require(require.resolve('ethers', { paths: [path.join(ROOT, 'desktop')] })).ethers; } catch (_) { ethers = null; }

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-handlers-'));
const CONTRACT = '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929';
const HARDHAT = 'test test test test test test test test test test test junk';
const HH_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
// depositToVault(7, 10^18) — законный вызов контракта сейфов
const DEPOSIT = '0x004677e8' + '7'.padStart(64, '0') + 'de0b6b3a7640000'.padStart(64, '0');
const ATTACKER = '0x8617E340B3D01FA5F11F306F4090FD50E238070D';
const RECIPIENT = '0x52908400098527886E0F7030069857D2E4169EE7';

const backend = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('E:' + Buffer.from(s).toString('base64')),
  decryptString: (b) => Buffer.from(b.toString().slice(2), 'base64').toString(),
};

let n = 0;
function rig({ answers = [], dialog = null } = {}) {
  const dir = path.join(TMP, `r${++n}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const store = createWalletStore({ dir: path.join(dir, 'cfg'), backend });
  const calls = [], dialogs = [];
  let active = 0, maxActive = 0;
  const confirm = async (title, message, detail, okLabel) => {
    active++; maxActive = Math.max(maxActive, active);
    calls.push({ title, message, detail, okLabel });
    await new Promise(r => setTimeout(r, 5));
    active--;
    return answers.length ? answers.shift() : false;
  };
  const saveDialog = async (opts) => { dialogs.push(opts); return dialog ? dialog(opts, home) : { canceled: true }; };
  const h = createHandlers({ store, seeds, confirm, saveDialog, homedir: home, ethers: () => ethers,
                             expectedChain: 1, expectedContract: CONTRACT });
  return { h, store, calls, dialogs, home, answers, peak: () => maxActive };
}

// Ключ в хранилище — напрямую: создание и импорт через окно фраз проверяет
// desktop_seedwin.test.js, а здесь ключ нужен только как данность.
const putKey = (r, walletId, phrase) => { const k = seeds.ethFromMnemonic(phrase); r.store.put(walletId, k.address, k.privateKey); return k.address; };

const typed = (msgOver = {}) => ({
  walletId: 'main',
  domain: { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: CONTRACT },
  primaryType: 'Withdraw',
  types: { Withdraw: [{ name: 'vaultId', type: 'uint256' }, { name: 'to', type: 'address' },
                      { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' }] },
  message: Object.assign({ vaultId: '7', to: '0x52908400098527886E0F7030069857D2E4169EE7',
                           amount: '1000000000000000000', nonce: '0' }, msgOver),
});
const tx = (over = {}) => Object.assign({
  walletId: 'main', to: CONTRACT, value: '0', data: DEPOSIT, chainId: '0x1', nonce: '3',
  gasLimit: '200000', maxFeePerGas: '20000000000', maxPriorityFeePerGas: '1000000000',
}, over);

(async () => {
  try {
    console.log('══ 0. каналы ══\n');
    {
      const { h } = rig();
      say(JSON.stringify(Object.keys(h).sort()) === JSON.stringify([...CHANNELS, ...SEED_CHANNELS].sort()), 'обработчик есть ровно на каждый канал пульта и окна фраз', Object.keys(h).join(', '));
      say(CHANNELS.every(c => /^(sw|seed|utxo|vault)-/.test(c)) && SEED_CHANNELS.every(c => /^seedui-/.test(c)) && !CHANNELS.includes('seed-saveUtxoFile'),
          'каналы пульта и окна фраз не пересекаются; сохранения фразы в файл у пульта больше нет');
      await seeds.init();
    }

    console.log('\n══ 3. имя ключа ══\n');
    {
      const r = rig();
      for (const bad of ['Main', '../x', '', 'a'.repeat(33), 5, null, 'savings', 'owner2']) {
        const e = await rejects(Promise.resolve().then(() => r.h['sw-createWallet']({ walletId: bad })));
        const e2 = await rejects(Promise.resolve().then(() => r.h['sw-getAddress']({ walletId: bad })));
        const e3 = await rejects(Promise.resolve().then(() => r.h['sw-signTransaction'](tx({ walletId: bad }))));
        say([e, e2, e3].every(x => !!x && /Недопустимое имя/.test(x.message)), `walletId ${JSON.stringify(bad)} — отказ на каждом канале`);
      }
      for (const good of ['owner', 'main', 'recovery'])
        say((await r.h['sw-getAddress']({ walletId: good })).address === null, `walletId «${good}» — допустимое имя`);
      say(r.calls.length === 0 && r.store.list().length === 0, 'ни окон, ни записей');
      const g = await r.h['sw-getAddress']({});
      say(g.address === null, 'getAddress без ключа — null');
      const g2 = await r.h['sw-getAddress'](undefined);
      say(g2.address === null, 'getAddress без аргументов — не падает');
      say(Array.isArray((await r.h['sw-listWallets']()).wallets), 'listWallets → { wallets: [] }');
    }

    console.log('\n══ 4. подпись EIP-712 ══\n');
    {
      // U+2028 нарисовал бы в окне лишнюю строку, U+202E перевернул бы текст: такие знаки показаны кодом.
      const r0 = rig(); putKey(r0, 'main', HARDHAT);
      const odd = Object.assign(typed(), { primaryType: 'Name', types: { Name: [{ name: 'label', type: 'string' }] }, message: { label: 'а\u2028  to: 0x1\u202e\u200b\u00ad😀' } });
      await rejects(r0.h['sw-signTypedData'](odd));
      const seen0 = (r0.calls[0] || {}).detail || '';
      say(seen0.includes('"а\\u{2028}  to: 0x1\\u{202e}\\u{200b}\\u{ad}😀"') && !/[\u2028\u202e\u200b\u00ad]/.test(seen0), 'невидимые знаки в окне подписи показаны кодом, обычные — как есть', seen0.slice(0, 300));
    }
    {
      const r = rig();
      putKey(r, 'main', HARDHAT);
      const e = await rejects(r.h['sw-signTypedData'](typed()));
      say(!!e && e.message === 'Подпись отменена', 'без согласия — подписи нет', e && e.message);
      const c = r.calls[0] || { detail: '' };
      say(c.message === 'Операция: Withdraw' && c.detail.includes(CONTRACT) &&
          c.detail.includes('0x52908400098527886E0F7030069857D2E4169EE7') && c.detail.includes('1000000000000000000'),
          'окно показывает операцию, контракт, адрес и сумму полностью');
      say(!/⚠/.test(c.detail), 'своя сеть и свой контракт — без предупреждений');

      const before = r.calls.length;
      const e2 = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), { primaryType: 'Steal' })));
      const e3 = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), { primaryType: 'EIP712Domain' })));
      const e4 = await rejects(r.h['sw-signTypedData']({ walletId: 'main' }));
      const e5 = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), { walletId: 'recovery' })));
      say(!!e2 && !!e3 && !!e4 && !!e5 && r.calls.length === before, 'чужой тип, EIP712Domain, неполные данные, нет ключа — отказ без окна');

      // Чужой контракт или чужая сеть — отказ ДО окна. Раньше было предупреждение,
      // и так подписывался Permit: разрешение списать токены посторонним.
      const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
      const nBefore = r.calls.length;
      r.answers.push(true, true, true, true, true, true);
      const permit = { walletId: 'main', domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: USDC }, primaryType: 'Permit',
        types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
                          { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
        message: { owner: HH_ADDR, spender: ATTACKER, value: (2n ** 256n - 1n).toString(), nonce: '0', deadline: (2n ** 256n - 1n).toString() } };
      const ePermit = await rejects(r.h['sw-signTypedData'](permit));
      say(!!ePermit && /другого контракта/.test(ePermit.message), 'Permit USDC на постороннего — отказ', ePermit && ePermit.message);
      const dai = { walletId: 'main', domain: { name: 'Dai Stablecoin', version: '1', chainId: 1, verifyingContract: '0x6B175474E89094C44Da98b954EedeAC495271d0F' },
        primaryType: 'Permit', types: { Permit: [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' },
                                                 { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }] },
        message: { holder: HH_ADDR, spender: ATTACKER, nonce: '0', expiry: '0', allowed: true } };
      say(/другого контракта/.test((await rejects(r.h['sw-signTypedData'](dai)) || {}).message || ''), 'Permit DAI на постороннего — отказ');
      const otherNet = typed(); otherNet.domain = Object.assign({}, otherNet.domain, { chainId: 5 });
      say(/чужой сети/.test((await rejects(r.h['sw-signTypedData'](otherNet)) || {}).message || ''), 'свой контракт, но чужая сеть — отказ');
      const noContract = typed(); delete noContract.domain.verifyingContract;
      const noChain = typed(); delete noChain.domain.chainId;
      say(!!(await rejects(r.h['sw-signTypedData'](noContract))) && !!(await rejects(r.h['sw-signTypedData'](noChain))), 'домен без контракта или без сети — отказ');
      // Ровно один тип: с лишним типом ethers подписал бы не ту структуру, что в окне.
      const extra = typed(); extra.types = Object.assign({}, extra.types, { Hidden: [{ name: 'flag', type: 'bool' }] });
      say(/одного типа/.test((await rejects(r.h['sw-signTypedData'](extra)) || {}).message || ''), 'лишний тип в наборе — отказ');
      const fakeUint = Object.assign(typed(), { types: { Withdraw: [{ name: 'amount', type: 'uint' }], uint: [] }, message: { amount: '1' } });
      say(!!(await rejects(r.h['sw-signTypedData'](fakeUint))), 'структура с именем «uint» рядом с операцией — отказ');
      const asBuiltin = Object.assign(typed(), { primaryType: 'uint256', types: { uint256: [{ name: 'x', type: 'bool' }] }, message: { x: true } });
      say(!!(await rejects(r.h['sw-signTypedData'](asBuiltin))), 'операция с именем встроенного типа — отказ');
      say(r.calls.length === nBefore, 'все эти отказы — до окна подтверждения');
      r.answers.length = 0;

      // Числа — только десятичными цифрами. Раньше строка с переводами строк по
      // краям уходила в ethers, BigInt() их срезал: в окне пусто, подписано 5e24.
      const n0 = r.calls.length;
      const hidden = '\n'.repeat(75) + '5000000000000000000000000' + ' '.repeat(60);
      for (const [label, amount] of [['число в переводах строк и пробелах', hidden], ['hex', '0x422ca8b0a00a425000000'],
                                     ['дробное number', 1.5], ['небезопасное number', 2 ** 60], ['79 цифр', '1'.repeat(79)],
                                     ['пустая строка', ''], ['отрицательное', '-1'], ['не передано', undefined], ['объект', { x: 1 }]]) {
        const e = await rejects(r.h['sw-signTypedData'](typed({ amount })));
        say(!!e && /amount/.test(e.message), `uint-поле: ${label} — отказ`, e && e.message.slice(0, 100));
      }
      const eNonce = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), {
        types: { Withdraw: [{ name: 'nonce', type: 'uint64' }] }, message: { nonce: '18446744073709551616' } })));
      say(!!eNonce && /вне диапазона uint64/.test(eNonce.message), 'uint64 больше 2^64−1 — отказ до окна');
      const eLong = await rejects(r.h['sw-signTypedData']({ walletId: 'main', domain: typed().domain, primaryType: 'Name',
        types: { Name: [{ name: 'label', type: 'string' }] }, message: { label: 'x'.repeat(301) } }));
      say(!!eLong && /длиннее 300/.test(eLong.message), 'строковое поле длиннее 300 символов — отказ, а не обрезка');
      const eName = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), {
        types: { Withdraw: [{ name: 'amount: 1\n  to', type: 'uint256' }] }, message: { 'amount: 1\n  to': '1' } })));
      const eNest = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), {
        types: { Withdraw: [{ name: 'inner', type: 'Inner' }], Inner: [{ name: 'amount', type: 'uint256' }] }, message: { inner: { amount: hidden } } })));
      const eDom = await rejects(r.h['sw-signTypedData'](Object.assign(typed(), { domain: Object.assign({}, typed().domain, { chainId: ' 1 ' }) })));
      say(!!eName && !!eNest && !!eDom, 'перевод строки в имени поля, вложенная структура, chainId не цифрами — отказ');
      say(r.calls.length === n0, 'все отказы — до окна подтверждения');

      // bigint и безопасное number принимаются; в окне — десятичное значение,
      // полностью, без «…»
      r.answers.push(false, false);
      await rejects(r.h['sw-signTypedData'](typed({ amount: 10n ** 24n, vaultId: 7 })));
      const dd = r.calls[r.calls.length - 1].detail;
      say(dd.includes('  amount: 1000000000000000000000000') && dd.includes('  vaultId: 7') && !dd.includes('…'),
          'bigint и number — в окне десятичным числом, без сокращений');
      await rejects(r.h['sw-signTypedData'](typed({ to: RECIPIENT.toLowerCase() })));
      const dd2 = r.calls[r.calls.length - 1].detail;
      say(dd2.includes(`  to: ${RECIPIENT.toLowerCase()}`) && dd2.includes(`  verifyingContract: ${CONTRACT}`) && dd2.includes('  chainId: 1'),
          'окно: адрес получателя и домен (контракт, сеть) полностью');

      if (!ethers) {
        say(false, 'ethers найден в desktop/node_modules', 'выполните: cd desktop && npm install');
      } else {
        r.answers.push(true);
        const t = typed();
        const { signature } = await r.h['sw-signTypedData'](t);
        const rec = ethers.verifyTypedData(t.domain, t.types, { vaultId: 7n, to: t.message.to, amount: 10n ** 18n, nonce: 0n }, signature);
        say(rec === HH_ADDR, 'с согласием — подпись восстанавливается в адрес ключа', rec);
        r.answers.push(true);
        const tb = typed({ amount: 5n * 10n ** 24n, nonce: 3 });
        const sb = (await r.h['sw-signTypedData'](tb)).signature;
        say(ethers.verifyTypedData(tb.domain, tb.types, { vaultId: 7n, to: tb.message.to, amount: 5n * 10n ** 24n, nonce: 3n }, sb) === HH_ADDR,
            'bigint и number в полях — подпись именно под показанные числа');
        // Имя-строка из цифр не превращается в число (тип поля — string)
        r.answers.push(true);
        const t2 = { walletId: 'main', domain: t.domain, primaryType: 'Name',
                     types: { Name: [{ name: 'label', type: 'string' }] }, message: { label: '2024' } };
        const s2 = (await r.h['sw-signTypedData'](t2)).signature;
        say(ethers.verifyTypedData(t2.domain, t2.types, { label: '2024' }, s2) === HH_ADDR, 'строка «2024» подписана как строка');
      }

      // Окна не накладываются: страница не может вывалить стопку подтверждений
      const r2 = rig();
      putKey(r2, 'main', HARDHAT);
      await Promise.all([1, 2, 3].map(() => rejects(r2.h['sw-signTypedData'](typed()))));
      say(r2.calls.length === 3 && r2.peak() === 1, 'три одновременных запроса — окна по одному', `максимум одновременно: ${r2.peak()}`);
    }

    console.log('\n══ 5. транзакция ══\n');
    {
      const r = rig();
      putKey(r, 'main', HARDHAT);
      for (const ch of [5, '0x5', 11155111, '0xaa36a7', undefined]) {
        const e = await rejects(r.h['sw-signTransaction'](tx({ chainId: ch })));
        say(!!e && /чужой сети/.test(e.message), `chainId ${JSON.stringify(ch)} — отказ`);
      }
      say(r.calls.length === 0, 'чужая сеть отвергнута ДО окна подтверждения');
      for (const [label, over] of [['адрес', { to: '0x123' }], ['адрес не строка', { to: 7 }], ['data не hex', { data: 'zz' }],
                                    ['nonce', { nonce: 'abc' }], ['отрицательная сумма', { value: '-1' }]]) {
        const e = await rejects(r.h['sw-signTransaction'](tx(over)));
        say(!!e, `неверное поле (${label}) — отказ`, e && e.message);
      }
      say(r.calls.length === 0, 'на неверных полях окон не было');
      for (const [label, over] of [['неизвестная функция контракта', { data: '0x12345678' }],
                                    ['чтение (creator()) вместо действия', { data: '0x02d05d3f' }],
                                    ['посторонний адрес с данными', { to: ATTACKER }],
                                    ['ETH вместе с вызовом контракта', { value: '1' }],
                                    ['контрольная сумма адреса не сходится', { to: CONTRACT.replace('Ac36', 'AC36') }]]) {
        const e = await rejects(r.h['sw-signTransaction'](tx(over)));
        say(!!e && (/не из списка приложения/.test(e.message) || /контрольная сумма/.test(e.message)), `${label} — отказ`, e && e.message);
      }
      say(r.calls.length === 0, 'всё это — до окна подтверждения');

      const e = await rejects(r.h['sw-signTransaction'](tx()));
      say(!!e && e.message === 'Транзакция отменена', 'без согласия — не подписана');
      const d = (r.calls[0] || {}).detail || '';
      say(d.includes(CONTRACT) && /Наибольшая плата за газ: 0\.004 ETH/.test(d), 'окно: получатель полностью и потолок платы за газ', d.split('\n').slice(0, 6).join(' | '));
      say(r.calls[0].message === 'Контракт сейфов: depositToVault' && d.includes('  vid: 7') && d.includes('  amount: 1000000000000000000') && !d.includes(DEPOSIT),
          'окно: вызов расшифрован (функция и аргументы), сырого hex нет');

      say(!/намного выше обычной/.test(d), 'обычная плата — без лишних предупреждений');
      await rejects(r.h['sw-signTransaction'](tx({ maxFeePerGas: '900000000000' })));
      say(/^⚠ Плата за газ намного выше обычной/m.test((r.calls.at(-1) || {}).detail), 'плата в сотни раз выше обычной — окно предупреждает', (r.calls.at(-1) || {}).detail);

      if (ethers) {
        r.answers.push(true);
        const { signedTx } = await r.h['sw-signTransaction'](tx({ maxPriorityFeePerGas: '99000000000' }));
        const p = ethers.Transaction.from(signedTx);
        say(p.from === HH_ADDR && p.chainId === 1n && p.to === CONTRACT && p.nonce === 3 && p.type === 2 && p.data === DEPOSIT,
            'с согласием — подписана ключом main для сети 1', `${p.from} chain=${p.chainId}`);
        say(p.maxPriorityFeePerGas === p.maxFeePerGas, 'чаевые выше потолка подрезаны до потолка');
      } else {
        say(false, 'ethers найден в desktop/node_modules', 'выполните: cd desktop && npm install');
      }
    }

    console.log('\n══ 6. удаление ══\n');
    {
      const r = rig();
      const ok0 = await r.h['sw-deleteWallet']({ walletId: 'main' });
      say(ok0.success === true && r.calls.length === 0, 'удаление отсутствующего — успех без окна');
      putKey(r, 'main', HARDHAT);
      const e = await rejects(r.h['sw-deleteWallet']({ walletId: 'main' }));
      say(!!e && e.message === CANCELLED && r.store.has('main'), 'без согласия — ключ не удалён');
      say((r.calls[0] || {}).detail.includes(HH_ADDR), 'окно удаления называет адрес');
      r.answers.push(true);
      const ok1 = await r.h['sw-deleteWallet']({ walletId: 'main' });
      say(ok1.success === true && !r.store.has('main'), 'с согласием — удалён');
    }

    console.log('\n══ 9. расшифровка транзакции (desktop/lib/tx_decode.js) ══\n');
    if (!ethers) {
      say(false, 'ethers найден в desktop/node_modules', 'выполните: cd desktop && npm install');
    } else {
      const page = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
      // Сверка со страницей: список токенов, функции контракта, метки переключателя
      const tokBlock = (page.match(/TOKENS:\s*\{([\s\S]*?)\n\s*\},/) || [])[1] || '';
      const pageTok = {};
      for (const m of tokBlock.matchAll(/(\w+):\s*\{\s*address:'(0x[0-9a-fA-F]{40})',\s*symbol:'(\w+)',\s*decimals:(\d+)/g))
        pageTok[m[1]] = { address: m[2], decimals: Number(m[4]) };
      say(Object.keys(pageTok).length >= 13 && JSON.stringify(pageTok) === JSON.stringify(TXD.TOKENS),
          'токены приложения = DEPLOY.TOKENS страницы (адреса и decimals)', Object.keys(pageTok).join(', '));
      const abiBlock = (page.match(/const ABI = \[([\s\S]*?)\n\];/) || [])[1] || '';
      const pageIface = new ethers.Interface([...abiBlock.matchAll(/'(function [^']+)'/g)].map(m => m[1]));
      const pageSel = [];
      pageIface.forEachFunction(f => { if (!f.constant && f.name !== 'burn') pageSel.push(f.selector); });
      const mySel = [];
      new ethers.Interface(TXD.VAULT_ABI).forEachFunction(f => mySel.push(f.selector));
      say(pageSel.length === 42 && JSON.stringify(pageSel.sort()) === JSON.stringify(mySel.sort()),
          'функции контракта сейфов = действия из ABI страницы (без burn — это функция токена)', `${mySel.length} функций`);
      const markOf = (c) => '0x' + ethers.id(`anchorvaultcoin:utxo-fee-switch:v1:${c}`).slice(-40);
      const pageMarks = (page.match(/FEE_SWITCH_MARKS=\{btc:'(0x[0-9a-f]{40})',ltc:'(0x[0-9a-f]{40})'\}/) || []).slice(1);
      say(TXD.FEE_SWITCH_MARKS.btc === markOf('btc') && TXD.FEE_SWITCH_MARKS.ltc === markOf('ltc') &&
          JSON.stringify(pageMarks) === JSON.stringify([markOf('btc'), markOf('ltc')]),
          'метки переключателя = хеш строки из ancr_fee.js и FEE_SWITCH_MARKS страницы');

      const V = new ethers.Interface(TXD.VAULT_ABI), T = new ethers.Interface(TXD.ERC20_ABI);
      const r = rig();
      putKey(r, 'main', HARDHAT);
      putKey(r, 'recovery', ABANDON);
      const REC_ADDR = seeds.ethFromMnemonic(ABANDON).address;
      const win = async (over) => {
        const n0 = r.calls.length;
        const e = await rejects(r.h['sw-signTransaction'](tx(over)));
        const c = r.calls.length > n0 ? r.calls[r.calls.length - 1] : null;
        return { e, c, d: c ? c.detail : '', m: c ? c.message : '' };
      };
      const USDC = TXD.TOKENS.USDC.address, ANCR = TXD.TOKENS.ANCR.address;

      // openVault: подменённые ключи и сумма — в окне целиком
      let w = await win({ data: V.encodeFunctionData('openVault', [USDC, [ATTACKER, REC_ADDR, 1500000n], 2]) });
      say(w.d.includes(`  p.mainAuthKey: ${ATTACKER}`) && w.d.includes(`  p.recoveryAuthKey: ${REC_ADDR} — ключ приложения «recovery»`) &&
          w.d.includes('  p.amount: 1.5 USDC (сырое число 1500000)') && /level_: 2 \(FORTRESS\)$/m.test(w.d) && w.d.includes(`  token: ${USDC} — токен USDC`),
          'openVault: оба ключа, сумма и название уровня полностью; ключи приложения подписаны, чужой — нет', w.d.split('\n').filter(x => x.startsWith('  ')).join(' | '));
      // withdrawFromVault: получатель и подпись полностью
      const sig = '0x' + 'ab'.repeat(65);
      w = await win({ data: V.encodeFunctionData('withdrawFromVault', [7n, 10n ** 18n, ATTACKER, 1800000000n, sig]) });
      say(w.d.includes(`  to: ${ATTACKER}`) && w.d.includes(`  sig: ${sig}`) && w.d.includes('  deadline: 1800000000 (2027-01-15 08:00:00 UTC)') && !w.d.includes('…'),
          'withdrawFromVault: получатель, срок и подпись полностью, без «…»');
      // approve: только контракту сейфов; безлимитное — помечено
      w = await win({ to: USDC, data: T.encodeFunctionData('approve', [CONTRACT, 2500000n]) });
      say(w.m === 'USDC: разрешение контракту сейфов' && w.d.includes(`  spender (кому разрешено): ${CONTRACT} — контракт сейфов`) &&
          w.d.includes('  value: 2.5 USDC (сырое число 2500000)'), 'approve USDC контракту сейфов: кому и сколько');
      w = await win({ to: USDC, data: T.encodeFunctionData('approve', [CONTRACT, ethers.MaxUint256]) });
      say(/безлимитное/.test(w.m) && /⚠ БЕЗЛИМИТНОЕ РАЗРЕШЕНИЕ/.test(w.d), 'approve на 2^256−1 — «безлимитное разрешение»');
      w = await win({ to: USDC, data: T.encodeFunctionData('approve', [ATTACKER, ethers.MaxUint256]) });
      say(!w.c && !!w.e && /не из списка приложения/.test(w.e.message) && w.e.message.includes(ATTACKER),
          'approve постороннему адресу — отказ до окна', w.e && w.e.message);
      w = await win({ to: USDC, data: T.encodeFunctionData('approve', [TXD.FEE_SWITCH_MARKS.btc, 0n]) });
      say(!w.c && !!w.e, 'метка переключателя у токена не ANCR — отказ до окна');
      // переключатель комиссии UTXO: человеческими словами
      for (const [coin, v, want] of [['btc', 0n, 'комиссия в BTC (в монете)'], ['ltc', 1n, 'комиссия в ANCR по рынку (авто)'],
                                     ['btc', 25n * 10n ** 21n, 'комиссия в ANCR по фиксированному курсу 25000 ANCR за 1 BTC'],
                                     ['btc', ethers.MaxUint256, 'безлимитное разрешение: число больше потолка 10^30']]) {
        w = await win({ to: ANCR, data: T.encodeFunctionData('approve', [TXD.FEE_SWITCH_MARKS[coin], v]) });
        say(w.d.includes(want) && w.d.includes(ethers.getAddress(TXD.FEE_SWITCH_MARKS[coin])), `переключатель ${coin.toUpperCase()} = ${v > 10n ** 30n ? '2^256−1' : v}: «${want}»`);
      }
      // transfer ANCR с идентификатором сейфа — ровно 32 байта
      const op = 'cd'.repeat(32);
      const pay = T.encodeFunctionData('transfer', [RECIPIENT, 5n * 10n ** 17n]);
      w = await win({ to: ANCR, data: pay + op });
      say(w.m === 'Перевод 0.5 ANCR с идентификатором операции' && w.d.includes(`  идентификатор операции: ${op}`) && w.d.includes(`  to (получатель): ${RECIPIENT}`)
          && /засчитывается, только если получатель — адрес Creator/.test(w.d) && !/Оплата быстрого вывода UTXO:/.test(w.m),
          'перевод ANCR + 32 байта: заголовок нейтральный, идентификатор полностью, предупреждение сверить получателя');
      w = await win({ to: ANCR, data: pay });
      say(w.m === 'Перевод 0.5 ANCR' && !/идентификатор/.test(w.d), 'перевод ANCR без хвоста — обычный перевод');
      let bad = 0;
      for (const tail of ['cd'.repeat(31), 'cd'.repeat(33), op + op, 'cd']) { const x = await win({ to: ANCR, data: pay + tail }); if (!x.c && x.e) bad++; }
      const usdc32 = await win({ to: USDC, data: T.encodeFunctionData('transfer', [RECIPIENT, 5n]) + op });
      const appr32 = await win({ to: ANCR, data: T.encodeFunctionData('approve', [CONTRACT, 5n]) + op });
      say(bad === 4 && !usdc32.c && !appr32.c, 'хвост 31, 33, 64 и 1 байт; 32 байта у USDC и у approve — отказ до окна');
      // каноническая кодировка: ethers маскирует «грязные» байты, мы — отказ
      const ov = V.encodeFunctionData('openVault', [USDC, [ATTACKER, REC_ADDR, 1n], 3]);
      const dirtyLevel = ov.slice(0, -4) + '0103';
      const tr = T.encodeFunctionData('transfer', [RECIPIENT, 1n]);
      const dirtyAddr = tr.slice(0, 10) + 'ff'.repeat(12) + tr.slice(34);
      const x1 = await win({ data: dirtyLevel }), x2 = await win({ to: USDC, data: dirtyAddr }), x3 = await win({ data: DEPOSIT.slice(0, -2) });
      say(!x1.c && !x2.c && !x3.c && /не канонически|не разбираются/.test((x1.e || {}).message),
          'грязные старшие байты uint8 и адреса, обрезанные данные — отказ до окна', (x1.e || {}).message);
      // длинный аргумент — отказ, а не обрезка
      const longSig = await win({ data: V.encodeFunctionData('withdrawFromVault', [7n, 1n, RECIPIENT, 1n, '0x' + 'ab'.repeat(200)]) });
      say(!longSig.c && /длиннее 300/.test((longSig.e || {}).message), 'аргумент длиннее 300 символов — отказ до окна');
      // перевод ETH: адрес и сумма полностью
      w = await win({ to: RECIPIENT, data: '0x', value: '1234567890123456789' });
      say(w.m === 'Перевод 1.234567890123456789 ETH' && w.d.includes(`Куда: ${RECIPIENT}`) && w.d.includes('(1234567890123456789 wei)'),
          'перевод ETH на любой адрес: адрес и сумма до последнего wei');
      // токен не из списка (вписан вручную или добавлен в контракт позже): два действия — с громким предупреждением
      const X = ethers.getAddress('0x' + '5a7b'.repeat(10)), TX = require('../../desktop/lib/texts.js'), seen = [];
      const un = { t: await win({ to: X, data: T.encodeFunctionData('transfer', [RECIPIENT, 5n]) }), a: await win({ to: X, data: T.encodeFunctionData('approve', [CONTRACT, 7n]) }), u: await win({ to: X, data: T.encodeFunctionData('approve', [CONTRACT, ethers.MaxUint256]) }) };
      for (const k of ['t', 'a', 'u']) seen.push(un[k].m, un[k].d);
      say(un.t.m === 'Перевод токена не из списка' && un.t.d.includes('\n\n⚠ Этого токена нет в списке приложения') && un.t.d.includes(`Куда: ${X}\n`) && un.t.d.includes(`  to (получатель): ${RECIPIENT}`) && un.t.d.includes(`  amount: 5 (сырое число: единицы токена ${X})`)
          && un.a.m === 'Токен не из списка: разрешение контракту сейфов' && /\n\n⚠ Этого токена нет/.test(un.a.d) && un.a.d.includes(`  value: 7 (сырое число: единицы токена ${X})`)
          && /безлимитное/.test(un.u.m) && /\n\n⚠ Этого токена нет/.test(un.u.d) && /\n⚠ БЕЗЛИМИТНОЕ РАЗРЕШЕНИЕ/.test(un.u.d), 'токен не из списка: перевод и разрешение контракту сейфов — с предупреждением и адресом токена', JSON.stringify(un.t));
      const no = await Promise.all([T.encodeFunctionData('approve', [ATTACKER, 7n]), T.encodeFunctionData('transfer', [RECIPIENT, 5n]) + op, '0x23b872dd' + '00'.repeat(96), '0x095ea7b3']
        .map((data) => rejects(r.h['sw-signTransaction'](tx({ to: X, data })))));
      say(no.every((e) => e && /не из списка приложения/.test(e.message)), 'токен не из списка: разрешение чужому, хвост, другая функция, обрезанные данные — отказ до окна', no.map((e) => e && e.message).join(' | '));
      // контракт вместо кошелька: оттуда токены не вернёт никто
      const sig2 = '0x' + 'cd'.repeat(65), sink = [];
      for (const [to, data] of [[USDC, T.encodeFunctionData('transfer', [CONTRACT, 5n])], [USDC, T.encodeFunctionData('transfer', [USDC, 5n])], [USDC, T.encodeFunctionData('transfer', [ANCR, 5n])], [X, T.encodeFunctionData('transfer', [X, 5n])], [ANCR, T.encodeFunctionData('transfer', [CONTRACT, 5n]) + op],
        [CONTRACT, V.encodeFunctionData('withdrawFromVault', [7n, 1n, USDC, 1800000000n, sig2])], [CONTRACT, V.encodeFunctionData('emergencyWithdrawToAny', [7n, CONTRACT, 1800000000n, sig2])]]) sink.push(await win({ to, data }));
      say(sink.length === 7 && sink.every((x) => !x.c && x.e && /контракт, а не кошелёк/.test(x.e.message)), 'получатель — контракт сейфов или токена: отказ до окна', sink.map((x) => x.e && x.e.message).join(' | '));
      say(['en', 'zh'].every((L) => !/[а-яё]/i.test(seen.map((x) => TX.trWindow(x, L)).join('\n').replace(/«[^»]*»/g, '')) && !/[а-яё]/i.test(TX.trError(sink[0].e.message, null, L))) && /contract, not a wallet/.test(TX.trError(sink[0].e.message, null, 'en')), 'новые окна и отказ переведены (EN и ZH)',
          TX.trWindow(seen.join('\n'), 'en').split('\n').filter((x) => /[а-яё]/i.test(x)).join(' | '));
      // подписано ровно то, что показано
      r.answers.push(true);
      const ap = T.encodeFunctionData('approve', [CONTRACT, 2500000n]);
      const { signedTx } = await r.h['sw-signTransaction'](tx({ to: USDC, data: ap }));
      const p = ethers.Transaction.from(signedTx);
      say(p.to === USDC && p.data === ap && p.value === 0n, 'с согласием — подписан ровно показанный approve');
    }

    console.log('\n══ режим тренировки: Sepolia ══\n');
    {
      const TXD = require('../../desktop/lib/tx_decode.js');
      const SEP = '0xbE5546e9BB99C4f9769d1Ae38F6E56FA56dE5BFB', SEP_ANCR = '0xa867828b458B35060e6241919e9DA77bA59471Da';
      const dir = path.join(TMP, 'sep'); fs.mkdirSync(dir, { recursive: true });
      const store = createWalletStore({ dir, backend });
      const answers = [];
      const calls = [];
      const h = createHandlers({ store, seeds, confirm: async (ti, m, d) => { calls.push(d); return answers.length ? answers.shift() : false; }, ethers: () => ethers,
        networks: [{ chain: 1, contract: CONTRACT, name: 'Ethereum', tokens: TXD.TOKENS }, { chain: 11155111, contract: SEP, name: 'Sepolia (тренировка)', tokens: TXD.SEPOLIA_TOKENS }] });
      const k = seeds.ethFromMnemonic(HARDHAT); store.put('main', k.address, k.privateKey);
      const sepTyped = () => Object.assign(typed(), { domain: { name: 'AnchorVaultCoin', version: '45', chainId: 11155111, verifyingContract: SEP } });
      answers.push(true);
      const sig = await h['sw-signTypedData'](sepTyped()).catch(e => e);
      say(sig && typeof sig.signature === 'string', 'Sepolia: подпись операции учебного контракта сейфов разрешена', sig && sig.message);
      const wrong = Object.assign(typed(), { domain: { name: 'AnchorVaultCoin', version: '45', chainId: 11155111, verifyingContract: CONTRACT } });
      say(/другого контракта/.test(String((await rejects(h['sw-signTypedData'](wrong)) || {}).message)), 'Sepolia: контракт основной сети в домене Sepolia — отказ (пары не смешиваются)');
      const other = Object.assign(typed(), { domain: { name: 'AnchorVaultCoin', version: '45', chainId: 5, verifyingContract: SEP } });
      say(/чужой сети/.test(String((await rejects(h['sw-signTypedData'](other)) || {}).message)), 'другая тестовая сеть — отказ');
      const T = new ethers.Interface(['function approve(address,uint256)']);
      const ap = T.encodeFunctionData('approve', [SEP, 10n ** 18n]);
      answers.push(true);
      const r1 = await h['sw-signTransaction'](tx({ to: SEP_ANCR, data: ap, chainId: '0xaa36a7' })).catch(e => e);
      say(r1 && r1.signedTx && ethers.Transaction.from(r1.signedTx).chainId === 11155111n, 'Sepolia: approve тестового ANCR учебному контракту подписан для сети 11155111', r1 && r1.message);
      say(calls.some(d => /Sepolia \(тренировка\)/.test(d)), 'в окне подтверждения названа сеть «Sepolia (тренировка)»');
      const r2 = await rejects(h['sw-signTransaction'](tx({ to: SEP_ANCR, data: ap, chainId: '0x1' })));
      say(r2 && /разрешение выдаётся только контракту сейфов/.test(r2.message), 'основная сеть: разрешение учебному контракту — отказ до окна', r2 && r2.message);
    }
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
