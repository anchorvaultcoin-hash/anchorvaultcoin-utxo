// Опыты независимого аудита, перевёрнутые в проверки: каждая атака здесь ДОЛЖНА не удаться.
//   1. один лживый обозреватель не ослепляет сторожа и не мешает владельцу;
//   2. до согласия человека готового пополнения на диске нет;
//   3. программа, читающая файлы приложения, не находит в них подписанных транзакций;
//   4. испорченные файлы не выключают сторожа, а человек получает событие;
//   5. сеть подорожала — отмена доплачивается и проходит;
//   6. адрес своего сейфа — не получатель и не аварийный адрес;
//   7. аварийный вывод в дорогой сети: из покоя, поверх чужого вывода, с последнего уровня;
//   8. последний рубеж: отмены кончились, человек молчит — деньги уходят на резерв, а не вору;
//   9. сейф под паролем: украдены все файлы и ключи из хранилища — сеть не принимает от вора ни одной транзакции;
//  10. сейф доверен телефону: вору не хватает и пароля; вывод идёт с двух устройств, закрывает сейф телефон, сторожит компьютер.
// Запуск: npm run test:audit-fixes  /  npm run test:audit-fixes:ltc
'use strict';
require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const E = require(path.join(ROOT, 'desktop/lib/vendor/vault_engine.js'));
const { createVaultService } = require(path.join(ROOT, 'desktop/lib/vault_service.js'));
const { createWalletStore } = require(path.join(ROOT, 'desktop/lib/wallet_store.js'));
const { makeSourceRpc } = require(path.join(ROOT, 'desktop/lib/utxo_rpc.js'));
const W = require(path.join(ROOT, 'desktop/lib/utxo_wallet.js'));
const VF = require(path.join(ROOT, 'desktop/lib/vault_files.js'));
const fileHelper = require('../vault_file_helper.js');
const NETWORKS = E.networks.NETWORKS;

const COIN = process.env.AV_UW_COIN === 'ltc' ? 'ltc' : 'btc', NK = COIN + '-regtest', LTC = COIN === 'ltc';
const AMT = LTC ? '0.5' : '0.005';
const ONLY = process.env.AV_ONLY ? process.env.AV_ONLY.split(',') : null;
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-fixes-'));
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };

const RPC = process.env.AV_RPC_URL || 'http://127.0.0.1:18443/', AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let rid = 0, sink = null;
async function call(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH }, body: JSON.stringify({ jsonrpc: '1.0', id: ++rid, method: m, params: p }) });
  const j = await r.json(); if (j.error) { const e = new Error(j.error.message); e.rpc = j.error; throw e; } return j.result;
}
const mine = (n = 1) => call('generatetoaddress', [n, sink], true);
const newAddr = () => call('getnewaddress', ['', 'bech32'], true);
const addrOf = (spk) => spk.address || (spk.addresses || [])[0];
const received = async (a) => Math.round((await call('scantxoutset', ['start', [`addr(${a})`]])).total_amount * 1e8);
const confirmed = async (t) => { try { return ((await call('getrawtransaction', [t, true])).confirmations || 0) > 0; } catch { return false; } };
// Майнер дорогой сети: берёт транзакцию, только если она сама или вместе с потомками платит ставку.
async function mineAt(rate, blocks = 1) {
  const pool = await call('getrawmempool', [true]), take = new Set();
  const up = (id) => { for (const d of pool[id].depends || []) if (pool[d]) { up(d); take.add(d); } take.add(id); };
  const fee = (x) => (x.fees && x.fees.ancestor !== undefined ? x.fees.ancestor : x.ancestorfees / 1e8) * 1e8;
  for (const id of Object.keys(pool)) if (fee(pool[id]) / pool[id].ancestorsize >= rate) up(id);
  await call('generateblock', [sink, [...take]]);
  for (let i = 1; i < blocks; i++) await call('generateblock', [sink, []]);
}

// ── обозреватель поверх узла: настоящий переходник приложения (utxo_rpc.js), подменяется только сеть ──
const fees = { fastestFee: 3, halfHourFee: 3, hourFee: 2 };
async function honest(p, opts) {
  let m; const notFound = () => { const e = new Error('Transaction not found'); e.status = 404; throw e; };
  if (p === '/blocks/tip/height') return String(await call('getblockcount'));
  if ((m = p.match(/^\/block-height\/(\d+)$/))) return call('getblockhash', [Number(m[1])]);
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/hex$/))) { try { return await call('getrawtransaction', [m[1]]); } catch { return notFound(); } }
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/))) return { spent: (await call('gettxout', [m[1], Number(m[2]), true])) === null };
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})$/))) {
    let t; try { t = await call('getrawtransaction', [m[1], true]); } catch { return notFound(); }
    const status = t.blockhash ? { confirmed: true, block_height: (await call('getblockheader', [t.blockhash])).height, block_hash: t.blockhash } : { confirmed: false };
    return { txid: m[1], weight: t.weight, fee: 0, status, vout: t.vout.map((o) => ({ value: Math.round(o.value * 1e8), scriptpubkey: o.scriptPubKey.hex, scriptpubkey_address: addrOf(o.scriptPubKey) || null, scriptpubkey_type: o.scriptPubKey.type })) };
  }
  if (p === '/tx') return call('sendrawtransaction', [String(opts.body).trim()]);
  if (p === '/txs/package') return call('submitpackage', [JSON.parse(opts.body)]);
  const e = new Error('not found'); e.status = 404; throw e;
}
function explorer(name, lie = null) {
  const base = `https://${name}.test/api`;
  return makeSourceRpc({ netKey: NK, base, fetch: async (url, opts = {}) => {
    const p = String(url).slice(base.length); let body, status = 200;
    try { body = await honest(p, opts); } catch (e) { status = e.status || 400; body = e.rpc ? `sendrawtransaction RPC error: ${JSON.stringify(e.rpc)}` : String(e.message); }
    const l = lie ? lie(p) : undefined; if (l !== undefined) { body = l; status = 200; }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  } });
}

