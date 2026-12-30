// Кнопка «Назад» телефона. Раньше её не слушал никто: на Android до 12 одно нажатие закрывало приложение вместе с недописанной
// фразой. Теперь страница (avBack) закрывает верхнее окно его же кнопкой отказа, потом меню, потом раздел, а фразу не трогает.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..'), read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const html = read('docs', 'pulse_test_utxo.html'), bridge = read('mobile', 'vault_bridge.js');
const main = read('mobile', 'android-src', 'app', 'src', 'main', 'java', 'com', 'anchorvaultcoin', 'wallet', 'MainActivity.java');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (a, b) => { const i = html.indexOf(a), j = i < 0 ? -1 : html.indexOf(b, i); if (j < 0) throw new Error('нет места: ' + a); return html.slice(i, j + b.length); };
const back = cut('function winTop(){', '\n}\n') + cut("const BACK_BTN='", '\n') + cut('window.avBack=function(){', '\n};\n');
const BTN = new Function(cut("const BACK_BTN='", '\n') + 'return BACK_BTN;')();

// Маленький DOM: ровно те выборки, которыми пользуется avBack.
class El {
  constructor(id = '', cls = '', o = {}) { Object.assign(this, { id, cls: new Set(cls.split(' ').filter(Boolean)), kids: [], style: {}, dataset: {}, attrs: {}, z: 0, tag: 'div', value: '' }, o); this.classList = { contains: (c) => this.cls.has(c), add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c) }; }
  add(...k) { this.kids.push(...k); k.forEach((x) => { x.up = this; }); return this; }
  remove() { if (this.up) this.up.kids = this.up.kids.filter((x) => x !== this); }
  one(s) { const parts = s.match(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|^[a-z]+/g) || []; return parts.every((p) => (p[0] === '#' ? this.id === p.slice(1) : p[0] === '.' ? this.cls.has(p.slice(1)) : p === '[data-win]' ? this.dataset.win !== undefined : p[0] === '[' ? this.attrs['data-click'] === (/"([^"]*)"/.exec(p) || [])[1] : this.tag === p)); }
  all() { return this.kids.flatMap((k) => [k, ...k.all()]); }
  querySelectorAll(list) { return this.all().filter((e) => list.split(',').some((s) => { const w = s.trim().split(/\s+/); if (!e.one(w[w.length - 1])) return false; let p = e.up; for (let i = w.length - 2; i >= 0; i--) { while (p && !p.one(w[i])) p = p.up; if (!p) return false; p = p.up; } return true; })); }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  click() { if (this.onclick) this.onclick(); }
}
function stand({ route = 'ops', busy = false } = {}) {
  const doc = new El('body'), log = [], S = { route }, page = new El('page'), side = new El('sidebar'), sbb = new El('sbb');
  sbb.onclick = () => { side.cls.delete('open'); log.push('меню'); };
  doc.add(page, side, sbb, new El('tokMenu', '', { style: { display: 'none' } }), new El('notifPanel', '', { style: { display: 'none' } }));
  const $ = (id) => doc.all().find((e) => e.id === id) || null, st = { busy, asks: [] };
  const window = {}, go = (r) => { S.route = r; page.remove(); log.push('раздел ' + r); };
  new Function('window', 'document', '$', 'S', 'getComputedStyle', 't', 'E', 'uiBusy', 'route', 'cdlg', 'tokMenuHide', back)(window, doc, $, S, (e) => ({ zIndex: String(e.z) }), (k) => k, String, () => st.busy, go,
    (...a) => new Promise((r) => { st.asks.push(a); st.answer = r; }), () => { $('tokMenu').style.display = 'none'; log.push('список монет'); });
  const win = (id, cls, z, buttons, o = {}) => { const w = new El(id, cls, { z, ...o }); for (const b of buttons) { const e = new El(b.id || '', b.cls || '', { tag: 'button', attrs: b.act ? { 'data-click': b.act } : {} }); e.onclick = () => { log.push(b.say); w.cls.delete('show'); if (w.dataset.win) w.remove(); }; w.add(e); } doc.add(w); return w; };
  return { doc, log, S, $, st, win, back: () => window.avBack() };
}

(async () => {
  let s = stand({ route: 'home' }); say(s.back() === false && !s.log.length, 'на главной назад идти некуда — приложение сворачивается');
  s = stand({ route: '' }); say(s.back() === false, 'страница ещё не открыла раздел — то же самое');
  s = stand(); say(s.back() === true && s.log.join() === 'раздел home' && s.back() === false, 'из раздела — на главную, оттуда приложение сворачивается');

  s = stand({ busy: true });
  say(s.back() === true && !s.log.length && s.st.asks.length === 1 && s.st.asks[0].join() === 'back_q,back_b,back_yes,back_no', 'в разделе начали писать — сначала вопрос');
  s.st.answer(false); await null; await null; const stay = s.log.length === 0; s.back(); s.st.answer(true); await null; await null;
  say(stay && s.log.join() === 'раздел home', '«Остаться» — остаёмся, «Уйти» — уходим', s.log.join());
  s = stand({ busy: true }); s.back(); s.$('page').remove(); s.doc.add(new El('page')); s.st.answer(true); await null; await null;
  say(!s.log.length, 'пока вопрос висел, раздел сменился — новый не трогаем');

  s = stand(); s.win('gem', 'mbg show', 150, [{ id: 'ge-cancel', say: 'адрес позже' }]); s.win('cm', 'mbg show', 260, [{ id: 'cmx', cls: 'xcl', say: 'вопрос: нет' }, { id: 'cmn', say: 'вопрос: нет' }, { id: 'cmy', say: 'ДА' }]);
  s.back(); s.back(); s.back(); say(s.log.join() === 'вопрос: нет,адрес позже,раздел home', 'окна закрываются сверху вниз и только отказом, потом раздел', s.log.join());
  s = stand(); s.win('a', 'mbg show', 150, [{ act: 'apHide()', say: 'нижнее' }]); s.win('b', 'mbg show', 150, [{ act: 'swClose()', say: 'верхнее' }]); s.back(); say(s.log.join() === 'верхнее', 'одинаковая высота — сверху то, что позже в странице');
  s = stand(); s.win('lov', 'show', 200, [{ id: 'lcan', say: 'ожидание: отмена' }]); s.back(); say(s.log.join() === 'ожидание: отмена', 'ожидание подписи — то же, что его «Отмена»');

  s = stand(); s.win('cm', 'mbg show', 260, [{ id: 'cmn', say: 'вопрос: нет' }]); s.$('tokMenu').style.display = 'block'; s.$('notifPanel').style.display = 'block'; s.back(); const a = s.log.join(), n = s.$('notifPanel').style.display; s.back(); const n2 = s.$('notifPanel').style.display; s.back();
  say(a === 'список монет' && n === 'block' && n2 === 'none' && s.log.join() === 'список монет,вопрос: нет', 'список монет и колокольчик лежат выше обычных окон — закрываются первыми', s.log.join());
  s = stand(); s.$('notifPanel').style.display = 'block'; s.win('rv-modal', '', 99990, [{ id: 'rv-x', cls: 'xcl', say: 'аварийный вывод: нет' }], { dataset: { win: '1' } }); s.back(); say(s.log.join() === 'аварийный вывод: нет' && s.$('notifPanel').style.display === 'block', 'но окно сейфа — выше них');
  s = stand(); const pop = new El('in-pop'), x = new El('in-pop-x', 'xcl'); x.onclick = () => { pop.remove(); s.log.push('поступление'); }; s.doc.add(pop.add(x)); s.$('sidebar').cls.add('open'); s.back(); s.back(); s.back();
  say(s.log.join() === 'поступление,меню,раздел home', '«Вам поступило», боковое меню, раздел — по одному', s.log.join());

  // ── фраза ──
  const D = { dataset: { win: '1' } };
  s = stand(); let w = s.win('', '', 100000, [{ id: 'm-no', say: 'фраза: отмена' }, { id: 'm-ok', say: 'записал' }], { dataset: { win: '1', hold: '1' } });
  say(s.back() === 'back_phrase' && !s.log.length && s.doc.kids.includes(w), 'слова на экране — окно стоит, человеку сказано, как выйти');
  s = stand(); w = s.win('', '', 100000, [{ id: 'm-back', say: 'снова слова' }, { id: 'm-chk', say: 'проверить' }], { dataset: { win: '1' } }); s.back(); say(s.log.join() === 'снова слова', 'проверка трёх слов — назад к словам, фраза та же');
  s = stand(); w = s.win('', '', 100000, [{ id: 'm-no', say: 'ввод: отмена' }], { dataset: { win: '1' } }); const ta = new El('m-ph', '', { tag: 'textarea', value: ' abandon ' }); w.add(ta);
  const typed = s.back(); ta.value = '  '; const kept = !s.log.length; say(typed === 'back_phrase' && kept && s.back() === true && s.log.join() === 'ввод: отмена', 'фразу начали вводить — окно стоит; пустое закрывается');

  // ── каждое окно закрывается: новое без кнопки отказа сюда не пройдёт ──
  const has = (h) => BTN.split(',').some((q) => (q[0] === '#' ? h.includes(`id="${q.slice(1)}"`) : q[0] === '.' ? new RegExp(`class="[^"]*\\b${q.slice(1)}\\b`).test(h) : h.includes(q.slice(1, -1))));
  const stat = [...html.matchAll(/<div id="(\w+)"(?: class="mbg")?>/g)].filter((m) => /class="mbg"/.test(m[0]) || m[1] === 'lov'), dumb = [];
  for (const m of stat) { let i = m.index, d = 0; do { const n = /<\/?div\b/g; n.lastIndex = i; const q = n.exec(html); d += q[0][1] === '/' ? -1 : 1; i = q.index + 1; } while (d); if (!has(html.slice(m.index, i))) dumb.push(m[1]); }
  const made = [...html.matchAll(/dataset\.win='1'/g)]; for (const m of made) if (!/class="xcl"/.test(html.slice(m.index, m.index + 900))) dumb.push('стр. ' + html.slice(0, m.index).split('\n').length);
  const mods = [...bridge.matchAll(/= modal\(`/g)]; for (const m of mods) if (!/btn\('m-no'/.test(bridge.slice(m.index, bridge.indexOf('`);', m.index)))) dumb.push('мост ' + bridge.slice(0, m.index).split('\n').length);
  say(stat.length >= 7 && made.length >= 4 && mods.length >= 5 && !dumb.length && /btn\('m-back'/.test(bridge), `у каждого окна есть кнопка отказа, которую найдёт «Назад» (${stat.length + made.length + mods.length})`, dumb.join());
  say((bridge.match(/m\.el\.dataset\.hold = '1';/g) || []).length === 2 && /m\.q\('#m-ok'\)\.onclick = \(\) => \{\s*delete m\.el\.dataset\.hold;/.test(bridge) && (bridge.match(/\$\{grid\(/g) || []).length === 1, 'окно со словами помечено, пока слова на экране');
  const words = new Function(`return {${cut('  back_phrase:{', '\n')}}`)().back_phrase; say(/«Отмена»/.test(words.ru) && /Cancel/.test(words.en) && /“取消”/.test(words.zh) && ['Отмена', 'Cancel', '取消'].every((b) => bridge.includes(`'${b}'`)), 'в подсказке названа та кнопка, что есть в окне');

  // ── Android ──
  const fn = main.slice(main.indexOf('    private void back() {'), main.indexOf('\n    }\n', main.indexOf('    private void back() {')));
  say(/getOnBackPressedDispatcher\(\)\.addCallback\(this, new androidx\.activity\.OnBackPressedCallback\(true\) \{\s*@Override public void handleOnBackPressed\(\) \{ back\(\); \}/.test(main) && main.indexOf('addCallback(this') < main.indexOf('\n        enter();\n'), 'Android отдаёт кнопку странице с самого запуска');
  say(/if \(lock != null \|\| page == null\) \{ moveTaskToBack\(true\); return; \}/.test(fn) && /evaluateJavascript\("window\.avBack\?window\.avBack\(\):false"/.test(fn) && /if \("true"\.equals\(v\)\) return;/.test(fn)
    && /instanceof String\) say = \(String\) o;/.test(fn) && /Toast\.makeText\(this, say,/.test(fn) && /else moveTaskToBack\(true\);/.test(fn), 'под замком страницу не трогаем; нет ответа — сворачиваем; текст — показываем');
  say(!/\bfinish\(\)|super\.onBackPressed/.test(main), 'приложение от этой кнопки не закрывается: сторож и недописанная фраза остаются');
})().catch((e) => say(false, 'тест оборвался', e.stack))
  .then(() => { console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(fail ? 1 : 0); });
