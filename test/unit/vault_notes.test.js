// СООБЩЕНИЯ СТОРОЖА И ПЕРЕВОДЫ ОКОН И ОШИБОК (desktop/lib/vault_notes.js, desktop/lib/texts.js).
//
// Непонятое сообщение — то же, что его отсутствие: человек, у которого пульт на английском, обязан
// понять, что деньги под угрозой и что нажать. Поэтому здесь проверяется, что:
//   * у каждого события сторожа есть своё сообщение на трёх языках, без русских слов в чужих;
//   * сообщение приходит один раз, а не исправленное — напоминается; короткий обрыв связи — не тревога;
//   * каждая ошибка сервисов переведена, и образцы таблицы не цепляют чужой текст.

const fs = require('fs');
const path = require('path');
const N = require('../../desktop/lib/vault_notes.js');
const T = require('../../desktop/lib/texts.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const CYR = /[А-Яа-яЁё]/, HAN = /[\u4e00-\u9fff]/;
const LIB = path.join(__dirname, '..', '..', 'desktop', 'lib');
const src = (f) => fs.readFileSync(path.join(LIB, f), 'utf8');

const V = { id: 'a1b2', netKey: 'btc-mainnet', address: 'bc1qexampleexampleexample0abc12', level: 1 };

console.log('══ 1. каждое событие — своими словами, на трёх языках ══\n');
{
  // События берутся из самого кода: новое без своего сообщения сюда попадёт само.
  const code = src('vault_service.js') + src(path.join('..', '..', 'src', 'vault', 'watcher', 'watcher.js'));
  const kinds = new Set([...code.matchAll(/'(ALERT_[A-Z_]+|(?:cancel|reserve|owner)-[a-z-]+)'/g)].map((m) => m[1]));
  kinds.delete('reserve-seal');                      // метка печати аварийного адреса, не событие
  // Причины, которые сторож дописывает к слову ALERT_, и доплата за отмену и за резерв.
  for (const k of ['PUBLISH_FAILED', 'NODE_DOWN', 'BAD_NODE_REPLY']) { say(new RegExp(`['"]${k}['"]`).test(code), `причина ${k} есть в коде`); kinds.add(`ALERT_${k}`); }
  say(/kind: `\$\{kind\}-bumped`/.test(code) && [...code.matchAll(/hurryUp\(v, [^;]*?'(\w+)'\)/g)].every((m) => ['cancel', 'reserve'].includes(m[1])), 'сторож сам доплачивает только за отмену и за аварийный вывод');
  kinds.add('cancel-bumped'); kinds.add('reserve-bumped');
  const list = [...kinds].sort();
  say(list.length >= 18, `событий, о которых говорят человеку: ${list.length}`, list.join(', '));
  const fallback = N.wording({ ...V, kind: 'ALERT_ЧТО-ТО' }, 'ru').title;
  const bad = [], dull = [];
  for (const kind of list) for (const extra of [{}, { id: '*' }, { lone: true }, { last: true }, { what: 'reserve' }, { noReserve: true }, { autoHours: 72 }]) {
    const ev = { ...V, kind, fee: '0.00001 BTC', need: '0.0001', to: 'bc1qrezerv', ...extra };
    const w = Object.fromEntries(T.LANGS.map((l) => [l, N.wording(ev, l)]));
    for (const l of T.LANGS) if (!w[l].title || !w[l].body || /undefined|null|\[object/.test(w[l].title + w[l].body)) bad.push(`${kind}/${l}: пусто или undefined`);
    if (CYR.test(w.en.title + w.en.body + w.zh.title + w.zh.body)) bad.push(`${kind}: русские слова в переводе`);
    if (!HAN.test(w.zh.title) || !HAN.test(w.zh.body) || HAN.test(w.en.title + w.en.body)) bad.push(`${kind}: китайский и английский перепутаны`);
    if (/штраф|penalt|罚/i.test(w.ru.body + w.en.body + w.zh.body)) bad.push(`${kind}: слово «штраф»`);
    if (w.ru.title === fallback) dull.push(kind);
  }
  say(!bad.length, 'у каждого есть заголовок и текст на русском, английском и китайском', [...new Set(bad)].slice(0, 4).join(' | '));
  say(!dull.length, 'общей фразой «нужна проверка» не отделывается ни одно', [...new Set(dull)].join(', '));
  const ltc = N.wording({ ...V, netKey: 'ltc-mainnet', kind: 'cancel-published' }, 'en').body;
  say(/LTC/.test(ltc) && !/BTC/.test(ltc) && /…abc12|…0abc12/.test(ltc), 'в тексте названы монета и конец адреса сейфа', ltc.slice(0, 80));
  const term = N.wording({ ...V, kind: 'ALERT_TERMINAL', autoHours: 72 }, 'ru').body, none = N.wording({ ...V, kind: 'ALERT_TERMINAL', noReserve: true }, 'ru').body;
  say(/Аварийный вывод/.test(term) && /72 ч/.test(term) && /запасной фразой/.test(none) && !/Аварийный вывод/.test(none), 'на последнем уровне сказано, что нажать, и когда сторож ответит сам');
  // Тревоги без паники: где деньги — в каждом сообщении о неполадке; обрыв связи не выглядит взломом.
  const says = (kind, x = {}) => T.LANGS.map((l) => { const w = N.wording({ ...V, kind, ...x }, l); return `${w.title}. ${w.body}`; });
  const MONEY = [/деньги|денег/i, /money/i, /资金/], quiet = [];
  for (const [kind, x] of [['cancel-published'], ['owner-unvault'], ['owner-unvault', { last: true }], ['reserve-auto', { to: 'bc1qx' }], ['ALERT_TERMINAL'], ['ALERT_TERMINAL', { lone: true }], ['ALERT_TERMINAL', { noReserve: true }],
    ['ALERT_RESERVE'], ['ALERT_BUMP_NO_COIN'], ['ALERT_UNPROTECTED'], ['ALERT_UNPROTECTED', { id: '*' }], ['ALERT_FILES'], ['reserve-elsewhere'], ['finished-elsewhere', { to: 'bc1qx' }], ['ALERT_LOCK_LOST'], ['ALERT_NO_KEYS'],
    ['ALERT_PUBLISH_FAILED'], ['ALERT_NODE_DOWN'], ['ALERT_BAD_NODE_REPLY'], ['ALERT_NO_EVIDENCE']])
    says(kind, x).forEach((w, i) => { if (!MONEY[i].test(w)) quiet.push(`${kind}/${T.LANGS[i]}`); });
  say(!quiet.length, 'в каждом сообщении о неполадке сказано, что с деньгами', quiet.join(', '));
  const net = says('ALERT_NODE_DOWN');
  say(/сбой связи/.test(net[0]) && /connection failure/.test(net[1]) && /连接故障/.test(net[2]) && !/тревог|взлом|срочно|вирус/i.test(net[0]) && !/alert|hack|urgent|virus/i.test(net[1]), 'обрыв связи назван сбоем связи и не пугает', net[0]);
  const loud = []; for (const kind of list) for (const x of [{}, { id: '*' }, { lone: true }, { last: true }]) for (const w of says(kind, { fee: '1', need: '1', to: 'x', ...x })) if (/ТРЕВОГА|ALERT:|警报|[!！]/.test(w)) loud.push(kind);
  say(!loud.length, 'сообщения не кричат: без «тревога» и восклицательных знаков', [...new Set(loud)].join(', '));
  const old = []; for (const kind of list) for (const x of [{}, { id: '*' }, { lone: true }, { last: true }, { noReserve: true }]) for (const w of says(kind, { fee: '1', need: '1', to: 'x', ...x })) if (/резервн|revault|reserve|watchtower|foreign|备用地址|备用提款|看守者/i.test(w)) old.push(kind);
  say(!old.length, 'названия единые: аварийный адрес, запасная фраза', [...new Set(old)].join(', '));
  // «Нажмите …» — кнопка с таким названием в пульте есть, на том же языке: искать несуществующую в тревогу некогда.
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8'), names = { ru: new Set(), en: new Set(), zh: new Set() };
  for (const m of page.matchAll(/^ {2}\w+:\{ru:"((?:[^"\\]|\\.)*)",en:"((?:[^"\\]|\\.)*)",zh:"((?:[^"\\]|\\.)*)"\},?/gm)) ['ru', 'en', 'zh'].forEach((l, i) => names[l].add(m[i + 1].replace(/^[^\p{L}]+/u, '').trim()));
  const lost = [], quoted = new Set();
  for (const kind of list) for (const x of [{}, { id: '*' }, { lone: true }, { last: true }, { noReserve: true }, { autoHours: 5 }]) says(kind, { fee: '1', need: '1', to: 'x', ...x }).forEach((w, i) => {
    for (const q of w.matchAll(i ? /“([^”]+)”/g : /«([^»]+)»/g)) { quoted.add(q[1]); if (!names[T.LANGS[i]].has(q[1])) lost.push(`${kind}/${T.LANGS[i]}: ${q[1]}`); } });
  say(quoted.size >= 9 && !lost.length, `кнопки в сообщениях названы так же, как в пульте (${quoted.size})`, [...new Set(lost)].join(', '));
  const healed = N.wording({ ...V, kind: 'ALERT_HEALED' }, 'ru').body, all = N.wording({ id: '*', kind: 'ALERT_HEALED' }, 'ru').body;
  say(/Файлы сейфа BTC …0abc12/.test(healed) && /Файл с ключами/.test(all) && /вирус/.test(healed) && /вирус/.test(all), 'о восстановленных файлах: чьи они и что проверить', `${healed}\n       ${all}`);
}

console.log('\n══ 2. когда говорить ══\n');
{
  let at = 1_000_000; const tell = N.createTeller({ now: () => at });
  const H = 3600_000, ev = (kind, x = {}) => ({ ...V, kind, ...x });
  const kinds = (r) => r.map((x) => x.kind).join();
  let r = tell([ev('ALERT_TERMINAL')]);
  say(r.length === 1 && r[0].urgent && r[0].first && r[0].money, 'чужой вывод на последнем уровне — сразу и срочно');
  at += H / 2; say(tell([ev('ALERT_TERMINAL')]).length === 0, 'через полчаса — молчим');
  { const { wording } = require('../../desktop/lib/vault_notes.js'), word = { ru: 'вирус', en: 'virus', zh: '病毒' }, a = 'bc1qkudaushli', all = Object.keys(word).map((l) => [l, wording(ev('finished-elsewhere', { to: a }), l).body, wording(ev('finished-elsewhere', { to: null }), l).body]);
    say(all.every(([l, x, y]) => x.includes(a) && x.includes(word[l]) && y.length > 20 && !y.includes(word[l]) && !/null|undefined/.test(y)), 'вывод завершён на другом устройстве — назван адрес, куда ушли деньги', JSON.stringify(all)); }
  at += H / 2; r = tell([ev('ALERT_TERMINAL')]);
  say(r.length === 1 && r[0].urgent && !r[0].first, 'через час напоминаем: срочное — каждый час');
  r = tell([ev('ALERT_TERMINAL', { lone: true })]);
  say(r.length === 1 && !r[0].urgent, 'то же от одного обозревателя из нескольких — без срочного окна');
  say(tell([ev('cancel-published', { cancelTxid: 'x' })]).length === 1, 'отмена отправлена — сказано');
  at += 100 * H; say(tell([ev('cancel-published', { cancelTxid: 'x' })]).length === 0, 'о той же отмене второй раз не говорим');
  say(kinds(tell([ev('cancel-published', { cancelTxid: 'y' })])) === 'cancel-published', 'о другой отмене — говорим');
  say(tell([ev('ALERT_NO_KEYS')]).length === 1, 'сейф без ключей — сказано');
  at += 1000 * H; say(tell([ev('ALERT_NO_KEYS'), ev('ALERT_NO_KEYS')]).length === 0, 'и один раз за запуск');
  say(kinds(tell([ev('ALERT_FILES')])) === 'ALERT_FILES', 'файлы повреждены — сказано');
  at += 11 * H; say(tell([ev('ALERT_FILES')]).length === 0, 'раньше двенадцати часов не повторяем');
  at += H; say(tell([ev('ALERT_FILES')]).length === 1, 'через двенадцать часов повторяем');
  say(tell([ev('would-cancel'), ev('none'), null, {}, { kind: 5 }]).length === 0, 'служебные и негодные записи — мимо');

  // Обрыв связи.
  const dark = [ev('ALERT_NODE_DOWN', { id: 'v1' }), ev('ALERT_NODE_DOWN', { id: 'v2' }), ev('ALERT_BAD_NODE_REPLY', { id: 'v3' })];
  say(tell(dark).length === 0, 'связь пропала — первые полчаса молчим');
  at += 29 * 60_000; say(tell(dark).length === 0, '29 минут — молчим');
  at += 60_000; r = tell(dark);
  say(r.length === 1 && /получаса/.test(r[0].body('ru')), 'полчаса без связи — одно сообщение на все сейфы');
  tell([]); at += 60_000; say(tell(dark).length === 0, 'связь вернулась и снова пропала — отсчёт заново');
  at += 31 * 60_000; say(tell(dark).length === 1, 'и снова полчаса — сказано ещё раз');
  // Часы перевели назад: сообщения не должны замолчать до «будущего».
  tell([ev('ALERT_TERMINAL', { id: 'z' })]); at -= 500 * H;
  say(kinds(tell([ev('ALERT_TERMINAL', { id: 'z' })])) === 'ALERT_TERMINAL', 'часы перевели назад — срочное не замолкает');
}

console.log('\n══ 3. причина внутри сообщения ══\n');
{
  say(T.detail('', 'en') === '' && T.detail(null, 'en') === '' && T.detail(undefined, 'zh') === '', 'причины нет — ничего не приписано');
  say(T.detail('совершенно незнакомая причина', 'en') === '' && T.detail('совершенно незнакомая причина', 'ru') === 'совершенно незнакомая причина',
    'непереведённая причина в чужом языке не показывается');
  say(T.detail('timeout.', 'en') === 'timeout', 'техническое слово остаётся, без точки в середине фразы');
  const v = T.trVault({ id: 'x', error: 'совершенно незнакомая причина', errorCode: 'NOT_BOUND', warnings: ['совершенно незнакомая причина'] }, 'en');
  say(!CYR.test(v.error + v.warnings.join('')) && v.id === 'x', 'карточка сейфа: ошибка и предупреждения — на языке пульта', JSON.stringify(v));
  say(T.LANGS.map((l) => T.trError('что угодно', 'CANCELLED', l)).join('|') === T.CANCEL_TEXTS.join('|') && Object.isFrozen(T.CANCEL_TEXTS), 'отказ человека — всегда один и тот же текст: пульт по нему молчит');
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8');
  const m = /const vlCancelled=\(e\)=>.*?(\/\^\(Отменено.*?\/i)\.test/.exec(page);
  const re = m ? new Function(`return ${m[1]}`)() : null;
  say(re && T.CANCEL_TEXTS.every((x) => re.test(x)) && !re.test('Отменено 3 сейфа') && !re.test('Перевод отменён сетью'), 'и пульт узнаёт все три, но не похожие фразы');
}

console.log('\n══ 4. таблица переводов ══\n');
{
  const loose = T.ERRORS.filter((r) => !r[0].source.startsWith('^') || !r[0].source.endsWith('$'));
  say(T.ERRORS.length > 150 && !loose.length, `ошибок: ${T.ERRORS.length}; каждая сверяется целиком, а не кусок`, loose.slice(0, 3).map((r) => String(r[0])).join(' | '));
  const cols = [];
  for (const r of T.ERRORS) {
    if (r.length !== 4 || r.slice(1).some((x) => typeof x !== 'string' || !x)) cols.push(`${r[0]}: нужны три языка`);
    else if (CYR.test(r[2] + r[3])) cols.push(`${r[0]}: русские буквы в переводе`);
    else {
      const has = (s) => [...new Set(s.match(/\$\d/g) || [])].sort().join();
      const groups = new RegExp(r[0].source + '|').exec('').length - 1;
      if (r.slice(1).some((s) => (s.match(/\$(\d)/g) || []).some((g) => Number(g[1]) > groups))) cols.push(`${r[0]}: нет такой группы`);
      if (has(r[2]) !== has(r[3])) cols.push(`${r[0]}: в переводах разные числа`);
    }
  }
  say(!cols.length, 'у каждой три языка, без русских букв, числа и адреса не потеряны', cols.slice(0, 3).join(' | '));
  const wl = T.WINDOWS.filter((r) => r.length !== 3 || CYR.test(r[1] + r[2]) || !r[0].flags.includes('g'));
  say(T.WINDOWS.length > 60 && !wl.length, `строк окон: ${T.WINDOWS.length}, переводы без русских букв`, wl.slice(0, 3).map((r) => String(r[0])).join(' | '));
  const bc = Object.entries(T.BY_CODE).filter(([, x]) => x.length !== 2 || CYR.test(x.join('')) || !HAN.test(x[1]));
  say(!bc.length, 'тексты по коду: английский и китайский', bc.map((x) => x[0]).join(', '));

  // Каждое сообщение сервисов, которое может увидеть человек.
  const rx = /new (?:[A-Z]\w*\.)?[A-Z]?\w*Error\(\s*(?:(?:'([A-Z_0-9]+)'|e\.code \|\| '([A-Z_]+)')\s*,\s*)?((?:'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)(?:\s*\+\s*(?:'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`))*)/g;
  // Сообщения программисту: неверный вызов из самого приложения, до человека такой текст не доходит.
  const INNER = /^(create\w+: нужны|недопустим(ый|ая|ое) |нет функции|не задан каталог|дополнительных адресов|seeds\.js: библиотеки)/;
  const lost = [], bare = []; let seen = 0;
  for (const f of ['vault_service.js', 'vault_files.js', 'utxo_service.js', 'utxo_wallet.js', 'wallet_store.js', 'reserve_address.js'].filter((x) => fs.existsSync(path.join(LIB, x)))) {
    const s = src(f);
    for (const m of s.matchAll(rx)) {
      const code = m[1] || m[2] || null;
      const msg = m[3].replace(/['`]\s*\+\s*['`]/g, '').replace(/^['`]|['`]$/g, '').replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '7');
      if (!CYR.test(msg) || INNER.test(msg)) continue;
      seen++;
      const exact = T.ERRORS.some((r) => r[0].test(msg));
      if (!exact && !(code && T.BY_CODE[code])) lost.push(`${f}: ${code || '-'} ${msg.slice(0, 70)}`);
      if (!exact && f === 'vault_service.js') bare.push(`${code || '-'} ${msg.slice(0, 70)}`);
    }
  }
  say(seen > 100 && !lost.length, `сообщений сервисов: ${seen}; у каждого есть перевод`, lost.slice(0, 5).join(' | '));
  say(!bare.length, 'у сообщений о сейфе — точный перевод, а не общая фраза по коду', bare.slice(0, 5).join(' | '));
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