const makeBackend = () => ({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => Buffer.from(b).toString().slice(4) });
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
let feeAt = 0;
function nodeWallet() {
  const seed = W.seedFromMnemonic(PHRASE), index = feeAt++;            // у каждого приложения своя монета на доплату
  return {
    async fundingTx({ to, amountSats }) {
      const funded = await call('fundrawtransaction', [await call('createrawtransaction', [[], [{ [to]: Number(amountSats) / 1e8 }]]), { replaceable: false, fee_rate: LTC ? 10 : 2 }], true);
      const signed = await call('signrawtransactionwithwallet', [funded.hex], true), dec = await call('decoderawtransaction', [signed.hex]);
      const vout = dec.vout.findIndex((o) => addrOf(o.scriptPubKey) === to);
      return { txid: dec.txid, vout, amount: amountSats, raw: signed.hex, preview: { fee: '0.00001', outputs: dec.vout.map((o) => ({ amount: String(o.value), address: addrOf(o.scriptPubKey), kind: o.n === vout ? 'to' : 'change' })) } };
    },
    async publishRaw(netKey, raw, txid) { const t = await call('sendrawtransaction', [raw]); if (t !== txid) throw new Error('txid'); return { txid: t, accepted: ['regtest'] }; },
    feeAddress: () => W.makeWatch(seed, NK).at(84, 0, index).address,
    async rateFor() { return fees.fastestFee; },
    async feeCoin({ minSats = 0n, exclude = [] } = {}) {
      const r = await call('scantxoutset', ['start', [`addr(${this.feeAddress()})`]]);
      const l = r.unspents.map((u) => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)), chain: 0, index }))
        .filter((u) => !exclude.includes(`${u.txid}:${u.vout}`)).sort((a, b) => (a.amount < b.amount ? -1 : 1));
      return l.find((u) => u.amount > minSats) || l[l.length - 1] || null;
    },
    feeCoinKey: (nk, c) => Uint8Array.from(W.keyAt(seed, NK, 84, c.chain, c.index)),
  };
}
let appNo = 0;
function app(over = {}) {
  const dir = path.join(TMP, 'app' + (++appNo)), backend = makeBackend(); fs.mkdirSync(dir, { recursive: true });
  const open = () => createWalletStore({ dir, backend, platform: 'linux', keep: true, fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
  const A = { dir, backend, open, keyStore: open(), asks: [], phrases: [], answer: () => true, explorers: LTC ? [explorer('one')] : [explorer('one'), explorer('two')], wallet: nodeWallet() };
  A.svc = createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: path.join(dir, 'vaults'), keyStore: A.keyStore, wallet: A.wallet, engine: E, rpcsFor: () => A.explorers,
    confirm: async (title, message, detail) => { A.asks.push({ title, message, detail }); return A.answer(title); },
    showPhrases: async (x) => { A.phrases.push(x); return { owner: true, core: true }; }, askRevault: async () => { throw new Error('нет'); }, ...over });
  A.vdir = (id) => path.join(dir, 'vaults', NK, id);
  A.json = (id, f) => fileHelper(path.join(dir, 'vaults'), A.keyStore).read(NK, id, f);
  A.create = async (reserve, amount = AMT) => { for (let i = 0; ; i++) {
    try { return await A.svc.create({ coin: COIN, mainnet: false, level: 'SAFE', amount, netKeyOverride: NK, reserve }); }
    catch (e) { if (i > 5 || !/setup-signer не ответил/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 1500)); }   // занятая машина: подписант не успел запуститься
  } };
  A.view = async (id) => (await A.svc.list()).find((x) => x.id === id);
  return A;
}
const fund = async (A, n = 1) => { for (let i = 0; i < n; i++) await call('sendtoaddress', [A.wallet.feeAddress(), LTC ? 0.2 : 0.002], true); };
const tailOf = (a) => a.slice(-4);
const kindsOf = (r) => r.events.map((e) => e.kind + (e.level !== undefined ? '@' + e.level : ''));
const why = async (f) => { try { await f(); return null; } catch (e) { return e; } };

