// Замок каталога (U-14, R-1, R-5) — настоящими процессами, не в одном цикле событий:
// внутри одного процесса синхронные fs-вызовы не перемежаются, и гонку не увидеть.

require('../finish.js');
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn, spawnSync } = require('child_process');
const { LOCK, RECLAIM } = require('../../src/vault/covenant/dir_lock.js');
let bootId = null; try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch {}

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = t => fs.mkdtempSync(path.join(os.tmpdir(), `av-lock-${t}-`));
const MOD = path.join(__dirname, '..', '..', 'src', 'vault', 'covenant', 'dir_lock.js');

// Ребёнок: захватить, подержать hold мс, отпустить. Печатает WON или код ошибки.
const CHILD = `
  const { withDirLock } = require(${JSON.stringify(MOD)});
  const [dir, hold] = process.argv.slice(1);
  withDirLock(dir, () => new Promise(r => setTimeout(r, +hold)))
    .then(() => console.log('WON'))
    .catch(e => console.log(e.code || ('ERR ' + e.message)));
`;
function race(dir, n, hold = 400, env = {}) {
  return Promise.all(Array.from({ length: n }, () => new Promise(res => {
    const c = spawn(process.execPath, ['-e', CHILD, dir, String(hold)], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    let out = ''; c.stdout.on('data', d => out += d); c.on('close', () => res(out.trim()));
  })));
}
const clean = dir => !fs.existsSync(path.join(dir, LOCK)) && !fs.existsSync(path.join(dir, RECLAIM));

(async () => {
  const N = 6;
  {
    const d = tmp('fresh');
    const r = await race(d, N);
    say(r.filter(x => x === 'WON').length === 1 && r.filter(x => x === 'DIR_BUSY').length === N - 1,
        `U-14: ${N} процессов на чистый каталог — ровно один захватил`, r.join(','));
    say(clean(d), 'после всех замок снят');
  }
  {
    const d = tmp('stale');
    const dead = spawnSync('true').pid;
    fs.writeFileSync(path.join(d, LOCK), `${dead}\n${Date.now()}\n`);
    const r = await race(d, N);
    say(r.filter(x => x === 'WON').length === 1,
        `R-1/R-5: ${N} процессов на мёртвый замок — ровно один перехватил, остальные DIR_BUSY`, r.join(','));
    say(!r.some(x => x.startsWith('ERR')), 'никто не упал с необработанной ошибкой');
    say(clean(d), 'после перехвата ни LOCK, ни LOCK.reclaim не осталось');
  }
  {
    // R-5 детерминированно: перехватчик засыпает ПОСЛЕ проверки «замок мёртв» и ДО unlink.
    // Без эксклюзивного LOCK.reclaim второй перехватчик снёс бы свежий замок первого — два WON.
    const d = tmp('stale-slow');
    const dead = spawnSync('true').pid;
    fs.writeFileSync(path.join(d, LOCK), `${dead}\n${Date.now()}\n`);
    const r = await race(d, 4, 400, { AV_DIR_LOCK_TEST_SLOW_MS: '300' });
    say(r.filter(x => x === 'WON').length === 1 && r.filter(x => x === 'DIR_BUSY').length === 3,
        'R-5: два перехватчика в одном окне — свежий замок первого не снесён вторым', r.join(','));
    say(clean(d), 'после медленного перехвата чисто');
  }
  {
    const d = tmp('boot');
    fs.writeFileSync(path.join(d, LOCK), `${process.pid}\n${Date.now()}\n00000000-0000-4000-8000-000000000000\n`);
    const r = await race(d, 1);
    say(r[0] === (bootId ? 'WON' : 'DIR_BUSY'), 'R-1: замок из другой загрузки ОС (boot_id) мёртв, даже если pid сегодня жив', r[0]);
    // AV-02: без boot_id возраст по часам — не доказательство. Живой pid = DIR_BUSY, как бы ни ушли часы.
    const d2 = tmp('boot-clock');
    fs.writeFileSync(path.join(d2, LOCK), `${process.pid}\n${Date.now() - Math.floor(os.uptime() * 1000) - 120_000}\n\n`);
    const r2 = await race(d2, 1);
    say(r2[0] === 'DIR_BUSY', 'AV-02: без boot_id живой pid держит каталог, даже если замок «старше загрузки» по часам', r2[0]);
    const d3 = tmp('boot-jump');
    fs.writeFileSync(path.join(d3, LOCK), `${process.pid}\n${Date.now() - 20_000}\n\n`);
    const r3 = await race(d3, 1);
    say(r3[0] === 'DIR_BUSY', 'AV-02: живой замок с ушедшими часами не считается мёртвым', r3[0]);
  }
  {
    const d = tmp('live');
    fs.writeFileSync(path.join(d, LOCK), `${process.pid}\n${Date.now()}\n`);   // мы живы
    const r = await race(d, 3);
    say(r.every(x => x === 'DIR_BUSY'), 'живой замок держит каталог', r.join(','));
    say(fs.existsSync(path.join(d, LOCK)), 'живой замок не тронут');
  }
  {
    const d = tmp('reclaim');
    const dead = spawnSync('true').pid;
    fs.writeFileSync(path.join(d, LOCK), `${dead}\n${Date.now()}\n`);
    fs.writeFileSync(path.join(d, RECLAIM), `${dead}\n${Date.now()}\n`);        // перехват прерван
    const r = await race(d, 1);
    say(r[0] === 'DIR_BUSY', 'R-5: брошенный LOCK.reclaim не перехватывается автоматически — только вручную', r[0]);
    say(fs.existsSync(path.join(d, RECLAIM)), 'LOCK.reclaim остался на месте для ручного разбора');
  }
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
