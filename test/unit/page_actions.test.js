// СТРАНИЦА НЕ ВЫПОЛНЯЕТ ЧУЖОЙ КОД (docs/pulse_test_utxo.html, desktop/lib/csp.js, mobile/make_page.js).
//
// На телефоне ключи расшифровываются в той же странице, что рисует имена токенов, ответы узлов и
// обозревателей. Одна забытая очистка строки — и чужая строка стала бы программой с доступом к ключам.
// Поэтому политика страницы не пускает никакого кода, которого не было при сборке, а кнопки задаются
// действием из списка (data-click="route('home')"), а не кодом. Здесь проверяется, что:
//   * в разметке страницы и мостов нет ни одного обработчика-атрибута и ни одной ссылки javascript:;
//   * политика обеих сборок — без «unsafe-inline» и «unsafe-eval» для скриптов, отпечаток каждого
//     встроенного скрипта сходится, а чужой скрипт под неё не подходит;
//   * каждое действие в разметке разбирается и есть в списке, а лишних в списке нет;
//   * разбор действия не принимает ничего, кроме вызова с простыми значениями;
//   * порядок событий — как у обычных обработчиков.

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const C = require('../../desktop/lib/csp.js');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const noData = (s) => s.replace(/data:[a-z/+-]+;base64,[A-Za-z0-9+/=]+/g, 'DATA');
const page = noData(fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8'));
const bridge = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-act-'));

try {
  console.log('══ 1. в разметке нет кода ══\n');
  {
    const HANDLER = /[\s"'/]on[a-z]{3,}\s*=\s*\\?["'`$]/g;
    const at = (s) => [...s.matchAll(HANDLER)].map((m) => s.slice(m.index, m.index + 60).replace(/\s+/g, ' ')).filter((x) => !/^.on[a-z]+ ?= ?["'`]use strict/.test(x));
    say(!at(page).length, 'в странице ни одного обработчика-атрибута (onclick="…" и подобных)', at(page).slice(0, 5).join(' | '));
    say(!at(bridge).length, 'и в окнах телефона тоже', at(bridge).slice(0, 5).join(' | '));
    say(!/setAttribute\(\s*['"`]on/i.test(page + bridge) && !/javascript:/i.test(page + bridge), 'нет ни setAttribute("on…"), ни ссылок javascript:');
    say(!/\beval\(|new Function\(|document\.write|insertAdjacentHTML\([^)]*<script|createContextualFragment/.test(page + bridge), 'нет eval, new Function и document.write');
    say(!/set(?:Timeout|Interval)\(\s*['"`]/.test(page + bridge), 'таймерам не передаётся строка');
  }

  console.log('\n══ 2. политика обеих сборок ══\n');
  {
    execFileSync(process.execPath, [path.join(ROOT, 'mobile', 'make_page.js'), TMP], { stdio: 'pipe' });
    const phone = fs.readFileSync(path.join(TMP, 'pulse.html'), 'utf8');
    const log = console.log; let desk;
    try { console.log = () => {}; desk = C.applyCspMeta(require('../../desktop/prepare.js').embedScripts(fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8'))); } finally { console.log = log; }
    const sha = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;
    // Страница компьютера лежит на диске: 'self' там — любой файл, поэтому доверие только отпечаткам. Телефон берёт
    // страницу с http://localhost, и 'self' — файлы приложения.
    for (const [label, html, trust] of [['компьютер', desk, "'strict-dynamic'"], ['телефон', phone, "'self'"]]) {
      const tags = html.match(C.META_RE) || [], policy = (/content="([^"]*)"/.exec(tags[0] || '') || [])[1] || '';
      const src = (/script-src ([^;]*);/.exec(policy) || [])[1] || '', list = src.split(' ');
      say(tags.length === 1 && html.indexOf(tags[0]) < html.search(/<script\b/i), `${label}: одна политика, и стоит она раньше первого скрипта`);
      say(list[0] === trust && list.slice(1).every((x) => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(x)) && !/unsafe-eval|unsafe-hashes/.test(policy) && !/script-src-(elem|attr)/.test(policy),
        `${label}: скрипты — только свои, встроенные — по отпечаткам`, src.slice(0, 120));
      // Разбор как у браузера: содержимое комментариев не считается, тег закрывается первым </script>.
      const live = html.replace(/<!--[\s\S]*?-->/g, (x) => ' '.repeat(x.length));
      const inline = [...live.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)].filter((m) => !/\ssrc\s*=/.test(m[1] || ''));
      say(inline.length >= 4 && inline.every((m) => list.includes(sha(html.slice(m.index + m[0].indexOf('>') + 1, m.index + m[0].length - 9)))),
        `${label}: отпечаток каждого из встроенных скриптов (${inline.length}) в списке`);
      say(!list.includes(sha('alert(1)')) && !list.includes(sha(inline[0][2] + ' ')), `${label}: чужой или изменённый скрипт под политику не подходит`);
      const files = [...live.matchAll(/<script\s[^>]*\bsrc\s*=\s*"([^"]+)"/gi)].map((m) => m[1]);
      if (html === desk) say(!files.length && !/'self'/.test(policy), `${label}: ни одного скрипта с диска и ни одного 'self'`, files.join(', '));
      else say(files.length && files.every((f) => /^[a-z_.]+\.js$/.test(f)), `${label}: файлы скриптов — рядом со страницей`, files.join(', '));
      say(!/[?*]|\bdata:/.test(src) && /object-src 'none'/.test(policy) && /base-uri 'none'/.test(policy) && /form-action 'none'/.test(policy) && /frame-src 'none'/.test(policy), `${label}: ни вставок, ни рамок, ни подмены адреса, ни отправки форм`);
    }
    let cr = null; try { C.pageCsp('<script>\r\n1</script>'); } catch (e) { cr = e; }
    say(!!cr, 'возврат каретки в странице — сборка останавливается: отпечаток не сошёлся бы');
    let no = null; try { C.pageCsp('<script>1</script>', "default-src 'self'"); } catch (e) { no = e; }
    say(!!no, 'политика без места для отпечатков — тоже остановка, а не страница без защиты');
  }

  // Блок действий страницы — в отдельном окружении с подставными функциями.
  const from = page.indexOf('const ACTS={'), to = page.indexOf('for(const type of [', from);
  const acts = [...page.slice(from, page.indexOf('\n};', from)).matchAll(/([A-Za-z_$][\w$]*):\(\)=>([A-Za-z_$][\w$]*)/g)];
  const calls = [];
  const heard = {}, ctx = vm.createContext({ console: { error: (m) => calls.push(['ОШИБКА', String(m)]) }, window: {}, WINS: [], ONCE: [], getComputedStyle: (w) => ({ zIndex: w.z }), opPress: (f) => { ctx.ONCE.push(1); return f(); },
    document: { addEventListener: (type, f, first) => { heard[type + (first ? ':первым' : '')] = f; }, querySelectorAll: (q) => { ctx.ASKED = q; return ctx.WINS; } } });
  vm.runInContext(`const __c=[]; const CALLS=__c; ${acts.map((m) => `function ${m[1]}(...a){ return HIT('${m[1]}',a); }`).join('\n')}
    ${page.slice(from, to)}; this.actParse=actParse; this.actRun=actRun; this.ACTS=ACTS; this.OPS=OPS;`, Object.assign(ctx, { HIT: (n, a) => { calls.push([n, ...a]); const f = ctx.ON && ctx.ON[n]; return f ? f(...a) : undefined; } }));

  console.log('\n══ 3. действия и их список ══\n');
  {
    say(from > 0 && to > from && acts.length > 150 && acts.every((m) => m[1] === m[2]), `в списке ${acts.length} действий, каждое названо своим именем`);
    const known = new Set(acts.map((m) => m[1]));
    say(known.size === acts.length, 'повторов в списке нет');
    // Определены ли они в странице.
    const undef = [...known].filter((n) => !new RegExp(`(?:function\\s+|(?:const|let|var)\\s+|window\\.)${n.replace('$', '\\$')}\\s*(?:\\(|=)`).test(page));
    say(!undef.length, 'каждое действие — функция страницы', undef.join(', '));
    // Всё, что стоит в разметке: значения шаблонов заменяются образцами.
    const used = new Set(), bad = [], dyn = [];
    for (const m of page.matchAll(/\sdata-(click|input|change|keydown|blur)="/g)) {
      let i = m.index + m[0].length, d = 0, out = '';
      for (; i < page.length; i++) {
        if (page.startsWith('${', i)) { d++; i++; if (d === 1) out += (out.split("'").length % 2) && out.endsWith('(') ? '1' : 'x1'; continue; }   // вне кавычек — номер
        if (d) { if (page[i] === '{') d++; else if (page[i] === '}') d--; continue; }
        if (page[i] === '"') break;
        out += page[i];
      }
      if (out === 'x1' || out.startsWith("'+")) { dyn.push(out); continue; }
      const r = ctx.actParse(out);
      if (!r) bad.push(out.slice(0, 70)); else used.add(r.name);
    }
    say(!bad.length, 'каждое действие в разметке разбирается', bad.slice(0, 5).join(' | '));
    // Действия, имя которых приходит значением: строки списка токенов, кнопка «Показать», принятие роли.
    const strings = [...page.matchAll(/["'`](tokMenuPick(?:Coin)?\('\$\{\w\}'\)|uxTab\('\w+'\))["'`]/g)].map((m) => m[1].replace(/\$\{\w\}/, 'x'));
    for (const x of strings) { const r = ctx.actParse(x); if (r) used.add(r.name); else bad.push(x); }
    for (const m of page.matchAll(/\bfn:'(\w+)'/g)) used.add(m[1]);
    say(dyn.length === 3 && strings.length >= 5 && !bad.length, 'действия, собранные из значений, тоже разбираются', `${dyn.length}; ${strings.join(' ')}`);
    const idle = [...known].filter((n) => !used.has(n)), lost = [...used].filter((n) => !known.has(n));
    say(!idle.length && !lost.length, 'в списке нет лишних, и ни одно не забыто', [...idle.map((x) => `лишнее ${x}`), ...lost.map((x) => `нет ${x}`)].join(', '));
  }

  console.log('\n══ 4. разбор действия ══\n');
  {
    const val = (s, el = {}, ev = {}) => { const r = ctx.actParse(s); return r && [r.name, ...r.args.map((x) => x(el, ev))]; };
    const j = (x) => JSON.stringify(x);
    say(j(val("route('home')")) === '["route","home"]' && j(val('connect()')) === '["connect"]' && j(val(" hmGo( 'a:0x1' , 'set' ) ")) === '["hmGo","a:0x1","set"]', 'строки и пустой вызов');
    say(j(val('route(2,-1,0.5,true,false,null)')) === '["route",2,-1,0.5,true,false,null]', 'числа, true, false, null');
    say(j(val("route('it\\'s','a\\\\b')")) === j(['route', "it's", 'a\\b']), 'экранированные кавычка и черта');
    const el = { value: 'v', checked: true, dataset: { a: '0xabc' } }, ev = { type: 'click' };
    const r = val('route(this,event,this.value,this.checked,this.dataset.a)', el, ev);
    say(r[1] === el && r[2] === ev && r[3] === 'v' && r[4] === true && r[5] === '0xabc', 'элемент, событие, его значение и data-атрибут');
    const evil = ["route('x');alert(1)", "route('x'),alert(1)", 'alert(1)', "route(alert(1))", "route('x'+document.cookie)", 'route(`x`)', 'route("x")', "route('x',)", "route(,'x')", "route('x' 'y')",
      "constructor('return 1')", "__proto__('x')", "toString()", "hasOwnProperty('x')", "route.call(null)", "route['x']()", "this.route()", "route(this.ownerDocument)", "route(this.innerHTML)", "route(this.dataset['a'])",
      "route(window)", 'route({})', 'route([])', "route('x", "route('x\\')", 'route', '', "route()()", "(route)()", "route\n;('x')", "route(1e9)", "route(0x10)", "route(this.dataset.a.b)", "route('');", "new route()", "route(${1})"];
    const passed = evil.filter((x) => ctx.actParse(x) !== null);
    say(!passed.length, `ничего сложнее вызова с простыми значениями: ${evil.length} подделок отвергнуты`, passed.join(' | '));
    say(ctx.actParse(null) === null && ctx.actParse(undefined) === null && ctx.actParse({}) === null, 'не строка — тоже отказ');
    const t0 = Date.now(); ctx.actParse(`route('${'\\\\'.repeat(20000)}`); ctx.actParse(`route(${"'a',".repeat(5000)}`); ctx.actParse(`route(${' '.repeat(50000)}x)`);
    say(Date.now() - t0 < 1000, 'длинная подделка разбор не вешает', `${Date.now() - t0} мс`);
  }

  console.log('\n══ 5. открытое окно закрывает страницу ══\n');
  {
    const win = (z, inside) => ({ z, contains: (x) => inside.includes(x) }), at = (own) => ({ closest: (q) => (own && q.split(',').includes(own) ? {} : null) });
    const click = (target, wins) => { ctx.WINS = wins; const ev = { target, stopped: false, prevented: false, stopImmediatePropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } }; heard['click:первым'](ev); ctx.WINS = []; return ev.stopped && ev.prevented; };
    const page1 = at(), low = at(), high = at(), toast = at('#tb'), bell = at('#notifPanel'), under = win(150, [low]), over = win('260', [high]);
    say(!click(page1, []) && click(page1, [under]) && !click(low, [under]), 'кнопка под окном молчит (Enter жмёт ту, на которой осталось выделение), кнопка в окне работает');
    say(click(low, [under, over]) && click(low, [over, under]) && !click(high, [under, over]) && !click(high, [over, under]), 'окон несколько — слушаем только верхнее');
    say(!click(low, [win(150, []), win(150, [low])]) && click(low, [win(150, [low]), win(150, [])]), 'окна одной высоты — верхнее то, что в странице позже');
    say(!click(toast, [under]) && !click(bell, [under]) && ['.mbg.show', '#lov.show', '[data-win]'].every((q) => ctx.ASKED.includes(q)), 'сообщения и колокольчик лежат выше окон; в счёт идут все виды окон');
    const both = [page, bridge].map((x) => [x.match(/\.cssText ?= ?'position:fixed;inset:0;/g).length, x.match(/\.dataset\.win ?= ?'1';/g).length].join('/'));
    say(both.join() === '4/4,1/1', 'каждое окно, собранное на ходу, помечено как окно: и в пульте, и окно с фразами на телефоне', both.join(' '));
    const enter = { type: 'keydown', target: page1, composedPath: () => [{ nodeType: 1, tagName: 'INPUT', dataset: {}, getAttribute: (n) => (n === 'data-keydown' ? 'updKey(event)' : null) }] };
    calls.length = 0; ctx.WINS = [under]; ctx.actRun(enter); const shut = calls.length; ctx.WINS = []; ctx.actRun(enter); say(shut === 0 && calls.length === 1, 'Enter в поле под окном тоже ничего не запускает');
    say([...ctx.OPS].every((n) => Object.prototype.hasOwnProperty.call(ctx.ACTS, n)) && ['dWd', 'dDep', 'doOpen', 'dPanic', 'dSE', 'dPEC', 'dErc', 'signOp', 'trAccept'].every((n) => ctx.OPS.has(n)) && !['route', 'loaderCancel', 'txConfirmApprove', 'txConfirmReject', 'connect', 'openKW'].some((n) => ctx.OPS.has(n)), 'операции в сети идут через защиту от второго нажатия, окна и переходы — нет');
    const go = (name) => { ctx.ONCE.length = calls.length = 0; ctx.actRun({ type: 'click', target: page1, composedPath: () => [{ nodeType: 1, tagName: 'BUTTON', dataset: {}, getAttribute: (n) => (n === 'data-click' ? `${name}('1')` : null) }] }); return [ctx.ONCE.length, calls.length, (calls[0] || []).join()].join(' '); };
    say(go('dWd') === '1 1 dWd,1' && go('route') === '0 1 route,1', 'вывод — через защиту, со своим номером сейфа; переход — напрямую', go('dWd') + ' / ' + go('route'));
  }

  console.log('\n══ 6. порядок событий ══\n');
  {
    const E = (tag, attrs = {}, more = {}) => ({ nodeType: 1, tagName: tag, dataset: {}, getAttribute: (n) => (n in attrs ? attrs[n] : null), ...more });
    const fire = (type, chain) => { calls.length = 0; const ev = { type, cancelBubble: false, prevented: false, composedPath: () => [...chain, { nodeType: 9 }, null], stopPropagation() { this.cancelBubble = true; }, preventDefault() { this.prevented = true; } };
      ctx.actRun(ev); return ev; };
    const names = () => calls.map((c) => c[0]).join();
    fire('click', [E('SPAN'), E('BUTTON', { 'data-click': "hbCopy('a')" }), E('DIV', { 'data-click': "hmSel('b')" })]);
    say(names() === 'hbCopy,hmSel', 'от нажатого элемента вверх, по порядку');
    ctx.ON = { hbCopy: () => cur.stopPropagation() }; let cur = null;
    { const chain = [E('BUTTON', { 'data-click': "hbCopy('a')" }), E('DIV', { 'data-click': "hmSel('b')" })]; calls.length = 0;
      cur = { type: 'click', cancelBubble: false, composedPath: () => chain, stopPropagation() { this.cancelBubble = true; }, preventDefault() {} }; ctx.actRun(cur); }
    say(names() === 'hbCopy', 'действие остановило событие — дальше оно не идёт'); ctx.ON = null;
    fire('click', [E('SPAN'), E('BUTTON', { 'data-click': 'doSign()' }, { disabled: true }), E('DIV', { 'data-click': "hmSel('b')" })]);
    say(!calls.length, 'выключенная кнопка молчит, даже если нажали на значок внутри неё');
    const a = fire('click', [E('A', { 'data-click': "route('emgr')", href: '#' })]), b = fire('click', [E('A', { 'data-click': "route('emgr')", href: 'https://etherscan.io/' })]);
    say(a.prevented && !b.prevented, 'ссылка «#» не прокручивает страницу, обычная — открывается');
    fire('input', [E('INPUT', { 'data-click': 'doSign()', 'data-input': 'uwAmtTyped()' })]); const one = names();
    fire('focusout', [E('INPUT', { 'data-blur': 'uwAmtTyped()' })]);
    say(one === 'uwAmtTyped' && names() === 'uwAmtTyped', 'у ввода, выбора, клавиши и ухода с поля — свои действия');
    fire('click', [E('DIV', { 'data-click': "alert('украдено')" }), E('DIV', { 'data-click': "hmSel('b')" })]);
    say(names() === 'ОШИБКА,hmSel', 'незнакомое действие не выполняется и остальному не мешает', JSON.stringify(calls));
    say(/document\.documentElement\.addEventListener\(type,actRun\)/.test(page) && /for\(const type of \['click','input','change','keydown','focusout'\]\)/.test(page),
      'слушает <html>: stopPropagation по-прежнему не даёт закрыть только что открытое меню');
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

// Capacitor на старых телефонах вставляет свой мост строкой сразу после первого «<head>»: он обязан стоять ДО политики.
{ const page = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
  const h = page.indexOf('<head>'), p = page.search(/<meta\s+http-equiv="Content-Security-Policy"/i), s = page.search(/<script/i);
  say(h > 0 && h < 40 && p > h && s > p, 'в странице: <head>, затем политика, и только потом скрипты'); }

// Строки вне словаря (tl) и ошибки контракта: три языка, и в переводах нет русского.
{ const RU = /[А-Яа-яЁё]/, js = page.replace(/^\s*\/\/.*$/gm, ''), Q = "'((?:[^'\\\\]|\\\\.)*)'", calls = [...js.matchAll(new RegExp(`\\btl\\(${Q},\\s*${Q},\\s*${Q}\\)`, 'g'))];
  const all = (js.match(/\btl\(/g) || []).length - 1, bad = calls.filter(([, ru, en, zh]) => !ru || !en || !zh || RU.test(en) || RU.test(zh) || (RU.test(ru) && ru.length > 3 && !/[\u4e00-\u9fff]/.test(zh))).map((x) => x[0].slice(0, 80));
  const wide = [...js.matchAll(/\btl\(/g)].filter((m) => !calls.some((c) => c.index === m.index)).map((m) => js.slice(m.index, m.index + 70).replace(/\s+/g, ' ')).filter((x) => !/^tl\(ru,en,zh\)/.test(x));
  say(calls.length > 30 && !bad.length, `строки вне словаря переведены: простых ${calls.length} из ${all}`, bad.slice(0, 4).join(' | '));
  say(wide.every((x) => /^tl\((?:[`'"a-zA-Z(]|\.\.\.)/.test(x)), 'остальные — шаблоны с подстановкой', wide.join(' | '));
  const at = page.indexOf('const ERRS={'), ERRS = vm.runInNewContext('(' + page.slice(at + 'const ERRS='.length, page.indexOf('\n};', at) + 2) + ')'), names = Object.keys(ERRS);
  const wrong = names.filter((k) => ERRS[k].length !== 3 || !RU.test(ERRS[k][0]) || RU.test(ERRS[k][1]) || RU.test(ERRS[k][2]) || !/[\u4e00-\u9fff]/.test(ERRS[k][2]));
  say(names.length > 25 && !wrong.length, `ошибки контракта названы на трёх языках (${names.length})`, wrong.join());
  const hidden = names.filter((k, i) => names.slice(0, i).some((e) => k.includes(e)));
  say(!hidden.length, 'короткое имя ошибки не перехватывает длинное', hidden.join());
  const keys = [...new Set([...page.matchAll(/data-i18n-title="([a-z0-9_]+)"/g)].map((m) => m[1]))], miss = keys.filter((k) => { const m = new RegExp(`\\n\\s*${k}:\\{ru:"([^"]+)",en:"([^"]+)",zh:"([^"]+)"`).exec(page); return !m || RU.test(m[2]) || RU.test(m[3]); });
  say(keys.length > 3 && !miss.length, `подсказки кнопок переведены (${keys.length})`, miss.join()); }

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
