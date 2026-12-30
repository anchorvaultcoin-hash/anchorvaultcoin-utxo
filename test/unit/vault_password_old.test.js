// Пароль для сейфов прежней версии: обрыв питания на любом шаге сейф не ломает, порча закрытой части видна.
'use strict';
const fs = require('fs'), path = require('path');
let ok = 0, fail = 0, FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога'); process.exitCode = 1; } });
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${String(d).slice(0, 400)}`); };
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };

(async () => {
  const { L, VF, phrases, NK, BTC, dir, vaults, chain, hand, make, files, kinds, svc, newStore, opens, row } = await require('../password_stand.js')();
  hand.word = 'третья гавань 55';
  const v3 = await svc.create({ ...BTC, level: 'VAULT', amount: '0.007' }); chain.mine();

  // ── сейф прежней версии ──
  const old = make({ askPassword: null }), v5 = await old.create({ ...BTC, level: 'FORTRESS', amount: '0.007' }); chain.mine();
  const before = files.read(NK, v5.id, 'bundle.json');
  say((await row(svc, v5.id)).canLock === true && (await row(svc, v5.id)).locked === false && (await row(svc, v3.id)).locked === true && !before.presigned.chain.levels.some((x) => L.isBlank(x.transition.raw)), 'сейф прежней версии работает и помечен: пароля у него нет');
  // Обрыв питания на каждой записи по очереди: сейф обязан открыться, а повторная попытка — довести дело до конца.
  const saved = path.join(dir, 'saved'), put = (from, to2) => { fs.rmSync(to2, { recursive: true, force: true }); fs.cpSync(from, to2, { recursive: true }); };
  const snap = () => { put(vaults, path.join(saved, 'v')); for (const f of ['vault_keys.json', 'vault_keys.json.bak']) fs.copyFileSync(path.join(dir, f), path.join(saved, f)); };
  const back = () => { put(path.join(saved, 'v'), vaults); for (const f of ['vault_keys.json', 'vault_keys.json.bak']) fs.copyFileSync(path.join(saved, f), path.join(dir, f)); };
  fs.mkdirSync(saved); snap(); let steps = 0, broke = [], half = 0;
  for (let stop = 1; stop < 40; stop++) {
    back(); let w = 0; const dying = Object.create(fs);
    dying.renameSync = (a, b) => { if (++w >= stop) throw new Error('питание пропало'); return fs.renameSync(a, b); };
    const dead = make({ fs: dying }); const c = await code(() => dead.protect({}));
    const after = make(); let r = null; try { r = await row(after, v5.id); } catch (e) { broke.push(`${stop}: ${e.message}`); }
    if (!r || r.error) broke.push(`${stop}: ${r && r.error}`); else if (r.locked) half++;
    if (r && !r.locked) await after.protect({}).catch((e) => broke.push(`${stop} повтор: ${e.message}`));
    const b = make(); await b.list(); const both = ['', 'copy'].map((d) => { const x = newStore().getKey('v' + v5.id), s = JSON.parse(Buffer.from(x.slice(2), 'hex').toString('utf8')); return JSON.parse(VF.ioForKey(Buffer.from(s.k, 'hex'), NK, v5.id).unwrap('bundle.json', fs.readFileSync(path.join(vaults, NK, v5.id, d, 'bundle.json'), 'utf8'))); });
    if (!both.every((x) => L.transitionsOf(x).every(L.isBlank))) broke.push(`${stop}: подписи остались`);
    steps++; if (c === null) break;
  }
  const rec5 = JSON.parse(Buffer.from(newStore().getKey('v' + v5.id).slice(2), 'hex').toString('utf8')), oldFile = fs.readFileSync(path.join(saved, 'v', NK, v5.id, 'bundle.json'), 'utf8');
  say(await code(async () => VF.ioForKey(Buffer.from(rec5.k, 'hex'), NK, v5.id).unwrap('bundle.json', oldFile)) !== null, 'старую копию файлов ключ из нового хранилища не открывает');
  say(!broke.length && steps > 6 && half > 0, `питание пропадает на любой из ${steps} записей — сейф цел и в итоге закрыт паролем`, broke.join('; '));
  const s5 = JSON.parse(await VF.openBox(fs.readFileSync(path.join(vaults, NK, v5.id, 'locked.json'), 'utf8'), { password: 'третья гавань 55' }, NK, v5.id).catch(() => '{}'));
  say(JSON.stringify(s5.t) === JSON.stringify(before.presigned.chain.levels.map((x) => x.transition.raw)), 'под паролем — те же самые переходы, что были у сейфа прежней версии');

  // ── без программы: одна фраза с бумаги ──
  const od = path.join(dir, 'opened'), pf = path.join(dir, 'p.txt'); fs.writeFileSync(pf, phrases[phrases.length - 1].owner);
  require('child_process').execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'vault_unseal.js'), '--dir', path.join(vaults, NK, v5.id), '--mnemonic-file', pf, '--out', od], { stdio: 'pipe' });
  const free = L.loadVault(od).bundle, fr = JSON.parse(fs.readFileSync(path.join(od, 'reserve.json'), 'utf8'));
  say(free.checksum === before.checksum && fr.levels.every((x) => !x.raw || !L.isBlank(x.raw)), 'сейф под паролем открывается фразой с бумаги и без программы: паспорт и аварийные переводы целы');

  // ── закрытая часть испорчена или пропала ──
  const lk = (id, d = '') => path.join(vaults, NK, id, d, 'locked.json');
  fs.writeFileSync(lk(v3.id), '{"locked":1'); await make().list(); say(VF.isBox(fs.readFileSync(lk(v3.id), 'utf8')) && await opens(v3.id, 'третья гавань 55'), 'испорченный экземпляр восстановлен из копии');
  const o3 = JSON.parse(fs.readFileSync(lk(v3.id), 'utf8')); o3.body.data = Buffer.from('мусор').toString('base64'); fs.writeFileSync(lk(v3.id), JSON.stringify(o3));
  await make().list(); say(fs.readFileSync(lk(v3.id, 'copy'), 'utf8') !== JSON.stringify(o3) && (await make().core({ id: v3.id })).core === v3.core, 'порча, которую видно только с паролем, не затирает исправную копию');
  for (const d of ['', 'copy']) fs.rmSync(lk(v5.id, d), { force: true });
  const bare = make(), ev = (await bare.watchAll()).events.filter((e) => e.id === v5.id);
  say(ev.some((e) => e.kind === 'ALERT_LOCK_LOST') && await code(() => bare.start({ id: v5.id })) === 'LOCK_LOST', 'закрытая часть стёрта целиком — человек предупреждён и знает, что делать', JSON.stringify(ev));
  chain.add(before.presigned.chain.levels[0].transition.raw); chain.mine();
  say((await kinds(bare, v5.id)).includes('cancel-published'), 'и даже тогда сторож отменяет чужой вывод');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); FINISHED = true; process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('СТЕНД УПАЛ:', e.stack); process.exit(1); });
