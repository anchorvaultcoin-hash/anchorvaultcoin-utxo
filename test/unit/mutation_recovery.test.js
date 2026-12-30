// ОТКАТ МУТАТОРА ПОСЛЕ ПРЕРВАННОГО ПРОГОНА.
//
// Мутатор хранит журнал с оригиналами файлов и после аварийного прерывания
// возвращает их на место. Раньше он делал это ВСЛЕПУЮ: клал бэкап поверх файла,
// который с тех пор мог уйти ВПЕРЁД. Ровно так в этой сессии исчезли две готовые
// правки — прогон убили, код починили и закоммитили, а следующий запуск молча
// вернул старую версию. Спасло только то, что правки уже были в git.
//
// Теперь восстанавливается ТОЛЬКО то, что на диске является нашей же мутацией.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recoverStale } = require('../../scripts/mutate.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

(async () => {
  console.log('── откат не затирает чужую работу ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-mut-'));
  const resolve = (f) => path.join(tmp, f);
  const journal = path.join(tmp, 'journal.json');
  const write = (name, text) => fs.writeFileSync(path.join(tmp, name), text);
  const read = (name) => fs.readFileSync(path.join(tmp, name), 'utf8');

  // (1) файл остался мутированным — его обязаны вернуть.
  write('a.js', 'МУТАЦИЯ');
  fs.writeFileSync(journal, JSON.stringify({ active: true, files: { 'a.js': 'ОРИГИНАЛ' }, mutated: { 'a.js': 'МУТАЦИЯ' } }));
  let r = recoverStale({ journal, resolve });
  say(read('a.js') === 'ОРИГИНАЛ' && r.restored.includes('a.js'), 'оставшаяся мутация снимается');

  // (2) файл с тех пор изменили (прогон убили, код починили) — НЕ трогаем.
  write('b.js', 'НОВЫЙ КОД, УЖЕ ЗАКОММИЧЕН');
  fs.writeFileSync(journal, JSON.stringify({ active: true, files: { 'b.js': 'СТАРЫЙ КОД' }, mutated: { 'b.js': 'МУТАЦИЯ СТАРОГО' } }));
  r = recoverStale({ journal, resolve });
  say(read('b.js') === 'НОВЫЙ КОД, УЖЕ ЗАКОММИЧЕН' && r.skipped.includes('b.js'),
      'ушедший вперёд файл НЕ затирается бэкапом', r.skipped.join(','));

  // (3) старый журнал без поля mutated: доказательства, что это наша мутация,
  //     нет — значит тоже не трогаем.
  write('c.js', 'ЧТО-ТО ДРУГОЕ');
  fs.writeFileSync(journal, JSON.stringify({ active: true, files: { 'c.js': 'ОРИГИНАЛ' } }));
  r = recoverStale({ journal, resolve });
  say(read('c.js') === 'ЧТО-ТО ДРУГОЕ' && r.skipped.includes('c.js'),
      'журнал без доказательства мутации ничего не перезаписывает');

  // (4) журнал закрыт — делать нечего.
  write('d.js', 'ТЕКСТ');
  fs.writeFileSync(journal, JSON.stringify({ active: false, files: { 'd.js': 'ДРУГОЕ' } }));
  r = recoverStale({ journal, resolve });
  say(read('d.js') === 'ТЕКСТ' && r.restored.length === 0, 'закрытый журнал не трогает ничего');

  // (5) после отката журнал закрывается — второй запуск не повторяет работу.
  fs.writeFileSync(journal, JSON.stringify({ active: true, files: { 'a.js': 'ОРИГИНАЛ' }, mutated: { 'a.js': 'МУТАЦИЯ' } }));
  write('a.js', 'МУТАЦИЯ');
  recoverStale({ journal, resolve });
  say(JSON.parse(fs.readFileSync(journal, 'utf8')).active === false, 'журнал закрывается после отката');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