const T = {
  async liar() {
    const A = app(), reserve = await newAddr(), v = await A.create(reserve); await mine();
    const b = A.json(v.id, 'bundle.json'), ch = b.presigned.chain.levels, f = ch[0].from;
    await call('sendrawtransaction', [ch[0].transition.raw]); await mine(); await A.svc.watchAll(); await mine();
    say(await confirmed(ch[0].cancel.txid), 'первый чужой вывод отменён, деньги на уровне 1');
    const lie = (p) => (p === `/tx/${f.txid}/outspend/${f.vout}` ? { spent: false } : undefined);
    A.explorers = LTC ? [explorer('liar', lie)] : [explorer('one'), explorer('two'), explorer('three'), explorer('four'), explorer('liar', lie)];
    if (!LTC) {
      const l = await A.view(v.id);
      say(l.state === 'IDLE' && l.levelIndex === 1, 'один лжёт из пяти: экран показывает настоящий уровень', `${l.state} ${l.levelIndex}`);
      const e = await why(() => A.svc.start({ id: v.id }));
      say(!e, 'и владелец может начать вывод сам', e && e.message);
      await mine(); await A.svc.cancel({ id: v.id }); await mine();
    }
    const lvl = LTC ? 1 : 2, L = ch[lvl];
    if (L.cancel) {
      await call('sendrawtransaction', [L.transition.raw]); await mine();
      const k = kindsOf(await A.svc.watchAll()); await mine();
      say(await confirmed(L.cancel.txid), `чужой вывод на уровне ${lvl} отменён, хотя обозреватель лжёт об уровне 0`, k.join(', '));
    } else {
      const old = b.N; void old; await call('sendrawtransaction', [L.transition.raw]); await mine();
      say(kindsOf(await A.svc.watchAll()).includes(`ALERT_TERMINAL@${lvl}`), 'вывод на последнем уровне замечен, хотя обозреватель лжёт об уровне 0');
    }
  },
  async funding() {
    let disk = null, sentErr = null;
    const A = app({ showPhrases: async (x) => {
      const id = fs.readdirSync(path.join(A.dir, 'vaults', NK)).find((d) => /^[0-9a-f]{16}$/.test(d));
      disk = JSON.parse(VF.ioFor(x.owner, NK, id).unwrap('bundle.json', fs.readFileSync(path.join(A.vdir(id), 'bundle.json'), 'utf8')));                                  // даже зная основную фразу сейфа
      sentErr = await why(() => call('sendrawtransaction', [disk.funding.raw]));
    } });
    A.answer = (title) => title !== 'Пополнение сейфа';
    const e = await why(async () => A.create(await newAddr())); await mine(2);
    say(e && e.code === 'CANCELLED' && sentErr && await received(disk.vault.address) === 0, 'человек отказался — денег на адресе сейфа нет, байты с диска сеть не принимает', `${e && e.message} | ${sentErr && sentErr.message}`);
    A.svc = null;
    const B = app({ persist: async () => { throw new Error('память телефона полна'); } });
    const e2 = await why(async () => B.create(await newAddr()));
    say(e2 && e2.code === 'NOT_SAVED' && B.keyStore.list().length === 0, 'сейф не сохранился надёжно — пополнение не отправлено', e2 && e2.message);
  },
  async theft() {
    const PASS = 'тихая гавань 31', asked = [];
    const A = app({ askPassword: async (x) => { asked.push(x.mode); if (x.mode !== 'new' && !(await x.check(A.word))) throw new Error('окно закрыли'); return { password: A.word }; } }); A.word = PASS;
    const to = await newAddr(), v = await A.create(to); await mine();
    // Вор: все файлы программы, ключи из хранилища системы и всё, что ими открывается.
    const texts = [], walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else texts.push([n, fs.readFileSync(p, 'utf8')]); } };
    walk(A.dir);
    const rec = JSON.parse(Buffer.from(A.open().getKey('v' + v.id).slice(2), 'hex').toString('utf8')), key = VF.ioForKey(Buffer.from(rec.k, 'hex'), NK, v.id);
    const open = texts.map(([n, t]) => { try { return key.unwrap(n, t); } catch { return t; } }).join('\n') + JSON.stringify(rec);
    const raws = [...new Set(open.match(/\b0[123]000000[0-9a-f]{120,}\b/g) || [])], verdict = [];
    for (const raw of raws) { const [x] = await call('testmempoolaccept', [[raw]]); verdict.push(`${x.allowed ? 'ПРИНЯТА' : x['reject-reason']}`); }
    say(raws.length >= 5 && !verdict.includes('ПРИНЯТА'), `украдено всё, найдено транзакций: ${raws.length}, сеть не приняла ни одной`, verdict.join(' | '));
    say(verdict.some((x) => /script-verify|Schnorr|schnorr/.test(x)), 'переходы отвергнуты именно из-за подписи', verdict.join(' | '));
    say(!open.includes(A.phrases[0].owner) && !open.includes(A.phrases[0].revault) && !rec.p, 'фраз сейфа среди украденного нет');
    // Переход всё же утёк (строка восстановления с бумаги): сторож отменяет его без пароля, сразу после перезапуска.
    A.word = 'не тот пароль 5'; const no = await why(() => A.svc.core({ id: v.id })); A.word = PASS; asked.length = 0;
    say(no && no.code === 'CANCELLED', 'строка восстановления без пароля не показывается', no && no.message);
    const box = JSON.parse(await VF.openBox(fs.readFileSync(path.join(A.vdir(v.id), 'locked.json'), 'utf8'), { password: PASS }, NK, v.id));
    await call('sendrawtransaction', [box.t[0]]); await mine();
    const fresh = createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: path.join(A.dir, 'vaults'), keyStore: A.open(), wallet: A.wallet, engine: E, rpcsFor: () => A.explorers, confirm: async () => true, showPhrases: async () => {}, askPassword: async () => { throw new Error('сторож спросил пароль'); } });
    const k = kindsOf(await fresh.watchAll()); await mine();
    const l = (await fresh.list()).find((x) => x.id === v.id);
    say(k.includes('cancel-published@0') && l.state === 'IDLE' && l.levelIndex === 1 && !asked.length, 'утёкший переход сторож отменил без пароля, деньги снова в сейфе', `${k.join()} ${l.state} ${l.levelIndex}`);
    // Хозяин с паролем проходит весь путь: сеть принимает возвращённые подписи.
    const b = A.json(v.id, 'bundle.json'), s1 = await A.svc.start({ id: v.id }); await mine();
    say(await confirmed(s1.txid) && !kindsOf(await fresh.watchAll()).some((x) => /cancel/.test(x)), 'с паролем вывод начат, сеть приняла, сторож не мешает');
    await mine(b.N); const out = await newAddr(), s2 = await A.svc.finish({ id: v.id, to: out }); await mine();
    say(await confirmed(s2.txid) && await received(out) > 0, 'и завершён на указанный адрес');
    const to2 = await newAddr(), w = await A.create(to2); await mine(); await A.svc.reserve({ id: w.id, tail: tailOf(to2) }); await mine(2);
    say(await received(to2) > 0, 'второй сейф закрыт паролем на аварийный адрес', String(await received(to2)));
  },
  async duo() {
    const PASS = 'тихая гавань 31', link = {};
    const A = app({ askPassword: async (x) => { if (x.mode !== 'new' && !(await x.check(PASS))) throw new Error('окно закрыли'); return { password: PASS }; }, linkPhone: async (x) => link.act(x) });
    const P = app({ sealFiles: false }), feed = async (list) => { let r = null; for (const text of list) r = await P.svc.scan({ text }); return r; };
    const give = async (id) => { link.act = async (x) => { const g = await feed(x.frames); if (!x.check(g.code)) throw new Error('код'); }; await A.svc.phoneGive({ id }); };
    const to = await newAddr(), v = await A.create(to); await mine(); const lv = A.json(v.id, 'bundle.json').presigned.chain.levels; await give(v.id);
    // Вор знает пароль: всё, что открывается на компьютере, — в сеть.
    const all = [], walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else all.push([n, fs.readFileSync(p, 'utf8')]); } }; walk(A.dir);
    const rec = JSON.parse(Buffer.from(A.open().getKey('v' + v.id).slice(2), 'hex').toString('utf8')), io = VF.ioForKey(Buffer.from(rec.k, 'hex'), NK, v.id);
    const seen = (await Promise.all(all.map(async ([n, t]) => { try { return await VF.openBox(t, { password: PASS }, NK, v.id); } catch { try { return io.unwrap(n, t); } catch { return t; } } }))).join('\n');
    const raws = [...new Set(seen.match(/\b0[123]000000[0-9a-f]{120,}\b/g) || [])], took = [];
    for (const raw of raws) { const [x] = await call('testmempoolaccept', [[raw]]); if (x.allowed) took.push(raw.slice(0, 40)); }
    say(raws.length >= 5 && !took.length && seen.includes('"away":1'), `вор с паролем: найдено транзакций ${raws.length}, сеть не приняла ни одной`, took.join());
    // Обычный вывод: разрешает компьютер, начинает телефон, завершает компьютер.
    link.act = async (x) => { link.sent = await feed(x.frames); };
    const s1 = await A.svc.start({ id: v.id }); await mine();
    say(s1.phone === true && await confirmed(lv[0].transition.txid) && link.sent.txid === lv[0].transition.txid, 'разрешение с компьютера, переход от телефона — сеть приняла');
    const quiet = [...kindsOf(await A.svc.watchAll()), ...kindsOf(await P.svc.watchAll())]; say(!quiet.some((x) => /cancel|ALERT/.test(x)), 'сторожа обоих устройств не мешают', quiet.join());
    await mine(A.json(v.id, 'bundle.json').N); const out = await newAddr(), s2 = await A.svc.finish({ id: v.id, to: out }); await mine();
    say(await confirmed(s2.txid) && await received(out) > 0 && kindsOf(await P.svc.watchAll()).includes('finished-elsewhere'), 'вывод завершён, телефон это понял');
    // Закрытие сейфа с телефона, компьютер выключен.
    const to2 = await newAddr(), w = await A.create(to2); await mine(); await give(w.id); await P.svc.reserve({ id: w.id, tail: tailOf(to2) }); await mine(2);
    const k2 = kindsOf(await A.svc.watchAll()); say(await received(to2) > 0 && k2.includes('reserve-elsewhere') && !k2.some((x) => /ALERT/.test(x)), 'сейф закрыт с телефона, компьютер это понял без тревоги', `${await received(to2)} ${k2.join()}`);
    // Телефон украден и взломан: вор начинает вывод сам, без разрешения, — компьютер отменяет.
    const u = await A.create(await newAddr()); await mine(); await give(u.id); const full = JSON.parse(fs.readFileSync(path.join(P.vdir(u.id), 'bundle.json'), 'utf8'));
    await call('sendrawtransaction', [full.presigned.chain.levels[0].transition.raw]); await mine(); const k3 = kindsOf(await A.svc.watchAll()); await mine();
    const x3 = await A.view(u.id); say(k3.includes('cancel-published@0') && x3.state === 'IDLE' && x3.levelIndex === 1, 'с украденного телефона начат вывод — компьютер отменил его сам', `${k3.join()} ${x3.state}`);
  },
  async files() {
    const A = app(), v = await A.create(await newAddr()); await mine();
    const raws = [];
    const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); if (fs.statSync(f).isDirectory()) walk(f); else raws.push([n, fs.readFileSync(f, 'utf8')]); } };
    walk(A.dir);
    const b = A.json(v.id, 'bundle.json'), R = A.json(v.id, 'reserve.json');
    const secrets = [b.funding.txid, b.presigned.chain.levels[0].transition.raw, b.presigned.chain.levels[0].cancel.raw, R.levels[0].raw, A.phrases[0].owner];
    say(raws.length >= 6 && !raws.some(([n, t]) => n !== 'meta.json' && secrets.some((x) => t.includes(x))), `в файлах приложения (${raws.length} шт.) нет подписанных транзакций и фразы`, raws.filter(([, t]) => secrets.some((x) => t.includes(x))).map(([n]) => n).join(', '));
    say(!/"raw"|0200000000010/.test(raws.map((x) => x[1]).join('')), 'и ничего похожего на готовую транзакцию');
    // Файлы прежней версии (открытые) шифруются при первом обращении.
    const vd = A.vdir(v.id); fs.rmSync(path.join(vd, 'copy'), { recursive: true });
    fs.writeFileSync(path.join(vd, 'bundle.json'), JSON.stringify(b, null, 2)); fs.writeFileSync(path.join(vd, 'reserve.json'), JSON.stringify(R));
    const B = createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: path.join(A.dir, 'vaults'), keyStore: A.keyStore, wallet: A.wallet, engine: E, rpcsFor: () => A.explorers, confirm: async () => true, showPhrases: async () => {} });
    const l = (await B.list()).find((x) => x.id === v.id);
    say(l.state === 'IDLE' && !fs.readFileSync(path.join(vd, 'bundle.json'), 'utf8').includes(b.funding.txid) && !fs.readFileSync(path.join(vd, 'reserve.json'), 'utf8').includes(R.levels[0].raw)
      && A.json(v.id, 'bundle.json').checksum === b.checksum && fs.existsSync(path.join(vd, 'copy', 'reserve.json')), 'сейф прежней версии открыт, его файлы зашифрованы и продублированы', JSON.stringify(l));
    // Потеряны приложение и хранилище ключей: файлы открываются основной фразой сейфа.
    const ph = path.join(TMP, 'p.txt'), out = path.join(TMP, 'unsealed'); fs.writeFileSync(ph, A.phrases[0].owner + '\n');
    require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'scripts/vault_unseal.js'), '--dir', vd, '--mnemonic-file', ph, '--out', out], { stdio: 'pipe' });
    say(E.lifecycle.loadVault(out).bundle.checksum === b.checksum, 'scripts/vault_unseal.js открывает файлы сейфа по его фразе');
  },
  async broken() {
    const cut = (f) => { const t = fs.readFileSync(f, 'utf8'); fs.writeFileSync(f, t.slice(0, t.length >> 1)); };
    const cases = [
      ['разрешения испорчены', (A, id) => fs.writeFileSync(path.join(A.vdir(id), 'unvault-notes.json'), '{'), null],
      ['паспорт испорчен', (A, id) => cut(path.join(A.vdir(id), 'bundle.json')), null],
      ['паспорт и копия испорчены', (A, id) => { cut(path.join(A.vdir(id), 'bundle.json')); cut(path.join(A.vdir(id), 'copy', 'bundle.json')); }, 'ALERT_HEALED'],
      ['каталог сейфа стёрт', (A, id) => fs.rmSync(A.vdir(id), { recursive: true }), 'ALERT_HEALED'],
      ['хранилище ключей испорчено', (A) => cut(path.join(A.dir, 'vault_keys.json')), null],
      ['хранилище и его копия испорчены', (A) => { cut(path.join(A.dir, 'vault_keys.json')); cut(path.join(A.dir, 'vault_keys.json.bak')); }, 'ALERT_HEALED'],
      ['хранилище и его копия стёрты', (A) => { fs.rmSync(path.join(A.dir, 'vault_keys.json')); fs.rmSync(path.join(A.dir, 'vault_keys.json.bak')); }, 'ALERT_HEALED'],
      ['в хранилище подложен пустой список', (A) => { for (const f of ['vault_keys.json', 'vault_keys.json.bak']) fs.writeFileSync(path.join(A.dir, f), '{"version":1,"wallets":[]}'); }, 'ALERT_HEALED'],
      ['связка ключей системы закрылась', (A) => { A.backend.isEncryptionAvailable = () => false; }, 'ALERT_FILES'],
    ];
    const again = (A) => createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: path.join(A.dir, 'vaults'), keyStore: A.open(), wallet: A.wallet, engine: E, rpcsFor: () => A.explorers, confirm: async () => true, showPhrases: async () => {} });
    // Два случая сразу: каждый — свой сейф, а блоки у них общие.
    for (const [name, spoil, alert] of cases) {
      const A = app(), to = await newAddr(), v = await A.create(to), w = await A.create(to); await mine();
      const c = A.json(v.id, 'bundle.json').presigned.chain.levels, c2 = A.json(w.id, 'bundle.json').presigned.chain.levels; await A.svc.watchAll();
      spoil(A, v.id);
      // Кнопки «Отменить» и «Резерв» работают и с испорченными файлами — до того, как их починит обход сторожа.
      await call('sendrawtransaction', [c2[0].transition.raw]); await mine();
      const e1 = await why(() => A.svc.cancel({ id: w.id }));
      await call('sendrawtransaction', [c[0].transition.raw]); await mine();
      const k = kindsOf(await A.svc.watchAll()); await mine();
      say(await confirmed(c[0].cancel.txid) && k.some((x) => /^cancel/.test(x)) && (!alert || k.some((x) => x.startsWith(alert))), `${name}: чужой вывод всё равно отменён${alert ? ', человек предупреждён' : ''}`, k.join(', '));
      const e2 = await why(() => A.svc.reserve({ id: v.id, tail: tailOf(to) })); await mine();
      say(!e1 && !e2 && await confirmed(c2[0].cancel.txid) && await received(to) > 0, `${name}: отмена и аварийный вывод кнопкой работают`, `${e1 && e1.message} | ${e2 && e2.message}`);
      A.backend.isEncryptionAvailable = () => true;
      const l = (await again(A).list()).find((x) => x.id === w.id);
      say(l && l.state === 'IDLE' && l.levelIndex === 1 && !l.error, `${name}: после перезапуска сейф на месте`, JSON.stringify(l));
    }
    // Ключи стёрли при закрытом приложении: пустой список и молчащий сторож — ложь, человек должен узнать.
    const A = app(), v = await A.create(await newAddr()); await mine();
    for (const f of ['vault_keys.json', 'vault_keys.json.bak']) fs.rmSync(path.join(A.dir, f));
    const B = again(A), l = await B.list({ coin: COIN }), k = (await B.watchAll()).events;
    say(l.length === 1 && l[0].errorCode === 'NO_KEYS' && k.some((e) => e.kind === 'ALERT_NO_KEYS' && e.id === v.id), 'файлы сейфа есть, а ключей нет — сейф виден в списке, человек предупреждён', JSON.stringify([l, k]));
    // Список испорченных: по нему восстановление из копии на телефоне решает, чьи файлы заменить.
    const D = app(), d1 = await D.create(await newAddr()), d2 = await D.create(await newAddr()); await mine(); await D.svc.watchAll();
    cut(path.join(D.vdir(d1.id), 'bundle.json')); cut(path.join(D.vdir(d1.id), 'copy', 'bundle.json'));
    const fresh = again(D).damaged();
    say(fresh.length === 1 && fresh[0] === d1.id && fresh[0] !== d2.id && !D.svc.damaged().length, 'испорченный сейф назван, исправный — нет; пока программа помнит его файлы, она чинит их сама', JSON.stringify(fresh));
  },
  async spike() {
    for (const rich of [true, false]) {
      fees.fastestFee = 3;
      const A = app(), v = await A.create(await newAddr()); if (rich) await call('sendtoaddress', [A.wallet.feeAddress(), LTC ? 0.2 : 0.002], true); await mine();
      const c = A.json(v.id, 'bundle.json').presigned.chain.levels, RATE = LTC ? 200 : 40;
      await call('sendrawtransaction', [c[0].transition.raw]); await mine();
      fees.fastestFee = RATE;
      const r = await A.svc.watchAll(), k = kindsOf(r); await mineAt(RATE);
      if (rich) {
        say(await confirmed(c[0].cancel.txid) && k.includes('cancel-bumped@0'), `сеть подорожала до ${RATE}: отмена с доплатой прошла в первый же блок`, JSON.stringify(r.events));
        // Подорожала ещё раз, пока отмена ждёт: доплата повышается той же монетой.
        await call('sendrawtransaction', [c[1].transition.raw]); await mine();
        const a = (await A.svc.watchAll()).events.find((e) => e.kind === 'cancel-bumped'), same = kindsOf(await A.svc.watchAll()).filter((x) => /bumped/.test(x)).length;
        fees.fastestFee = RATE * (LTC ? 6 : 3); const b2 = await A.svc.watchAll(), z = b2.events.find((e) => e.kind === 'cancel-bumped');
        // Узлы Litecoin замен не принимают: там запас втрое даётся сразу, а о нехватке говорится человеку.
        if (LTC) { say(a && b2.events.some((e) => e.kind === 'ALERT_BUMP'), 'подорожала сверх запаса — человек предупреждён', JSON.stringify(b2.events)); await mineAt(RATE * 2.5); say(await confirmed(c[1].cancel.txid), 'запаса хватает на рост ставки в 2,5 раза'); }
        if (!LTC) await mineAt(RATE * 2.5);
        if (!LTC) say(a && z && Number(z.fee) > Number(a.fee) && await confirmed(c[1].cancel.txid), 'подорожала ещё — доплата повышена той же монетой, отмена прошла', JSON.stringify([a, z, b2.events]));
        say(same === 1 || same === 0, 'повторный обход при той же ставке новых монет не тратит');
      } else say(!(await confirmed(c[0].cancel.txid)) && k.includes('ALERT_BUMP_NO_COIN@0'), 'монет на доплату нет — человек предупреждён, сколько нужно', JSON.stringify(r.events));
    }
    fees.fastestFee = 3; await mine();
  },
  async reserve() {
    const RATE = LTC ? 200 : 40;
    // Из покоя: и переход, и аварийный перевод попадают в один дорогой блок.
    for (const from of ['idle', 'thief']) {
      fees.fastestFee = 3;
      const A = app(), to = await newAddr(), v = await A.create(to); await fund(A, 2); await mine();
      const c = A.json(v.id, 'bundle.json').presigned.chain.levels, R = A.json(v.id, 'reserve.json');
      if (from === 'thief') { await call('sendrawtransaction', [c[0].transition.raw]); await mine(); }
      fees.fastestFee = RATE;
      const r = await A.svc.reserve({ id: v.id, tail: tailOf(to) });
      say(r.bumped && /доплатит за скорость/.test(A.asks[A.asks.length - 1].detail), `${from}: аварийный вывод доплачен, об этом сказано в окне`, JSON.stringify(r));
      const quiet = kindsOf(await A.svc.watchAll()).filter((k) => /cancel|TERMINAL|NO_EVIDENCE/.test(k));
      say(!quiet.length, `${from}: свой сторож аварийному выводу не мешает и не пугает`, quiet.join(', '));
      await mineAt(RATE);
      say(await confirmed(R.levels[0].txid) && await received(to) > 0, `${from}: деньги на аварийном адресе в первом же блоке при ставке ${RATE}`);
    }
    // Ушёл в дешёвой сети, а потом она подорожала: сторож доплачивает сам.
    fees.fastestFee = LTC ? 5 : 3;
    const A = app(), to = await newAddr(), v = await A.create(to); await fund(A, 2); await mine();
    const c = A.json(v.id, 'bundle.json').presigned.chain.levels, R = A.json(v.id, 'reserve.json');
    await call('sendrawtransaction', [c[0].transition.raw]); await mine();
    const r = await A.svc.reserve({ id: v.id, tail: tailOf(to) }); fees.fastestFee = RATE;
    const k = kindsOf(await A.svc.watchAll()); await mineAt(RATE);
    say(!r.bumped && k.includes('reserve-bumped@0') && await confirmed(R.levels[0].txid), 'аварийный вывод ждал блока, сеть подорожала — сторож доплатил, перевод прошёл', JSON.stringify([r, k]));
    await mine(); const after = kindsOf(await A.svc.watchAll()), l = await A.view(v.id);
    say(!after.length && l.state === 'EMPTY' && l.meta.closedTxid === R.levels[0].txid, 'закрытый сейф тревог не поднимает', `${after} ${l.state}`);
    // Монет на доплату нет: перевод всё равно уходит, человек знает, сколько не хватает.
    fees.fastestFee = 3;
    const B = app(), to2 = await newAddr(), w = await B.create(to2); await mine();
    fees.fastestFee = RATE; const q = await B.svc.reserve({ id: w.id, tail: tailOf(to2) });
    say(q.txid && !q.bumped && Number(q.needCoin) > 0, 'монет на доплату нет — перевод ушёл, сумма названа', JSON.stringify(q));
    fees.fastestFee = 3; await mine();
  },
  async coins() {
    // Два сейфа крадут разом: каждой отмене своя монета, иначе вторая доплата вытеснила бы первую.
    fees.fastestFee = 3; const RATE = LTC ? 200 : 40;
    const A = app(), v = await A.create(await newAddr()), w = await A.create(await newAddr()); await fund(A, 2); await mine();
    const a = A.json(v.id, 'bundle.json').presigned.chain.levels, b = A.json(w.id, 'bundle.json').presigned.chain.levels;
    await call('sendrawtransaction', [a[0].transition.raw]); await call('sendrawtransaction', [b[0].transition.raw]); await mine();
    fees.fastestFee = RATE; const k = kindsOf(await A.svc.watchAll()); await A.svc.watchAll(); await mineAt(RATE);
    say(k.filter((x) => x === 'cancel-bumped@0').length === 2 && await confirmed(a[0].cancel.txid) && await confirmed(b[0].cancel.txid), 'два сейфа сразу: обе отмены доплачены разными монетами и прошли', k.join(', '));
    fees.fastestFee = 3; await mine();
  },
  async last() {
    const drain = async (A, id, to) => { const c = A.json(id, 'bundle.json').presigned.chain.levels;
      for (const L of c) { await call('sendrawtransaction', [L.transition.raw]); await mine(); if (L.cancel) { await A.svc.watchAll(); await mine(); } } return c[c.length - 1]; };
    let shift = 0; const now = () => Date.now() + shift;
    fees.fastestFee = 3;
    const A = app({ now }), to = await newAddr(), v = await A.create(to); await mine();
    const b = A.json(v.id, 'bundle.json'), R = A.json(v.id, 'reserve.json'), L = await drain(A, v.id), half = Math.ceil(b.N / 2);
    const e1 = (await A.svc.watchAll()).events.find((e) => e.kind === 'ALERT_TERMINAL');
    say(e1 && e1.autoHours > 0 && e1.autoHours <= b.N * E.networks.NETWORKS[NK].blockSeconds / 7200 + 0.1, 'последний уровень: тревога называет, через сколько часов сторож сам спасёт деньги', JSON.stringify(e1));
    const cut = async (n) => { while (n > 0) { await mine(Math.min(n, 100)); n -= 100; } };
    await cut(half - 5); shift = 20 * 60_000;
    say(kindsOf(await A.svc.watchAll()).every((k) => k !== 'reserve-auto') && !(await confirmed(R.levels[L.index].txid)), 'половина срока не прошла — сторож ждёт человека');
    await mine(6);
    // Приложение открыли только что: первая тревога даёт время ответить.
    const B = createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: path.join(A.dir, 'vaults'), keyStore: A.keyStore, wallet: A.wallet, engine: E, rpcsFor: () => A.explorers, now, confirm: async () => true, showPhrases: async () => {} });
    const e2 = (await B.watchAll()).events.find((e) => e.kind === 'ALERT_TERMINAL');
    say(e2 && e2.autoHours <= 0.6, 'приложение открыли позже половины срока — у человека есть время ответить', JSON.stringify(e2));
    // Один обозреватель против остальных: деньги его слову не доверяются.
    shift += 31 * 60_000;
    const e3 = (await A.svc.watchAll()).events; await mine();
    say(e3.some((e) => e.kind === 'reserve-auto' && e.to === to) && await confirmed(R.levels[L.index].txid) && await received(to) > 0, 'человек молчит полсрока — деньги на его аварийном адресе, а не у вора', JSON.stringify(e3));
    say(!kindsOf(await A.svc.watchAll()).length, 'после спасения тревог нет');
    // Это мой вывод: человек подтвердил — сторож не вмешивается.
    const C = app({ now }), to2 = await newAddr(), w = await C.create(to2); await mine();
    const R2 = C.json(w.id, 'reserve.json'), L2 = await drain(C, w.id);
    const s = await C.svc.start({ id: w.id }); await C.svc.watchAll(); shift += 60 * 60_000; await cut(half + 2);
    say(s.claimed && !kindsOf(await C.svc.watchAll()).some((k) => /auto|TERMINAL/.test(k)) && !(await confirmed(R2.levels[L2.index].txid)), 'человек ответил «это мой вывод» — сторож не вмешивается', JSON.stringify(s));
    // Сейф прежней версии о последнем рубеже не предупреждён: только тревога.
    const D = app({ now }), x = await D.create(await newAddr()); await mine();
    const io = VF.ioFor(D.phrases[0].owner, NK, x.id), R3 = D.json(x.id, 'reserve.json'); delete R3.auto;
    for (const d of ['', 'copy']) fs.writeFileSync(path.join(D.vdir(x.id), d, 'reserve.json'), io.wrap('reserve.json', JSON.stringify(R3)));
    await drain(D, x.id); await cut(half + 2); await D.svc.watchAll(); shift += 60 * 60_000;
    const e4 = (await D.svc.watchAll()).events;
    say(e4.some((e) => e.kind === 'ALERT_TERMINAL' && !e.autoHours) && !e4.some((e) => e.kind === 'reserve-auto'), 'сейф прежней версии: без согласия человека сторож сам денег не отправляет', JSON.stringify(e4));
    if (!LTC) {
      const F = app({ now }), to4 = await newAddr(), y = await F.create(to4); await mine();
      const lf = F.json(y.id, 'bundle.json').presigned.chain.levels, last = lf[lf.length - 1];
      const lie = (p) => (p === `/tx/${last.transition.txid}` ? { txid: last.transition.txid, weight: 400, fee: 0, status: { confirmed: true, block_height: 1, block_hash: '00'.repeat(32) }, vout: [{ value: 400000, scriptpubkey: '51', scriptpubkey_type: 'x' }] } : p === `/tx/${last.transition.txid}/outspend/0` ? { spent: false } : undefined);
      F.explorers = [explorer('one'), explorer('two'), explorer('liar', lie)];
      await F.svc.watchAll(); shift += 60 * 60_000; const e5 = (await F.svc.watchAll()).events;
      say(!e5.some((e) => /^reserve|ALERT_RESERVE/.test(e.kind)), 'один обозреватель выдумал вывод с последнего уровня — сторож денег не трогает', JSON.stringify(e5));
    }
  },
  async own() {
    const A = app(), v = await A.create(await newAddr()); await mine();
    const b = A.json(v.id, 'bundle.json'), all = A.svc.ownAddresses();
    say(all.has(b.vault.address.toLowerCase()) && all.has(b.unvault.address.toLowerCase()) && b.presigned.chain.levels.filter((x) => x.vault).every((x) => all.has(x.vault.address.toLowerCase())), `адреса сейфа всех уровней известны (${all.size})`);
    const e = await why(() => A.create(b.vault.address)); say(e, 'адрес сейфа как резервный — отказ', '');
    await A.svc.start({ id: v.id }); await mine(b.N + 1);
    const f = await why(() => A.svc.finish({ id: v.id, to: b.vault.address })); say(f && /адрес/.test(f.message), 'вывод на адрес своего сейфа — отказ', f && f.message);
  },
};

(async () => {
  await W.init();
  E.setupSigner.configureSpawn({ script: path.join(ROOT, 'desktop/lib/vendor/setup_signer_child.js'), env: null });
  sink = await call('getnewaddress', [], true); process.env.AV_REGTEST_COIN_FEE_ADDRESS = await newAddr(); await mine();
  for (const [n, f] of Object.entries(T)) { if (ONLY && !ONLY.includes(n)) continue; console.log(`\n══ ${n} (${COIN}) ══`); try { await f(); } catch (e) { say(false, `${n}: ${e.message}`, e.stack); } }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(fail ? 1 : 0);
})();
