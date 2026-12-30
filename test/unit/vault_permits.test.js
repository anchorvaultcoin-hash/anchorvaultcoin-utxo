// Кто вправе вывести деньги из сейфа и что делает сторож, когда разрешения нет.
// Сейфы создаёт НАСТОЯЩИЙ движок; сеть — маленькая цепь в памяти, которая разбирает настоящие транзакции.
//  * разрешение подписано, сохранено и передано фоновому сторожу ДО публикации вывода;
//  * подложенный файл разрешений — не разрешение;
//  * «это я» из уведомления телефона останавливает сторожа только там, где не нужна запасная фраза;
//  * FORTRESS не завершает вывод, которого человек не подтвердил фразой с бумаги;
//  * строка для чужого устройства не содержит готового аварийного перевода;
//  * доплата тратится только на транзакции этого сейфа;
//  * неактуальная версия не открывает новых сейфов, но старые обслуживает.
'use strict';
require('../finish.js');
require('../both_kinds.js')(__filename);
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const E = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js'));
const W = require(path.join(ROOT, 'desktop', 'lib', 'utxo_wallet.js'));
const { createWalletStore } = require(path.join(ROOT, 'desktop', 'lib', 'wallet_store.js'));
const { createVaultService } = require(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'));
const fileHelper = require('../vault_file_helper.js');
let ok = 0, fail = 0, FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };
const NK = 'btc-signet', NET = E.networks.NETWORKS[NK], BTC = { coin: 'btc', mainnet: false };
const LOOSE = { allowUnknownInputs: true, allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, disableScriptCheck: true };

function miniChain() {
  const txs = new Map(), spent = new Map();
  const add = (raw, conf = 0) => { const t = E.btc.Transaction.fromRaw(E.hex.decode(raw), LOOSE), outs = [];
    for (let i = 0; i < t.outputsLength; i++) outs.push(t.getOutput(i).amount);
    for (let i = 0; i < t.inputsLength; i++) { const n = t.getInput(i); spent.set(`${E.hex.encode(n.txid)}:${n.index}`, t.id); }
    txs.set(t.id, { raw, outs, conf }); return t.id; };
  const rpc = async (m, p = []) => {
    const x = txs.get(p[0]);
    if (m === 'gettxout') return !x || p[1] >= x.outs.length || spent.has(`${p[0]}:${p[1]}`) ? null : { confirmations: x.conf, value: Number(x.outs[p[1]]) / 1e8 };
    if (m === 'getmempoolentry') { if (x && x.conf === 0) return { vsize: 200, fees: { base: 0.00002 } }; throw new Error('Transaction not in mempool'); }
    if (m === 'getrawtransaction') { if (x) return x.raw; throw new Error('No such mempool or blockchain transaction'); }
    if (m === 'sendrawtransaction') { const id = E.btc.Transaction.fromRaw(E.hex.decode(p[0]), LOOSE).id; if (txs.has(id)) throw new Error('txn-already-in-mempool'); return add(p[0]); }
    if (m === 'help') return 'help: unknown command';
    if (m === 'estimatesmartfee') return { feerate: 0.00002 };
    throw new Error('нет метода ' + m);
  };
  return { add, rpc, has: (id) => txs.has(id), mine: (n = 1) => { for (const x of txs.values()) x.conf += n; } };
}

