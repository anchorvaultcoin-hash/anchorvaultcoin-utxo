// ФАЗЗЕР ЖУРНАЛА ИСХОДЯЩИХ.
//
// Самый свежий код модуля — определение того, что стало с отправленным
// переводом. Он важен не сам по себе: на нём стоит запрет «не отправляй второй
// раз, пока первый может вернуться в цепь». Ошибка здесь бывает двух видов, и
// обе дорогие:
//
//   выдуманный УСПЕХ — перевода нет, а сказано «подтверждён». Человек считает,
//   что заплатил, и не платит снова;
//   выдуманная ПОТЕРЯ — перевод есть, а сказано «не прошёл». Человек платит
//   второй раз, и получатель получает деньги дважды.
//
// Поэтому здесь не «упало/не упало», а сверка с ПРАВДОЙ: для каждого перевода
// известно, что с ним на самом деле, а узел отвечает как настоящий — с учётом
// того, включён ли у него txindex, обрезана ли цепь и не врёт ли он вовсе.
//
// Запуск: node test/fuzz/journal.fuzz.js [итераций] [сид]

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordSent, readSent, reviewSent } = require('../../src/vault/wallet/embedded.js');

const N = Number(process.argv[2] || 400);
let seed = Number(process.argv[3] || 20260929);
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const hex64 = () => Array.from({ length: 32 }, () => int(0, 255).toString(16).padStart(2, '0')).join('');

const problems = [];
let scene = '';
const note = (i, what, d = '') => problems.push(`итерация ${i}: ${what}${d ? ' — ' + d : ''}\n      сценарий: ${scene}`);
const seen = new Map();   // какие состояния вообще встретились

