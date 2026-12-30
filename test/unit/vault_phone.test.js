// ВТОРОЕ УСТРОЙСТВО: начало вывода и закрытие сейфа — на телефоне, компьютер только разрешает, сторожит и завершает.
// Проверяется: передача через QR-коды, что на компьютере подписей не остаётся даже под паролем, что ни одно устройство
// в одиночку деньги не выводит, потеря телефона, обрыв питания, подделанные посылки.
'use strict';
require('../finish.js');
require('../both_kinds.js')(__filename);
const fs = require('fs'), path = require('path');
const stand = require('../password_stand.js');
const PL = require('../../desktop/lib/phone_link.js'), QR = require('../../desktop/lib/qr.js'), jsQR = require('../../docs/jsqr.min.js');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const why = async (f) => { try { await f(); return {}; } catch (e) { return e; } };
const look = (rows) => { const k = 3, n = rows.length + 8, w = n * k, d = new Uint8ClampedArray(w * w * 4).fill(255);
  rows.forEach((r, y) => [...r].forEach((c, x) => { if (c === '1') for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) { const p = (((y + 4) * k + a) * w + (x + 4) * k + b) * 4; d[p] = d[p + 1] = d[p + 2] = 0; } }));
  const r = (jsQR.default || jsQR)(d, w, w); return r && r.data; };

