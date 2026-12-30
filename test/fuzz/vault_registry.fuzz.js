// ФАЗЗЕР РЕЕСТРА СЕЙФОВ.
//
// От этого запрета зависит необратимое: монета, отправленная на адрес сейфа
// обычным переводом, оттуда не выйдет НИКОГДА. Список адресов собирается из
// реестра машины и перечитывается перед каждым движением денег — значит он
// живёт во времени: сейфы появляются, каталоги переносят, файлы портятся,
// записи из реестра убирают.
//
// Проверяются два свойства, и второе важнее первого:
//   1. сейф, который есть и читается, ОБЯЗАН быть в запрете;
//   2. запрет не может ОСЛАБНУТЬ сам по себе: если каталог перестал читаться
//      (диск отключили, файл повредился), уже известные адреса остаются под
//      запретом. Тихо забыть сейф — значит разрешить перевод, который не вернуть.
//
// Запуск: node test/fuzz/vault_registry.fuzz.js [итераций] [сид]

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

const N = Number(process.argv[2] || 300);
let seed = Number(process.argv[3] || 20260929);
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

const ROOT = path.join(__dirname, '..', '..');
const REAL = fs.readFileSync(path.join(ROOT, 'docs/signet_rehearsal/bundle.json'), 'utf8');
const VAULT_ADDR = JSON.parse(REAL).vault.address;

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'av-rf-home-'));
process.env.AV_HOME = home;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'av-rf-'));
const reg = require('../../src/vault/registry.js');
process.argv.push('--allow-send');
const bridge = require('../../scripts/pult_bridge.js');

const DIRS = ['a', 'b', 'c'].map(n => path.join(work, n));
const state = new Map(DIRS.map(d => [d, 'нет']));       // нет | целый | битый
const listed = new Set();                                // что сейчас в реестре
let prevBlocked = false;                                 // был ли адрес под запретом на прошлом шаге
let registryBroken = false;                              // файл реестра испорчен
let everBroken = false;                                  // портился ли он хоть раз

const problems = [];
const note = (i, what, d = '') => problems.push(`итерация ${i}: ${what}${d ? ' — ' + d : ''}`);

const setState = (dir, st) => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (st === 'целый') { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'bundle.json'), REAL); }
  if (st === 'битый') { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'bundle.json'), '{это не json' + 'x'.repeat(Math.floor(rnd() * 50))); }
  state.set(dir, st);
};

// Шум в самом файле реестра: его могли испортить, обрезать, забить мусором.
const corruptRegistry = () => {
  const f = reg.registryFile();
  const junk = pick(['', '{', '[]', '{"v":1}', '{"v":1,"vaults":"не массив"}', 'null', '{"v":1,"vaults":[1,2,3]}']);
  try { fs.writeFileSync(f, junk); } catch { /* каталога может не быть */ }
};

(async () => {
  bridge.loadVaultAddresses();
  for (let i = 0; i < N; i++) {
    const action = pick(['состояние', 'состояние', 'записать', 'забыть', 'портить-реестр']);
    const dir = pick(DIRS);
    if (action === 'состояние') setState(dir, pick(['нет', 'целый', 'битый', 'целый']));
    // Модель повторяет то, что реально окажется в ФАЙЛЕ. Запись поверх
    // испорченного файла начинает список заново — прежние пути оттуда не
    // прочитать, их сохраняют копией и говорят об этом вслух.
    else if (action === 'записать') {
      reg.rememberVault(dir);
      if (registryBroken) { listed.clear(); registryBroken = false; }
      listed.add(dir);
    } else if (action === 'забыть') {
      reg.forgetVault(dir);
      if (registryBroken) { listed.clear(); registryBroken = false; }
      listed.delete(dir);
    } else {
      corruptRegistry(); registryBroken = true; everBroken = true;   // что было в файле — больше не знает никто
    }

    let threw = null;
    try { bridge.refreshVaultAddresses(); } catch (e) { threw = e; }
    if (threw) { note(i, 'перечитывание упало наружу', `${threw.name}: ${threw.message}`); break; }

    const blocked = bridge.VAULT_ADDRESSES.has(VAULT_ADDR);
    const liveListed = [...listed].some(d => state.get(d) === 'целый');

    // 1. Живой и записанный сейф обязан быть в запрете — если реестр читается.
    //    Когда файл испорчен, узнать о сейфе физически неоткуда: мост работает
    //    на уже известных адресах. Это честная граница, а не дыра.
    if (liveListed && !blocked && !registryBroken)
      note(i, 'ЖИВОЙ сейф не в запрете', `действие ${action}`);

    // 2. ГЛАВНОЕ свойство: один шаг не имеет права СНЯТЬ запрет. Снять его может
    //    только явное «забыть» — то есть решение человека. Ни удаление каталога,
    //    ни порча файла реестра, ни порча самого bundle.json не должны тихо
    //    разрешать перевод, который не вернуть.
    // «Забыть» — единственное законное снятие. И то лишь пока реестр цел: после
    //  потери файла мост уже не знает, что именно в нём было.
    if (prevBlocked && !blocked && !(action === 'забыть' && !everBroken))
      note(i, 'ЗАПРЕТ СНЯТ сам по себе', `действие ${action}`);

    prevBlocked = blocked;
  }

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`фаззер реестра: ${N} итераций`);
  if (problems.length) {
    console.log(`\nПРОБЛЕМЫ (${problems.length}):`);
    for (const p of problems.slice(0, 12)) console.log('  ' + p);
    process.exit(1);
  }
  console.log('проблем не найдено');
  process.exit(0);
})().catch(e => { console.error('фаззер упал:', e); process.exit(2); });
