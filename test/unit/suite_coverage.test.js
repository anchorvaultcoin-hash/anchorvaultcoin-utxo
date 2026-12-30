// НАБОР ОБЯЗАН ЗАПУСКАТЬ ВСЕ СВОИ ФАЙЛЫ.
//
// Найдено в раунде 7: `test/unit/builder.test.js` и `test/unit/spend.test.js`
// лежали в скрипте `test:legacy:unit`, который не вызывается ни из `npm test`,
// ни из `preflight`; `test/fuzz/fuzz.regtest.js` и
// `test/property/state_machine_model.test.js` не упоминались вообще нигде. Все
// они живые и проходят — то есть это были защиты, которых никто не проверяет.
//
// Цена этого видна на конкретном случае: правка порога пыли (NEW-32) сломала
// builder.test.js, и `npm test` об этом НЕ СКАЗАЛ БЫ. Непрогоняемый тест хуже
// отсутствующего: он создаёт уверенность, которой нет.
//
// Поэтому правило проверяется машиной: каждый файл теста обязан быть упомянут
// хотя бы в одном npm-скрипте, и `npm test` обязан их запускать.

const fs = require('fs');
const path = require('path');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const ROOT = path.join(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const scripts = pkg.scripts || {};

const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
  .flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const files = walk(path.join(ROOT, 'test'))
  .filter(f => /\.(test|fuzz|regtest)\.js$/.test(f))
  .map(f => path.relative(ROOT, f));

console.log(`── файлов тестов: ${files.length} ──\n`);

// 1. Каждый файл упомянут хотя бы в одном скрипте.
{
  const all = JSON.stringify(scripts);
  const orphans = files.filter(f => !all.includes(path.basename(f)));
  say(orphans.length === 0, 'каждый файл теста упомянут хотя бы в одном npm-скрипте',
      orphans.length ? `не упомянуты: ${orphans.join(', ')}` : `все ${files.length}`);
}

// 2. `npm test` разворачивается до каждого файла. Скрипты ссылаются друг на друга
//    через `npm run`, поэтому список раскрывается рекурсивно.
{
  const expand = (name, seen = new Set()) => {
    if (seen.has(name)) return '';
    seen.add(name);
    const body = scripts[name] || '';
    return body.replace(/npm run ([a-z0-9:_-]+)/gi, (_, n) => ' ' + expand(n, seen) + ' ');
  };
  const reachable = expand('test');
  const missed = files.filter(f => !reachable.includes(path.basename(f)));
  // Litecoin-двойники и прочее живёт в preflight — их проверяем отдельно.
  const preflight = expand('preflight');
  const missedEverywhere = missed.filter(f => !preflight.includes(path.basename(f)));
  say(missedEverywhere.length === 0, '`npm test` или `preflight` доходит до каждого файла',
      missedEverywhere.length ? `не запускаются: ${missedEverywhere.join(', ')}` : 'все запускаются');
  if (missed.length && missedEverywhere.length === 0)
    console.log(`       (${missed.length} только в preflight: ${missed.map(f => path.basename(f)).join(', ')})`);
}

// 3. Каждый скрипт вида `test:*` обязан запускаться из `npm test` или
//    `preflight`. Проверка по ФАЙЛАМ этого не ловит: литкоиновый вариант гоняет
//    ТОТ ЖЕ файл в другой настройке (AV_NETKEY=ltc-*), файл считается покрытым,
//    а вариант при этом может не запускаться годами и сгнить. Ровно так и вышло:
//    test:derive:ltc падал на узле Litecoin (он не знает дескрипторы tr(...)), и
//    этого никто не видел, потому что скрипт не входил ни в один поток.
{
  const expand = (name, seen = new Set()) => {
    if (seen.has(name)) return '';
    seen.add(name);
    return (scripts[name] || '').replace(/npm run ([a-z0-9:_-]+)/gi, (_, n) => ' ' + n + ' ' + expand(n, seen) + ' ');
  };
  const reachable = expand('test') + ' ' + expand('preflight');
  // Считается сиротой не всякий незапускаемый скрипт, а тот, который несёт СВОЮ
  // НАСТРОЙКУ: переменные окружения (AV_NETKEY=ltc-*) или свой стенд
  // (with_litecoin.sh). Ярлык вида `node test/unit/что-то.test.js` к файлу,
  // который и так гоняется, ничего нового не проверяет — его отсутствие в потоке
  // безвредно. А другая настройка — это другая проверка: тот же файл на Litecoin
  // падал, и никто этого не видел, потому что скрипт не звали.
  const bringsOwnSetup = (body) => /\b[A-Z_]{3,}=/.test(body) || /with_litecoin\.sh/.test(body);
  const runnable = Object.keys(scripts).filter(k => /^test:/.test(k) && k !== 'test:gate');
  const orphans = runnable.filter(k =>
    !new RegExp(`(^|\\s)${k.replace(/[:]/g, '[:]')}(\\s|$)`).test(reachable) && bringsOwnSetup(scripts[k] || ''));
  say(orphans.length === 0, 'каждый скрипт со СВОЕЙ настройкой запускается из `npm test` или `preflight`',
      orphans.length ? `не запускаются: ${orphans.join(', ')}` : `проверено скриптов: ${runnable.length}`);
}

// ШЛЮЗ МУТАЦИЙ ОБЯЗАН ВКЛЮЧАТЬ ВЕСЬ ЮНИТ-НАБОР.
// Мутационный прогон проверяет тесты командой `test:gate`, а не `test:unit`. Файл,
// добавленный в юнит-набор и забытый в шлюзе, охраняет код в обычном прогоне и
// НЕ охраняет его в мутационном: полный прогон на 236 поломках показал три
// «выживших» (M182, M185, M186), которых убивал builder.test.js — его в шлюзе не
// было. Исключения названы поимённо: якоря проверяют сам каталог поломок, а этот
// файл — состав скриптов; поломку кода они не ловят по своей природе.
{
  const filesOf = (s) => (s || '').match(/test\/[a-z_\/]+\.test\.js/g) || [];
  const gate = filesOf(scripts['test:gate']);
  const exempt = ['test/unit/mutation_anchors.test.js', 'test/unit/suite_coverage.test.js'];
  const missing = filesOf(scripts['test:unit']).filter(f => !exempt.includes(f) && !gate.includes(f));
  say(missing.length === 0, 'каждый файл юнит-набора входит и в шлюз мутаций (test:gate)', missing.join(', ') || 'все на месте');
}

// ОБОРВАВШИЙСЯ ТЕСТ — НЕ ПРОЙДЕННЫЙ (test/finish.js). Без этого зависшее ожидание кончается кодом 0.
{
  const text = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const waits = files.filter((f) => f !== path.join('test', 'unit', 'suite_coverage.test.js') && /\(async|\bawait\b/.test(text(f)));
  const bare = waits.filter((f) => !/^require\('\.\.\/finish\.js'\);$/m.test(text(f)) && !/if \(!FINISHED && code === 0\)/.test(text(f)));
  say(waits.length >= 80 && bare.length === 0, `каждый файл с ожиданиями замечает, что оборвался на середине (${waits.length})`, bare.join(', '));
  const end = (body) => require('child_process').spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'test', 'finish.js'))});${body}`], { encoding: 'utf8' });
  const hung = end('(async()=>{await new Promise(()=>{});process.exit(0)})()');
  say(hung.status === 1 && /оборвался/.test(hung.stdout) && end('(async()=>{await 1;process.exit(0)})()').status === 0 && end('process.exit(3)').status === 3, 'зависшее ожидание — ошибка, явный конец — свой код', `${hung.status} ${hung.stdout}`);
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