(async () => {
  for (let i = 0; i < N; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-jf-'));
    const txid = hex64(), inputs = [`${hex64()}:${int(0, 3)}`, `${hex64()}:${int(0, 3)}`].slice(0, int(1, 2));
    recordSent(dir, { txid, inputs, raw: '00', changeIndex: int(0, 5) });

    // ПРАВДА об этом переводе и о том, каков узел.
    const truth = pick(['confirmed', 'mempool', 'absent']);
    const depth = truth === 'confirmed' ? int(1, 200) : 0;
    // Прошлое выбирается ПЕРВЫМ, потому что цепь растёт: вершина «сейчас» не
    // может оказаться ниже той, при которой перевод уже видели подтверждённым.
    // Первая версия фаззера про это не знала и выдумывала невозможный мир —
    // откат на тысячи блоков, — а потом жаловалась на честное поведение кода.
    const withHistory = rnd() < 0.5;
    const pastDepth = withHistory ? int(1, 20) : 0;
    const pastTip = withHistory ? int(400, 3000) : 0;
    const tip = withHistory ? pastTip + int(0, 2000) : int(500, 5000);
    const txindex = rnd() < 0.5;
    const outputsSpent = rnd() < 0.3;          // его выходы уже потратил получатель
    const inputsAlive = truth === 'absent' ? rnd() < 0.5 : false;
    const nodeDies = rnd() < 0.1;              // узел не отвечает вовсе
    const nodeJunk = rnd() < 0.1;              // узел отвечает мусором

    const node = async (m, a) => {
      if (nodeDies) throw new Error('узел недоступен');
      if (m === 'getblockcount') return nodeJunk ? 'не число' : tip;
      if (m === 'getrawtransaction') {
        if (!txindex && truth === 'confirmed') throw new Error('No such mempool transaction. Use -txindex');
        if (truth === 'absent') throw new Error('No such mempool or blockchain transaction');
        if (nodeJunk) return { ерунда: true };
        return { txid, confirmations: truth === 'confirmed' ? depth : 0 };
      }
      if (m === 'gettxout') {
        const [id] = a;
        if (id === txid) {
          if (truth === 'absent' || outputsSpent) return null;
          return nodeJunk ? { значение: 1 } : { confirmations: truth === 'confirmed' ? depth : 0, value: 1 };
        }
        // это один из ВХОДОВ перевода
        if (inputs.some(o => o.startsWith(id))) return inputsAlive ? { confirmations: 9, value: 1 } : null;
        return null;
      }
      throw new Error('неожиданный вызов ' + m);
    };

    // Половина прогонов идёт с ИСТОРИЕЙ: сначала перевод был подтверждён (и его
    // высота попала в журнал), а потом цепь изменилась. Только так вообще можно
    // дойти до состояния «откат блока» — и только так проверяется, что оно не
    // ставится наобум.
    if (withHistory) {
      const past = async (m, a) => {
        if (m === 'getblockcount') return pastTip;
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === txid) return { confirmations: pastDepth, value: 1 };
        return null;
      };
      try { await reviewSent(past, dir); } catch { /* прошлое не обязано удаться */ }
    }

    scene = `правда=${truth}, глубина=${depth}, вершина=${tip}, txindex=${txindex}, выходы потрачены=${outputsSpent}, `
      + `входы целы=${inputsAlive}, узел молчит=${nodeDies}, мусор=${nodeJunk}, история=${withHistory}/${pastDepth}@${pastTip}`;

    let rows;
    try { rows = await reviewSent(node, dir); }
    catch (e) { note(i, 'reviewSent упал наружу', `${e.name}: ${e.message}`); fs.rmSync(dir, { recursive: true, force: true }); continue; }
    const r = rows[0];
    seen.set(r.state, (seen.get(r.state) || 0) + 1);

    // ── инварианты ──
    if (!['confirmed', 'pending', 'lost', 'reorged', 'unknown'].includes(r.state))
      note(i, 'невиданное состояние', String(r.state));

    // 1. Выдуманный успех. «Подтверждён» — только когда перевод ДЕЙСТВИТЕЛЬНО в цепи.
    // Исключение ровно одно и оно осознанное: перевод, закопанный на шесть
    // блоков, считается устоявшимся и у узла больше не спрашивается.
    if (r.state === 'confirmed' && truth !== 'confirmed' && !(withHistory && pastDepth >= 6))
      note(i, 'ВЫДУМАННЫЙ УСПЕХ: сказано «подтверждён», а на самом деле', `${truth} (txindex=${txindex}, выходы потрачены=${outputsSpent})`);

    // 2. Выдуманная потеря. «Не прошёл» — только когда перевода в цепи нет.
    if ((r.state === 'lost' || r.state === 'reorged') && truth === 'confirmed' && !nodeJunk)
      note(i, 'ВЫДУМАННАЯ ПОТЕРЯ: сказано «не прошёл», а перевод в цепи', `глубина ${depth}`);

    // 3. «Не прошёл» заявляется, только если монеты перевода ЦЕЛЫ.
    if (r.state === 'lost' && !inputsAlive && !nodeDies)
      note(i, '«потерян» заявлен, хотя монеты перевода не целы');

    // 4. Откат — только для перевода, который БЫЛ подтверждён (высота записана).
    if (r.state === 'reorged' && !r.height)
      note(i, '«откат» без записанной высоты — откуда известно, что он был в блоке?');

    // 5. Молчащий узел не даёт ни успеха, ни потери.
    // Исключение: про устоявшийся перевод узел не спрашивают вовсе, поэтому его
    // молчание ничего не меняет.
    if (nodeDies && r.state !== 'unknown' && !(withHistory && pastDepth >= 6))
      note(i, 'узел молчит, а состояние не «неизвестно»', r.state);
    // Перевод, который узел ВИДИТ в мемпуле, потерянным назвать нельзя никогда:
    // он может подтвердиться в любую секунду.
    if (truth === 'mempool' && r.state === 'lost')
      note(i, 'перевод лежит в мемпуле, а назван потерянным');

    // 6. Высота, однажды записанная, не меняется и не выдумывается.
    const stored = readSent(dir)[0];
    if (stored.height !== undefined && stored.height !== null && !(Number.isInteger(stored.height) && stored.height > 0 && stored.height <= tip))
      note(i, 'записана невозможная высота', `${stored.height} при вершине ${tip}`);

    // 7. Устоявшимся помечается только глубоко подтверждённый перевод.
    const settledByPast = withHistory && pastDepth >= 6;
    if (stored.settled === true && !settledByPast && !(truth === 'confirmed' && depth >= 6))
      note(i, '«устоявшийся» поставлен не тому', `${truth}, глубина ${depth}, прошлая ${pastDepth}`);
    // Устоявшийся перевод узел больше не спрашивают — значит и сказать про него
    // «не прошёл» неоткуда: он остаётся подтверждённым.
    if (settledByPast && r.state !== 'confirmed')
      note(i, 'устоявшийся перевод перестал быть подтверждённым', r.state);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`фаззер журнала: ${N} итераций`);
  console.log('состояния:', [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', '));
  if (problems.length) {
    console.log(`\nПРОБЛЕМЫ (${problems.length}):`);
    for (const p of problems.slice(0, 15)) console.log('  ' + p);
    process.exit(1);
  }
  console.log('проблем не найдено');
  process.exit(0);
})().catch(e => { console.error('фаззер упал:', e); process.exit(2); });
