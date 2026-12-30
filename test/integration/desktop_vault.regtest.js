// Сейф BTC/LTC в настольном приложении — полный цикл на ЖИВОМ узле regtest через
// тот же собранный движок (desktop/lib/vendor/vault_engine.js) и тот же сервис
// (desktop/lib/vault_service.js), что работают в приложении. Запускается в Node 18
// из бинарника Electron (как в приложении), если он есть.
//   создать → начать вывод → рано завершать нельзя → завершить (с комиссией проекта)
//   чужой вывод → сторож отменяет сам; свой вывод → своя отмена; строка восстановления.
// Запуск: npm run test:desktop-vault
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron');
if (!process.versions.electron && !process.env.AV_NO_ELECTRON && fs.existsSync(ELECTRON)) {
  const r = spawnSync(ELECTRON, [__filename], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  process.exit(r.status === null ? 1 : r.status);
}

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };

if (!fs.existsSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js')))
  execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
const E = require('../../desktop/lib/vendor/vault_engine.js');
const { createVaultService } = require('../../desktop/lib/vault_service.js');
const fileHelper = require('../vault_file_helper.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');

const RPC = process.env.AV_RPC_URL || 'http://127.0.0.1:18443/';
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let rid = 0;
async function call(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++rid, method: m, params: p }) });
  const j = await r.json();
  if (j.error) throw new Error(`${m}: ${j.error.message}`);
  return j.result;
}
// Два «узла» (разные объекты) — как два обозревателя в приложении.
const node = () => { const f = (m, p) => call(m, p); return f; };
const COIN = process.env.AV_UW_COIN === 'ltc' ? 'ltc' : 'btc';
const NK = COIN + '-regtest';

