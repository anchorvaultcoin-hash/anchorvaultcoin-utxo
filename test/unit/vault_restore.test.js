// СЕЙФ ПЕРЕЖИВАЕТ ПРОПАВШЕЕ УСТРОЙСТВО: строка восстановления сохраняется до отправки денег, сейф возвращается по ней и
// основной фразе в самом приложении, копия телефона не несёт основной фразы. И ещё: разрешение на вывод, который до сети не
// дошёл, снимается; ставку сети называет не один обозреватель.
'use strict';
require('../finish.js');
require('../both_kinds.js')(__filename);
const fs = require('fs'), path = require('path');
const stand = require('../password_stand.js'), CF = require('../../desktop/lib/core_file.js');
const ROOT = path.join(__dirname, '..', '..');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const why = async (f) => { try { await f(); return {}; } catch (e) { return e; } };

(async () => {
  const T = await stand(), { E, L, NK, BTC, hand, chain } = T;
  const opened = (text, by) => E.owner.openString(E.core.readSealed(text), typeof by === 'string' ? { owner: by } : by), dec = (s) => E.core.readSealed(s) || E.core.decodeCore(s);
  let sent = 0, down = false; const put = chain.add; chain.add = (...a) => { if (down) throw new Error('min relay fee not met'); sent++; return put(...a); };
  const net = (dir) => { try { return fs.readdirSync(path.join(dir, 'v', NK)).filter((x) => /^[0-9a-f]{16}$/.test(x)); } catch { return []; } };
  const all = (dir) => { const o = []; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); if (fs.statSync(f).isDirectory()) walk(f); else o.push(fs.readFileSync(f, 'utf8')); } }; walk(dir); return o.join('\n'); };
  const secret = (store, id) => JSON.parse(Buffer.from(store.getKey('v' + id).slice(2), 'hex'));

  // Человек в окне основной фразы: что показали, что он ввёл.
  const man = { phrase: null, seen: [] };
  const askOwner = async ({ about, check }) => { man.seen.push(about); if (!man.phrase || !check(man.phrase)) throw new Error('окно закрыли'); return { phrase: man.phrase }; };
  const asks = [], confirm = async (title, message, detail) => { asks.push({ title, detail }); return true; };
  let n = 0;
  const device = (x = {}) => { const dir = fs.mkdtempSync(path.join(T.dir, `dev${++n}-`)), keyStore = T.newStore(dir);
    return { dir, keyStore, s: T.make({ dir: path.join(dir, 'v'), keyStore, askOwner, confirm, ...x }), again: () => T.make({ dir: path.join(dir, 'v'), keyStore: T.newStore(dir), askOwner, confirm, ...x }) }; };
  const PHONE = { sealFiles: false, askPassword: null, linkPhone: null };
  const open = async (s, saved, o = {}) => { hand.saved = saved; if (o.fresh !== false) await s.setReserveAddress({ ...BTC, address: T.addr() }); const r = await s.create({ ...BTC, level: 'SAFE', amount: '0.005', ...o.args }); chain.mine(); delete hand.saved; return { ...r, ...T.phrases.at(-1), id: r.id }; };

  console.log('══ строка восстановления — до денег ══');
  let at = null; hand.onPhrases = () => { at = sent; };
  const A = device(), a = await open(A.s, { owner: true, core: true }); hand.onPhrases = null;
  say(at === 0 && sent === 1 && a.core.startsWith('AVCORE1') && opened(a.core, a.owner).funding.txid === a.fundingTxid, 'строку показывают вместе с фразами, пока ни одной монеты не отправлено');
  say(/^AnchorVaultCoin-sBTC-[A-Za-z0-9]{8}\.txt$/.test(a.file.name) && a.file.text.trimEnd().endsWith('\n' + a.core) && a.file.text.includes('…' + a.address.slice(-8) + '\n') && !a.file.text.includes(a.address) && a.file.tail === a.core.slice(-4) && a.file.text.includes(`: ${a.file.tail}\n`), 'файл называет сейф сам: монета, адрес, проверочные знаки, строка в конце', a.file.name);
  say(/строка восстановления сохранена\?/.test(asks.at(-1).detail), 'последний вопрос перед отправкой — и о строке');
  say((await T.row(A.s, a.id)).toSave.length === 0, 'всё сохранено — напоминания у сейфа нет');
  const B = device(), b = await open(B.s, undefined);
  say(/Строка восстановления не сохранена/.test(asks.at(-1).detail) && (await T.row(B.s, b.id)).toSave.join() === 'core', 'не сохранил — вопрос говорит об этом прямо, а сейф напоминает');
  hand.saved = { core: false }; const e1 = await why(() => B.s.saveCore({ id: b.id })); hand.saved = { core: true };
  const left = (await T.row(B.s, b.id)).toSave.join(); await B.s.saveCore({ id: b.id }); delete hand.saved; const shown = T.phrases.at(-1);
  say(e1.code === 'CANCELLED' && left === 'core' && (await T.row(B.s, b.id)).toSave.length === 0 && shown.core === b.core && !shown.owner && !shown.revault, 'сохранить её можно и потом; окно закрыли — напоминание остаётся; фраз компьютер второй раз не показывает');
  const C = device(PHONE), c = await open(C.s, { owner: false, core: false });
  hand.saved = { owner: true, core: true }; const both = (await T.row(C.s, c.id)).toSave.join(); await C.s.saveCore({ id: c.id }); delete hand.saved;
  say(both === 'core,owner' && T.phrases.at(-1).owner === c.owner && (await T.row(C.s, c.id)).toSave.length === 0, 'телефон напоминает и об основной фразе, если её не записали', both);
  { const D = device({ linkPhone: async () => { throw new Error('закрыли'); } }), d = await open(D.s, undefined);
    say((await why(() => D.s.phoneGive({ id: d.id }))).code === 'SAVE_CORE_FIRST', 'сейф без сохранённой строки телефону не доверить: компьютер потом её не покажет'); }

  console.log('\n══ строка в том виде, в каком её вернут ══');
  const say2 = (text, l) => { const r = CF.coreFrom(text, dec); say(!!r.core && r.core.tail === a.address.slice(-8) && r.core.net === NK, l); };
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y), b0 = b;
  for (const lang of ['ru', 'en', 'zh']) say2(CF.coreFile({ core: a.core, address: a.address, coin: 'Bitcoin', ticker: 'BTC', level: 'SAFE', lang }).text, `файл целиком (${lang})`);
  say2(a.core.toLowerCase(), 'строчными буквами');
  say2('Пишу себе:\n> ' + a.core.match(/.{1,60}/g).join('\n> ') + '\n> --\n> конец', 'разорванная почтой, со значками ответа');
  say2(`  "${a.core}".  `, 'в кавычках и с точкой');
  say(CF.coreFrom(a.core.slice(0, -9), dec).seen === true && CF.coreFrom(a.core.slice(0, -9), dec).core === null && CF.coreFrom('просто письмо', dec).seen === false, 'обрезанная строка и письмо без строки — разные ответы');

  { const doc = fs.readFileSync(path.join(ROOT, 'docs', 'VAULT_P2WSH.md'), 'utf8').match(/```python\n([\s\S]*?)```/)[1], r = require('child_process').spawnSync('python3', ['-I', '-c', doc], { input: `${a.core}\n${a.owner}\n`, encoding: 'utf8' });
    if (r.error) console.log('     (python3 здесь нет — пример из документа не проверен)');
    else say(r.status === 0 && E.core.encodeCore(JSON.parse(r.stdout)) === E.core.encodeCore(opened(a.core, a.owner)), 'пример из документа открывает строку фразой и читает её без кода проекта', r.stderr.slice(-300)); }
  { const zlib = require('zlib'), B32 = require('@scure/base').bech32m, whole = opened(a.core, a.owner), plain = E.core.encodeCore(whole), NO = 1e6, words = B32.decode(a.core.toLowerCase(), NO).words, raw = zlib.inflateRawSync(Buffer.from(B32.fromWords(words)));
    const again = (fn) => { const x = Buffer.from(raw); fn(x); require('crypto').createHash('sha256').update(x.subarray(1, -4)).digest().copy(x, x.length - 4, 0, 4); return B32.encode('avcore', B32.toWords(zlib.deflateRawSync(x)), NO).toUpperCase(); };
    say(same(whole, opened(a.core, { backup: a.revault })) && opened(a.core, b0.owner) === null && opened(a.core, { backup: a.owner }) === null, 'открывает основная фраза и открывает запасная; чужая — нет');
    const bits = [...whole.tsigs, ...whole.csigs.filter(Boolean), ...whole.auth, whole.funding.txid, ...(whole.keys.sets ? whole.keys.sets.flat() : [whole.keys.main, whole.keys.revault])].map((h) => Buffer.from(h, 'hex'));
    say(raw[0] === 3 && !bits.some((x) => raw.includes(x.subarray(-32))) && !raw.includes('SAFE') && !raw.includes(a.address.slice(0, -8)) && !raw.includes('500000'), 'без фразы в строке нет ни подписей, ни ключей, ни суммы, ни адреса целиком');
    const at = [1, 3, 15, 24, 60, 90, 125, 200, raw.length - 30, raw.length - 6]; say(at.every((i) => { const t = again((x) => { x[i] ^= 1; }); try { return opened(t, a.owner) === null; } catch { return true; } }) && same(opened(again(() => {}), a.owner), whole), 'изменённый байт внутри не проходит, даже если внешние суммы пересчитаны');
    say((() => { try { E.core.decodeCore(a.core); return false; } catch (e) { return e.code === 'SEALED'; } })() && E.core.readSealed(plain) === null && a.core === E.core.sealCore(await E.core.restoreBundle(whole)), 'прежняя открытая строка отличается от запечатанной; один сейф даёт одну и ту же строку'); }
  console.log('\n══ компьютер пропал ══');
  const N = device(); man.phrase = a.revault;
  say((await why(() => N.s.restore({ text: a.file.text, mainnet: false }))).code === 'CANCELLED' && !net(N.dir).length && !N.keyStore.list().length, 'запасная фраза вместо основной не подходит, на диске ничего не остаётся');
  man.phrase = a.owner;
  let r = null; const alarm = new Set(), back = N.s.restore({ text: a.file.text, mainnet: false }).then((x) => { r = x; }, (e) => { r = { error: `${e.code} ${e.message}` }; }); while (!r) { for (const v of await N.s.list()) if (v.errorCode) alarm.add(v.errorCode); for (const e of (await N.s.watchAll()).events || []) alarm.add(e.kind); await new Promise((x) => setTimeout(x, 5)); } await back;
  say(!alarm.size && !r.error, 'пока сейф возвращается, ни список, ни сторож не поднимают ложной тревоги', `${[...alarm]} ${r.error}`);
  const row = await T.row(N.s, r.id), about = man.seen.at(-1);
  say(r.address === a.address && r.level === 'SAFE' && r.coin === 'btc' && about.address === '…' + a.address.slice(-8) && about.do === 'restore' && about.amount === 'sBTC', 'сейф вернулся; фразу спросили один раз, окно назвало монету и конец адреса', JSON.stringify(r));
  say(row.state === 'IDLE' && row.locked === true && row.levelIndex === 0 && !row.reserve && row.toSave.length === 0 && !row.companion, 'он в покое, под паролем, без аварийного перевода и без напоминаний', JSON.stringify(row).slice(0, 400));
  const disk = all(N.dir) + JSON.stringify(secret(N.keyStore, r.id));
  say(!a.owner.split(' ').every((w) => disk.includes(w)) && secret(N.keyStore, r.id).p === undefined && secret(N.keyStore, r.id).a === '', 'на диске нет основной фразы; ключа доплаты нет');
  say((await why(() => N.s.restore({ text: a.core, mainnet: false }))).code === 'ALREADY_HERE' && net(N.dir).length === 1, 'второй раз тот же сейф не возвращается');
  const again = N.again(), st = await again.start({ id: r.id }); chain.mine();
  say(chain.has(st.txid) && !/cancel/i.test((await T.kinds(again, r.id)).join()), 'вывод начинается под тем же паролем, сторож его не отменяет');
  chain.mine(row.N); const to = T.addr(), f = await again.finish({ id: r.id, to }); chain.mine();
  say(chain.has(f.txid) && (await T.row(again, r.id)).meta.closedTxid === f.txid, 'и завершается: деньги пришли');
  say((await why(() => A.s.restore({ text: b.file.text, mainnet: true }))).code === 'OTHER_MODE', 'тренировочный сейф в основной сети не возвращается');

  console.log('\n══ не та строка ══');
  const X = device(), no = async (text, code, l, re = /./) => { const e = await why(() => X.s.restore({ text, mainnet: false })); say(e.code === code && re.test(e.message) && !net(X.dir).length, l, `${e.code} ${e.message}`); };
  man.phrase = b.owner;
  await no(b.core.slice(0, 700) + (b.core[700] === 'Q' ? 'P' : 'Q') + b.core.slice(701), 'BAD_CORE', 'испорченный знак', /повреждена/);
  await no('AVC-что-то другое', 'BAD_CORE', 'строки нет', /нет строки/);
  const redo = (fn) => { const o = JSON.parse(JSON.stringify(opened(b.core, b.owner))); fn(o); return E.core.encodeCore(o); };
  await no(redo((o) => { o.net = 'btc-regtest'; }), 'NOT_APP_VAULT', 'сейф частной сети');
  await no(redo((o) => { o.csigs = null; }), 'NOT_APP_VAULT', 'короткая строка команд: в ней нет отмен');
  const thief = E.hex.encode(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true));
  await no(redo((o) => { const k = o.keys.sets ? o.keys.sets[1] : o.keys; const old = Array.isArray(k) ? k[0] : k.main; const v = old.length === 64 ? thief.slice(2) : thief; if (Array.isArray(k)) k[0] = v; else k.main = v; }), 'BAD_CORE', 'подставлен чужой ключ — подписи не сходятся', /подписи/);
  await no(redo((o) => { o.tsigs[1] = o.tsigs[0]; }), 'BAD_CORE', 'подпись от другого уровня', /подписи/);
  { const o = opened(b.core, b.owner), short = E.core.sealCore(await E.core.restoreBundle(o), { minimal: true }), n0 = man.seen.length; await no(short, 'NOT_APP_VAULT', 'короткая запечатанная строка: отказ после фразы'); const was = man.phrase; man.phrase = a.owner; await no(b.core, 'CANCELLED', 'фраза от другого сейфа строку не открывает'); man.phrase = was; say(man.seen.length === n0 + 2, 'окно фразы открывалось по разу'); }
  { const Y = device(), plain = redo(() => {}), x = await Y.s.restore({ text: plain, mainnet: false }), about = man.seen.at(-1); say(x.address === b.address && about.address === b.address && /0\.005 sBTC/.test(about.amount), 'строка прежнего, открытого вида тоже возвращает сейф; окно называет сумму и адрес'); }
  { const Y = device(), real = E.owner.openString, paid = sent; E.owner.openString = (z, by) => (by.backup ? null : real(z, by)); const e = await why(() => open(Y.s, { owner: true, core: true })); E.owner.openString = real;
    say(e.code === 'NOT_SAVED' && sent === paid && !net(Y.dir).length && !Y.keyStore.list().some((x) => /^v/.test(x.walletId)), 'строка не открылась одной из фраз — денег не отправили, следов не осталось', `${e.code} ${sent - paid} ${net(Y.dir)} ${JSON.stringify(Y.keyStore.list())}`); }
  { const Y = device(), two = await Promise.all([1, 2].map(() => why(() => Y.s.restore({ text: b.core, mainnet: false })))); say(two.filter((e) => e.code === 'BUSY').length === 1 && net(Y.dir).length === 1, 'двойное нажатие — один сейф'); }

  console.log('\n══ сейф есть, но сломан ══');
  { const D = device(), d = await open(D.s, { owner: true, core: true }); man.phrase = d.owner; D.keyStore.remove('v' + d.id); const s = D.again(), was = (await s.list())[0];
    const x = await s.restore({ text: d.core, mainnet: false }), rows = await s.list(), ev = (await s.watchAll()).events;
    say(was.errorCode === 'NO_KEYS' && /Восстановить сейф/.test(was.error) && rows.length === 1 && rows[0].id === x.id && !rows[0].error && !ev.some((q) => q.kind === 'ALERT_NO_KEYS'), 'пропали ключи: сейф вернулся, прежней записи и её тревоги больше нет', JSON.stringify([was.errorCode, rows.length])); }
  { const D = device(), d = await open(D.s, { owner: true, core: true }), p = path.join(D.dir, 'v', NK, d.id); man.phrase = d.owner; for (const q of ['', 'copy']) fs.rmSync(path.join(p, q, 'locked.json'), { force: true }); const s = D.again();
    const was = (await why(() => s.start({ id: d.id }))), x = await s.restore({ text: d.core, mainnet: false }), rows = await s.list();
    say(was.code === 'LOCK_LOST' && rows.length === 1 && rows[0].id === x.id && rows[0].state === 'IDLE' && fs.existsSync(p), 'пропала закрытая часть: сейф вернулся, старые файлы не удалены', `${was.code} ${rows.length}`); }
  { const D = device({ persist: null }), d = await open(D.s, { owner: true, core: true }), Z = device(); man.phrase = d.owner; const real = Z.keyStore.put; Z.keyStore.put = () => { throw new Error('диск полон'); };
    const e = await why(() => Z.s.restore({ text: d.core, mainnet: false })); Z.keyStore.put = real;
    say(e.code === 'NOT_SAVED' && /деньги на месте, повторите/.test(e.message) && !net(Z.dir).length && !Z.keyStore.list().length, 'ключи не записались — ничего недоделанного не остаётся', e.message);
    await Z.s.restore({ text: d.core, mainnet: false }); say(net(Z.dir).length === 1, 'и вторая попытка проходит'); }

  console.log('\n══ телефон пропал ══');
  const src = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
  const bk = new Function('btoa', 'atob', src.slice(src.indexOf('// ── ядро копии'), src.indexOf('// ── конец ядра копии ──')) + '\nreturn { bkLighten };')(btoa, atob);
  const memo = new Map(), box = { rmSync: (p) => memo.delete(p), restore: (p, o) => { fs.mkdirSync(path.join(T.dir, 'tmpbk'), { recursive: true }); fs.writeFileSync(path.join(T.dir, 'tmpbk', 'vault_keys.json'), o['vault_keys.json']); }, snapshot: () => ({ 'vault_keys.json': fs.readFileSync(path.join(T.dir, 'tmpbk', 'vault_keys.json'), 'utf8') }) };
  const P = device(PHONE), p1 = await open(P.s, { owner: true, core: true }), p2 = await open(P.s, { owner: false, core: false }, { fresh: false });
  const light = bk.bkLighten({ 'vault_keys.json': fs.readFileSync(path.join(P.dir, 'vault_keys.json'), 'utf8'), 'utxo-vaults/x': 'y' }, box, '/r', () => T.newStore(path.join(T.dir, 'tmpbk')), P.s.guardKey);
  const Q = device(PHONE); fs.writeFileSync(path.join(Q.dir, 'vault_keys.json'), light['vault_keys.json']); fs.cpSync(path.join(P.dir, 'v'), path.join(Q.dir, 'v'), { recursive: true });
  const kept = T.newStore(Q.dir), g1 = secret(kept, p1.id), g2 = secret(kept, p2.id);
  say(g1.p === undefined && !JSON.stringify(g1).includes(p1.owner) && g2.p === p2.owner && light['utxo-vaults/x'] === 'y', 'копия не несёт основной фразы, которая есть на бумаге; незаписанную несёт по-прежнему');
  say(secret(P.keyStore, p1.id).p === p1.owner, 'ключи самого телефона при этом не меняются');
  const q = Q.again(), q1 = await T.row(q, p1.id);
  say(q1.needPhrase === true && !q1.companion && q1.state === 'IDLE' && q1.reserve && q.guarded().join() === p1.id, 'сейф из копии сразу под охраной и ждёт фразу; аварийный вывод при нём', JSON.stringify(q1).slice(0, 300));
  say((await why(() => q.start({ id: p1.id }))).code === 'NEED_PHRASE' && (await why(() => q.finish({ id: p1.id, to: T.addr() }))).code === 'NEED_PHRASE', 'вор с файлом и фразой кошелька вывод не начнёт и не завершит');
  man.phrase = p2.owner; const wrong = await why(() => q.addPhrase({ id: p1.id })); const still = q.guarded().length;
  man.phrase = p1.owner; await q.addPhrase({ id: p1.id }); const q2 = Q.again(), ph = await q2.start({ id: p1.id });
  say(wrong.code === 'CANCELLED' && still === 1 && !q2.guarded().length && chain.has(ph.txid) && (await T.row(q2, p1.id)).toSave.length === 0, 'чужая фраза не подходит; своя с бумаги возвращает вывод');
  chain.mine();
  { const G = device(PHONE); fs.writeFileSync(path.join(G.dir, 'vault_keys.json'), light['vault_keys.json']); fs.cpSync(path.join(P.dir, 'v'), path.join(G.dir, 'v'), { recursive: true });
    const ev = await T.kinds(G.s, p1.id); say(ev.some((k) => /cancel/i.test(k)), 'и без фразы сторож отменяет чужой вывод', ev.join()); }

  console.log('\n══ вывод не дошёл до сети ══');
  { const said = []; let silent = false;
    const one = (i) => async (m, p) => { if (down && m === 'sendrawtransaction') throw new Error('min relay fee not met'); if (silent && i === 1 && m === 'getrawtransaction') throw new Error('timeout'); return chain.rpc(m, p); };
    const D = device({ rpcsFor: () => [one(0), one(1)], onPermit: async (x) => { said.push(x.mine !== false); } }), d = await open(D.s, { owner: true, core: true }), dir = path.join(D.dir, 'v', NK, d.id);
    const notes = () => ['', 'copy'].map((q) => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(dir, q, 'unvault-notes.json'), 'utf8'))).length; } catch { return 0; } }).join();
    down = true; silent = true; const e0 = await why(() => D.s.start({ id: d.id })), n0 = notes(); silent = false;
    const e2 = await why(() => D.s.start({ id: d.id })), n2 = notes();
    say(!!e0.message && n0 === '1,1' && said.join() === 'true,true,false', 'обозреватель промолчал — разрешение остаётся; все ответили «нет такой» — снимается', `${n0} ${said}`);
    say(!!e2.message && n2 === '0,0', 'в обоих экземплярах файлов', n2);
    down = false; const raw = JSON.parse(await T.VF.openBox(fs.readFileSync(path.join(dir, 'locked.json'), 'utf8'), { password: hand.word }, NK, d.id)).t[0]; put(raw); chain.mine();
    const ev = await T.kinds(D.s, d.id); say(ev.some((k) => /cancel/i.test(k)), 'этот же переход, опубликованный чужим, сторож отменяет', ev.join()); }

  console.log('\n══ ставка сети ══');
  { const rate = async (list) => { asks.length = 0; const D = device({ rpcsFor: () => list.map((x) => async (m, p) => { if (m !== 'estimatesmartfee') return chain.rpc(m, p); if (x === null) throw new Error('нет ответа'); return { feerate: x / 1e5 }; }) });
      const d = await open(D.s, { owner: true, core: true }); await D.s.start({ id: d.id }); chain.mine(); chain.mine((await T.row(D.s, d.id)).N);
      const f = await D.s.finish({ id: d.id, to: T.addr() }), t = E.btc.Transaction.fromRaw(E.hex.decode(chain.raw(f.txid)), T.LOOSE); let out = 0n; for (let i = 0; i < t.outputsLength; i++) out += t.getOutput(i).amount;
      const from = t.getInput(0), prev = E.btc.Transaction.fromRaw(E.hex.decode(chain.raw(E.hex.encode(from.txid))), T.LOOSE).getOutput(from.index).amount; return Number(prev - out) / t.vsize; };
    const near = (x, y) => Math.abs(x - y) < 0.6; const v = [await rate([2, 230]), await rate([230, 3, 2]), await rate([null, 4])];
    say(near(v[0], 2) && near(v[1], 3) && near(v[2], 4), 'завышенный ответ одного обозревателя денег не стоит: из двух берётся меньший, из трёх — средний, молчащий не мешает', v.map((x) => x.toFixed(2)).join()); }

  console.log('\n══ перевод застрял в очереди ══');
  { let price = 2; const D = device({ rpcsFor: () => [0, 1].map(() => async (m, p) => (m === 'estimatesmartfee' ? { feerate: price / 1e5 } : chain.rpc(m, p))) }), d = await open(D.s, { owner: true, core: true });
    await D.s.start({ id: d.id }); chain.mine(); chain.mine((await T.row(D.s, d.id)).N); const to = T.addr(), f = await D.s.finish({ id: d.id, to }), early = await why(() => D.s.finish({ id: d.id, again: true }));
    price = 9; asks.length = 0; const seenWait = (await T.row(D.s, d.id)).waiting, g = await D.s.finish({ id: d.id, again: true, to: T.addr() }), tx = (id) => E.btc.Transaction.fromRaw(E.hex.decode(chain.raw(id)), T.LOOSE), x = tx(f.txid), y = tx(g.txid), sum = (z) => { let o = 0n; for (let i = 0; i < z.outputsLength; i++) o += z.getOutput(i).amount; return o; };
    say(early.code === 'RATE_FINE' && seenWait === true && x.getInput(0).sequence < 0xfffffffe && E.hex.encode(x.getInput(0).txid) === E.hex.encode(y.getInput(0).txid) && E.hex.encode(y.getOutput(0).script) === E.hex.encode(x.getOutput(0).script) && sum(x) - sum(y) >= BigInt(6 * y.vsize) && asks.length === 1 && asks[0].detail.includes(to), 'сеть подорожала — тот же перевод уходит дороже, на прежний адрес, даже если страница назвала другой', early.message);
    chain.mine(); price = 50; say((await T.row(D.s, d.id)).waiting === false && (await why(() => D.s.finish({ id: d.id, again: true }))).code === 'NOTHING_TO_SPEED' && !(await D.s.watchAll()).events.some((e) => /ALERT|finished/.test(e.kind)), 'перевод в блоке — ускорять нечего, сторож спокоен');
    const R = device(), r = await open(R.s, { owner: true, core: true }), tail = (await T.row(R.s, r.id)).reserve.to.slice(-4); await R.s.start({ id: r.id }); chain.mine(); await R.s.reserve({ id: r.id, tail }); say((await why(() => R.s.finish({ id: r.id, again: true }))).code === 'NOTHING_TO_SPEED', 'аварийный перевод этой кнопкой не трогают'); }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