(async () => {
  await W.init();
  E.setupSigner.configureSpawn({ script: path.join(ROOT, 'desktop', 'lib', 'vendor', 'setup_signer_child.js'), env: null });
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-perm-')), vaults = path.join(dir, 'utxo-vaults');
  const addr = () => E.btc.p2wpkh(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true), NET).address;
  const seed = W.seedFromMnemonic(E.keys.newMnemonic(12)), mineScr = Buffer.from(W.makeWatch(seed, NK).at(84, 0, 0).script, 'hex');
  const val = Buffer.alloc(8); val.writeBigUInt64LE(2900000n);
  const prevRaw = Buffer.concat([Buffer.from('0200000001' + '11'.repeat(32) + '00000000' + '0151' + 'ffffffff' + '01', 'hex'), val, Buffer.from([mineScr.length]), mineScr, Buffer.alloc(4)]).toString('hex');
  const prevId = E.btc.Transaction.fromRaw(E.hex.decode(prevRaw), LOOSE).id;
  const chain = miniChain(), log = [], asks = [], phrases = [];
  const noteFile = (id) => path.join(vaults, NK, id, 'unvault-notes.json');
  let ownAddr = async () => false, watched = null, answer = () => true;
  const wallet = {
    async fundingTx({ to, amountSats }) {
      const b = W.buildSend({ seed, netKey: NK, coins: [{ txid: prevId, vout: 0, value: 2900000n, height: 100, purpose: 84, chain: 0, index: 0, prevRaw }], tip: 200, to, amount: W.fmt(amountSats), feeRate: 2, rbf: false });
      return { txid: b.txid, vout: b.toVout, amount: BigInt(b.sentSats), raw: b.raw, preview: b };
    },
    async publishRaw(netKey, raw, txid) { log.push('сеть' + (watched && fs.existsSync(noteFile(watched)) ? '+разрешение на диске' : '')); if (!chain.has(txid)) chain.add(raw); return { txid }; },
    ownsAddress: (...a) => ownAddr(...a),
  };
  const backend = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('p:' + s), decryptString: (b) => b.toString().slice(2) };
  const keyStore = createWalletStore({ dir, backend, platform: 'test', fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
  const make = (x = {}) => createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: vaults, keyStore, wallet, engine: E, rpcsFor: () => [(m, p) => chain.rpc(m, p), (m, p) => chain.rpc(m, p)],
    showPhrases: async (p) => { phrases.push(p); }, confirm: async (title, message, detail) => { asks.push({ title, message, detail }); return answer(title); }, ...x });
  const files = fileHelper(vaults, keyStore), levels = (id) => files.read(NK, id, 'bundle.json').presigned.chain.levels;
  const kinds = (r) => r.events.map((e) => e.kind);
  const svc = make({ persist: async () => { log.push('сохранено'); }, onPermit: async (x) => { log.push('сторож телефона знает'); svc.last = x; } });

  // ── аварийный адрес ──
  ownAddr = async () => true;
  await svc.setReserveAddress({ ...BTC, address: addr() });
  say(/это адрес кошелька этого же приложения/.test(asks.pop().detail), 'аварийный адрес из этого же кошелька — человек предупреждён, что резерв тогда не спасёт');
  await svc.setReserveAddress({ ...BTC, address: addr() }); say(/это адрес кошелька/.test(asks.pop().detail), 'то же при смене адреса');
  ownAddr = async () => { throw new Error('кошелёк закрыт'); };
  await svc.cancelReserveAddress(BTC); await svc.setReserveAddress({ ...BTC, address: addr() });
  say(!/этого же приложения/.test(asks.pop().detail), 'кошелёк не ответил — адрес задаётся как обычно'); await svc.cancelReserveAddress(BTC);

  // ── неактуальная версия ──
  const old = make({ outdated: () => '1.0.0' }), before = phrases.length;
  say(await code(() => old.create({ ...BTC, level: 'SAFE', amount: '0.01' })) === 'OUTDATED' && phrases.length === before, 'неактуальная версия новый сейф не открывает — до фраз и денег');

  // ── сохранено — раньше, чем отправлены деньги ──
  log.length = 0;
  const v1 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.005' }); chain.mine();
  say(log.join() === 'сохранено,сеть', 'пополнение уходит после того, как сейф сохранён', log.join());
  const broken = make({ persist: async () => { throw new Error('память телефона полна'); } }), n = (await svc.list()).length, sent = log.length;
  say(await code(() => broken.create({ ...BTC, level: 'SAFE', amount: '0.005' })) === 'NOT_SAVED' && log.length === sent && (await svc.list()).length === n, 'сейф не сохранился — деньги не отправлены, пустого сейфа в списке нет');

  // ── разрешение — раньше публикации ──
  say(!svc.ownStarts({ id: v1.id }).length, 'вывод не начинали — своих переходов нет');
  log.length = 0; watched = v1.id;
  await svc.start({ id: v1.id }); const T1 = levels(v1.id)[0].transition.txid;
  say(log.join() === 'сохранено,сторож телефона знает,сеть+разрешение на диске' && svc.last.id === v1.id && svc.last.trans === T1, 'вывод: разрешение подписано, сохранено и передано сторожу телефона ДО публикации', log.join());
  watched = null; chain.mine();
  say(svc.ownStarts({ id: v1.id }).join() === T1, 'начатый вывод сторож телефона считает своим');
  let k = kinds(await make().watchAll());
  say(k.includes('owner-unvault') && !k.some((x) => /^cancel/.test(x)) && !chain.has(levels(v1.id)[0].cancel.txid), 'свой вывод сторож не отменяет и после перезапуска', k.join());
  // Неактуальная версия обслуживает уже открытый сейф.
  await old.cancel({ id: v1.id }); say(chain.has(levels(v1.id)[0].cancel.txid), 'неактуальная версия отменяет вывод, как обычно'); chain.mine();

  // ── подложенные разрешения ──
  const v2 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.006' }); chain.mine();
  const L2 = levels(v2.id)[0], key2 = E.watcher.noteKey(L2.from.txid, L2.from.vout), note1 = Object.values(JSON.parse(fs.readFileSync(noteFile(v1.id), 'utf8')))[0];
  for (const [label, text] of [['разрешение от другого сейфа', JSON.stringify({ [key2]: note1 })], ['выдуманное разрешение', JSON.stringify({ [key2]: { ...note1, txid: L2.from.txid, vout: L2.from.vout } })], ['мусор вместо файла', '{']]) {
    fs.writeFileSync(noteFile(v2.id), text);
    say(!make().ownStarts({ id: v2.id }).length, `${label}: сторож телефона не принимает`);
  }
  fs.writeFileSync(noteFile(v2.id), JSON.stringify({ [key2]: note1 }));
  chain.add(L2.transition.raw); chain.mine(); k = kinds(await make().watchAll());
  say(k.includes('cancel-published') && chain.has(L2.cancel.txid), 'подложено разрешение от другого сейфа — чужой вывод всё равно отменён', k.join()); chain.mine();

  // ── «это я» в уведомлении телефона ──
  const T2 = levels(v2.id)[1].transition; chain.add(T2.raw); chain.mine();
  const mineToo = make({ ownerSaid: async (id) => (id === v2.id ? [T2.txid] : []) });
  k = (await mineToo.watchAll()).events.filter((e) => e.id === v2.id).map((e) => e.kind);
  say(k.join() === 'owner-unvault' && !chain.has(levels(v2.id)[1].cancel.txid), 'человек признал вывод своим в уведомлении — сторож не спорит', k.join());
  k = (await make({ ownerSaid: async () => { throw new Error('нет связи со сторожем'); } }).watchAll()).events.filter((e) => e.id === v2.id).map((e) => e.kind);
  say(k.includes('cancel-published') && chain.has(levels(v2.id)[1].cancel.txid), 'ответ сторожа телефона не получен — вывод отменяется', k.join()); chain.mine();

  // ── FORTRESS ──
  const f = await svc.create({ ...BTC, level: 'FORTRESS', amount: '0.007' }), paper = phrases[phrases.length - 1].revault, F = levels(f.id); chain.mine();
  chain.add(F[0].transition.raw); chain.mine();
  k = (await make({ ownerSaid: async () => [F[0].transition.txid] }).watchAll()).events.filter((e) => e.id === f.id).map((e) => e.kind);
  say(k.includes('cancel-published') && chain.has(F[0].cancel.txid), 'FORTRESS: одного «это я» мало — вывод отменён', k.join()); chain.mine();
  chain.add(F[1].transition.raw); chain.mine(1100);
  const to = addr(), fin = (ask) => make({ askRevault: ask }).finish({ id: f.id, to, feeRate: 2 }); let checks = null; asks.length = 0; log.length = 0;
  say(await code(() => fin(async () => { throw new Error('окно закрыто'); })) === 'CANCELLED' && !log.length, 'FORTRESS: переход опубликован не нами, срок прошёл — без фразы с бумаги вывод не завершается');
  say(await code(() => fin(async ({ check }) => { checks = [check('не фраза'), check(E.domains.generateRevaultMnemonic(24)), check(paper)]; return { phrase: E.domains.generateRevaultMnemonic(24) }; })) === 'WRONG_REVAULT' && !log.length && checks.join() === 'false,false,true',
    'FORTRESS: чужая фраза не подходит, окно узнаёт свою', String(checks));
  const done = await fin(async () => ({ phrase: paper }));
  say(done.txid && chain.has(done.txid) && log.length === 1, 'FORTRESS: с фразой с бумаги вывод завершён');

  // ── строка для сторожа ──
  const v3 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.004' }); chain.mine();
  const plan = (own) => JSON.parse(Buffer.from(svc.watchPlan({ id: v3.id, ...(own === undefined ? {} : { own }) }).text.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const R = files.read(NK, v3.id, 'reserve.json'), last = levels(v3.id).length - 1, raws = (p) => p.levels.map((l) => (l.reserveRaw ? 1 : 0)).join('');
  say(raws(plan()) === '000' && raws(plan('да')) === '000', 'строка для чужого устройства: готового аварийного перевода в ней нет');
  say(raws(plan(true)) === '001' && plan(true).levels[last].reserveRaw === R.levels.find((x) => x.i === last).raw && plan(true).levels[last].cancelRaw === null, 'сторож этого телефона получает его — и только для уровня, где отмен больше нет');
  for (const sub of ['', 'copy']) files.write(NK, v3.id, 'reserve.json', JSON.stringify({ ...R, auto: false }), sub);
  const noAuto = make(); const pl = JSON.parse(Buffer.from(noAuto.watchPlan({ id: v3.id, own: true }).text.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  say(raws(pl) === '000', 'человек не соглашался на автоматический резерв (сейф прежней версии) — перевод сторожу не отдаётся');

  // ── доплата — только за своё ──
  const b3 = files.read(NK, v3.id, 'bundle.json'), b2 = files.read(NK, v2.id, 'bundle.json'), c3 = b3.presigned.chain.levels[0].cancel, c2 = b2.presigned.chain.levels[0].cancel;
  const WT = require(path.join(ROOT, 'src', 'vault', 'watcher', 'watcher.js')), pay = (tx) => code(() => WT.bumpPresigned({ rpcs: [chain.rpc], bundle: b3, tx: { index: 0, ...tx }, feeSource: {}, bumpFeeSats: 1000, what: 'отмена' }));
  const said = [await pay({ raw: 'zz', txid: c3.txid, anchorVout: c3.anchorVout }), await pay({ raw: c3.raw, txid: c2.txid, anchorVout: c3.anchorVout }), await pay({ raw: c2.raw, txid: c2.txid, anchorVout: c2.anchorVout }),
    await pay({ raw: c3.raw, txid: c3.txid, anchorVout: 0 }), await pay({ raw: c3.raw, txid: c3.txid, anchorVout: 9 })];
  say(said.join() === 'BAD_PRESIGNED,BAD_PRESIGNED,NOT_OURS,NO_ANCHOR,NO_ANCHOR', 'доплата не платится за чужую, подменённую и лишённую якоря транзакцию', said.join());

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); FINISHED = true;
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
