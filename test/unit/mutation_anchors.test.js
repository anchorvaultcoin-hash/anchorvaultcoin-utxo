// ЯКОРЯ МУТАЦИЙ совпадают с кодом.
//
// Мутация ищется в исходнике по точной строке. Любая правка кода может
//    обесточить якорь — и мутант превращается в SKIP. Узнать об этом можно было
// только из полного прогона, а он идёт часами. Здесь это проверяется за секунду.
//
// В МУТАЦИОННЫЙ ГЕЙТ этот файл не входит и входить не может: во время прогона
// код намеренно мутирован, и якорь применённой мутации совпадать не обязан.

require('../finish.js');
const fs = require('fs');
const path = require('path');
const { MUTANTS } = require('../../scripts/mutate.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const ROOT = path.join(__dirname, '..', '..');

(async () => {
  // Во время мутационного прогона исходники НАМЕРЕННО изменены, и якорь
  // применённой мутации совпадать не обязан. Проверять в этот момент нечего:
  // иначе обычный прогон тестов рядом с мутационным даёт ложное падение.
  const journal = path.join(ROOT, '.mutation-journal.json');
  try {
    if (JSON.parse(fs.readFileSync(journal, 'utf8')).active) {
      console.log('мутационный прогон идёт прямо сейчас — проверка якорей пропущена');
      console.log('\nИТОГ: 0 пройдено, 0 провалено.');
      process.exit(0);
    }
  } catch { /* журнала нет — обычный случай */ }

  console.log('── якоря мутаций совпадают с кодом ──');
  {
    const cache = new Map();
    const read = (f) => { if (!cache.has(f)) cache.set(f, fs.readFileSync(path.join(ROOT, f), 'utf8')); return cache.get(f); };
    const bad = [];
    for (const m of MUTANTS) {
      const n = read(m.file).split(m.find).length - 1;
      if (n !== 1) bad.push(`${m.id} (${m.file}): ${n} раз`);
    }
    say(bad.length === 0, `все ${MUTANTS.length} якорей на месте`, bad.slice(0, 5).join('; '));
    const ids = MUTANTS.map(m => m.id);
    say(new Set(ids).size === ids.length, 'идентификаторы мутантов не повторяются');
    say(MUTANTS.every(m => m.find !== m.repl), 'ни одна мутация не является пустой');
    say(MUTANTS.every(m => m.note && m.note.length > 10), 'у каждой мутации сказано, ЧЕМ она опасна');
  }

  console.log('\n── каждая мутация даёт РАЗБИРАЕМЫЙ код ──');
  {
    // Мутант, ломающий синтаксис, «убивается» ошибкой разбора — то есть не
    // проверяет НИЧЕГО, а в отчёте выглядит как честно пойманная поломка.
    // Три таких (M114, M131, M154) нашлись именно так: замена превращала
    // `if (...) x; else y;` в `;` и оставляла висячий `else`.
    const vm = require('vm');
    const cache = new Map();
    const read = (f) => { if (!cache.has(f)) cache.set(f, fs.readFileSync(path.join(ROOT, f), 'utf8')); return cache.get(f); };
    const broken = [];
    // Исходники телефона разбирает компилятор Android, а не этот парсер: здесь — что скобки и кавычки остались парными.
    const balance = (x) => ['{', '}', '(', ')', '"'].map(c => x.split(c).length - 1).reduce((r, n, i) => r + (i === 4 ? n % 2 : (i % 2 ? -n : n) * (i < 2 ? 1 : 1000)), 0);
    for (const m of MUTANTS) {
      const src = read(m.file);
      if (src.split(m.find).length - 1 !== 1) continue;      // про якоря сказано выше
      const mutated = src.replace(m.find, m.repl);
      try {
        if (m.file.endsWith('.json')) JSON.parse(mutated);
        else if (/\.ya?ml$/.test(m.file)) { if (/\t/.test(mutated)) throw new Error('знак табуляции в YAML'); }
        else if (m.file.endsWith('.html'))
          for (const part of [...mutated.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(x => x[1]))
            new vm.Script(part);
        else if (/\.(java|kt|sh)$/.test(m.file)) { if (balance(mutated) !== balance(src)) throw new Error('скобки или кавычки разошлись'); }
        else new vm.Script(mutated);
      } catch (e) { broken.push(`${m.id} (${m.file}): ${String(e.message).slice(0, 50)}`); }
    }
    say(broken.length === 0, 'ни одна мутация не ломает разбор — каждая проверяет тесты, а не парсер',
        broken.slice(0, 4).join('; '));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
