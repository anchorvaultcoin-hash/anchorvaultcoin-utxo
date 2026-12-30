// Пароль сейфов: украденные файлы и открытое хранилище ключей не дают двинуть деньги.
//  * на диске нет ни фразы, ни подписей переходов, ни аварийных переводов — ни в файлах, ни в хранилище ключей;
//  * сторож отменяет чужой вывод и делает последний рубеж без пароля;
//  * вывод, резерв и строка восстановления требуют пароля; забытый пароль заменяет фраза с бумаги.
'use strict';
require('../finish.js');
require('../both_kinds.js')(__filename);
const fs = require('fs'), path = require('path');
let ok = 0, fail = 0, FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${String(d).slice(0, 400)}`); };
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };

(async () => {
  const { E, L, LOOSE, VF, NK, BTC, dir, vaults, chain, phrases, hand, GOOD, make, files, levels, kinds, svc, addr, newStore, opens, tick } = await require('../password_stand.js')();

  // ── новый сейф: что достаётся вору ──
  let early = null;                                  // вирус копирует файлы, пока человек записывает фразы
  hand.onPhrases = () => { const nd = path.join(vaults, NK), id = fs.readdirSync(nd).find((x) => /^[0-9a-f]{16}$/.test(x)); early = fs.readFileSync(path.join(nd, id, 'bundle.json'), 'utf8'); };
  const v1 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.005' }); chain.mine(); delete hand.onPhrases;
  say(JSON.stringify(hand.about) === '{"do":"create","amount":"0.005 sBTC"}', 'окну пароля сказано, на какое действие он нужен', JSON.stringify(hand.about));
  const paper = phrases[0].owner;
  say(hand.calls.join() === 'new' && phrases[0].asked === 1, 'пароль придумывают до показа фраз', hand.calls.join());
  const box1 = fs.readFileSync(path.join(vaults, NK, v1.id, 'locked.json'), 'utf8'), secret = JSON.parse(await VF.openBox(box1, { password: GOOD }, NK, v1.id));
  const sigs = [...secret.t, ...secret.r.map((x) => x.raw)].map((raw) => E.hex.encode(E.btc.Transaction.fromRaw(E.hex.decode(raw), LOOSE).getInput(0).finalScriptWitness[0]));
  say(secret.t.length === 3 && secret.r.length === 2 && new Set(sigs).size === 5, 'под паролем лежат три перехода и два аварийных перевода', JSON.stringify([secret.t.length, secret.r.length]));
  // Вор унёс всё: файлы, копии и хранилище ключей, которое система открыла ему без вопросов.
  const loot = [], walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); fs.statSync(f).isDirectory() ? walk(f) : loot.push([f, fs.readFileSync(f, 'utf8')]); } };
  walk(dir);
  const rec = JSON.parse(Buffer.from(newStore().getKey('v' + v1.id).slice(2), 'hex').toString('utf8')), io = VF.ioForKey(Buffer.from(rec.k, 'hex'), NK, v1.id);
  say(await code(async () => io.unwrap('bundle.json', early)) !== null && VF.ioFor(paper, NK, v1.id).unwrap('bundle.json', early).includes('transition'), 'копию файлов, снятую до пароля, ключ из хранилища не открывает');
  const readable = [JSON.stringify(rec), ...loot.map(([f, t]) => { try { return io.unwrap(path.basename(f), t); } catch { return t; } }), ...loot.map(([, t]) => t)].join('\n');
  say(loot.length >= 8 && !readable.includes(paper) && !readable.includes(paper.split(' ').slice(0, 4).join(' ')) && !('p' in rec), 'фразы сейфа нет ни в файлах, ни в хранилище ключей');
  say(sigs.every((x) => !readable.includes(x)), 'подписей переходов и аварийных переводов у вора нет');
  const seen = levels(v1.id), R1 = files.read(NK, v1.id, 'reserve.json');
  say(seen.every((x) => L.isBlank(x.transition.raw)) && seen.slice(0, 2).every((x) => !L.isBlank(x.cancel.raw)), 'у сторожа переходы без подписей, а отмены готовы');
  say(R1.levels.map((x) => L.isBlank(x.raw)).join() === 'true,true,false', 'из аварийных переводов сторожу оставлен только перевод последнего уровня');
  const copies = ['', 'copy'].map((d) => JSON.parse(io.unwrap('bundle.json', fs.readFileSync(path.join(vaults, NK, v1.id, d, 'bundle.json'), 'utf8'))));
  say(copies.every((b) => b.presigned.unvault.raw === b.presigned.chain.levels[0].transition.raw && L.isBlank(b.presigned.unvault.raw)), 'подписи нет ни во второй записи перехода, ни в копии');
  let bad = null; try { L.verifyBundle(copies[0]); } catch (e) { bad = e.code; }
  say(bad === 'BAD_SIGNATURE' && !!L.verifyBundle(copies[0], { locked: true }), 'паспорт без подписей не проходит за настоящий: пополнять по нему нельзя', bad);
  const deaf = make({ askPassword: null });
  say(await code(() => deaf.start({ id: v1.id })) === 'NO_PASSWORD_INPUT' && !chain.has(seen[0].transition.txid), 'без окна пароля вывод не начинается');
  for (const p of ['тихая гавань 32', '', 'тихаягавань31']) { hand.word = p; const c = await code(() => svc.start({ id: v1.id })), c2 = await code(() => svc.reserve({ id: v1.id, tail: R1.to.slice(-4) })), c3 = await code(() => svc.core({ id: v1.id }));
    say([c, c2, c3].join() === 'CANCELLED,CANCELLED,CANCELLED' && !chain.has(seen[0].transition.txid), `неверный пароль «${p}»: ни вывода, ни резерва, ни строки восстановления`, [c, c2, c3].join()); }
  hand.word = GOOD;

  // ── сторожу пароль не нужен ──
  hand.calls.length = 0; chain.add(secret.t[0]); chain.mine();         // вор взял переход с бумаги
  let k = await kinds(make(), v1.id);
  say(k.includes('cancel-published') && chain.has(seen[0].cancel.txid) && !hand.calls.length, 'чужой вывод отменён без пароля и сразу после перезапуска', k.join()); chain.mine();
  chain.add(secret.t[1]); chain.mine(); await kinds(make(), v1.id); chain.mine();
  chain.add(secret.t[2]); chain.mine(); const last = make(); k = await kinds(last, v1.id);
  say(k.includes('ALERT_TERMINAL') && !hand.calls.length, 'отмены кончились — тревога', k.join());
  chain.mine(80); k = await kinds(last, v1.id); tick(31 * 60_000); k = k.includes('reserve-auto') ? k : await kinds(last, v1.id);
  say(k.includes('reserve-auto') && chain.has(R1.levels[2].txid) && !hand.calls.length, 'последний рубеж срабатывает без пароля: деньги ушли на аварийный адрес', k.join()); chain.mine();

  // ── вывод с паролем до конца ──
  hand.calls.length = 0; let quiet = null;
  hand.onConfirm = async (title) => { if (/Пополнение/.test(title)) quiet = (await svc.watchAll()).events; };
  const v2 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.006' }), T = levels(v2.id); chain.mine();
  delete hand.onConfirm; say(Array.isArray(quiet) && !quiet.some((e) => e.id === v2.id), 'пока человек читает окно пополнения, сторож не бьёт ложную тревогу', JSON.stringify(quiet));
  say(hand.calls.join() === 'enter', 'у второго сейфа пароль тот же: его вводят, а не придумывают', hand.calls.join());
  hand.word = 'совсем другой 99'; const n = (await svc.list()).length;
  say(await code(() => svc.create({ ...BTC, level: 'SAFE', amount: '0.006' })) === 'CANCELLED' && (await svc.list()).length === n, 'другой пароль для нового сейфа не принимается'); hand.word = GOOD;
  await svc.start({ id: v2.id }); chain.mine(); const seenAbout = [hand.about];
  say(chain.has(T[0].transition.txid) && !L.isBlank(chain.raw(T[0].transition.txid)), 'с паролем вывод начат настоящим переходом');
  say((await kinds(make(), v2.id)).join() === 'owner-unvault' && L.isBlank(levels(v2.id)[0].transition.raw), 'сторож видит разрешение, а подпись на диск не вернулась');
  chain.mine(200); hand.calls.length = 0; const to = addr();
  hand.word = 'не тот пароль 1'; say(await code(() => svc.finish({ id: v2.id, to, feeRate: 2 })) === 'CANCELLED', 'завершение вывода без пароля не идёт'); hand.word = GOOD;
  const fin = await svc.finish({ id: v2.id, to, feeRate: 2 }); seenAbout.push(hand.about); say(chain.has(fin.txid), 'с паролем вывод завершён');

  // ── аварийный вывод и строка восстановления ──
  const v3 = await svc.create({ ...BTC, level: 'VAULT', amount: '0.007' }); chain.mine(); const phrase3 = phrases[phrases.length - 1].owner, R3 = files.read(NK, v3.id, 'reserve.json');
  say((await svc.core({ id: v3.id })).core === v3.core, 'строка восстановления по паролю — та же, что при создании');
  const plan = Buffer.from(svc.watchPlan({ id: v3.id }).text.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString();
  say(JSON.parse(plan).levels.filter((x) => x.cancelRaw).length === 2 && !/transRaw|reserveRaw/.test(plan), 'строка для другого сторожа делается без пароля и содержит только отмены');
  seenAbout.push(hand.about); const rsv = await svc.reserve({ id: v3.id, tail: R3.to.slice(-4) }); seenAbout.push(hand.about);
  say(seenAbout.map((x) => x.do).join() === 'start,finish,core,reserve' && seenAbout[1].to === to && seenAbout[3].to === R3.to && seenAbout.every((x) => / sBTC$/.test(x.amount)), 'в окне названо действие: сумма и адрес', JSON.stringify(seenAbout));
  say(rsv.txid === R3.levels[0].txid && !L.isBlank(chain.raw(rsv.txid)) && !L.isBlank(chain.raw(R3.levels[0].from)), 'с паролем аварийный вывод уходит с настоящими подписями');

  // ── забытый пароль ──
  const v4 = await svc.create({ ...BTC, level: 'SAFE', amount: '0.005' }), P4 = phrases[phrases.length - 1].owner; chain.mine();
  hand.phrase = phrase3; say(await code(() => svc.start({ id: v4.id })) === 'CANCELLED', 'фраза другого сейфа вместо забытого пароля не подходит');
  hand.phrase = P4; hand.fresh = 'новая гавань 77'; await svc.start({ id: v4.id }); chain.mine(); delete hand.phrase; delete hand.fresh;
  say(chain.has(levels(v4.id)[0].transition.txid) && await opens(v4.id, 'новая гавань 77') && !(await opens(v4.id, GOOD)), 'забытый пароль заменён фразой с бумаги: вывод начат, дальше действует новый пароль');

  // ── смена пароля ──
  const ch = await svc.changePassword({}).catch((e) => e);
  hand.fresh = 'третья гавань 55'; hand.word = 'не помню такого'; say(await code(() => svc.changePassword({})) === 'CANCELLED', 'смена пароля без прежнего пароля не идёт');
  hand.word = GOOD; const c1 = await svc.changePassword({});
  say(ch && ch.done >= 1 && c1.left === 1 && await opens(v3.id, 'третья гавань 55') && !(await opens(v3.id, GOOD)) && await opens(v4.id, 'новая гавань 77'), 'пароль сменён; сейф под другим паролем назван отдельно', JSON.stringify([ch, c1]));
  hand.fresh = '12345'; hand.word = 'третья гавань 55'; say(await code(() => svc.changePassword({})) === 'WEAK_PASSWORD' && await opens(v3.id, 'третья гавань 55'), 'слабый новый пароль не принимается'); delete hand.fresh;

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); FINISHED = true; process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('СТЕНД УПАЛ:', e.stack); process.exit(1); });