(async () => {
  console.log('══ коды ══');
  let bad = 0;
  for (let len = 1; len <= 1200; len += len < 30 ? 3 : 97) { let s = ''; for (let i = 0; i < len; i++) s += QR.ALNUM[(i * 7 + len * 13) % 36]; if (look(QR.encode(s)) !== s) bad++; }
  say(bad === 0, 'нарисованный код читает сканер телефона, от одного знака до 1200', String(bad));
  const big = { v: 1, x: Array.from({ length: 400 }, (_, i) => (i * 2654435761 % 4294967296).toString(16)) }, fr = PL.frames(big), C = PL.collector();
  let got = null; for (const x of [...fr].reverse().concat(fr[0])) { const r = C.add(x); if (r.obj) got = r.obj; }
  say(fr.length > 3 && JSON.stringify(got) === JSON.stringify(big) && fr.every((x) => look(QR.encode(x)) === x), `посылка из ${fr.length} кодов собирается в любом порядке`);
  const D = PL.collector(), other = PL.frames({ v: 1, y: 'другая' }); D.add(fr[0]); D.add(other[0]); let e = null; for (const x of fr.slice(1)) e = D.add(x);
  say(!e.obj && e.have === fr.length - 1, 'коды двух разных посылок не смешиваются');
  const broken = fr.map((x, i) => (i === 1 ? x.slice(0, -1) + (x.endsWith('A') ? 'B' : 'A') : x)), B = PL.collector();
  say(/с ошибкой/.test((await why(() => { for (const x of broken) B.add(x); })).message) && /не код/.test((await why(() => B.add('wc:abc'))).message), 'испорченная посылка и чужой код — отказ');

  const T = await stand(), { E, L, NK, BTC, hand, chain } = T, files = (d) => { const o = []; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); if (fs.statSync(f).isDirectory()) walk(f); else o.push(fs.readFileSync(f, 'utf8')); } }; walk(d); return o; };
  const link = { mode: [], frames: null, code: null, act: null };
  const linkPhone = async (x) => { link.mode.push(x.mode); link.about = x.about; link.frames = x.frames; if (link.act) return link.act(x); throw new Error('окно закрыли'); };
  let paperPhrase = null, asked = 0; const why2 = [];
  const askRevault = async ({ check, back }) => { asked++; why2.push(back === true); if (!paperPhrase || !check(paperPhrase)) throw new Error('фраза не та'); return { phrase: paperPhrase }; };
  const pc = T.make({ linkPhone, askRevault }), pdir = fs.mkdtempSync(path.join(T.dir, 'phone-'));
  const said = [], phoneOf = (x = {}) => T.make({ dir: path.join(pdir, 'v'), keyStore: T.newStore(pdir), sealFiles: false, askPassword: null, linkPhone: null, confirm: async (t, m, d) => { said.push(`${t}|${m}|${d}`); return true; }, ...x });
  const phone = phoneOf(), feed = async (p, list) => { let r = null; for (const x of list) r = await p.scan({ text: x }); return r; };
  const give = async (id, p = phone) => { link.act = async (x) => { const r = await feed(p, x.frames); link.code = r.code; if (!x.check(` ${r.code.slice(0, 3)} ${r.code.slice(3)}`)) throw new Error('код'); return { ok: true }; }; const r = await pc.phoneGive({ id }); link.act = null; return r; };

  console.log('\n══ передача на телефон ══');
  const a = await pc.create({ ...BTC, level: 'SAFE', amount: '0.005' }), reserveTo = (await T.row(pc, a.id)).reserve.to; chain.mine();
  const boxOf = async (id, d = '') => JSON.parse(await T.VF.openBox(fs.readFileSync(path.join(T.vaults, NK, id, d, 'locked.json'), 'utf8'), { password: hand.word }, NK, id));
  const strPc = (await pc.core({ id: a.id })).core;
  const before = await boxOf(a.id), sigs = [...before.t, ...before.r.map((x) => x.raw)].map((raw) => E.hex.encode(E.btc.Transaction.fromRaw(E.hex.decode(raw), T.LOOSE).getInput(0).finalScriptWitness[0]));
  say((await T.row(pc, a.id)).canPhone === true && sigs.length >= 5, 'сейф под паролем можно доверить телефону');
  link.act = async (x) => { const r = await feed(phoneOf({ dir: path.join(pdir, 'x'), keyStore: T.newStore(fs.mkdtempSync(path.join(T.dir, 'x-'))) }), x.frames); say(!x.check('000000') || r.code === '000000', 'чужой код подтверждения не подходит'); throw new Error('закрыли'); };
  say((await why(() => pc.phoneGive({ id: a.id }))).code === 'CANCELLED' && JSON.stringify(await boxOf(a.id)) === JSON.stringify(before) && !fs.existsSync(path.join(T.vaults, NK, a.id, 'paper.json')), 'телефон не подтвердил приём — на компьютере всё как было');
  link.act = null;
  await give(a.id);
  const pcRow = await T.row(pc, a.id), phRow = (await phone.list()).find((x) => x.id === a.id);
  say(pcRow.phone === true && pcRow.locked === true && pcRow.state === 'IDLE' && !pcRow.canPhone, 'компьютер видит сейф и знает, что он доверен телефону');
  say(phRow && phRow.companion === true && phRow.state === 'IDLE' && phRow.address === a.address && phRow.reserve.to === reserveTo, 'на телефоне тот же сейф: адрес, сумма, аварийный адрес', JSON.stringify(phRow));
  const stolen = files(T.dir).filter((x) => !files(pdir).includes(x)).join('\n') + JSON.stringify([await boxOf(a.id), await boxOf(a.id, 'copy'), T.files.read(NK, a.id, 'bundle.json'), T.files.read(NK, a.id, 'bundle.json', 'copy'), T.files.read(NK, a.id, 'reserve.json'), JSON.parse(Buffer.from(T.newStore().getKey('v' + a.id).slice(2), 'hex'))]);
  say(sigs.every((x) => !stolen.includes(x)), `у вора с паролем и всеми файлами компьютера нет ни одной из ${sigs.length} подписей`);
  say((await why(() => pc.reserve({ id: a.id, tail: reserveTo.slice(-4) }))).code === 'PHONE_ONLY' && (await why(() => pc.core({ id: a.id }))).code === 'PHONE_ONLY' && (await why(() => pc.phoneGive({ id: a.id }))).code === 'PHONE_ALREADY', 'закрыть сейф или показать строку восстановления компьютер больше не может');
  say((await why(() => pc.scan({ text: 'x' }))).code === 'NOT_HERE', 'коды читает только телефон');
  const again = phoneOf(); link.act = null;
  say((await again.list()).some((x) => x.id === a.id && x.companion), 'после перезапуска телефона сейф на месте');

  console.log('\n══ вывод: нужны оба устройства ══');
  say((await why(() => phone.start({ id: a.id }))).code === 'NEED_PC' && (await why(() => phone.finish({ id: a.id, to: T.addr() }))).code === 'NEED_PC', 'телефон в одиночку вывод не начинает и не завершает');
  const lv0 = T.files.read(NK, a.id, 'bundle.json').presigned.chain.levels[0], fake = { netKey: NK, outpoint: `${lv0.from.txid}:${lv0.from.vout}`, sigMain: 'ab'.repeat(64), sigPult: 'cd'.repeat(64) };
  say((await why(() => feed(phone, PL.frames({ v: 1, q: 'start', id: a.id, net: NK, note: fake })))).code === 'NOTE_INVALID' && (await why(() => feed(phone, PL.frames({ v: 1, q: 'start', id: a.id, net: NK })))).code === 'NOTE_INVALID' && !chain.has(lv0.transition.txid), 'разрешение без подписи ключами сейфа телефон не принимает');
  say((await why(() => feed(phone, PL.frames({ v: 1, q: 'start', id: 'ab'.repeat(8), net: NK, note: fake })))).code === 'NO_COMPANION' && (await why(() => feed(phone, PL.frames({ v: 2, q: 'start' })))).code === 'NEW_CODE', 'незнакомый сейф и код новой версии — понятный отказ');
  let r = await pc.start({ id: a.id });
  say(r.phone === true && r.shown === false && !chain.has(lv0.transition.txid) && !r.txid, 'компьютер записал разрешение, но сам ничего не отправил');
  link.act = async (x) => { const s = await feed(phone, x.frames); link.sent = s; return { ok: true }; };
  r = await pc.start({ id: a.id }); link.act = null;
  say(r.shown === true && link.mode.slice(-1)[0] === 'start' && link.sent.kind === 'start' && chain.has(lv0.transition.txid) && said.slice(-1)[0].includes('Начать вывод'), 'телефон проверил разрешение, спросил человека и начал вывод');
  chain.mine();
  const k1 = await T.kinds(pc, a.id), k2 = await T.kinds(phone, a.id);
  say(!/cancel/i.test(k1.join() + k2.join()), 'сторожа обоих устройств своему выводу не мешают', `${k1} | ${k2}`);
  chain.mine(phRow.N); const toA = T.addr(), f = await pc.finish({ id: a.id, to: toA }); chain.mine();
  say(chain.has(f.txid), 'завершает вывод компьютер');
  // Обозреватели разошлись: один показывает чужой адрес. Телефон без памяти о закрытии спрашивает заново.
  say(strPc.length > 500 && (await phoneOf().core({ id: a.id })).core === strPc && (await why(() => pc.core({ id: a.id }))).code === 'PHONE_ONLY', 'строка восстановления на телефоне та же, что была на компьютере; компьютер её больше не покажет');
  const metaA = path.join(pdir, 'v', NK, a.id, 'meta.json'), meta0 = fs.readFileSync(metaA, 'utf8'), alien = T.addr();
  const split = phoneOf({ rpcsFor: () => [(m, p) => chain.rpc(m, p), async (m, p) => (m === 'getspender' ? { txid: f.txid, to: alien } : chain.rpc(m, p))] });
  const reset = () => { fs.writeFileSync(metaA, meta0); fs.writeFileSync(path.join(pdir, 'v', NK, a.id, 'copy', 'meta.json'), meta0); };
  const mute = async (m, p) => { if (/hastx|getrawtransaction|getspender/.test(m)) throw new Error('байты транзакции не отдаёт'); return chain.rpc(m, p); }, blind = async (m, p) => { if (m === 'getrawtransaction') throw new Error('байты транзакции не отдаёт'); return m === 'hastx' ? chain.has(p[0]) : chain.rpc(m, p); };
  const seenBy = async (...list) => { const r = (await phoneOf({ rpcsFor: () => list }).watchAll()).events.filter((x) => x.id === a.id).map((x) => x.kind).join() + (/closedTxid/.test(fs.readFileSync(metaA, 'utf8')) ? '+закрыт' : ''); reset(); return r; }, real = (m, p) => chain.rpc(m, p);
  say(await seenBy(blind, blind, mute, mute) === 'finished-elsewhere+закрыт' && await seenBy(real, mute, mute) === 'finished-elsewhere', 'источник, который не умеет отдавать транзакции, не считается ответом «нет»; ответил один — сказано, но сейф закрытым не помечен');
  const deny = async (m, p) => (m === 'hastx' ? false : chain.rpc(m, p)); say(!/elsewhere/.test(await seenBy(real, deny, deny)), 'один источник говорит «да», два «нет» — ему не верят');
  const g0 = (await split.watchAll()).events.filter((x) => x.id === a.id); fs.writeFileSync(metaA, meta0); fs.writeFileSync(path.join(pdir, 'v', NK, a.id, 'copy', 'meta.json'), meta0);
  say(g0.length === 1 && g0[0].kind === 'finished-elsewhere' && g0[0].to === null, 'обозреватели назвали разные адреса — телефон не называет никакого', JSON.stringify(g0));
  const g1 = (await phoneOf().watchAll()).events.filter((x) => x.id === a.id), g2 = await T.kinds(phoneOf(), a.id);
  say(g1.length === 1 && g1[0].kind === 'finished-elsewhere' && g1[0].to === toA && !g2.length, 'телефон понял, что вывод завершён, и назвал адрес, куда ушли деньги; повторов нет', `${JSON.stringify(g1)} | ${g2}`);

  console.log('\n══ закрытие с телефона, чужой вывод, потеря телефона ══');
  const b = await pc.create({ ...BTC, level: 'SAFE', amount: '0.005' }), bp = T.phrases[T.phrases.length - 1]; chain.mine(); await give(b.id);
  const tb = T.files.read(NK, b.id, 'bundle.json').presigned.chain.levels;
  const x1 = await phone.reserve({ id: b.id, tail: reserveTo.slice(-4) }); chain.mine();
  const c1 = await T.kinds(pc, b.id), c2 = await T.kinds(pc, b.id);
  say(chain.has(x1.txid) && c1.join() === 'reserve-elsewhere' && !c2.length, 'сейф закрыт с телефона; компьютер это понял и не поднял тревогу', `${c1} | ${c2}`); void tb; void bp;
  const c = await pc.create({ ...BTC, level: 'SAFE', amount: '0.005' }), cp = T.phrases[T.phrases.length - 1]; chain.mine(); const cb = await boxOf(c.id); await give(c.id);
  chain.add(cb.t[0]); chain.mine(); const c3 = await T.kinds(pc, c.id); chain.mine();
  say(c3.includes('cancel-published') && (await T.row(pc, c.id)).levelIndex === 1, 'чужой вывод компьютер отменяет сам, без телефона и пароля', c3.join());
  paperPhrase = cp.owner; const l1 = await why(() => pc.phoneLost({ id: c.id })); paperPhrase = cp.revault;
  say(l1.code === 'CANCELLED' && (await T.row(pc, c.id)).phone === true, 'телефон потерян: основная фраза сейфа не подходит, нужна именно запасная фраза');
  const back = await pc.phoneLost({ id: c.id }), now1 = await boxOf(c.id);
  say(back.phone === false && now1.t.join() === cb.t.join() && now1.away === undefined && (await T.row(pc, c.id)).phone === false && !fs.existsSync(path.join(T.vaults, NK, c.id, 'paper.json')), 'запасная фраза вернула подписи на компьютер, под пароль');
  say(why2.length > 1 && why2.every((x) => x === true), 'окно фразы знает, что это возврат сейфа, а не вывод'); why2.length = 0;
  const s2 = await pc.start({ id: c.id }); say(chain.has(s2.txid), 'и вывод снова начинается с компьютера');

  console.log('\n══ сбои и подделки ══');
  const d = await pc.create({ ...BTC, level: 'FORTRESS', amount: '0.005' }), dp = T.phrases[T.phrases.length - 1]; chain.mine();
  let parcel = null; link.act = async (x) => { const col = PL.collector(); for (const y of x.frames) { const q = col.add(y); if (q.obj) parcel = q.obj; } throw new Error('закрыли'); }; await why(() => pc.phoneGive({ id: d.id })); link.act = null;
  const spoil = async (fn) => { const o = JSON.parse(JSON.stringify(parcel)); fn(o); return why(() => feed(phone, PL.frames(o))); };
  const flip = (raw) => { const s = E.hex.encode(E.btc.Transaction.fromRaw(E.hex.decode(raw), T.LOOSE).getInput(0).finalScriptWitness[0]); return raw.replace(s, s.slice(0, -2) + (s.endsWith('00') ? '01' : '00')); };
  const b0 = parcel.b, bads = [await spoil((o) => { o.r.levels[0].raw = flip(o.r.levels[0].raw); }), await spoil((o) => { o.r.levels[1].raw = o.r.levels[0].raw; }), await spoil((o) => { const t = o.b.presigned.chain.levels[1].transition; t.raw = flip(t.raw); }),
    await spoil((o) => { const t = o.b.presigned.chain.levels[0].cancel; t.raw = flip(t.raw); }), await spoil((o) => { o.a = '11'.repeat(32); }), await spoil((o) => { o.b = L.lockTransitions(o.b).bundle; }), await spoil((o) => { delete o.k; }),
    await spoil((o) => { o.r.to = b0.vault.address; }), await spoil((o) => { o.r.feeAddress = b0.vault.address; }), await spoil((o) => { o.r.feeBps = 0; })];
  say(bads.every((x) => x.code === 'BAD_PARCEL') && !(await phone.list()).some((x) => x.id === d.id), 'сейф с неверной подписью, чужим аварийным адресом или комиссией телефон не принимает и следов не оставляет', bads.map((x) => x.code || 'ПРИНЯТ').join());
  // Папка с тем же номером: чужие файлы не перезаписываются и не стираются, свои после потери ключей принимаются заново.
  const dd = path.join(pdir, 'v', NK, d.id), strange = JSON.stringify({ checksum: 'другой сейф' }), nm = fs.readdirSync(path.join(pdir, 'v', NK, a.id)).find((n) => /bundle|passport/.test(n));
  fs.mkdirSync(dd, { recursive: true }); fs.writeFileSync(path.join(dd, nm), strange);
  const no = await why(() => feed(phoneOf(), PL.frames(parcel)));
  say(no.code === 'ALREADY_HERE' && fs.readFileSync(path.join(dd, nm), 'utf8') === strange && fs.readdirSync(dd).length === 1, 'на телефоне уже лежат файлы другого сейфа с этим номером — они не тронуты');
  fs.writeFileSync(path.join(dd, nm), JSON.stringify(b0)); const sick = phoneOf({ persist: async () => { throw new Error('память телефона полна'); } });
  say((await why(() => feed(sick, PL.frames(parcel)))).code === 'NOT_SAVED' && fs.existsSync(path.join(dd, nm)), 'сбой записи не стирает файлы, которые лежали раньше');
  const st2 = T.newStore(fs.mkdtempSync(path.join(T.dir, 'st-'))), lone = phoneOf({ keyStore: st2 }), odd = await feed(lone, PL.frames({ ...parcel, at: '<img src=x>' })), md = JSON.parse(fs.readFileSync(path.join(dd, 'meta.json'), 'utf8'));
  say(odd.id === d.id && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(md.createdAt), 'тот же сейф после потери ключей принимается заново; чужая строка вместо даты не сохраняется');
  st2.remove('v' + d.id); say((await phoneOf({ keyStore: st2 }).watchAll()).events.some((x) => x.id === d.id && x.kind === 'ALERT_NO_KEYS'), 'телефон потерял ключи доверенного сейфа — сторож говорит об этом');
  fs.rmSync(dd, { recursive: true });
  const full = phoneOf({ persist: async () => { throw new Error('память телефона полна'); } });
  say((await why(() => feed(full, PL.frames(parcel)))).code === 'NOT_SAVED' && !(await phoneOf().list()).some((x) => x.id === d.id), 'телефон не смог сохранить — кода нет, компьютер подписей не убирает');
  const st = T.newStore(), weak = T.make({ linkPhone, askRevault, keyStore: new Proxy(st, { get: (o, k) => (k === 'put' && link.cut ? () => { throw new Error('питание'); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) }) });
  link.act = async (x) => { const q = await feed(phone, x.frames); x.check(q.code); link.cut = true; return { ok: true }; };
  await why(() => weak.phoneGive({ id: d.id })); link.cut = false; link.act = null;
  const mid = T.make({ linkPhone, askRevault }); paperPhrase = dp.revault;
  say((await T.row(mid, d.id)).phone === false && (await boxOf(d.id)).away === 1, 'питание пропало посреди передачи: закрытая часть уже новая, отметка ещё старая');
  link.act = async (x) => { link.sent = await feed(phone, x.frames); return { ok: true }; };
  asked = 0; r = await mid.start({ id: d.id }); link.act = null; chain.mine();
  say(why2.join() === 'false' && r.phone === true && asked === 1 && link.sent.kind === 'start' && (await T.row(mid, d.id)).phone === true, 'программа поняла это сама; вывод FORTRESS начат: разрешение несёт и подпись запасной фразой');
  say(!/cancel/i.test((await T.kinds(phone, d.id)).join()), 'сторож телефона признаёт разрешение FORTRESS');
  fs.rmSync(path.join(T.vaults, NK, d.id, 'paper.json')); const m2 = T.make({ linkPhone, askRevault }); await m2.list();
  say(fs.existsSync(path.join(T.vaults, NK, d.id, 'paper.json')), 'стёртая запечатанная копия восстанавливается из второй');
  const sealed = fs.readFileSync(path.join(T.vaults, NK, d.id, 'paper.json'), 'utf8'), openWith = (ph) => { try { return JSON.parse(T.VF.openPaper(E.secp256k1, E.owner.revaultKeys(process.env.AV_KIND, ph, NK, 3)[0].priv, sealed, NK, d.id)); } catch { return null; } };
  say(openWith(cp.revault) === null && openWith(dp.owner) === null && openWith(dp.revault).t.length === 3, 'её открывает только запасная фраза этого сейфа');
  fs.rmSync(T.dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL', e.stack); process.exit(1); });