(async () => {
  console.log(`движок в Node ${process.versions.node}${process.versions.electron ? ' (Electron ' + process.versions.electron + ')' : ''}\n`);
  E.setupSigner.configureSpawn({ script: path.join(ROOT, 'desktop', 'lib', 'vendor', 'setup_signer_child.js'),
    env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : null });
  const sink = await call('getnewaddress', [], true);
  const mine = (n) => call('generatetoaddress', [n, sink], true);
  await mine(1);
  // Комиссия проекта в монете на regtest включается адресом из окружения (лазейка только для regtest).
  const project = await call('getnewaddress', ['', 'bech32'], true);
  process.env.AV_REGTEST_COIN_FEE_ADDRESS = project;

  // Кошелёк приложения здесь заменяет кошелёк узла: пополнение собирается и
  // подписывается, НО не публикуется — как fundingTx в приложении (без RBF).
  const published = [];
  let loseReply = false;          // имитация: сеть приняла пополнение, а ответ до приложения не дошёл
  let onLose = null;              // что ещё сломать ровно в момент потери ответа (тест записи отметки)
  const wallet = {
    async fundingTx({ netKey, to, amountSats }) {
      if (netKey !== NK) throw new Error('не та сеть');
      const amt = Number(amountSats) / 1e8;
      const raw = await call('createrawtransaction', [[], [{ [to]: amt }]]);
      const funded = await call('fundrawtransaction', [raw, { replaceable: false, fee_rate: 2 }], true);
      const signed = await call('signrawtransactionwithwallet', [funded.hex], true);
      const dec = await call('decoderawtransaction', [signed.hex]);
      const addrOf = (spk) => spk.address || (spk.addresses || [])[0];
      const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === to);
      return { txid: dec.txid, vout, amount: amountSats, raw: signed.hex,
        preview: { fee: '0.0001', outputs: dec.vout.map(o => ({ amount: String(o.value), address: addrOf(o.scriptPubKey), kind: o.n === vout ? 'to' : 'change' })) } };
    },
    async publishRaw(netKey, raw, txid) { const t = await call('sendrawtransaction', [raw]); published.push(t); if (loseReply) { loseReply = false; if (onLose) onLose(); throw new Error('ответ обозревателя потерян'); } if (t !== txid) throw new Error('txid разошёлся'); return { txid: t, accepted: ['regtest'] }; },
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-'));
  const backend = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => Buffer.from(b).toString().slice(4) };
  const keyStore = createWalletStore({ dir: tmp, backend, platform: 'linux', fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
  const asks = [];
  let revaultAnswer = null;
  let answer = true;
  const shown = [];
  const svcOpts = {
    newKind: process.env.AV_KIND || 'wsh', dir: path.join(tmp, 'vaults'), keyStore, wallet, engine: E,
    rpcsFor: () => [node(), node()],
    confirm: async (title, message, detail) => { asks.push({ title, message, detail }); return answer; },
    showPhrases: async (x) => { shown.push(x); },
    // Окно запасной фразы (FORTRESS): отвечает тем, что положено в revaultAnswer.
    askRevault: async ({ check }) => {
      const ph = revaultAnswer;
      if (!ph) throw new Error('окно закрыто');
      if (!check(ph)) throw new Error('Это не запасная фраза этого сейфа');
      return { phrase: ph };
    },
    // Монеты адреса — как объединение ответов обозревателей в приложении.
    addressUtxos: async (nk, a) => {
      const r = await call('scantxoutset', ['start', [`addr(${a})`]]);
      return r.unspents.map(u => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) }));
    },
  };
  const svc = createVaultService(svcOpts);
  // Сервис для regtest: сеть задаётся напрямую (страница её не выбирает).
  const create = (amount) => svc.create({ coin: COIN, mainnet: false, level: 'SAFE', amount, netKeyOverride: NK });
  // Аварийный адрес обязателен — как аварийный адрес контракта (вкладка «Аварийный адрес»).
  let needR = null; try { await create('0.05'); } catch (e) { needR = e; }
  say(needR && needR.code === 'NEED_RESERVE', 'без аварийного адреса сейф не открывается', needR && needR.message);
  const resvTo = await call('getnewaddress', ['', 'bech32'], true);
  const rs = await svc.setReserveAddress({ coin: COIN, mainnet: false, netKeyOverride: NK, address: resvTo });
  say(rs.address === resvTo && !rs.pending && asks.some(a => a.title === 'Аварийный адрес'), 'аварийный адрес задан сразу, с окном подтверждения');
  const addrOf = (spk) => spk.address || (spk.addresses || [])[0];

  console.log('══ 1. создание ══\n');
  let v1;
  try { v1 = await create('0.05'); } catch (e) { say(false, 'сейф создан', e.stack); }
  say(v1 && v1.address && v1.fundingTxid && published.includes(v1.fundingTxid), 'сейф создан и пополнен (пополнение опубликовано ПОСЛЕ фраз и подтверждения)', v1 && JSON.stringify(v1).slice(0, 200));
  say(shown.length === 1 && shown[0].owner.split(' ').length === 24 && shown[0].revault.split(' ').length === 24 && shown[0].owner !== shown[0].revault,
    'человеку показаны две РАЗНЫЕ фразы по 24 слова: сейфа и revault');
  say(asks.some(a => a.title === 'Пополнение сейфа' && /Положить 0\.05 /.test(a.message)), 'перед пополнением — окно «Положить 0.05 в сейф?»');
  const store = fs.readFileSync(path.join(tmp, 'vault_keys.json'), 'utf8');
  say(!store.includes(shown[0].revault.split(' ')[0] + ' ' + shown[0].revault.split(' ')[1]) && !Buffer.from(store).toString().includes(Buffer.from(shown[0].revault).toString('hex')),
    'запасная фраза в приложении не хранится');
  await mine(1);
  let L = (await svc.list()).find(x => x.id === v1.id);
  say(L && L.state === 'IDLE' && L.confirmations >= 1 && L.amountNow === '0.05', `состояние: деньги в сейфе (${L && L.state}, подтверждений ${L && L.confirmations})`, JSON.stringify(L));

  console.log('\n══ 2. вывод: начать → ждать → завершить ══\n');
  const s1 = await svc.start({ id: v1.id });
  say(s1.txid && s1.N > 0, `вывод начат, ожидание ${s1.N} блоков`);
  await mine(1);
  L = (await svc.list()).find(x => x.id === v1.id);
  say(L.state === 'UNVAULTED' && L.authorized === true && L.blocksLeft === v1.N - 1, `вывод начат и разрешён сторожу (осталось ${L.blocksLeft} блоков)`);
  const w0 = await svc.watchAll();
  say(!w0.events.some(e => /cancel/.test(e.kind)) && w0.events.some(e => e.kind === 'owner-unvault'), 'свой сторож свой вывод НЕ отменяет, но сообщает о нём');
  const dest = await call('getnewaddress', ['', COIN === 'btc' ? 'bech32m' : 'bech32'], true);
  let early = null; try { await svc.finish({ id: v1.id, to: dest }); } catch (e) { early = e; }
  say(early && early.code === 'TOO_EARLY', 'завершить до конца ожидания нельзя', early && early.message);
  await mine(v1.N);
  answer = true;
  let f1 = null; try { f1 = await svc.finish({ id: v1.id, to: dest, feeRate: 2 }); } catch (e) { f1 = e; }
  say(f1 && f1.txid, 'вывод завершён', f1 && f1.message);
  const finAsk = asks[asks.length - 1];
  say(finAsk && finAsk.title === 'Завершить вывод из сейфа' && finAsk.detail.includes(dest) && finAsk.detail.includes(project), 'окно показало получателя и комиссию проекта из байтов');
  // Перевод ждёт в очереди с маленькой комиссией: повторить дороже, тому же получателю.
  const inPool = (id) => call('getmempoolentry', [id]).then(() => true, () => false);
  let f2 = null; try { f2 = await svc.finish({ id: v1.id, again: true, feeRate: 9 }); } catch (e) { f2 = e; }
  if (COIN === 'btc') {
    say(f2.txid && f2.txid !== f1.txid && await inPool(f2.txid) && !(await inPool(f1.txid)), 'застрявший перевод заменён более дорогим: настоящий узел принял замену, прежнего в очереди нет', f2.message);
    say(/заменит: деньги уйдут один раз/.test(asks[asks.length - 1].detail) && asks[asks.length - 1].detail.includes(dest), 'окно назвало прежнего получателя и сказало, что деньги уйдут один раз'); f1 = f2;
  } else say(f2.code === 'NOTHING_TO_SPEED' && await inPool(f1.txid), 'Litecoin замены не знает: перевод остаётся как есть, сказано почему', f2.message);
  await mine(1);
  { let e = null; try { await svc.finish({ id: v1.id, again: true, feeRate: 20 }); } catch (x) { e = x; } say(e && e.code === 'NOTHING_TO_SPEED', 'перевод уже в блоке — ускорять нечего', e && e.message); }
  const tx = await call('getrawtransaction', [f1.txid, true]);
  const toOut = tx.vout.find(o => addrOf(o.scriptPubKey) === dest), feeOut = tx.vout.find(o => addrOf(o.scriptPubKey) === project);
  say(toOut && feeOut && tx.vout.length === 2, `деньги пришли получателю (${toOut && toOut.value}), комиссия проекта ${feeOut && feeOut.value} — на адрес проекта`);
  say(feeOut && Math.round(feeOut.value * 1e8) === Math.ceil(5000000 * 50 / 10000), 'комиссия проекта ровно 0,5 % суммы сейфа');

  console.log('\n══ 3. чужой вывод — сторож отменяет сам ══\n');
  const v2 = await create('0.02');
  await mine(1);
  const b2 = fileHelper(path.join(tmp, 'vaults'), keyStore).read(NK, v2.id, 'bundle.json');
  const L0 = b2.presigned.chain.levels[0];
  await call('sendrawtransaction', [L0.transition.raw]);       // переход без разрешения — как вор с паспортом
  await mine(1);
  L = (await svc.list()).find(x => x.id === v2.id);
  say(L.state === 'UNVAULTED' && L.authorized === false, 'сторож видит вывод без разрешения');
  const w = await svc.watchAll();
  const ev = w.events.find(e => e.id === v2.id && /cancel/.test(e.kind));
  say(ev && ev.cancelTxid === L0.cancel.txid, 'сторож САМ опубликовал заранее подписанную отмену', JSON.stringify(w.events));
  await mine(1);
  L = (await svc.list()).find(x => x.id === v2.id);
  say(L.state === 'IDLE' && L.levelIndex === 1, `деньги вернулись в сейф следующего уровня (уровень ${L.levelIndex})`);

  console.log('\n══ 4. свой вывод — своя отмена ══\n');
  await svc.start({ id: v2.id });
  await mine(1);
  answer = false;
  let refused = null; try { await svc.cancel({ id: v2.id }); } catch (e) { refused = e; }
  say(refused && refused.code === 'CANCELLED', '«Отмена» в окне — отмена не отправлена');
  answer = true;
  const c2 = await svc.cancel({ id: v2.id });
  say(!!c2.txid, 'отмена отправлена');
  await mine(1);
  L = (await svc.list()).find(x => x.id === v2.id);
  say(L.state === 'IDLE' && L.levelIndex === 2, `деньги снова в сейфе (уровень ${L.levelIndex})`);

  console.log('\n══ 5. строка восстановления, отказы ══\n');
  const cr = await svc.core({ id: v2.id });
  let dec = null; try { dec = E.core.readSealed(cr.core); } catch (e) { dec = e; }
  say(cr.address === v2.address && dec && dec.tail === v2.address.slice(-8), 'строка восстановления сейфа выдаётся запечатанной и называет конец адреса');
  answer = false;
  const before = (await svc.list()).length;
  let no = null; try { await create('0.01'); } catch (e) { no = e; }
  say(no && no.code === 'CANCELLED' && (await svc.list()).length === before, '«Отмена» пополнения — сейф не создан, следов нет');
  answer = true;
  let bad = null; try { await svc.start({ id: '../../etc' }); } catch (e) { bad = e; }
  say(bad && bad.code === 'BAD_ID', 'номер сейфа проверяется');
  console.log('\n══ FORTRESS: вывод только с запасной фразой (REPORT_36 N-2) ══\n');
  {
    const sb = shown.length;
    const vf = await svc.create({ coin: COIN, mainnet: false, level: 'FORTRESS', amount: '0.01', netKeyOverride: NK });
    const shF = shown[sb];
    await mine(1);
    const pub0 = published.length;
    revaultAnswer = null;
    let e1 = null; try { await svc.start({ id: vf.id }); } catch (e) { e1 = e; }
    say(e1 && e1.code === 'CANCELLED' && published.length === pub0, 'FORTRESS: окно фразы закрыли — вывод не начат, ничего не опубликовано', e1 && e1.message);
    revaultAnswer = shown[0].revault;          // запасная фраза ДРУГОГО сейфа
    let e2 = null; try { await svc.start({ id: vf.id }); } catch (e) { e2 = e; }
    say(e2 && published.length === pub0, 'FORTRESS: чужая запасная фраза — отказ', e2 && e2.message);
    revaultAnswer = shF.owner;                 // основная фраза сейфа вместо revault
    let e3 = null; try { await svc.start({ id: vf.id }); } catch (e) { e3 = e; }
    say(e3 && published.length === pub0, 'FORTRESS: основная фраза сейфа вместо revault — отказ', e3 && e3.message);

    // Взлом устройства: у вора основная фраза сейфа (main+pult) и доступ к файлам, но не бумага.
    const vdir = path.join(tmp, 'vaults', NK, vf.id);
    const bundle = fileHelper(path.join(tmp, 'vaults'), keyStore).read(NK, vf.id, 'bundle.json');
    const lv0 = bundle.presigned.chain.levels[0];
    const { main: mainK, pult: pultK } = E.owner.ownerKeys(process.env.AV_KIND || 'wsh', shF.owner, NK, 3)[0];
    const fake = E.watcher.authorizeUnvault({ netKey: NK, txid: lv0.from.txid, vout: lv0.from.vout, mainPriv: mainK.priv, pultPriv: pultK.priv });
    fs.writeFileSync(path.join(vdir, 'unvault-notes.json'), JSON.stringify({ [E.watcher.noteKey(lv0.from.txid, lv0.from.vout)]: fake }));
    await call('sendrawtransaction', [lv0.transition.raw]);
    await mine(1);
    let L2 = (await svc.list()).find(x => x.id === vf.id);
    say(L2 && L2.state === 'UNVAULTED' && L2.authorized === false, 'FORTRESS: вывод с разрешением без revault сторож считает ЧУЖИМ', JSON.stringify(L2));
    const wf = await svc.watchAll();
    say(wf.events.some(e => e.id === vf.id && /cancel/.test(e.kind)), 'FORTRESS: сторож сам отменил вывод без revault', JSON.stringify(wf.events.filter(e => e.id === vf.id)));
    await mine(1);
    L2 = (await svc.list()).find(x => x.id === vf.id);
    say(L2 && L2.state === 'IDLE' && L2.levelIndex === 1, `FORTRESS: деньги вернулись в сейф (уровень ${L2 && L2.levelIndex})`, JSON.stringify(L2));

    // Владелец с бумагой: верная запасная фраза — вывод начат и разрешён.
    revaultAnswer = shF.revault;
    const sf = await svc.start({ id: vf.id });
    await mine(1);
    L2 = (await svc.list()).find(x => x.id === vf.id);
    say(sf.txid && L2 && L2.state === 'UNVAULTED' && L2.authorized === true, 'FORTRESS: с верной запасной фразой вывод начат и разрешён', JSON.stringify(L2));
    const wf2 = await svc.watchAll();
    say(!wf2.events.some(e => e.id === vf.id && /cancel/.test(e.kind)), 'FORTRESS: свой вывод с revault сторож не отменяет');
    const notes = JSON.parse(fs.readFileSync(path.join(vdir, 'unvault-notes.json'), 'utf8'));
    say(!JSON.stringify(notes).includes(shF.revault.split(' ')[0] + ' ') && Object.values(notes).some(n => n.sigRevault), 'в файле разрешений — подпись revault, но не сама фраза');
    revaultAnswer = null;
  }

  console.log('\n══ строка сторожа на телефоне ══\n');
  {
    const wp = svc.watchPlan({ id: v2.id });
    const m = /^AVWATCH1\.([A-Za-z0-9_-]+)\.([0-9a-f]{16})$/.exec(wp.text);
    const json = m ? Buffer.from(m[1], 'base64url').toString('utf8') : '';
    const plan = json ? JSON.parse(json) : null;
    const sumOk = m && require('crypto').createHash('sha256').update(json).digest('hex').slice(0, 16) === m[2];
    const bundle2 = fileHelper(path.join(tmp, 'vaults'), keyStore).read(NK, v2.id, 'bundle.json');
    const lv = bundle2.presigned.chain.levels;
    say(plan && sumOk && plan.net === NK && plan.levels.length === lv.length && plan.levels[0].cancelRaw === lv[0].cancel.raw && plan.levels[lv.length - 1].cancelRaw === null,
      'строка сторожа: формат, контрольная сумма, отмены уровней совпадают с паспортом');
    const all = shown.flatMap(x => [x.owner, x.revault]).join(' ').split(' ').filter(w => w.length > 3);
    say(!/priv|mnemonic|phrase/i.test(json) && !all.slice(0, 50).some(w => json.includes(' ' + w + ' ')), 'в строке сторожа нет ключей и фраз');
  }

  // Фразы на 12 слов — по выбору человека, как у кошельков.
  const shownBefore = shown.length;
  const v12 = await svc.create({ coin: COIN, mainnet: false, level: 'SAFE', amount: '0.01', words: 12, netKeyOverride: NK });
  const sh12 = shown[shownBefore];
  say(v12 && v12.fundingTxid && sh12 && sh12.owner.split(' ').length === 12 && sh12.revault.split(' ').length === 12 && sh12.owner !== sh12.revault,
    'сейф с фразами на 12 слов создан и пополнен');
  await mine(1);
  L = (await svc.list()).find(x => x.id === v12.id);
  say(L && L.state === 'IDLE', `сейф на 12 слов обслуживается (${L && L.state})`, JSON.stringify(L));
  let bw = null; try { await svc.create({ coin: COIN, mainnet: false, level: 'SAFE', amount: '0.01', words: 18, netKeyOverride: NK }); } catch (e) { bw = e; }
  say(bw && bw.code === 'BAD_WORDS', 'длина фраз кроме 12 и 24 — отказ');

  console.log('\n══ посторонние монеты на адресе сейфа (REPORT_36 N-1) ══\n');
  L = (await svc.list()).find(x => x.id === v1.id);
  say(L && !L.orphans, 'без посторонних монет предупреждения нет', JSON.stringify(L));
  await call('sendtoaddress', [v1.address, 0.001], true);
  await mine(1);
  L = (await svc.list()).find(x => x.id === v1.id);
  say(L && L.orphans === 1 && L.orphansAmount === '0.001', `посторонняя монета на адресе сейфа замечена (${L && L.orphans} шт., ${L && L.orphansAmount})`, JSON.stringify(L));
  // Подложенный чужой паспорт не загружается: берётся своя копия, а испорчены обе — программа возвращает свои файлы по памяти.
  // Только что запущенной программе вспоминать нечего — такой сейф она не обслуживает.
  const foreign = path.join(tmp, 'vaults', NK, v1.id, 'bundle.json'), mineF = path.join(tmp, 'vaults', NK, v2.id, 'bundle.json'), mineC = path.join(tmp, 'vaults', NK, v2.id, 'copy', 'bundle.json');
  const addr2 = L && (await svc.list()).find(x => x.id === v2.id).address;
  fs.copyFileSync(foreign, mineF);
  L = (await svc.list()).find(x => x.id === v2.id);
  say(L && !L.error && L.address === addr2 && addr2 !== v1.address && fileHelper(path.join(tmp, 'vaults'), keyStore).read(NK, v2.id, 'bundle.json').vault.address === addr2,
    'подменённый паспорт (от другого сейфа) заменён своей копией', JSON.stringify(L));
  fs.copyFileSync(foreign, mineF); fs.copyFileSync(foreign, mineC);
  L = (await createVaultService(svcOpts).list()).find(x => x.id === v2.id);
  say(L && L.error && !L.state, 'подменены и паспорт, и копия, а программа только что запущена — сейф не обслуживается', JSON.stringify(L));
  L = (await svc.list()).find(x => x.id === v2.id);
  const back = (f) => fileHelper(path.join(tmp, 'vaults'), keyStore).read(NK, v2.id, f).vault.address;
  say(L && !L.error && L.state && L.address === addr2 && back('bundle.json') === addr2 && fs.readFileSync(mineC, 'utf8') !== fs.readFileSync(foreign, 'utf8'),
    'подменены и паспорт, и копия при работающей программе — она возвращает свои файлы', JSON.stringify(L));

  console.log('\n══ ответ сети на пополнение потерян: сейф не удаляется ══\n');
  {
    answer = true;
    try { await svc.setReserveAddress({ coin: COIN, mainnet: false, netKeyOverride: NK, address: resvTo }); } catch (_) { /* уже задан */ }
    const nBefore = (await svc.list()).length;
    loseReply = true;
    let lost = null; try { await create('0.01'); } catch (e) { lost = e; }
    const after = await svc.list();
    const kept = after.find(x => x.meta && x.meta.fundingUnconfirmed);
    const keyKept = !!(kept && keyStore.has('v' + kept.id) && keyStore.getKey('v' + kept.id));
    say(lost && lost.code === 'FUNDING_UNCERTAIN' && /не удалось подтвердить/.test(lost.message) && after.length === nBefore + 1
      && kept && kept.meta.fundingTxid === published[published.length - 1] && keyKept,
      'сеть приняла пополнение, а ответ потерян — сейф и его ключ сохранены, а не удалены', lost && lost.message);
  }
  console.log('\n══ ответ потерян и отметка о пополнении не записалась (диск): сейф и ключ всё равно сохранены ══\n');
  {
    // Запись отметки ломается ровно после потери ответа на пополнение — не раньше (при создании сейфа она не нужна).
    let failMeta = false, metaFails = 0;
    const failFs = Object.create(fs);
    failFs.renameSync = (a, b) => { if (failMeta && String(b).endsWith('meta.json')) { metaFails++; throw new Error('диск переполнен'); } return fs.renameSync(a, b); };
    onLose = () => { failMeta = true; };
    const svc2 = createVaultService({ ...svcOpts, fs: failFs });
    const before = new Set((await svc2.list()).map(x => x.id));
    loseReply = true;
    let lost = null;
    try { await svc2.create({ coin: COIN, mainnet: false, level: 'SAFE', amount: '0.01', netKeyOverride: NK }); } catch (e) { lost = e; }
    failMeta = false; onLose = null;
    const fresh = (await svc.list()).filter(x => !before.has(x.id));
    const v = fresh[0];
    say(lost && lost.code === 'FUNDING_UNCERTAIN' && metaFails === 1 && fresh.length === 1 && v && !(v.meta && v.meta.fundingTxid)
      && keyStore.has('v' + v.id) && !!keyStore.getKey('v' + v.id) && !v.error,
      'отметка не записалась — человек всё равно видит «не удалось подтвердить», сейф в списке, ключ на месте', lost && lost.message);
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
