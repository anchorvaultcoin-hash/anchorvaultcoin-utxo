// Аварийный адрес и сторож против чужой программы на том же компьютере и против чужого кода в странице.
// Сейф создаётся НАСТОЯЩИМ движком (подписи, цепочка, аварийные переводы); сеть и кошелёк — подставные.
//  * адрес, вписанный в файл мимо приложения, не используется, пока человек не сверит его в окне;
//  * окно пополнения показывает тот самый адрес, на который подписан аварийный перевод;
//  * страница не может передать свой аварийный адрес;
//  * файл на диске не может поставить сторожа на паузу.
'use strict';
require('../finish.js');
require('../both_kinds.js')(__filename);
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const E = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js'));
const W = require(path.join(ROOT, 'desktop', 'lib', 'utxo_wallet.js'));
const { createWalletStore } = require(path.join(ROOT, 'desktop', 'lib', 'wallet_store.js'));
const { createVaultService } = require(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'));
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const fileHelper = require('../vault_file_helper.js');
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };
const NK = 'btc-signet', NET = E.networks.NETWORKS[NK], BTC = { coin: 'btc', mainnet: false };

(async () => {
  await W.init();
  const child = path.join(ROOT, 'desktop', 'lib', 'vendor', 'setup_signer_child.js');
  E.setupSigner.configureSpawn({ script: child, env: null });
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-rhard-'));
  const vaults = path.join(dir, 'utxo-vaults'), file = path.join(vaults, NK, 'reserve-address.json');
  const addr = () => E.btc.p2wpkh(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true), NET).address;

  // кошелёк: одна монета, пополнение собирает настоящий buildSend
  const seed = W.seedFromMnemonic(E.keys.newMnemonic(12)), mine = W.makeWatch(seed, NK).at(84, 0, 0);
  // прошлая транзакция с одной монетой на наш адрес — сырые байты (без свидетелей)
  const scr = Buffer.from(mine.script, 'hex'), val = Buffer.alloc(8); val.writeBigUInt64LE(2900000n);
  const prevRaw = Buffer.concat([Buffer.from('0200000001' + '11'.repeat(32) + '00000000' + '0151' + 'ffffffff' + '01', 'hex'), val, Buffer.from([scr.length]), scr, Buffer.alloc(4)]).toString('hex');
  const prev = E.btc.Transaction.fromRaw(E.hex.decode(prevRaw), { allowUnknownInputs: true, disableScriptCheck: true });
  const wallet = {
    async fundingTx({ to, amountSats }) {
      const b = W.buildSend({ seed, netKey: NK, coins: [{ txid: prev.id, vout: 0, value: 2900000n, height: 100, purpose: 84, chain: 0, index: 0, prevRaw }],
        tip: 200, to, amount: W.fmt(amountSats), feeRate: 2, rbf: false });
      return { txid: b.txid, vout: b.toVout, amount: BigInt(b.sentSats), raw: b.raw, preview: b };
    },
    async publishRaw(netKey, raw, txid) { return { txid }; },
  };
  const backend = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('p:' + s), decryptString: (b) => b.toString().slice(2) };
  const keyStore = createWalletStore({ dir, backend, platform: 'test', fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
  // узел: переход уровня 0 виден в сети — «вывод начал кто-то другой»
  let bundle = null; const sent = [];
  const rpc = async (m, p) => {
    if (m === 'gettxout') return bundle && p[0] === bundle.presigned.chain.levels[0].transition.txid && !sent.length ? { confirmations: 1, value: 0.01 } : null;
    if (m === 'help') return 'help: unknown command';
    if (m === 'sendrawtransaction') { sent.push(p[0]); return bundle.presigned.chain.levels[0].cancel.txid; }
    if (m === 'getmempoolentry' && sent.length) return {};
    throw new Error('Transaction not in mempool');
  };
  let answer = () => true; const asks = [];
  const make = () => createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: vaults, keyStore, wallet, engine: E, showPhrases: async () => {},
    rpcsFor: () => [(m, p) => rpc(m, p), (m, p) => rpc(m, p)],
    confirm: async (title, message, detail, button) => { const a = { title, message, detail, button }; asks.push(a); return answer(a); } });
  let svc = make();
  const create = (x = {}) => svc.create({ ...BTC, level: 'SAFE', amount: '0.01', ...x });
  const CHECK = 'Проверьте аварийный адрес', FUND = 'Пополнение сейфа';
  const paidTo = (id) => { const R = fileHelper(vaults, keyStore).read(NK, id, 'reserve.json');
    return E.btc.Address(NET).encode(E.btc.OutScript.decode(E.btc.Transaction.fromRaw(E.hex.decode(R.levels[0].raw), { allowUnknownOutputs: true }).getOutput(0).script)); };

  const good = addr(), evil = addr(), next = addr();
  await svc.setReserveAddress({ ...BTC, address: good });
  say((await svc.reserveAddress(BTC)).verified === true, 'адрес, заданный через окно, — с верной печатью');
  asks.length = 0;
  const v1 = await create();
  const fund = asks.find((a) => a.title === FUND);
  say(asks.length === 1 && fund.detail.includes(`Аварийный адрес: ${good}`) && paidTo(v1.id) === good, 'окно пополнения показывает адрес, на который подписан аварийный перевод; лишних окон нет', JSON.stringify(asks.map((a) => a.title)));

  // ── подмена файла ──
  const sealed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const forge = (o) => fs.writeFileSync(file, JSON.stringify(o));
  const refuse = async (o, label) => {
    forge(o); asks.length = 0; answer = (a) => a.title !== CHECK;
    const before = (await svc.list()).length, c = await code(create);
    say(c === 'RESERVE_UNVERIFIED' && asks.length === 1 && asks[0].title === CHECK && asks[0].detail.includes(evil) && (await svc.list()).length === before && (await svc.reserveAddress(BTC)).verified === false,
      label, `${c} ${JSON.stringify(asks.map((a) => a.title))}`);
    answer = () => true;
  };
  await refuse({ ...sealed, address: evil }, 'в файл вписан чужой адрес — приложение переспрашивает, сейф не создаётся');
  await refuse({ address: evil, setAt: 1 }, 'чужой адрес без печати — то же');
  await refuse({ ...sealed, pending: { address: evil, at: 1, unlocksAt: 2 } }, '«7 дней уже прошли», вписанные в файл, — то же');
  forge({ address: good, setAt: 1, pending: { address: evil, at: 1, unlocksAt: Date.now() + 1e6 } });
  asks.length = 0; await create();
  const after = await svc.reserveAddress(BTC);
  say(asks[0].title === CHECK && after.verified && after.address === good && after.pending === null, 'файл прежней версии: человек сверил адрес один раз; подложенная смена вместе с ним НЕ узаконена', JSON.stringify(after));
  const ltcFile = path.join(vaults, 'ltc-testnet4', 'reserve-address.json');
  fs.mkdirSync(path.dirname(ltcFile), { recursive: true }); fs.copyFileSync(file, ltcFile);
  say((await svc.reserveAddress({ coin: 'ltc', mainnet: false })).verified === false, 'печать одной сети в другой не действует');

  // ── новый адрес вместо подменённого, обычная смена — по-прежнему 7 дней ──
  forge({ address: evil, setAt: 1 });
  let s = await svc.setReserveAddress({ ...BTC, address: good });
  say(s.address === good && s.verified && !s.pending, 'вместо подменённого адреса человек задаёт свой сразу');
  s = await svc.setReserveAddress({ ...BTC, address: next });
  say(s.address === good && s.pending && s.pending.address === next, 'проверенный адрес меняется, как раньше, через 7 дней');
  await svc.cancelReserveAddress(BTC);

  // ── страница ──
  const h = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'handlers.js'), 'utf8'), b = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
  const { createHandlers } = require(path.join(ROOT, 'desktop', 'lib', 'handlers.js'));
  let passed = null;
  try {
    const H = createHandlers({ store: { list: () => [] }, seeds: {}, utxo: {}, vault: { create: async (a) => { passed = a; return {}; } }, confirm: async () => true,
      saveDialog: async () => ({}), seedWindow: {}, ethers: () => ({}), homedir: dir });
    const c = await code(() => (H.handlers || H)['vault-create']({ ...BTC, level: 'SAFE', amount: '0.01', reserve: evil }));
    say(/Аварийный адрес/.test(String(c)) && passed === null, 'компьютер: страница передала свой аварийный адрес — отказ', String(c));
    await (H.handlers || H)['vault-create']({ ...BTC, level: 'SAFE', amount: '0.01' });
    say(passed && !('reserve' in passed), 'обычное создание сейфа работает, адрес сервис берёт сам');
  } catch (e) { say(false, 'каналы приложения', e.message); }
  say(!/reserve: a\.reserve/.test(h) && !/reserve: a\.reserve/.test(b) && /if \(a\.reserve !== undefined && a\.reserve !== null\) throw/.test(b), 'телефон: то же');

  // ── сторож ──
  const vdir = path.join(vaults, NK, v1.id);
  for (const at of [Date.now(), 9e15]) {
    for (const x of await svc.list()) if (x.id !== v1.id) keyStore.remove('v' + x.id);
    bundle = fileHelper(vaults, keyStore).read(NK, v1.id, 'bundle.json'); sent.length = 0;
    fs.writeFileSync(path.join(vdir, 'reserve-hold.json'), JSON.stringify({ at }));
    svc = make();
    const r = await svc.watchAll();
    say(sent.length >= 1 && r.events.some((e) => e.kind === 'cancel-published'), `подложенный файл паузы (${at === 9e15 ? 'дата из будущего' : 'только что'}) сторожа не глушит: чужой вывод отменён`, JSON.stringify(r.events));
  }

  // ── сайт, через который публикует кошелёк, молчит: перевод сейфа уходит через остальные источники сети ──
  {
    const got = [], cancelRaw = bundle.presigned.chain.levels[0].cancel.raw, cancelId = bundle.presigned.chain.levels[0].cancel.txid;
    const other = (fn) => Object.assign(async (m, p) => { if (m !== 'sendrawtransaction') return rpc(m, p); got.push(p[0]); return fn(p[0]); }, { witness: true });
    const press = async (walletUp, fn) => {
      got.length = 0; sent.length = 0;
      const s2 = createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: vaults, keyStore, engine: E, showPhrases: async () => {}, confirm: async () => true, rpcsFor: () => [rpc, rpc, other(fn)],
        wallet: { ...wallet, async publishRaw(netKey, raw, txid) { if (!walletUp) throw new Error('сайт: нет связи'); return { txid }; } } });
      let timer; const late = new Promise((r) => { timer = setTimeout(() => r({ late: true }), 3000); });
      const res = await Promise.race([s2.cancel({ id: v1.id }).catch((e) => ({ code: e.code, message: e.message })), late]); clearTimeout(timer); return res;
    };
    let r = await press(false, () => cancelId);
    say(r.txid === cancelId && got.join() === cancelRaw, 'сайт недоступен — отмена кнопкой уходит через другой источник', JSON.stringify(r));
    r = await press(false, () => { throw new Error('Transaction with hash x already exists.'); });
    say(r.txid === cancelId, 'другой источник её уже знает — тоже успех', JSON.stringify(r));
    r = await press(true, () => cancelId);
    say(r.txid === cancelId && got.join() === cancelRaw, 'сайт работает — транзакцию всё равно получают все: один сайт не может её утаить', JSON.stringify(r));
    r = await press(true, () => new Promise(() => {}));
    say(r.txid === cancelId, 'зависший источник удачную отправку не задерживает', JSON.stringify(r));
    r = await press(false, () => 'f'.repeat(64));
    say(r.code === 'PUBLISH_FAILED' && /нет связи/.test(r.message), 'источник ответил не той транзакцией — это не успех', JSON.stringify(r));
    r = await press(false, () => { throw new Error('min relay fee not met'); });
    say(r.code === 'PUBLISH_FAILED', 'не принял никто — честный отказ', JSON.stringify(r));
  }

  // ── окна переведены (одна таблица на компьютер и телефон) ──
  const conf = (text, k) => require(path.join(ROOT, 'desktop', 'lib', 'texts.js')).trWindow(text, k === 1 ? 'en' : 'zh');
  const left = [];
  forge({ address: evil, setAt: 1 }); asks.length = 0; await create();
  for (const k of [1, 2]) for (const a of [fund, ...asks]) for (const x of [a.title, a.message, a.detail, a.button]) if (/[А-Яа-яЁё]/.test(conf(x, k))) left.push(conf(x, k));
  say(asks.length === 2 && !left.length, 'новое окно и окно пополнения переведены (EN и ZH)', left[0]);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
