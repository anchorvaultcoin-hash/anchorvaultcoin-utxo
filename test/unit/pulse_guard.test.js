// Пульт: сверка данных сейфа на нескольких узлах перед подписью, явное «не проверено» при
// сбое сети и экранирование деталей транзакции. Замечания внешнего обзора (09.12.2026),
// проверенные по текущему коду пульта (общий для телефона и компьютера).
'use strict';
require('../finish.js');
const fs = require('fs');
const path = require('path');
// PULT_FILE — проверить тем же тестом другой пульт (например, пульт сайта anchor-vault-frontend/docs/pulse.html).
const html = fs.readFileSync(process.env.PULT_FILE || path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
// Отказ контракта и молчание сети — правило страницы, нужное многим кускам ниже (имя ошибки в них подставное).
const revertRule = "const errName=e=>(e&&e.known)||'';" + cut('const isRevert=', '\n') + '\n';
// Форма подписи: по одним и тем же правилам берётся то, что подписывают, и то, что потом отправляют.
const forms = 'const ERRS={SignatureExpired:["срок"]};' + cut('/* Срок подписи вышел', '\n\nfunction fmtLeft') + '\n' + cut('const tr=(s,m=4)=>', '\n') + '\n' + cut('const amtOf=', '\n') + '\n' + cut('const fu=', '\n') + '\n' + cut('/* Отпечаток подписанного', '\n};\n') + '\n};\n';
// Когда откроется обычный вывод: по этим же правилам страница советует дешёвый путь вместо экстренного.
const days = cut('const LOC=', '\n') + '\n' + cut('const fdMs=', '\n') + '\n' + cut('const fd=', '\n') + '\n';
const dates = days + cut('const delayEnd=', 'function whyShut(');
const pays = cut('/* Сколько уйдёт, комиссия и сколько придёт', '\n\n// Сеть теперь одна') + '\n' + cut('const emBad=()=>', '\n') + '\n' + cut('const minDep=', '/* Доход stETH') + dates;

(async () => {
  // ── тексты ──
  const I18N = {};
  for (const m of html.matchAll(/^\s*(qg_\w+|t_gas_unchecked|t_bal_unchecked|t_copy_failed):\{ru:"((?:[^"\\]|\\.)*)",en:"((?:[^"\\]|\\.)*)",zh:"((?:[^"\\]|\\.)*)"\},?$/gm)) I18N[m[1]] = { ru: m[2], en: m[3], zh: m[4] };
  const keys = ['qg_title', 'qg_single', 'qg_unconfirmed', 'qg_mismatch', 't_gas_unchecked', 't_bal_unchecked'];
  say(keys.every((k) => I18N[k] && I18N[k].ru && I18N[k].en && I18N[k].zh), 'тексты сверки и предупреждений — на трёх языках', keys.filter((k) => !I18N[k]).join(','));
  say(/без сверки/.test(I18N.qg_single.ru) && /без сверки/.test(I18N.qg_unconfirmed.ru) && /without verification/.test(I18N.qg_unconfirmed.en), 'подпись без сверки названа прямо: «без сверки, доверяя одному источнику»');
  say(!Object.values(I18N).some((v) => /штраф|penalt|罚/i.test(v.ru + v.en + v.zh)), 'в текстах нет слова «штраф»');

  // ── детали транзакции ──
  const E = new Function(cut('const E=s=>', '\n') + '\nreturn E;')();
  const txDetails = new Function('E', cut('function txDetails(obj) {', '\n}\n') + '\n}\nreturn txDetails;')(E);
  const out = txDetails({ '<b>ключ</b>': '<img src=x onerror=alert(1)>', 'Токен': 'A&B "q"', 'пусто': '' });
  say(!/<img|<b>/.test(out) && /&lt;img src=x onerror=alert\(1\)&gt;/.test(out) && /A&amp;B &quot;q&quot;/.test(out) && !/пусто/.test(out),
    'детали транзакции экранируются: имя токена или адрес не станут разметкой', out);
  say(!/txDetails\(\{[^}]*\bE\(/.test(html), 'нигде не экранируется дважды (вызовы передают сырые значения)');

  // ── сверка данных на нескольких узлах ──
  const many = 'const RPC_LATE_MS=15, RPC_CUT_MS=80;' + cut('/* ── Главный узел', '/* ── Сверка данных перед подписью').replace('stuck: 60000, alone: 60000', 'stuck: 120, alone: 200');
  const src = cut('async function quorumGuard(', '\nconst C = Object.freeze({');
  const run = async (nodes) => {
    const asked = [], tags = [], whose = new Set();
    let fails = 0;
    class Contract {
      constructor(a, abi, p) { this.p = p; }
      // Узел не может прочитать блок, которого у него ещё нет (отстал) — как настоящий RPC.
      at(o) { if (o && typeof o.blockTag === 'number' && o.blockTag > this.p.h) { fails++; throw new Error('block not found'); } }
      async getVaultAuth(u, v, o) { whose.add(`${u} ${v}`); tags.push(o && o.blockTag); this.at(o); return this.p.call('auth'); }
      async getVaultCore(u, v, o) { whose.add(`${u} ${v}`); tags.push(o && o.blockTag); this.at(o); return this.p.call('core'); }
      async globalEmergency(u, o) { tags.push(o && o.blockTag); this.at(o); return this.p.call('em'); }
    }
    const pool = nodes.map((n, i) => ({ url: 'u' + i, p: { h: n.h,
      getBlockNumber: async () => { if (n.mute) return new Promise(() => {}); if (n.down || n.noHeight) throw new Error('down'); if (n.slow) await new Promise((r) => setTimeout(r, n.slow)); return n.h; },
      call: async (what) => { if (n.mute || n.hang) return new Promise(() => {}); if (n.down || n.bad) throw new Error('down'); return what === 'auth' ? [5n, '0xM', '0xR'] : what === 'core' ? [0n, '0xT', 100n, 0n, 2] : (n.em || '0xEM'); },
    } }));
    const said = [], names = pool.map((r) => r.url);
    const f = new Function('S', 'ensureRpcPool', 'RPC_POOL', 'log', 't', 'cdlg', 'toast', 'perr', 'C', 'ABI', 'ethers', 'route', 'tl', many + src + '\nreturn quorumGuard;')(
      { user: '0xU', vid: 1n, route: 'ops' }, async () => {}, pool, () => {}, (k) => k, async (ti, m) => { asked.push(m); return true; }, (m) => said.push(m), (e) => e.message,
      { CONTRACT: '0xC' }, [], { Contract }, (r) => said.push('заново ' + r), (ru) => ru);
    const r = await f(...(nodes.args || []));
    return { r, asked, tags, fails, said: said.join(), out: names.filter((u) => !pool.some((x) => x.url === u)).join(), whose: [...whose].join() };
  };
  { const own = await run([{ h: 1 }, { h: 1 }, { h: 1 }]), old = await run(Object.assign([{ h: 1 }, { h: 1 }, { h: 1 }], { args: ['0xПРЕЖНИЙ', 5n] }));
    const sig = cut('window.signOp=async function(op){', '\n};\n'), man = cut('window.doSign=async function(){', '\n};\n');
    say(own.whose === '0xU 1' && old.whose === '0xПРЕЖНИЙ 5' && /const who=S\.user, vid=S\.vid;/.test(sig) && /quorumGuard\(who,vid\)/.test(sig) && !/S\.(vid|user)\b/.test(sig.slice(sig.indexOf('const who=S.user')).replace('const who=S.user, vid=S.vid', '').replace('S.user!==who||S.vid!==vid', ''))
      && /const owner=S\.user, vid=S\.vid,/.test(man) && /quorumGuard\(owner,vid\)/.test(man), 'подпись и её сверка — о том сейфе, что был на экране при нажатии, что бы ни выбрали, пока человек читал вопрос', `${own.whose} ${old.whose}`); }
  let x = await run([{ h: 102 }, { h: 100 }, { h: 101 }]);
  say(x.r === true && x.asked.length === 0 && x.tags.length === 9 && x.tags.every((g) => g === 100), 'три узла согласны — подпись идёт; все читают один блок (самый ранний из их высот)', JSON.stringify(x));
  x = await run([{ h: 5000 }, { h: 100 }, { h: 5001 }]);
  say(x.r === true && x.asked.length === 0 && x.tags.length === 9 && x.tags.every((g) => g === 5000) && x.fails === 3,
    'узел отстал на тысячи блоков (или подставной) — сверка не уходит в старое состояние; его ответ не засчитан, два свежих согласны', JSON.stringify(x));
  x = await run([{ h: 5000 }, { h: 100 }, { h: 100 }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_unconfirmed' && x.tags.length === 9 && x.tags.every((g) => g === 5000) && x.fails === 6,
    'свежий ответ только у одного узла (двое отстали) — прямой вопрос «подписать без сверки?»', JSON.stringify(x));
  const evil = { h: 100, em: '0xEVIL' }, good = { h: 100 }, dead = { h: 100, down: true };
  x = await run([good, good, evil]);
  say(x.r === true && !x.asked.length && !x.said && x.out === 'u2', 'один узел подменил аварийный адрес — решают двое согласных, подпись не заперта, а его больше не спрашивают', JSON.stringify(x));
  x = await run([evil, good, good]);
  say(x.r === false && !x.asked.length && x.said === 'qg_main,заново ops' && x.out === 'u0', 'неверные данные дал узел, с которого человек видел сейф, — сначала показать верное, подпись потом', JSON.stringify(x));
  x = await run([{ ...evil, slow: 40 }, good, good, good]);
  say(x.r === false && x.said === 'qg_main,заново ops' && x.out === 'u0', 'этот узел ответил позже других — его слова всё равно сверены', JSON.stringify(x));
  { const two = await run([good, evil]), three = await run([good, evil, { h: 100, em: '0xДРУГОЙ' }]), tie = await run([{ ...evil, slow: 40 }, good, evil, good]), more = await run([good, evil, { h: 100, hang: true }, { ...good, slow: 40 }]);
    say([two, three, tie].every((v) => v.r === false && !v.asked.length && v.said === 'qg_mismatch' && !v.out), 'поровну или все разные — подпись остановлена, никого не вычёркиваем', JSON.stringify([two, three, tie]));
    say(more.r === true && !more.said && more.out === 'u1', 'двое разошлись, третий замолчал — спрошен ещё один узел, и он решил', JSON.stringify(more)); }
  x = await run([{ h: 100 }, { h: 100, bad: true }, { h: 100, down: true }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_unconfirmed', 'ответил только один узел — спрашивает явно «подписать без сверки?»', JSON.stringify(x));
  x = await run([{ h: 100 }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_single', 'доступен один узел — тот же явный вопрос «без сверки»', JSON.stringify(x));

  { const t0 = Date.now(); x = await run([{ h: 100, down: true }, { h: 100, mute: true }, { h: 100 }, { h: 100 }]);
    say(x.r === true && x.asked.length === 0 && Date.now() - t0 < 75, 'главный узел мёртв, второй молчит — сверяются следующие живые, подпись не ждёт', `${Date.now() - t0} мс ${JSON.stringify(x)}`); }
  { const t0 = Date.now(); x = await run([{ h: 100, hang: true }, { h: 100 }, { h: 100 }]);
    say(x.r === true && x.asked.length === 0 && Date.now() - t0 < 75, 'узел назвал высоту и замолчал — двух согласных хватает, подпись не ждёт', `${Date.now() - t0} мс ${JSON.stringify(x)}`); }
  x = await run([{ h: 100, down: true }, { h: 100, down: true }, { h: 100 }, { h: 100, em: '0xEVIL' }, { h: 100 }]);
  say(x.r === true && x.asked.length === 0 && x.out === 'u3', 'двое мертвы, среди живых один подменил аварийный адрес — решают двое согласных', JSON.stringify(x));
  x = await run([{ h: 100 }, { h: 100, noHeight: true }, { h: 100, noHeight: true }]);
  say(x.r === true && x.tags.length === 9 && x.tags.every((g) => g === 100), 'высоту назвал один узел — все читают этот блок, «latest» не используется', JSON.stringify(x));
  x = await run([{ h: 100, noHeight: true }, { h: 100, noHeight: true }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_unconfirmed' && x.tags.length === 0, 'высоту не назвал никто — прямой вопрос «подписать без сверки?», чтений по «latest» нет', JSON.stringify(x));
  say(!/'latest'/.test(src), 'в сверке нет запасного «latest»');

  // ── копирование: «скопировано» — только после ответа буфера обмена ──
  { const direct = html.split('\n').filter((l) => /navigator\.clipboard/.test(l) && !/throw new Error\('clipboard'\)/.test(l));
    say(/async function copyTxt\(text, okKey\)/.test(html) && direct.length === 0 && I18N.t_copy_failed && I18N.t_copy_failed.en && I18N.t_copy_failed.zh,
      'копирование везде через copyTxt: успех — только когда буфер принял текст, иначе предупреждение на трёх языках', direct.map((l) => l.trim().slice(0, 80)).join(' | ')); }

  { const src = cut('async function copyTxt(text, okKey){', '\n}\n');
    const mk = (nav) => { const shown = []; const f = new Function('navigator', 'toast', 't', src + '\n}\nreturn copyTxt;')(nav, (m, tp) => shown.push(tp), (k) => k); return { f, shown }; };
    const a = mk({ clipboard: { writeText: async () => {} } }), b = mk({ clipboard: { writeText: async () => { throw new Error('denied'); } } }), c = mk({});
    const r = [await a.f('x', 't_copied'), await b.f('x'), await c.f('x')];
    say(r.join() === 'true,false,false' && a.shown.join() === 'success' && b.shown.join() === 'warning' && c.shown.join() === 'warning',
      'копирование: при успехе — одно «скопировано», при отказе или без буфера — одно предупреждение', JSON.stringify([r, a.shown, b.shown, c.shown])); }

  // ── газ и баланс: сбой сети — не «проверено» ──
  say(/log\('Проверка газа не удалась[^\n]*\n\s*toast\(t\('t_gas_unchecked'\),'warning',6000\);\n\s*return true;/.test(html), 'газ не проверен из-за сети — предупреждение на экране, не молчание');
  say(/log\('Проверка баланса не удалась[^\n]*\n\s*toast\(t\('t_bal_unchecked'\),'warning',6000\);\n\s*return true;/.test(html), 'баланс не проверен из-за сети — предупреждение на экране, не молчание');

  // ── адреса кошельков из расширения и списка — внешние данные ──
  say(!/kwUse\('\$\{/.test(html) && /data-a="\$\{E\(a\)\}" data-click="kwUse\(this\.dataset\.a\)"/.test(html) && /data-a="\$\{E\(w\.address\)\}" data-click="kwUse\(this\.dataset\.a\)"/.test(html)
    && /accs=\(Array\.isArray\(accs\)\?accs:\[\]\)\.filter\(a=>typeof a==='string'&&\/\^0x\[0-9a-fA-F\]\{40\}\$\/\.test\(a\)\);/.test(html),
    'адреса от кошелька-расширения и из списка: только 0x+40 знаков, через data-атрибут — не в код onclick');

  // ── «Сеть» и «Статус» в верхней панели: Ethereum · BTC · LTC (только пульт приложения) ──
  if (html.includes('id="nd-btc"')) {
    say(/<span class="ibv" id="ibv-n"><span id="nd-eth" class="nd" data-n="Ethereum">Ethereum<\/span> · <span id="nd-btc" class="nd" data-n="BTC">BTC<\/span> · <span id="nd-ltc" class="nd" data-n="LTC">LTC<\/span><\/span>/.test(html)
      && /<span class="ibv" id="ibv-s"><span id="ns-eth" class="nd" data-n="ETH">ETH 🔴<\/span> · <span id="ns-btc" class="nd" data-n="BTC">BTC 🔴<\/span> · <span id="ns-ltc" class="nd" data-n="LTC">LTC 🔴<\/span><\/span>/.test(html)
      && /<div class="nl-s">V45 · Ethereum · BTC · LTC<\/div>/.test(html) && !/\$\('ibv-[ns]'\)\.textContent/.test(html),
      'в верхней панели «Сеть» и «Статус»: Ethereum · BTC · LTC, по умолчанию красные; старый код их не затирает');
    const ndKeys = ['nd_on', 'nd_block', 'nd_off_eth', 'nd_off_utxo', 'nd_err', 'nd_noapp', 'ns_active', 'ns_paused', 'ns_wait', 'ns_ok_utxo'];
    say(ndKeys.every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)), 'подсказки значков — на трёх языках');
    const nsrc = cut("const ND_DOT=", 'window.netDotsUtxo=netDotsUtxo;');
    const mk = (S, U) => {
      const els = {};
      for (const [id, n] of [['nd-eth', 'Ethereum'], ['nd-btc', 'BTC'], ['nd-ltc', 'LTC'], ['ns-eth', 'ETH'], ['ns-btc', 'BTC'], ['ns-ltc', 'LTC']]) {
        const cl = new Set();
        els[id] = { dataset: { n }, textContent: n, title: '', classList: { toggle(k, v) { v ? cl.add(k) : cl.delete(k); }, contains: (k) => cl.has(k) } };
      }
      els.ibn = { className: 'ib' }; els.ibs2 = { className: 'ib' };
      const f = new Function('$', 'S', 't', 'UW', 'window', nsrc + '\nreturn { netDotsEth, netDotsUtxo };')((id) => els[id], S, (k) => k, { mainnet: true }, { SecureUtxo: U });
      return { f, els, st: (id) => ['on', 'pause', 'unk'].find((k) => els[id].classList.contains(k)) || 'off' };
    };
    const run2 = async (S, U) => { const m = mk(S, U); m.f.netDotsEth(); await m.f.netDotsUtxo(); return m; };
    const okU = (fp) => ({ status: async () => ({ fingerprint: fp }), health: async () => ({ ok: true, tip: 900 }) });
    const A = await run2({ user: '0xA', netOK: true, paused: false }, undefined);
    say(A.st('nd-eth') === 'on' && A.st('ns-eth') === 'on' && A.els['ns-eth'].textContent === 'ETH 🟢' && A.st('nd-btc') === 'off' && /nd_noapp/.test(A.els['nd-btc'].title)
      && A.els['ns-btc'].textContent === 'BTC 🔴' && A.els.ibn.className === 'ib err', 'в браузере без приложения: Ethereum зелёный, BTC и LTC красные «только в приложении»');
    const B = await run2({ user: null, netOK: true }, okU(null));
    say(B.st('nd-eth') === 'off' && B.st('ns-eth') === 'off' && B.st('nd-btc') === 'on' && /900/.test(B.els['nd-btc'].title) && B.st('ns-btc') === 'off' && /nd_off_utxo/.test(B.els['ns-btc'].title),
      'Ethereum не подключён — красный; сеть BTC отвечает — «Сеть» зелёная, а «Статус» красный, пока кошелёк BTC/LTC не открыт');
    const C = await run2({ user: '0xA', netOK: true, paused: true }, { status: async () => ({ fingerprint: 'ab' }),
      health: async (o) => { if (o.coin === 'ltc') throw new Error('timeout'); return { ok: true, tip: 900 }; } });
    say(C.els['ns-eth'].textContent === 'ETH ⏸' && C.st('ns-btc') === 'on' && C.st('nd-ltc') === 'off' && /nd_err: timeout/.test(C.els['nd-ltc'].title) && C.st('ns-ltc') === 'off'
      && C.els.ibn.className === 'ib err' && C.els.ibs2.className === 'ib err', 'пауза контракта — ⏸; ошибка сети LTC — красный и в «Сети», и в «Статусе»');
    const D = await run2({ user: '0xA', netOK: true, paused: false }, okU('ab'));
    say(['nd-eth', 'nd-btc', 'nd-ltc', 'ns-eth', 'ns-btc', 'ns-ltc'].every((id) => D.st(id) === 'on') && D.els.ibn.className === 'ib ok' && D.els.ibs2.className === 'ib ok',
      'всё подключено и работает — всё зелёное');
    const E2 = await run2({ user: '0xA', netOK: true }, okU('ab'));
    say(E2.els['ns-eth'].textContent === 'ETH …' && E2.els.ibs2.className === 'ib warn', 'статус контракта ещё не прочитан — «…», а не ложный зелёный');
  }

  // ── плашка «Сейфы»: Ethereum + BTC/LTC; окно аварийного вывода — одно и с подсказкой ──
  if (html.includes('id="ibv-vu"')) {
    const vsrc = cut('const satsOf=', 'window.vaultsUtxoPaint=vaultsUtxoPaint;');
    const mkv = async (S, vaults) => {
      const els = { 'ibv-vu': { textContent: '' }, 'ibv-lu': { textContent: '' }, 'ibv-v': { style: { display: '' } }, 'ibv-l': { style: { display: '' } }, ibvv: { title: '' }, ibll: { title: '' } };
      const f = new Function('$', 'S', 't', 'UW', 'window', vsrc + '\nreturn vaultsUtxoPaint;')((id) => els[id], S, (k) => k, { mainnet: false },
        { SecureVault: { list: async () => ({ vaults }) } });
      await f(); return els;
    };
    const V = [{ coin: 'btc', ticker: 'sBTC', level: 'SAFE', state: 'IDLE', amountNow: '0.000105' }, { coin: 'btc', ticker: 'sBTC', level: 'VAULT', state: 'UNVAULTED', amountNow: '0.0002' },
      { coin: 'ltc', ticker: 'tLTC', level: 'SAFE', state: 'IDLE', amountNow: '0.5' }, { coin: 'ltc', ticker: 'tLTC', level: 'SAFE', state: 'EMPTY', amountNow: '1' }];
    const a = await mkv({ ibVid: 0n }, V), b = await mkv({ ibVid: 3n }, V), c = await mkv({ ibVid: 0n }, []);
    say(a['ibv-lu'].textContent === '0.000305 sBTC · 0.5 tLTC' && a['ibv-vu'].textContent === 'sBTC ×2 (SAFE, VAULT) · tLTC ×1 (SAFE)'
      && a['ibv-v'].style.display === 'none' && a['ibv-l'].style.display === 'none' && /vs_unvault/.test(a.ibvv.title) && a.ibll.title === a.ibvv.title
      && b['ibv-lu'].textContent === ' · 0.000305 sBTC · 0.5 tLTC' && b['ibv-vu'].textContent === ' · sBTC ×2 (SAFE, VAULT) · tLTC ×1 (SAFE)' && b['ibv-v'].style.display === ''
      && c['ibv-vu'].textContent === '' && c['ibv-lu'].textContent === '' && c['ibv-v'].style.display === '' && c['ibv-l'].style.display === '',
      '«В сейфе» — какие активы и сколько; «Сейфы» — сколько сейфов и каких уровней (пустые не считаются); «нет»/«0» Ethereum прячутся, если есть BTC/LTC', JSON.stringify([a, b, c]));
    say(/if\(document\.getElementById\('rv-modal'\)\) return;\s*\/\/ окно уже открыто/.test(html) && /w\.id='rv-modal';/.test(html)
      && /^\s*rv_how:\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\},?$/m.test(html) && /\$\{E\(t\('rv_how'\)\)\}/.test(html),
      'окно аварийного вывода не открывается второй раз и подсказывает: сначала 4 символа, потом удерживать 3 секунды');
  }

  // ── после пополнения сейфа — понятное окно «Отправлено в сейф» ──
  if (html.includes('function vlSentModal(')) {
    const keys = ['vs_sent_title', 'vs_sent_amount', 'vs_sent_to', 'vs_sent_wait', 'vs_sent_ok', 'vl_st_empty'];
    say(keys.every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)) && /vlSentModal\(r\);/.test(html)
      && !/Сейф пуст: деньги выведены/.test(html) && /\{m\}/.test(html),
      'после пополнения — окно: сумма, адрес сейфа, транзакция и «ждёт подтверждения, 0 в строке — нормально»; без пугающего «деньги выведены»');
    const msrc = cut('function vlSentModal(r){', '\n}\n');
    const made = []; const doc = { getElementById: () => null, body: { appendChild: (w) => made.push(w) }, createElement: () => {
      const q = {}; return { style: {}, dataset: {}, set innerHTML(h) { this._h = h; }, get innerHTML() { return this._h; }, querySelector: (sel) => (q[sel] = q[sel] || {}), remove() {} }; } };
    new Function('document', 'E', 't', 'copyTxt', msrc + '\n}\nreturn vlSentModal;')(doc, (x) => String(x).replace(/</g, '&lt;'), (k) => k + '{m}', () => {})({ amount: '0.000105', ticker: 'sBTC', address: 'tb1p<x>', fundingTxid: 'ab'.repeat(32) });
    say(made.length === 1 && /0\.000105 sBTC/.test(made[0]._h) && /tb1p&lt;x>/.test(made[0]._h) && /vs_sent_wait10/.test(made[0]._h) && /abab/.test(made[0]._h),
      'окно пополнения: сумма, экранированный адрес, срок ожидания (BTC ~10 минут) и номер транзакции');
  }

  // ── BTC/LTC по своим местам; баланс не рвётся на узком экране ──
  if (html.includes('function vlEmCard(){')) {
    say(/return page==='open' \? vlNewCard\(\) : vlListCard\(\);/.test(html) && /\$\('ux-host'\)\.innerHTML=uxScreenStart\('open'\);/.test(html)
      && /async function rEm\(\)\{[\s\S]*?id="em-eth"[\s\S]*?\$\{window\.SecureVault\?vlEmCard\(\):''\}/.test(html) && !/UX\.asset==='btc' && window\.SecureVault\)\{ \$\('page'\)\.innerHTML=`<div style="max-width:560px/.test(html)
      && /async function rEmEth\(host\)\{/.test(html) && /async function rSetEth\(\)\{/.test(html) && /vlReserve\('\$\{id\}'\)/.test(html)
      && /<div class="g2 mb1">\s*<div class="st"><div class="stl">\$\{E\(t\('uw_bal'\)\)\}<\/div><div class="stv g" style="font-size:13px;white-space:nowrap">/.test(html)
      && /nav_emergency:\{ru:"Аварийный вывод"/.test(html)
      && ['vem_title', 'vem_hint', 'vem_none', 'vem_no_reserve', 'vset_btc_none', 'em_eth_title', 'em_eth_none', 'em_eth_nowallet'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'BTC/LTC по местам: «Открыть сейф» — форма, «Мой сейф» — список, «Аварийный вывод» — аварийный вывод, «Настройки сейфа» — копия; пункт называется «Аварийный вывод»');
  }

  // ── проверка телефона — в меню «Безопасность» с красной точкой; уведомления о поступлении BTC/LTC ──
  if (html.includes('id="ni-devsec"')) {
    say(/<div class="ni" data-r="devsec" id="ni-devsec"[^>]*>[\s\S]*?<span class="rdot" id="dot-devsec"/.test(html) && /id="dot-bbg"/.test(html)
      && /devsec:rDevsec[,}]/.test(html) && !/<div id="vl-sec"><\/div><\/div><\/div>`;\s*\}\s*\/\* Копия сейфов/.test(html) && !/vl-bk[^`]*<div id="vl-sec"><\/div>/.test(html)
      && /^\s*nav_devsec:\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\},?$/m.test(html),
      'настройки приложения — отдельный пункт меню (проверка телефона там, а не в карточке сейфов); красная точка на пункте и на ☰');
    say(/async function rDevsec\(\)\{[\s\S]{0,2500}?t\('as_version'\)[\s\S]{0,2500}?id="as-on"[\s\S]{0,800}?id="as-snd"[\s\S]{0,800}?id="as-mel"[\s\S]{0,800}?t\('as_test'\)/.test(html)
      && /const notes=MELODIES\[melodyNow\(\)\]\|\|MELODIES\.three;/.test(html)
      && ['as_version', 'as_notif', 'as_notif_on', 'as_sound', 'as_melody', 'as_test', 'as_notif_hint', 'mel_three', 'mel_bell', 'mel_double', 'mel_soft', 'nt_out', 'nt_more', 'nt_less']
        .every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html))
      && /notify\('warn', labelDown, t\('nt_less'\)/.test(html) && /t\('nt_out'\)\+' · '\+r\.sym\)\);/.test(html),
      'настройки: версия, уведомления вкл/выкл, звук, выбор мелодии и проверка; уведомления о списаниях по всем монетам и о замечаниях безопасности');
    const dsrc = cut('function secDots(){', '\n}\n');
    const mk = (last, dev) => { const els = { 'dot-devsec': { style: {} }, 'dot-bbg': { style: {} }, 'ni-devsec': { style: {} } };
      new Function('$', 'SEC', 'secAssess', 'window', 'notify', 't', dsrc + '\n}\nsecDots();')((id) => els[id], { last }, (d) => d.items, { SecureDevice: dev ? {} : undefined }, () => {}, (k) => k); return els; };
    const a = mk({ items: [{ lvl: 'ok' }, { lvl: 'warn' }] }, true), b = mk({ items: [{ lvl: 'ok' }] }, true), c = mk(null, false);
    say(a['dot-devsec'].style.display === 'inline-block' && a['dot-bbg'].style.display === 'inline-block'
      && b['dot-devsec'].style.display === 'none' && c['dot-devsec'].style.display === 'none',
      'красная точка — только когда есть замечания');
    say(/notifCheckGrowth\('wallet','utxo:'\+UW\.coin\+'\|'\+UW\.mainnet, BigInt\(satsOf\(b\.confirmed\)\+satsOf\(b\.pending\)\), t\('nt_utxo_in'\)\+' · '\+b\.ticker, 8, t\('nt_out'\)\+' · '\+b\.ticker\)/.test(html)
      && /notifCheckGrowth\('deposit','uvault:'\+v\.id,/.test(html) && /function notifCheckGrowth\(kind, id, cur, label, dec = 18, labelDown = null\)/.test(html)
      && ['nt_utxo_in', 'nt_uvault_in'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'колокольчик: «Пополнение кошелька · BTC/LTC» при поступлении и «Сейф пополнен» при подтверждении; суммы в знаках самого актива');
  }

  // ── крестик ✕ на окнах; «Вам поступило» — окно с крестиком ──
  if (html.includes('id="cmx"')) {
    say(/\$\('cmx'\)\.onclick=\(\)=>\{\$\('cm'\)\.classList\.remove\('show'\);r\(false\);\};/.test(html)
      && /w\.querySelector\('#rv-x'\)\.onclick=close;/.test(html) && /w\.querySelector\('#vl-sent-x'\)\.onclick=\(\)=>w\.remove\(\);/.test(html)
      && /if\(kind === 'wallet' \|\| kind === 'deposit'\)\{ try\{ incomingPopup\(title, text\); \}catch\(e\)\{\} \}/.test(html)
      && /^\s*in_pop_title:\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\},?$/m.test(html),
      'крестик ✕ на окне подтверждения (= «Отмена»), аварийного вывода и «Отправлено в сейф»; поступление — окно «Вам поступило» с крестиком');
    const psrc = cut('function incomingPopup(title, text){', '\n}\n');
    const made = []; const doc = { getElementById: () => null, body: { appendChild: (w) => made.push(w) }, createElement: () => {
      const q = {}; return { style: {}, dataset: {}, set innerHTML(h) { this._h = h; }, get innerHTML() { return this._h; }, querySelector: (sel) => (q[sel] = q[sel] || {}), remove() { this.gone = true; } }; } };
    new Function('document', 'E', 't', psrc + '\n}\nreturn incomingPopup;')(doc, (x) => String(x).replace(/</g, '&lt;'), (k) => k)('Пополнение кошелька · <b>BTC</b>', 'Стало больше на 0.001');
    say(made.length === 1 && /in_pop_title/.test(made[0]._h) && /&lt;b>BTC/.test(made[0]._h) && /0\.001/.test(made[0]._h) && /id="in-pop-x"/.test(made[0]._h),
      'окно «Вам поступило»: сумма, экранированный текст, крестик');
  }

  // ── главная — разметка шаблона v2: активы | сейфы | карточка сейфа ──
  if (html.includes('// Главная — разметка шаблона')) {
    const home = cut('// Главная — разметка шаблона', '\n}\n');
    const hcalls = [...home.matchAll(/data-(?:click|input)="([a-zA-Z]+)\(/g)].map((m) => m[1]);
    say(!/t\('home_wallet'\)/.test(home) && /\$\{S\.hasEm===false\?/.test(home) && /\$\{lost\?netCard\(\):''\}/.test(home) && !/showGEM/.test(home)
      && /class="card col hm-tok"/.test(home) && /class="card col hm-vaults"/.test(home) && /id="hv-card"/.test(home)
      && /\(wcdAvail\(\)&&S\.mode!=='wc'\)\?[^`]*`[^`]*data-click="wcdShow\(\)"/.test(home)
      && hcalls.length >= 8 && hcalls.every((f) => ['wcdShow', 'cpA', 'hmNet', 'hmTab', 'hmFilter', 'hmView', 'route', 'hmSel', 'hbCopy', 'hbCopyIn'].includes(f))
      && /S\.isCr\?`<button class="addbtn"/.test(home) && !/E-001|0x4a1e|248 430|999 990/.test(home),
      'главная по шаблону: активы, сейфы, карточка; напоминание — лишь если не задан аварийный адрес; «Показать QR» — только ПК без телефона; кнопки только переходят и фильтруют; «+» — только Creator; цифр из макета нет', hcalls.join(','));
    const card = cut('async function hmCard(key){', '\n}\n'), go = cut('window.hmGo=async function(key,where){', '\n};\n');
    const calls = [...card.matchAll(/data-click="([a-zA-Z]+)\(/g)].map((m) => m[1]);
    say(calls.length >= 7 && calls.every((f) => ['hmGo', 'route', 'hbCopy', 'hmVTab'].includes(f)) && !/sign|send|wcw|\.deposit\(|\.withdraw\(/i.test(card + go)
      && /S\.vlt\.getVaultTimings\(S\.user,r\.vid\)/.test(card) && /S\.vlt\.getVaultAuth\(S\.user,r\.vid\)/.test(card) && !/\$\s*\d|USD/.test(card) && /pxHome\(\);/.test(card),
      'карточка сейфа на главной: только чтение из контракта, кнопки лишь переходят в разделы (подписи — там), без выдуманных сумм в $', calls.join(','));
  }

  // ── доллары на главной — только из ончейн-фидов Chainlink (основная сеть) ──
  if (html.includes('const PX_FEEDS={')) {
    const feeds = cut('const PX_FEEDS={', '\n};\n'), load = cut('async function pxLoad(){', '\n}\n'), paint = cut('async function pxHome(){', '\n}\n');
    const want = { ETH: '0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419', BTC: '0xf4030086522a5beea4988f8ca5b36dbc97bee88c', USDC: '0x8fffffd4afb6115b954bd326cbe7b4ba576818f6',
      USDT: '0x3e7d1eab13ad0104d2750b8863b489d65364e32d', DAI: '0xaed0c38402a5d19df6e4c03f4e2dced6e29c1ee9', STETH: '0xcfe54b5cd566ab89272946f602d76ea879cab4a8',
      UNI: '0x553303d460ee0afb37edff9be42922d8ff63220e', AAVE: '0x547a514d5e3769680ce22b2361c10ea13619e8a9', USDE: '0xa569d910839ae8865da8f8e70fffb0cba869f961',
      RPL: '0x4e155ed98afe9034b7a5962f6c84c86d869daa9d', LINK: '0x2c1d072e956affc0d435cb7ac38ef18d24d9127c', WBTC_BTC: '0xfdfd9c85ad200c506cf9e21f1fd8dd01932fbb23', RETH_ETH: '0x536218f9e9eb48863970252233c8f271f554c2d0' };
    const got = {}; feeds.replace(/(\w+):\['(0x[0-9a-fA-F]{40})',(\d+)\]/g, (m, k, a) => { got[k] = a.toLowerCase(); });
    say(JSON.stringify(got) === JSON.stringify(want) && !/fetch\(|XMLHttpRequest|WebSocket|binance|dexscreener|gecko/i.test(load + paint)
      && /latestRoundData/.test(load) && /ETH_NET!=='mainnet'/.test(load) && /ETH_NET!=='mainnet'/.test(paint) && /stale/.test(paint) && !/ANCR|LTC/.test(cut('const PX_MAP={', '\n')),
      'доллары: только ончейн-фиды Chainlink с проверенными адресами, без внешних API; тестовая сеть — без $; ANCR и LTC без цены; устаревшая цена помечена');
  }

  // ── под каждой строкой баланса — задан ли аварийный адрес ──
  if (html.includes('function homeRxPaint(){')) {
    say(!/\$\{rxLine\(!!S\.hasEm\)\}/.test(html) && /if\(window\.SecureVault\) setTimeout\(homeRxPaint, 0\);/.test(html)
      && ['rx_set_short', 'rx_unset_short'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'балансы: подпись о аварийном адресе — только у BTC и LTC (у токенов Ethereum один адрес — плашка сверху)');
    const hsrc = cut('async function homeRxPaint(){', '\n}\n');
    const rows = {}, made = {};
    const mkRow = (c) => { const host = { children: [], appendChild(el) { this.children.push(el); made[el.id] = el; } }; rows['hb-' + c] = { closest: () => host }; };
    mkRow('btc'); mkRow('ltc');
    const doc = { getElementById: (id) => made[id] || null, createElement: () => ({ style: {}, textContent: '', innerHTML: '' }) };
    const xsrc = cut('function rxHtml(on){', '\n}\n');
    const rxHtml = new Function('E', 't', xsrc + '\n}\nreturn rxHtml;')((x) => String(x), (k) => k);
    await new Function('$', 'document', 'window', 'UW', 't', 'route', 'rxHtml', hsrc + '\n}\nreturn homeRxPaint;')((id) => rows[id], doc,
      { SecureVault: { reserveAddress: async ({ coin }) => (coin === 'btc' ? { address: 'tb1q…' } : { address: null }) } }, { mainnet: false }, (k) => k, () => {}, rxHtml)();
    say(made['hb-btc-rx'] && /rx_set_short/.test(made['hb-btc-rx'].innerHTML) && /#22c55e/.test(made['hb-btc-rx'].innerHTML) && !/<button/.test(made['hb-btc-rx'].innerHTML)
      && made['hb-ltc-rx'] && /rx_unset_short/.test(made['hb-ltc-rx'].innerHTML) && /#ef4444/.test(made['hb-ltc-rx'].innerHTML) && !/<button|route\(/.test(made['hb-ltc-rx'].innerHTML),
      'BTC: зелёная галочка «адрес задан»; LTC: красное «не задан»; кнопок на главной нет (адрес вводится на странице «Аварийный адрес»)', JSON.stringify(made));
  }

  // ── «Аварийный вывод»: сейф Ethereum есть — показывает, нет — пишет «нет» ──
  if (html.includes('async function rEmEth(host){')) {
    const esrc = cut('async function rEmEth(host){', '\n}\n');
    const nsrc = cut('const emEthNote=', '\n') + '\n' + cut('const netErr=', 'async function readEm(){'), seen = {};
    const E = (x) => String(x ?? '').replace(/[&<>"']/g, '');
    const mk = (S, vt, shut) => {
      const host = { innerHTML: '', isConnected: !shut }; seen.S = S;
      const f = new Function('S', 'E', 't', 'vaultTokens', 'EM_TOK', 'ldV', 'tr', 'fu', 'emShow', 'tip', '$', 'readEm',
        'const chainNow=()=>1000, netClock=async()=>{};' + revertRule + dates + cut('const emBad=()=>', '\n') + '\n' + cut('const heldNote=', '\n') + '\n' + nsrc + '\n' + esrc + '\n}\nreturn rEmEth;')(S, E, (k) => k, () => vt, null,
        async () => ({ id: 7n, sym: 'ANCR', dec: 18, amount: 5n * 10n ** 18n, status: 0, depositedAt: 0n, timelockHours: 0, voluntaryLockUntil: 0n, ...S.v }), (x) => x, () => '5', (a) => `ЦЕЛИКОМ ${a}`, () => '', () => null, async () => ({ em: '0xe' }));
      return f(host).then(() => host.innerHTML);
    };
    const vt = { ANCR: { address: '0xa', symbol: 'ANCR', decimals: 18 }, USDC: { address: '0xb', symbol: 'USDC', decimals: 6 } };
    const none = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async () => 0n } }, vt);
    const off = await mk({ user: '', selTok: 'ANCR', vlt: {} }, vt);
    const one = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async (u, a) => (a === '0xb' ? 3n : 0n) } }, vt);
    const two = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async () => 3n } }, vt);
    const kept = seen.S.vid, late = await mk({ user: '0xu', selTok: 'ANCR', vid: 8n, vlt: { activeVaultIdByToken: async () => 3n } }, vt, true).then(() => 'записал', (e) => e.message);
    say(kept === 3n && late === 'section closed' && seen.S.vid === 8n && !/S\.vid=await/.test(html) && (html.match(/takeVid\(p,/g) || []).length === 7 && /window\.emPick=function\(k\)\{ EM_TOK=k; route\('em'\); \};/.test(html),
      'номер открытого сейфа ставит только раздел на экране: закрытый, дождавшись сети позже, чужой номер не подставит', `${kept} ${late} ${seen.S.vid}`);
    say(/em_eth_none/.test(none) && !/dPanic/.test(none)
      && /em_eth_nowallet/.test(off) && /connect\(\)/.test(off)
      && /dPanic\('7'\)/.test(one) && /ЦЕЛИКОМ 0xe/.test(one) && !/emPick/.test(one) && !/em_eth_none/.test(one)
      && /emPick\('ANCR'\)/.test(two) && /emPick\('USDC'\)/.test(two) && /dPanic\('7'\)/.test(two),
      'аварийный вывод Ethereum: сейфа нет — «нет»; кошелёк не подключён — «не подключён» и кнопка; сейф есть (в любом токене, не только выбранном) — кнопки; несколько — выбор токена');
    // Обычный вывод открыт и тревоги нет — напоминаем о нём, и кнопка ведёт к этому же сейфу, а не к токену в шапке.
    const see = (v, emAl) => mk({ user: '0xu', selTok: 'ANCR', emAl, v, vlt: { activeVaultIdByToken: async (u, a) => (a === '0xb' ? 3n : 0n) } }, vt);
    const cheap = [await see({}), await see({ timelockHours: 1 }), await see({ voluntaryLockUntil: 5000n }), await see({}, { kind: 'plan' }), await see({}, { kind: 'first' }), await see({ status: 1 })];
    const free = cheap.map((x) => /em_normal </.test(x)).join(), wait = cheap.map((x) => /em_normal_shut/.test(x)).join();
    say(free === 'true,false,false,false,true,false' && /hmGo\('USDC','withdraw'\)/.test(cheap[0]), 'перед дорогим аварийным выводом — напоминание об обычном за 0,5 %; закрыт задержкой, заморозкой, передачей или идёт тревога — не напоминаем', free);
    say(wait === 'false,true,true,false,false,false', 'обычный вывод закрыт задержкой или заморозкой — сказано, с какого числа он откроется', wait);
    say(/tr_locked_now/.test(cheap[5]) && !/tr_locked_now/.test(cheap[0]) && seen.S.vd && seen.S.vd.id === 7n && (html.match(/\$\{heldNote\(v\)\}/g) || []).length === 3, 'сейф ждёт ответа получателя — сказано сразу во всех трёх разделах, а не только в «Передаче»');
  }

  // ── сеть промолчала: это не «сейфа нет», не «ноль» и не «адрес не задан» ──
  {
    const down = Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }), refused = Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: null, info: { error: { message: 'execution reverted' } } });
    // Занятый узел: библиотека называет лимит запросов тем же словом, что и отказ контракта.
    const busy = Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: null, info: { error: { code: -32005, message: 'rate limit exceeded' } } });
    const lib = revertRule + cut('const netErr=', '/* ── Сторож аварийного адреса') + cut('const emNo=', '\n') + '\nconst emAsk=()=>S.ask();\n', Z = '0x' + '0'.repeat(40);
    const mk = (S) => { const marks = []; return Object.assign(new Function('S', 't', 'E', 'refreshIB', 'route', 'showGEM', 'document', '$', lib + cut('async function chkEm(){', '\n}\n') + '\n}\nreturn { netErr, soft, ethDown, netCard, vidOf, readEm, chkEm, netAgain };')(S, (k) => k, (x) => x, () => marks.push('refresh'), (r) => marks.push(r), () => marks.push('GEM'), { querySelector: () => S.busy || null }, () => ({ classList: { contains: () => !!S.load } })), { marks }); };
    const S = { user: '0xu', route: 'ops', hasEm: null, vlt: {} }, P = mk(S);
    say(P.netErr(down) && P.netErr(new TypeError('Failed to fetch')) && P.netErr({ code: 'SERVER_ERROR', message: 'server response 500' }) && P.netErr(P.ethDown()) && P.netErr(busy) && !P.netErr(refused) && !P.netErr({ code: 'BAD_DATA', message: 'could not decode result data' }) && !P.netErr(new TypeError('x is not a function')) && !P.netErr(null),
      'обрыв связи отличается от отказа контракта и от ошибки программы');
    S.vlt.activeVaultIdByToken = async () => { throw down; }; const v1 = await P.vidOf('0xa').then(() => 'ноль', (e) => e.message);
    S.vlt.activeVaultIdByToken = async () => { throw refused; }; const v2 = await P.vidOf('0xa'); S.vlt.activeVaultIdByToken = async () => { throw busy; }; const v3 = await P.vidOf('0xa').then(() => 'ноль', () => 'ошибка'); say(v1 === 'request timeout' && v2 === 0n && v3 === 'ошибка', 'номер сейфа: сеть молчит или узел занят — ошибка идёт дальше, а не «сейфа нет»', `${v1} ${v2} ${v3}`);
    S.ask = async () => { throw down; }; await P.chkEm(); say(S.hasEm === null && !P.marks.length, 'аварийный адрес не прочитан — окно «задайте адрес» не выскакивает', `${S.hasEm} ${P.marks}`);
    S.ask = async () => ({ em: '0x' + '11'.repeat(20) }); await P.chkEm(); const had = S.hasEm; S.ask = async () => ({ em: Z }); await P.chkEm(); say(had === true && S.hasEm === false && P.marks.join() === 'GEM', 'адрес прочитан: есть — молчим, нет — просим задать', `${had} ${S.hasEm} ${P.marks}`);
    P.marks.length = 0; S.busy = {}; await P.chkEm(); S.busy = null; S.load = true; await P.chkEm(); S.load = false; say(!P.marks.length, 'просьба задать адрес не всплывает поверх другого окна и не стирает набранное', P.marks.join());
    P.netAgain(); say(P.marks.join() === 'refresh,ops' && /net_down/.test(P.netCard()) && /data-click="netAgain\(\)"/.test(P.netCard()), 'кнопка «Обновить» перечитывает сеть и открытый раздел', P.marks.join());
    say(!/activeVaultIdByToken\([^\n]*catch\(\(\)=>0n\)/.test(html) && !/globalEmergency\([^\n]*catch\(\(\)=>'0x0/.test(html) && !/balanceOf\(S\.user\)\.catch\(\(\)=>0n\)/.test(html) && !/try\{S\.vid=[^\n]*catch\{S\.vid=0n;\}/.test(html), 'нигде молчание сети не подменяется нулём');
    // полоса состояния: при обрыве прежние данные целы, индикатор гаснет
    const el = {}, ib = async (S2, swap) => { const o = {}; const g = new Function('S', '$', 'syncChainTokens', 'curTok', 'ethers', 'ERC20', 'C', 'netDotsEth', 'tr', 'fu', 'tokByAddr', 't', 'assetBalPaint', 'sh', 'perr', 'log', 'swapNode', 'E', 'refresh_', 'route', 'document', 'const emWatch=async()=>{}, tokSync=async()=>{}, pendTick=()=>{}, evWatch=()=>{}, EVW={at:0};' + lib + cut('async function refreshIB(retry=0){', '\n}\n') + '\n}\nreturn refreshIB;')(S2, (i) => (i === 'page' ? { querySelector: () => S2.card || null } : (o[i] = o[i] || { dataset: {}, textContent: '—' })), async () => {}, () => ({ address: '0xa', symbol: 'ANCR', decimals: 18 }), { Contract: class { async balanceOf() { if (S2.off) throw down; return 5n; } } }, [], { CHAIN: 1 }, () => {}, (x) => x, (x) => String(x), () => null, (k) => k, () => {}, (a) => a, (e) => e.message, () => {}, swap || (async () => { throw down; }), String, null, () => { S2.back = (S2.back || 0) + 1; }, { activeElement: S2.typing ? { tagName: 'INPUT' } : null }); await g(); return o; }; void el;
    const mkS = (o) => ({ user: '0xu', vid: 9n, hasEm: true, netOK: true, prov: { getNetwork: async () => ({ chainId: 1n }), getBalance: async () => { if (S3.off) throw down; return 1n; } }, vlt: { activeVaultIdByToken: async () => 4n, getVaultCore: async () => [4n, '0xa', 100n, 0n, 0], paused: async () => false }, ...o });
    let S3 = mkS({ off: true }); let o = await ib(S3); say(S3.vid === 9n && S3.hasEm === true && S3.netOK === false && !o['ibv-a'], 'полоса состояния: сеть пропала — сейф и адрес не «исчезли», индикатор погас', JSON.stringify([String(S3.vid), S3.hasEm, S3.netOK]));
    S3 = mkS({ off: true, netOK: false, card: {}, typing: true }); await ib(S3, async () => { S3.off = false; }); const typed = S3.back; S3 = mkS({ off: true, netOK: false, card: {} }); o = await ib(S3, async () => { S3.off = false; }); say(!typed && S3.ibVid === 4n && S3.netOK === true && /#4/.test(o['ibv-v'].textContent) && S3.back === 1, 'узел сменён — данные прочитаны заново, раздел «сеть не отвечает» откроется сам', JSON.stringify([String(S3.ibVid), S3.netOK, S3.back]));
    S3 = mkS({ card: {} }); o = await ib(S3); say(S3.vid === 9n && S3.ibVid === 4n && !S3.back && /#4/.test(o['ibv-v'].textContent), 'шапка обновляется каждые полминуты и не подменяет сейф, открытый в разделе: подпись останется за ним', JSON.stringify([String(S3.vid), String(S3.ibVid)]));
    S3 = mkS({}); S3.vlt.activeVaultIdByToken = async () => { S3.user = '0xДРУГОЙ'; return 4n; }; o = await ib(S3); say(!o['ibv-v'] && S3.ibVid === undefined, 'кошелёк сменили, пока шапка читала сеть, — данные прежнего в ней не появятся', JSON.stringify(Object.keys(o)));
  }

  // ── по отчёту ЖПТ: символ токена вручную чистится; doOpen говорит, что не удалось проверить ──
  if (html.includes('const unverified=[];')) {
    const doOpen = cut('window.doOpen=async function(){', '\n};\n');
    say(/\.replace\(\/\[\^\\w\\u0400-\\u04FF\.\+-\]\/g,''\)\.slice\(0,12\) \|\| 'TOKEN'/.test(html) && /symbol:s,isEth:false/.test(html)
      && (doOpen.match(/unverified\.push\(/g) || []).length === 3 && /\$\{unverified\.length\?/.test(doOpen)
      && ['open_unverified', 'chk_emerg', 'chk_support', 'chk_balance'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'токен вручную: символ чистится (буквы, цифры, .+-); открытие сейфа: что не удалось проверить заранее — видно в окне подтверждения');
  }

  // ── WalletConnect: телефон — кошелёк для пульта на компьютере ──
  if (html.includes('async function wcwCheckTyped(td, owner, deps){')) {
    const root = path.join(__dirname, '..', '..');
    const rd = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    const manifest = rd('mobile/android-src/app/src/main/AndroidManifest.xml'), mk = rd('mobile/make_page.js'), apk = rd('mobile/build_apk.sh');
    const keys = ['nav_link', 'wc_title', 'wc_how', 'wc_scan', 'wc_paste', 'wc_paste_btn', 'wc_sessions', 'wc_none', 'wc_off', 'wc_pair_title', 'wc_pair_q', 'wc_unverified', 'wc_denied', 'wc_paired', 'wc_wait', 'wc_bad_uri', 'wc_cam_fail', 'wc_cam_hint', 'wc_no_owner', 'wc_sign_title', 'wc_tx_title', 'wc_refused', 'wc_fail', 'wc_op', 'wc_key', 'wc_to', 'wc_amount'];
    say(/<div class="ni" data-r="link" id="ni-link" style="display:none">/.test(html) && /devsec:rDevsec,link:rLink\};/.test(html)
      && /if\(wcwAvail\(\)\)\{ const nl=\$\('ni-link'\); if\(nl\) nl\.style\.display='';/.test(html) && /function wcwAvail\(\)\{ return !!\(window\.SecureWallet && window\.Capacitor\); \}/.test(html)
      && keys.every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html))
      && /android\.permission\.CAMERA/.test(manifest) && /android\.hardware\.camera" android:required="false"/.test(manifest)
      && /'walletconnect-provider\.min\.js', 'jsqr\.min\.js'/.test(mk) && /walletconnect-provider\.min\.js" "\$M\/www\/jsqr\.min\.js"/.test(apk)
      && fs.existsSync(path.join(root, 'docs', 'walletconnect-provider.min.js')) && fs.existsSync(path.join(root, 'docs', 'jsqr.min.js'))
      && /if\(e\.target&&e\.target!==window\)\{ if\(e\.target\.tagName==='SCRIPT'&&e\.target\.src\)/.test(html),
      'пункт «Пульт на компьютере» только в приложении Android; тексты RU/EN/ZH; камера в манифесте; библиотеки в сборке; окно ошибок без чужих картинок');
    say(/host==='anchorvaultcoin\.com' && !vc\.isScam && vc\.validation!=='INVALID'/.test(html) && /chainsReq\.every\(x=>x===ns\)/.test(html)
      && /types:\{ \[td\.primaryType\]:T712\[td\.primaryType\] \}, message:chk\.msg/.test(html),
      'подключение: только anchorvaultcoin.com, без «INVALID»/«scam», только сеть приложения; подписываются свои типы и проверенные поля');
    const { ethers } = require(path.join(root, 'desktop', 'node_modules', 'ethers'));
    const T712 = new Function(cut('const T712 = {', '\n};\n') + '\n};\nreturn T712;')();
    const ABI = new Function(cut('const ABI = [', '\n];') + '\n];\nreturn ABI;')();
    const ERC20 = new Function(cut('const ERC20=[', '];\n') + '];\nreturn ERC20;')();
    const C = { CONTRACT: '0x' + '11'.repeat(20), CHAIN: 1, DOM_NAME: 'AnchorVaultCoin', DOM_VER: '45' };
    const TOK = '0x' + '22'.repeat(20), O = ethers.getAddress('0x' + '33'.repeat(20)), MK = '0x' + '44'.repeat(20), RK = '0x' + '55'.repeat(20);
    const txD = (o) => Object.entries(o).map(([k, v]) => k + '=' + v).join(';');
    const tokByAddr = (a) => (String(a).toLowerCase() === TOK ? { symbol: 'ANCR', decimals: 18 } : null);
    const wk = cut('const WC_KEY={', '};') + '};';
    const adrSrc = days + cut('const adrKey=', 'async function txc(name,p,details){');
    const page = (src, ret) => new Function('C', 'ABI', 'ERC20', 'T712', 'ethers', 't', 'tl', 'E', 'txDetails', 'tokByAddr', 'allTokens', 'S', 'UW', 'lsGet', 'lsSet', 'window', 'document', adrSrc + src + '\nreturn ' + ret + ';')(
      C, ABI, ERC20, T712, ethers, (k) => k, (ru) => ru, String, txD, tokByAddr, () => ({ ANCR: { address: TOK, symbol: 'ANCR', decimals: 18 } }), { user: O }, {}, () => '[]', () => {}, {}, { addEventListener() {} });
    const chkTyped = page(wk + '\n' + cut('async function wcwCheckTyped(td, owner, deps){', '\n}\n') + '\n}\n', 'wcwCheckTyped');
    const checkTx = page(cut('async function wcwCheckTx(tx, owner, token){', '\n}\n') + '\n}\n', 'wcwCheckTx'), chkTx = (tx, o) => checkTx(tx, o, async (v) => (String(v) === '7' ? { symbol: 'USDC', decimals: 6 } : null));
    const dom = { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: C.CONTRACT };
    const pay = (pt, msg, d = dom, types = { [pt]: T712[pt] }) => JSON.parse(JSON.stringify(ethers.TypedDataEncoder.getPayload(d, types, msg)));
    const called = [];
    const deps = { auth: async () => [0n, MK, RK], keyFor: async (a, own) => { called.push(a.toLowerCase() + (own ? '+own' : '')); return a.toLowerCase() === MK ? 'main' : a.toLowerCase() === RK ? 'recovery' : 'owner'; }, token: async () => ({ symbol: 'ANCR', decimals: 18 }) };
    const bare = (h) => String(h).replace(/<[^>]+>/g, '');
    const base = { owner: O, vaultId: 5, nonce: 0, deadline: 2000000000 };
    const w = await chkTyped(pay('Withdraw', { ...base, amount: 10n ** 18n, to: O }), O, deps);
    const e = await chkTyped(pay('EmergencyWithdraw', { ...base, to: O }), O, deps);
    const badDom = await chkTyped(pay('Withdraw', { ...base, amount: 1, to: O }, { ...dom, verifyingContract: '0x' + '99'.repeat(20) }), O, deps);
    const extra = await chkTyped(pay('Withdraw', { ...base, amount: 1, to: O, extra: 1 }, dom, { Withdraw: [...T712.Withdraw, { name: 'extra', type: 'uint256' }] }), O, deps);
    const other = await chkTyped(pay('Withdraw', { ...base, owner: MK, amount: 1, to: O }), O, deps);
    const accBad = await chkTyped(pay('AcceptVaultTransfer', { from: MK, vaultId: 5, to: RK, newMainKey: MK, newRecoveryKey: RK, deadline: 2000000000 }), O, deps);
    const accOk = await chkTyped(pay('AcceptVaultTransfer', { from: MK, vaultId: 5, to: O, newMainKey: MK, newRecoveryKey: RK, deadline: 2000000000 }), O, deps);
    const unk = await chkTyped({ domain: dom, primaryType: 'Permit', types: { Permit: [{ name: 'owner', type: 'address' }] }, message: { owner: O } }, O, deps);
    say(w.ok && w.walletId === 'main' && w.msg.amount === (10n ** 18n).toString() && e.ok && e.walletId === 'recovery'
      && !badDom.ok && badDom.err === 'domain' && !extra.ok && extra.err === 'fields' && !other.ok && other.err === 'owner'
      && !accBad.ok && accBad.err === 'recipient' && accOk.ok && accOk.walletId === 'owner' && called.includes(O.toLowerCase() + '+own')
      && !unk.ok, 'подпись для пульта: ключ — тот, что ждёт контракт (рабочий/запасной/владелец); чужой домен, лишние поля, чужой владелец, чужой получатель, незнакомый тип — отказ',
      JSON.stringify({ w, e, badDom, extra, other, accBad, accOk, unk, called }, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    const vi = new ethers.Interface(ABI), ei = new ethers.Interface(ERC20);
    const vfn = vi.fragments.find((f) => f.type === 'function' && f.name === 'depositToVault');
    const dep = await chkTx({ from: O, to: C.CONTRACT, data: vi.encodeFunctionData(vfn, [1n, 100n]) }, O);
    const depV = await chkTx({ from: O, to: C.CONTRACT, value: '0x1', data: vi.encodeFunctionData(vfn, [1n, 100n]) }, O);
    const apOk = await chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('approve', [C.CONTRACT, 5n]) }, O);
    const apBad = await chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('approve', [MK, 5n]) }, O);
    const unkTx = await chkTx({ from: O, to: TOK, data: '0xdeadbeef' }, O);
    const eth = await chkTx({ from: O, to: MK, value: '0x' + (10n ** 16n).toString(16) }, O);
    const fromBad = await chkTx({ from: MK, to: MK, value: '0x1' }, O);
    say(dep.ok && /Пополнение сейфа/.test(dep.html) && !depV.ok && apOk.ok && /Разрешить контракту сейфов/.test(apOk.html) && /0\.000000000000000005 ANCR/.test(apOk.html) && !apBad.ok && apBad.err === 'approve'
      && !unkTx.ok && eth.ok && /0\.01 ETH/.test(eth.html) && !fromBad.ok && fromBad.err === 'from',
      'транзакция от пульта: вызов контракта сейфов, перевод ETH, approve только контракту; чужой approve, незнакомый вызов, чужой отправитель, ETH в контракт — отказ',
      JSON.stringify({ dep, depV, apOk, apBad, unkTx, eth, fromBad }, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    // На телефоне это единственное окно: всё важное — словами, сумма в монетах, адреса целиком; служебных имён нет.
    const vx = (n, a) => chkTx({ from: O, to: C.CONTRACT, data: vi.encodeFunctionData(n, a) }, O), DST = ethers.getAddress('0x' + 'a1b2'.repeat(10));
    const wd = await vx('withdrawFromVault', [7n, 2500000n, DST, 2000000000n, '0x' + 'ab'.repeat(65)]), ov = await vx('openVault', [TOK, [MK, RK, 10n ** 18n], 2]), wb = await vx('setWelcomeBonus', [5n, 9n]);
    say(wd.ok && /Вывод из сейфа, комиссия 0,5 %/.test(wd.html) && /=2\.5 USDC/.test(wd.html) && /#7/.test(wd.html) && bare(wd.html).includes(DST) && !/abab|arg\d/.test(wd.html)
      && ov.ok && /Открытие сейфа/.test(ov.html) && /1\.0 ANCR/.test(ov.html) && /FORTRESS/.test(ov.html) && bare(ov.html).includes(ethers.getAddress(MK)) && bare(ov.html).includes(ethers.getAddress(RK)) && /key_main/.test(ov.html) && /key_backup/.test(ov.html)
      && wb.ok && /setWelcomeBonus/.test(wb.html) && /maxClaims=9/.test(wb.html) && /5 \(в мельчайших/.test(wb.html),
      'запрос с компьютера: операция словами, сумма в монетах сейфа, получатель и ключи целиком; незнакомая операция — со всеми аргументами', JSON.stringify([wd, ov, wb], (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    say(/Вывод из сейфа/.test(w.html) && /1\.0 ANCR/.test(w.html) && bare(w.html).includes(O) && /key_main/.test(w.html) && /Вывод на любой адрес, комиссия 15 %/.test(e.html) && /key_backup/.test(e.html) && /Согласие принять сейф/.test(accOk.html),
      'подпись для пульта: видно, что подписывается, каким ключом и куда уйдут деньги', JSON.stringify([w.html, e.html, accOk.html]));
    const sunk = await Promise.all([chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('transfer', [C.CONTRACT, 5n]) }, O), chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('transfer', [TOK, 5n]) }, O),
      chkTx({ from: O, to: C.CONTRACT, value: '0x1' }, O), vx('withdrawFromVault', [7n, 1n, TOK, 2000000000n, '0x']), vx('emergencyWithdrawToAny', [7n, C.CONTRACT, 2000000000n, '0x'])]);
    say(sunk.every((x) => !x.ok && x.err === 'ad_sink') && (await chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('transfer', [DST, 5n]) }, O)).ok, 'запрос с компьютера: отправка на контракт сейфов или токена отклонена, обычный перевод — нет', JSON.stringify(sunk, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));

    // Шаг 2: без подписи, с вышедшим сроком или когда после подписи что-то изменилось — ни вопроса, ни операции; что делать, сказано прямо.
    const A1 = '0x' + '11'.repeat(20), A2 = '0x' + '22'.repeat(20), A3 = '0x' + '33'.repeat(20), ZERO = '0x' + '0'.repeat(40), OWN4 = '0x' + '44'.repeat(20), later = '9999999999';
    const kit = (fields, S, w, said, did, extra = {}) => new Function('ethers', 'S', 'C', '$', 'window', 't', 'tl', 'toast', 'cdlg', 'txc', 'curTok', 'emTo', 'readEm', 'perr', 'adrBox', 'adrSink', 'adrUse', 'rcpReady', 'doneGo', 'emSure', 'checkBalance', 'ERC20', 'buildDom', 'T712',
      cut('const E=s=>', '\n') + '\n' + cut('function txDetails(obj) {', '\n}\n') + '\n}\n' + cut('function chainNow(){', '\n') + '\n' + cut('const adrKey=', '\n') + '\n' + cut('const emNo=', '\n') + '\n' + pays + forms + cut('const rcpBox=', '\n') + '\n'
        + ['dDep', 'dWd', 'dTr', 'dInitTr', 'dPanic', 'dEC', 'dRS', 'dEA', 'dRK', 'dTL', 'dVL'].map((n) => cut('window.' + n + '=', '\n};\n') + '\n};\n').join('') + 'return { SIGN_CFG, sigMark, formOf, payRows, payAll, amtOf, tr };')(
      { ...require('../../desktop/node_modules/ethers').ethers, verifyTypedData: () => A1, Contract: class { async allowance() { return 10n ** 30n; } } }, S, {}, (i) => (i === 'page' ? 'раздел' : fields[i] || null), w, (k) => k, (ru) => ru, (m) => said.push(m), async (ti, body) => { did.push('вопрос'); (extra.asked = extra.asked || []).push(body); return extra.yes === true; },
      async (n, go, det) => { did.push('операция'); extra.det = det; if (extra.yes) await go(); return extra.yes ? {} : null; }, () => ({ address: A1 }), async () => `КУДА ${A3}`, async () => ({ em: extra.em || A3 }), String, async (l, a) => `${l}=${a}`, extra.sink || (() => false), (x) => did.push('запомнен ' + x), async () => true,
      async (rc, name) => { if (rc) did.push('в ' + name); }, async () => true, async () => true, [], async () => ({}), {});
    const box4 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v, dataset: {} }]));
    const STEP2 = { dWd: ['Withdraw', { wa: '2', wto: A1 }], dTr: ['TransferVault', { tto: A1, tnm: A2, tnr: A3, tasg: '0x' + 'ab'.repeat(65) }], dInitTr: ['InitSecureTransfer', { stto: A1, stnm: A2, stnr: A3 }], dEC: ['EarlyClose', {}], dRS: ['RecoverToSafe', {}],
      dEA: ['EmergencyWithdraw', { eat: A1 }], dRK: ['RotateAuthKeys', { rm: A1, rr: A2 }], dTL: ['SetTimelock', { tlh: '24' }], dVL: ['SetVoluntaryLock', { vld: '2096-01-01T00:00' }] };
    {
      const bad = [];
      for (const [n, [op, more]] of Object.entries(STEP2)) {
        const run = async (sig, dl, change) => {
          const said = [], did = [], w = {}, S = { user: OWN4, vid: 7n, lang: 'ru', vlt: new Proxy({}, { get: (_x, k) => async () => { did.push('сеть:' + String(k)); return A3; } }), vd: { token: A1, dec: 18, sym: 'X', amount: 10n ** 19n } }, f = box4(more), P = kit(f, S, w, said, did), c = P.SIGN_CFG[op];
          f[c.sig] = { value: sig, dataset: { paramsHash: P.sigMark(S.user, S.vid, c.build().msg) } }; f[c.dl] = { value: dl, dataset: {} };
          if (change) change(S, f);
          await w[n]('7').catch((e) => said.push('сбой ' + e.message)); return `${said.join()}|${did.join()}|${f[c.sig].value ? 1 : 0}`;
        };
        const r = [await run('', later), await run('0x1', '1000'), await run('0x1', later, (S) => { S.vid = 8n; }), await run('0x1', later, (S) => { S.user = A3; S.vd.amount = 1n; }), await run('0x1', later)];
        const good = n === 'dTL' ? '|операция|1' : '|вопрос|1', want = ['t_need_sig||0', 'срок||1', 'sign_form_changed||0', n === 'dWd' ? /^t_amount_gt_balance|^sign_form_changed/ : /^sign_form_changed\|\|0$|^t_\w+\|\|1$/, good];
        r.forEach((x, i) => { if (want[i] instanceof RegExp ? !want[i].test(x) || /вопрос|операция|сеть/.test(x) : x !== want[i]) bad.push(`${n}#${i}: ${x}`); });
      }
      say(!bad.length, 'вывод, передача, ключи, задержка, заморозка, аварийные способы: без подписи — «сначала шаг 1», с вышедшей — «подпишите заново», форма или сейф уже другие — подпись стёрта; сеть не трогаем', bad.join(' ; '));
      const f = box4({ wa: '2', wto: A1, wsg: '0x1', wdl: later }), S = { user: OWN4, vid: 7n, lang: 'ru', vlt: {}, vd: { token: A1, dec: 18, sym: 'X', amount: 10n ** 19n } }, said = [], did = [], w = {}, P = kit(f, S, w, said, did);
      f.wsg.dataset.paramsHash = P.sigMark(S.user, S.vid, P.SIGN_CFG.Withdraw.build().msg); f.wa.value = '3'; await w.dWd('7');
      say(said.join() === 'sign_form_changed' && !did.length && f.wsg.value === '', 'сумму сменили после подписи — вывод не начат, подпись стёрта', said.join());
    }

    // Ошибка в форме видна до подписи: каждую называет своими словами.
    {
      const at = (op, fields, o = {}) => { const S = { user: OWN4, vid: 7n, lang: o.lang || 'ru', vd: { token: A1, dec: 6, sym: 'USDT', amount: 5000000n } }, P = kit(Object.assign(box4(fields), o.more), S, {}, [], [], { sink: (x) => x === A3 }), b = P.SIGN_CFG[op].build(); return b.err ? b.err.split(' ')[0] : JSON.stringify(b.msg); };
      const mix = (x) => '0x' + 'aB'.repeat(20) === x, wd = (wa, wto = A1, lang) => at('Withdraw', { wa, wto }, { lang }), tr2 = (to, a, b) => at('InitSecureTransfer', { stto: to, stnm: a, stnr: b }), rk = (a, b) => at('RotateAuthKeys', { rm: a, rr: b }), tl2 = (h) => at('SetTimelock', { tlh: h }, { more: { tlh: { value: h, max: '72', dataset: {} } } });
      const got = [wd(''), wd('1', ''), wd('1', '0x12'), wd('1', ZERO), wd('1', A3), wd('0'), wd('-1'), wd('abc'), wd('5.000001'), wd('1.0000001'), wd('1,5'), wd('1,5', A1, 'en'), wd('1,234.5'), wd('5'),
        tr2(OWN4, A1, A2), tr2(OWN4.toUpperCase().replace('0X', '0x'), A1, A2), tr2(A1, A2, A2), tr2(A1, A1, A2), tr2(A1, A2, A1), tr2(A1, ZERO, A2), tr2(A1, A2, ''), tr2(A1, A2, A3),
        rk(A1, A1), rk(OWN4, A1), rk(A1, 'x'), rk(A1, A2), at('EmergencyWithdraw', { eat: '' }), at('EmergencyWithdraw', { eat: '0x1' }), at('EmergencyWithdraw', { eat: A3 }), at('EmergencyWithdraw', { eat: A1 }),
        tl2('1.5'), tl2('73'), tl2(''), tl2('-1'), tl2('072'), tl2('0'), at('SetVoluntaryLock', { vld: '' }), at('SetVoluntaryLock', { vld: '2001-01-01T00:00' })];
      const want = ['t_fill_all', 't_fill_all', 't_bad_address', 't_bad_address', 'ad_sink', 't_bad_amount', 't_bad_amount', 't_bad_amount', 't_amount_gt_balance', 't_bad_amount', JSON.stringify({ amount: '1500000', to: A1 }), 't_bad_amount', 't_bad_amount', JSON.stringify({ amount: '5000000', to: A1 }),
        't_self_transfer', 't_self_transfer', 't_keys_differ', 't_keys_rcp', 't_keys_rcp', 't_bad_address', 't_fill_all', JSON.stringify({ to: A1, newMainKey: A2, newRecoveryKey: A3 }),
        't_keys_differ', 't_keys_not_yours', 't_bad_address', JSON.stringify({ newMainKey: A1, newRecoveryKey: A2 }), 't_fill_all', 't_bad_address', 'ad_sink', JSON.stringify({ to: A1 }),
        't_bad_hours', 't_bad_hours', 't_bad_hours', 't_bad_hours', JSON.stringify({ hoursVal: '72' }), JSON.stringify({ hoursVal: '0' }), 't_fill_all', 't_bad_date'];
      const off = got.map((x, i) => (x === want[i] ? '' : `#${i}: ${x} вместо ${want[i]}`)).filter(Boolean);
      say(!off.length && !mix(''), 'ошибка в форме названа до подписи: сумма, адрес, контракт вместо кошелька, свои и одинаковые ключи, часы, дата', off.join(' ; '));
    }

    // Сколько уйдёт, комиссия и сколько придёт: видно в вопросе до подтверждения, у каждого способа — своя.
    {
      const bad = [], amount = 1234567n, sum = (bps) => { const fee = amount * BigInt(bps) / 10000n, n = (x) => require('../../desktop/node_modules/ethers').ethers.formatUnits(x, 6); return [n(amount), n(fee), n(amount - fee)]; };
      for (const [n, bps, inn] of [['dWd', 50, 'pay_in'], ['dInitTr', 50, 'pay_in_rcp'], ['dTr', 50, 'pay_in_rcp'], ['dEC', 500, 'pay_in'], ['dRS', 1000, 'pay_in'], ['dEA', 1500, 'pay_in'], ['dPanic', 2000, 'pay_in'], ['dDep', 150, 'open_net']]) {
        const [op, more] = STEP2[n] || ['', { da: '1,234567' }], x = { yes: true }, sent = [], did = [], w = {}, S = { user: OWN4, vid: 7n, lang: 'ru', prov: {}, vd: { token: A1, dec: 6, sym: 'USDT', amount, level: 1 }, vlt: new Proxy({}, { get: (_x, k) => async (...a) => { sent.push(k); } }) }, f = box4({ ...more, ...(n === 'dWd' ? { wa: '1,234567' } : {}) }), P = kit(f, S, w, [], did, x);
        if (op) { const c = P.SIGN_CFG[op]; f[c.sig] = { value: '0x1', dataset: { paramsHash: P.sigMark(S.user, S.vid, c.build().msg) } }; f[c.dl] = { value: later, dataset: {} }; }
        await w[n]('7'); const txt = String((x.asked || []).at(-1) || '') + (typeof x.det === 'string' ? x.det : ''), plain = txt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), [out, fee, got] = sum(bps), pc = String(bps / 100).replace('.', ',');
        if (!plain.includes(`${out} USDT`) || !plain.includes(`${got} USDT`) || !plain.includes(`${fee} USDT`) || !txt.includes(`${pc}%`) || !txt.includes(inn) || sent.length !== 1 || (op && x.det !== false)) bad.push(`${n}: ${plain} | ${sent} | ${x.det}`);
        if (/^d(WD|EC|RS|EA|Panic|Wd)$/.test(n) && !txt.includes('pay_close')) bad.push(n + ': не сказано, что сейф закроется');
      }
      say(!bad.length, 'в вопросе видно, сколько уйдёт, комиссия и сколько придёт: 0,5 / 5 / 10 / 15 / 20 %, при пополнении — по уровню; второго пустого окна нет', bad.join(' ; '));
      const P = kit({}, { lang: 'ru' }, {}, [], []), E2 = kit({ a: { value: '1,5' } }, { lang: 'en' }, {}, [], []);
      say(['0.00001234', '0.0', '0.000000001', '12.34567', '5', '0.12345678', '100.10'].map((x) => P.tr(x)).join() === '0.00001234,0,0,12.3456,5,0.1234,100.1' && E2.amtOf('a') === '1,5', 'мелкая сумма не выглядит нулём; запятая — дробь только в русском языке', ['0.00001234', '0.0', '0.000000001', '12.34567', '5', '0.12345678', '100.10'].map((x) => P.tr(x)).join());
    }

    // Прошла операция — раздел меняется, но начатую в другом разделе форму не стирает.
    {
      const src = cut('/* Человек сейчас чем-то занят', '\n/* Операция прошла') + '\n' + cut('async function doneGo(rc,name,n){', '\n}\n') + '\n}\nreturn { uiBusy, doneGo };', inp = (o) => ({ type: 'text', value: '', defaultValue: '', dataset: {}, ...o });
      const mk = (list, ask) => { const went = [], page = { querySelectorAll: () => list }, P = new Function('$', 'askBusy', 'refreshIB', 'route', src)(() => page, () => !!ask, async () => { went.push('шапка'); }, (r) => went.push(r)); return { ...P, page, went }; };
      const go = async (list, same, rc = {}) => { const m = mk(list); await m.doneGo(rc, 'home', same ? m.page : {}); return m.went.join('+'); };
      const typed = [inp({ value: '5' })], r = [await go([], false), await go(typed, false), await go(typed, true), await go([], true, null), await go([inp({ type: 'checkbox', checked: true, defaultChecked: false })], false), await go([inp({ type: 'hidden', value: '0x1', dataset: { paramsHash: 'x' } })], false), await go([inp({ type: 'hidden', value: '1000' })], false), await go([inp({ value: '5', readOnly: true })], false), await go([inp({ value: '5', defaultValue: '5' })], false)];
      say(r.join(' ') === 'шапка+home шапка шапка+home  шапка шапка шапка+home шапка+home шапка+home' && mk([], true).uiBusy() && !mk([]).uiBusy(), 'операция прошла: следующий раздел открывается, а начатая или подписанная в другом разделе форма остаётся', JSON.stringify(r));
    }

    // Получатель не сможет принять — сказано до вопроса; сеть промолчала — решит контракт.
    {
      const src = cut('async function rcpReady(to,tok,fast){', '\n}\n') + '\n}\nreturn rcpReady;', run = async (em, vid, pend, fast) => { const said = []; const val = (x) => async () => { if (x === 'нет') throw new Error('timeout'); return x; };
        const ok4 = await new Function('S', 'emNo', 'toast', 't', 'log', 'perr', src)({ vlt: { globalEmergency: val(em), activeVaultIdByToken: val(vid), pendingIncomingTransfer: val(pend) } }, (a) => !a || a === ZERO, (m) => said.push(m), (k) => k, () => {}, String)(A1, A2, fast); return `${ok4} ${said}`; };
      const r = [await run(ZERO, 0n, 0n, true), await run(A1, 5n, 0n, true), await run(A1, 0n, 5n, true), await run(A1, 0n, 5n, false), await run(A1, 0n, 0n, true), await run('нет', 5n, 5n, true)];
      say(r.join('|') === 'false t_recipient_no_reserve|false t_rcp_slot_busy|false t_rcp_has_pending|true |true |true ', 'передача: у получателя нет аварийного адреса, занято место или уже ждёт другая — названо точно и до вопроса', r.join('|'));
    }

    // Аварийный адрес с кодом сейф не примет: говорим об этом, но одному узлу на слово не верим.
    {
      const src = cut('async function emPlain(a){', '\n}\n') + '\n}\nreturn emPlain;', run = async (list) => { const said = []; const v = await new Function('askNodes', 'ethNodes', 'S', 'toast', 't', src)(async () => list, () => [], {}, (m) => said.push(m), (k) => k)(A1); return `${v} ${said}`; };
      const r = [await run(['0x', '0x', '0x']), await run(['0x6001', '0x6001', '0x']), await run(['0x6001', '0x', '0x']), await run(['0x6001', '0x']), await run([]), await run(['0xef0100' + '11'.repeat(20), '0xef0100' + '11'.repeat(20)])];
      say(r.join('|') === 'true |false t_em_code|true |true |true |false t_em_code' && ['window.dSE=async function(){', 'window.dPEC=async function(){'].every((f) => { const b = cut(f, '\n};\n'); return b.includes('if(!await emPlain(a)) return;') && b.indexOf('emPlain(') < b.indexOf('cdlg('); }) && /onclick=\(\)=>opPress\(async\(\)=>\{[\s\S]*?emPlain\(a\)[\s\S]*?await txc\(/.test(cut('function showGEM(){', '\n}\n')),
        'аварийный адрес — контракт или «умный» счёт: объяснено до операции; врёт один узел или молчат все — решает контракт', r.join('|'));
    }

    // Передачи между людьми: молчание сети не стирает строки, чужие и вышедшие не всплывают, исходящие — только свои.
    {
      const src = revertRule + cut('const netErr=', '\n') + '\n' + cut('const TR_ST=', '\n') + '\n' + cut('function trIsExpired(st){', '\n') + '\n' + cut('async function trScanIncoming(){', '\n}\n') + '\n}\n' + cut('async function trScanOutgoing(part){', '\n}\n') + '\n}\nreturn { trScanIncoming, trScanOutgoing };';
      const quiet = Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), mk = (S, o) => { const seen4 = [], bells = [], wins = []; const P = new Function('S', 'vaultTokens', 'trFetch', 'trBadge', 'trSeenGet', 'trSeenAdd', 'notify', 'tl', 'sh', 'trTimeLeft', 'uiBusy', 'trBeep', 'trShowIncoming', 'rTrIn', 'chainNow', 'adrKey', 'perr', 'log', 'trKeys', 'heldTr', src)(
        S, () => ({ A: { address: 'a' }, B: { address: 'b' } }), async (id) => { const x = o.net[id]; if (x === 'нет') throw quiet; if (o.swap) S.user = 'другой'; return { id: String(id), status: 0, expiresAt: 5000, from: 'он', sym: 'X', ...x }; }, () => {}, () => seen4, (id) => seen4.push(id), (...a) => bells.push(a[3]), (ru) => ru, String, () => '1 ч', () => !!o.busy, () => {}, (x) => wins.push(x.id), () => {}, () => 1000, (x) => String(x).toLowerCase(), String, () => {}, async () => null, async () => 0); return { ...P, seen4, bells, wins }; };
      const S = { user: 'я', incomingTransfers: [{ id: '9' }, { id: '1', old: 1 }], vlt: { pendingIncomingTransfer: async (_w, a) => { if (a === 'b') throw quiet; return 1n; } } }, o = { net: { 1: {} }, busy: true }, P = mk(S, o);
      await P.trScanIncoming(); const part = S.incomingTransfers.map((x) => x.id + (x.old ? 'прежний' : '')).join(), lost = S.trLost, hushed = P.wins.length + P.seen4.length; o.busy = false; S.vlt.pendingIncomingTransfer = async (_w, a) => (a === 'a' ? 1n : 0n); await P.trScanIncoming(); await P.trScanIncoming();
      say(part === '1,9' && lost && !hushed && P.wins.join() === '1' && S.incomingTransfers.map((x) => x.id).join() === '1' && S.trLost === false && S.trFor === null, 'входящая передача: сеть ответила не про всё — прежние строки целы; человек занят — окно подождёт и появится один раз', JSON.stringify([part, lost, hushed, P.wins]));
      const S2 = { user: 'я', incomingTransfers: [], vlt: { pendingIncomingTransfer: async () => 1n } }, Q = mk(S2, { net: { 1: {} }, swap: true }); await Q.trScanIncoming(); const S3 = { user: 'я', incomingTransfers: [], vlt: { pendingIncomingTransfer: async () => 1n } }, R3 = mk(S3, { net: { 1: { expiresAt: 900 } } }); await R3.trScanIncoming();
      say(!S2.incomingTransfers.length && !Q.wins.length && !Q.bells.length && !R3.wins.length && !R3.bells.length && S3.incomingTransfers.length === 2, 'кошелёк сменили во время обхода — чужая передача не показана; вышел срок — окна и звонка нет', JSON.stringify([S2.incomingTransfers.length, Q.wins, R3.wins, S3.incomingTransfers.length]));
      const asked4 = [], S4 = { user: 'Я', vlt: { activeVaultIdByToken: async () => 0n, nextSecureTransferId: async () => 71n, getSecureTransfer: async (id) => { asked4.push(Number(id)); if (S4.off && id < 20n) throw quiet; return [Number(id) % 10 === 3 ? 'я' : 'он']; } } }, R4 = mk(S4, { net: {} }); await R4.trScanOutgoing(); const all4 = S4.outgoingTransfers.map((x) => x.id).join(), n4 = new Set(asked4).size, ok4 = S4.trOutLost; S4.off = true; await R4.trScanOutgoing();
      say(all4 === '63,53,43,33,23,13,3' && n4 === 70 && asked4.length === 70 + 60 && ok4 === false && S4.trOutLost === true && S4.outgoingTransfers.map((x) => x.id).join() === '63,53,43', 'исходящие: спрошены все номера, показаны только свои, новые сверху; сеть замолчала на полпути — сказано, что список неполный', JSON.stringify([all4, n4, asked4.length, ok4, S4.trOutLost, S4.outgoingTransfers.map((x) => x.id).join()]));
    }

    // Вопросы — по одному: второй не подменяет первый под пальцем, «Подтвердить» нажимается не сразу.
    {
      const box = () => ({ cls: new Set(), classList: null, textContent: '', innerHTML: '', disabled: false }), el = {}; for (const k of ['cm', 'cmt', 'cmb', 'cmy', 'cmn', 'cmx', 'lov']) { const b = el[k] = box(); b.classList = { add: (c) => b.cls.add(c), remove: (c) => b.cls.delete(c), contains: (c) => b.cls.has(c) }; }
      const Q = new Function('$', 'apLine', 'document', 't', 'const lookOff=()=>null, lookOn=()=>{};' + cut('const ASK={ hold:700', '\n/* ── Адрес перед глазами') + '\nreturn { ASK, cdlg, askBusy };')((i) => el[i], () => '', { querySelector: () => (el.cm.cls.has('show') ? {} : null) }, (k) => k);
      const nap = (ms) => new Promise((r) => setTimeout(r, ms)); Q.ASK.hold = 300; const res = [];
      Q.cdlg('А', 'мой вывод').then((v) => res.push('А' + v)); Q.cdlg('Б', 'чужой запрос').then((v) => res.push('Б' + v)); await nap(5);
      const first = el.cmt.textContent + el.cmy.disabled + Q.askBusy(); await nap(320); const held = el.cmy.disabled; el.cmy.onclick(); await nap(5);
      const second = el.cmt.textContent + el.cmy.disabled + res.join(); await nap(150); el.cmn.onclick(); await nap(5); const free = Q.askBusy();
      Q.cdlg('В', '').then((v) => res.push('В' + v)); await nap(225); const early = el.cmy.disabled; await nap(150);       // прежний отсчёт не включает кнопку нового окна раньше срока
      say(first === 'Аtruetrue' && !held && second === 'БtrueАtrue' && res.join() === 'Аtrue,Бfalse' && !free && early && !el.cmy.disabled, 'два вопроса сразу: второй ждёт ответа на первый, «Подтвердить» у нового окна нажимается не сразу', JSON.stringify([first, held, second, res, free, early]));
      el.cmn.onclick(); await nap(5); Q.cdlg('Г', '', 'Посмотреть', 'Позже').then(() => {}); await nap(5); const own4 = el.cmy.textContent + el.cmn.textContent; el.cmn.onclick(); await nap(5); Q.cdlg('Д', '').then(() => {}); await nap(5); const std4 = el.cmy.textContent + el.cmn.textContent; el.cmn.onclick(); await nap(5);
      say(own4 === 'ПосмотретьПозже' && std4 === 'btn_confirmbtn_cancel', 'у входящей передачи свои кнопки «Посмотреть» и «Позже»; у следующего вопроса — снова обычные', `${own4} ${std4}`);
      say(/askHold\(\$\('txConfirmModal'\)\.querySelector\('\.btng'\)\);\s*\$\('txConfirmModal'\)\.classList\.add\('show'\);/.test(html) && /function trShowIncoming\(x\)\{\s*if\(askBusy\(\)\) return;/.test(html),
        'окно подписания операции тоже не принимает второй щелчок; чужая передача сейфа не всплывает поверх вопроса');
    }

    // Запрос с компьютера на телефоне: согласие, отказ, три отказа подряд, опоздание, чужие часы, занятый экран.
    {
      const src = cut('const wcwTill=', '\nasync function wcwPair(uri){'), nap = (ms) => new Promise((r) => setTimeout(r, ms));
      const phone = (how = {}) => {
        const log = [], sess = [{ topic: 'T' }], c = { session: { getAll: () => sess }, respond: async ({ response: r }) => log.push(r.error ? `ошибка ${r.error.code} ${r.error.message}` : `ответ ${r.result}`), disconnect: async () => { sess.length = 0; log.push('связь разорвана'); } };
        const WCW = { prov: { signer: { client: c } }, no: 0 }; let busy = how.busy || 0;
        const run = new Function('WCW', 'toast', 'uxSub', 't', 'C', 'wcwOwner', 'wcwRead', 'wcwCheckTyped', 'wcwCheckTx', 'swKeyFor', 'tokByAddr', 'cdlg', 'askBusy', 'window', 'buildDom', 'T712', 'S', 'createProvider', 'ETH_NET', 'SecureWalletSigner', 'perr', 'wcwPaint', src + '\nreturn wcwRequest;')(
          WCW, (m) => log.push('сказано ' + m), (x, o) => x + ':' + o.why, (k) => k, C, async () => (how.empty ? '' : O), async () => ({}), async () => how.typed || { ok: true, walletId: 'main', msg: {}, html: 'ПОДПИСЬ' }, async () => how.tx || { ok: true, to: TOK, data: '0x', value: 0n, html: 'ОПЕРАЦИЯ' }, null, null,
          async (_t, h) => { log.push((busy > 0 ? 'поверх чужого окна: ' : '') + 'вопрос ' + h); await nap(how.think || 0); return how.yes === undefined ? true : typeof how.yes === 'function' ? how.yes() : how.yes; }, () => busy-- > 0, { SecureWallet: { signTypedData: async () => { log.push('подписано'); return { signature: '0xSIG' }; } } }, async () => ({}), T712, { prov: {} }, null, 'mainnet',
          class { async sendTransaction() { log.push('отправлено'); return { hash: '0xHASH' }; } }, (e) => e.message, () => {});
        const ask = (x = {}, at) => run({ topic: 'T', id: 1, params: { chainId: x.chain || 'eip155:1', request: { method: x.m || 'eth_sendTransaction', params: [{}, {}], expiryTimestamp: x.till } } }, at);
        return { log, ask, WCW };
      };
      let p = phone(); await p.ask(); await p.ask({ m: 'eth_signTypedData_v4' });
      say(p.log.join('|') === 'вопрос ОПЕРАЦИЯ|отправлено|ответ 0xHASH|вопрос ПОДПИСЬ|подписано|ответ 0xSIG', 'запрос с компьютера: каждая операция и подпись — только после своего вопроса', p.log.join('|'));
      let n = 0; p = phone({ yes: () => [false, false, true, false, false, false, true][n++] }); for (let i = 0; i < 8; i++) await p.ask();
      const no = 'ошибка 4001 User rejected the request.';
      say(p.log.filter((x) => x === no).length === 5 && p.log.filter((x) => x === 'отправлено').length === 1 && p.log.filter((x) => x === 'связь разорвана').length === 1 && p.log.includes('сказано wc_spam') && p.log.filter((x) => x.startsWith('вопрос')).length === 6 && p.log.at(-1) === 'связь разорвана'
        && p.log.includes('сказано wc_refused:op_cancelled'), 'три отказа подряд — связь с компьютером разорвана, остальные его запросы не показаны; согласие между отказами счёт обнуляет', p.log.join('|'));
      p = phone(); await p.ask({}, Date.now() - 286e3); const late = p.log.join('|');
      p = phone({ think: 600 }); await p.ask({ till: (Date.now() + 15e3 + 300) / 1000 });
      say(late === 'сказано wc_refused:wc_late|ошибка 5000 Request expired. Please try again.' && p.log.join('|') === 'вопрос ОПЕРАЦИЯ|' + late, 'компьютер уже не ждёт: ни опоздавший запрос, ни опоздавшее «да» операцию не отправляют', late + ' ▸ ' + p.log.join('|'));
      p = phone(); await p.ask({ till: Date.now() / 1000 - 3600 }); await p.ask({ till: Date.now() / 1000 + 9000 }); say(p.log.filter((x) => x === 'отправлено').length === 2, 'часы компьютера спешат или отстают — запрос всё равно принимается', p.log.join('|'));
      p = phone({ busy: 3 }); await p.ask(); say(p.log.join('|') === 'сказано wc_queued|вопрос ОПЕРАЦИЯ|отправлено|ответ 0xHASH', 'на телефоне открыто другое окно — запрос ждёт, пока его закроют', p.log.join('|'));
      const bad = []; for (const h of [{ tx: { ok: false, err: 'unknown call' } }, { tx: { ok: false, err: 'Это адрес контракта, а не кошелька.' } }, { empty: true }]) { const q = phone(h); await q.ask(); bad.push(q.log[0]); } const q2 = phone(); await q2.ask({ chain: 'eip155:5' }); bad.push(q2.log[0]);
      say(bad.join('|') === 'сказано wc_refused:wc_odd (unknown call)|сказано wc_refused:Это адрес контракта, а не кошелька.|сказано wc_refused:wc_no_owner|сказано wc_refused:wc_net', 'отказ объяснён человеку словами, а не служебным кодом', bad.join('|'));
    }
  }

  // ── настольное приложение: «Кошелёк телефона» (QR WalletConnect) ──
  if (html.includes('async function wcdConnect(restoreOnly){')) {
    const root = path.join(__dirname, '..', '..');
    const csp = require(path.join(root, 'desktop', 'lib', 'csp.js'));
    const cspStr = csp.CSP || Object.values(csp).find((v) => typeof v === 'string' && /connect-src/.test(v)) || '';
    const prep = fs.readFileSync(path.join(root, 'desktop', 'prepare.js'), 'utf8');
    say((html.match(/if\(window\.SecureWallet && S\.mode!=='wc'\)\{/g) || []).length === 1 && (html.match(/if\(window\.SecureWallet && !\(S\.mode==='wc' && S\.wcApp\)\)\{/g) || []).length === 2
      && /S\.wcApp=pm\.name==='AnchorVaultCoin' && \/wallet for the panel\//.test(html) && (html.match(/const signer=S\.mode==='wc'\?S\.sign:await S\.prov\.getSigner\(\);/g) || []).length === 2
      && /rpcMap:\{ \[Number\(C\.CHAIN\)\]:rpc \}/.test(html) && /function wcdAvail\(\)\{ return !!window\.__ELECTRON__; \}/.test(html)
      && /if\(window\.SecureWallet && !\(wcdAvail\(\) && lsGet\('av-wcd',''\)==='1'\)\)/.test(html)
      && ['nav_link_pc', 'wcd_title', 'wcd_how', 'wcd_show', 'wcd_connected', 'wcd_off'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html))
      && /wss:\/\/relay\.walletconnect\.org/.test(cspStr) && !/connect-src[^;]*\swss:(\s|;)/.test(cspStr) && !/connect-src[^;]*\shttps:(\s|;)/.test(cspStr)
      && /copy\(path\.join\(DOCS, 'walletconnect-provider\.min\.js'\)/.test(prep),
      'настольное: «Кошелёк телефона» — QR WalletConnect; подписи и переводы уходят на телефон, а не в кошелёк компьютера; чтение через свои узлы; CSP — только узлы WalletConnect, без «wss:» целиком; библиотека в сборке');
    // Найдено сквозной проверкой (release-e2e/wc_node): 1) с file:// библиотека подменяет metadata.url на
    // «file://» — телефон отказывает; 2) без optionalChains+optionalMethods подпись EIP-712 уходит в узел сети.
    const conn = html.slice(html.indexOf('async function wcdProv(){'), html.indexOf('\nwindow.wcdShow='));
    say(/function wcdSiteUrl\(prov\)\{\s*try\{ const md=prov&&prov\.signer&&prov\.signer\.client&&prov\.signer\.client\.metadata; if\(md\) md\.url='https:\/\/anchorvaultcoin\.com'; \}catch\(e\)\{\}\s*\}/.test(html)
      && /WCD=prov;\s*wcdSiteUrl\(prov\);[^}]*return prov;/.test(conn) && !/\.connect\(\)/.test(conn.slice(0, conn.indexOf('wcdSiteUrl(prov);')))
      && /optionalChains:\[Number\(C\.CHAIN\)\], optionalMethods:\['eth_signTypedData_v4','eth_signTypedData'\]/.test(conn),
      'настольное: телефону заявлен адрес anchorvaultcoin.com (не file://) до запроса; подписи EIP-712 запрошены у кошелька (optionalChains + optionalMethods)');
    say(/\{ const ha=\$\('haddr'\); if\(ha\) ha\.textContent='📱 '\+sh\(S\.user,6,4\); \}\s*try\{ await loadRoles\(\); \}catch\(e\)\{\}\s*try\{ await refreshIB\(\); \}catch\(e\)\{\}/.test(conn),
      'настольное: после подключения телефона в шапке — 📱 адрес телефона, роли — для него');
  }
  // Снимки балансов для уведомлений — по адресу: смена кошелька (телефон, другой счёт) не даёт ложного «Списание»
  {
    say(html.includes("notifCheckGrowth('deposit','vault:'+String(S.user).toLowerCase()+':'+r.key")
      && html.includes("notifCheckGrowth('wallet','bal:'+String(S.user).toLowerCase()+':'+r.sym")
      && !/notifCheckGrowth\('(deposit|wallet)','(vault|bal):'\+r\./.test(html),
      'уведомления: снимок баланса и сейфа — для каждого адреса отдельно (нет ложного «Списание» при смене кошелька)');
  }

  // ── узлы Ethereum: мёртвый, занятый, отставший и лживый узел не мешают; отказ контракта виден до отправки ──
  {
    const { ethers } = require('../../desktop/node_modules/ethers');
    const words = cut('const ERRS={', '\nconst S={'), signer = cut('class SecureWalletSigner {', '\n}\n') + '\n}\n' + cut('const adrKey=', '\n') + '\n' + cut('class PhoneSigner extends SecureWalletSigner {', '\n}\n') + '\n}\n';
    const gasBig = cut('const GAS_BIG =', '\n');
    const make = (pool, window, S = {}, cdlg = async () => true, page = {}) => new Function('ethers', 'tl', 't', 'RPC_POOL', 'window', 'S', 'cdlg', 'NET_CHAIN', 'ETH_NET', 'createProvider', 'C', 'ABI', 'ERC20', 'lsGet', 'lsSet', '$', 'document', 'toast', 'setLH',
      many + words + cut('const netErr=', 'const soft=') + gasBig + '\n' + cut('let OP_NOW=null;', 'function showL(') + signer + 'return { setOp: (x) => { OP_NOW = x; }, SecureWalletSigner, PhoneSigner, perr, ERRS, mainNode, ethNodes, askNodes, ethFees, waitMined, swapNode, rpcBusy, RAW_TX };')(
      ethers, (ru) => ru, (k) => k, pool, window || {}, S, cdlg, { mainnet: 1n }, 'mainnet', S.make, { CONTRACT: '0x' + '33'.repeat(20), ANCR: '0x' + '44'.repeat(20) }, [], [],
      (k) => (page.ls || {})[k], (k, v) => { (page.ls = page.ls || {})[k] = v; }, () => ({ classList: { contains: () => page.busy !== false } }), { querySelector: () => page.modal || null }, (m) => (page.told = page.told || []).push(m), (h) => { page.link = h; });
    const nap = (ms) => new Promise((r) => setTimeout(r, ms)), never = () => new Promise(() => {});
    const sel = (n, a = '()') => ethers.id(n + a).slice(0, 10);
    const no = (d) => Object.assign(new Error('execution reverted (unknown custom error)'), { code: 'CALL_EXCEPTION', shortMessage: 'execution reverted (unknown custom error)', data: d, reason: null });
    const val = (x) => (x instanceof Error ? Promise.reject(x) : typeof x === 'function' ? x() : Promise.resolve(x));
    // узел: how = { gas, nonce, fee: [потолок, чаевые], sent: ответ на отправку, rc: квитанция }
    const node = (how = {}) => ({ got: [], estimateGas: () => val(how.gas ?? 100000n), getTransactionCount: (_a, tag) => val(typeof how.nonce === 'function' ? how.nonce(tag) : how.nonce ?? 7), getFeeData: () => val(how.fee instanceof Error || typeof how.fee === 'function' ? how.fee : { maxFeePerGas: (how.fee || [9n])[0], maxPriorityFeePerGas: (how.fee || [9n, 1n])[1] }),
      async send(m, [raw]) { this.got.push(raw); return val(how.sent ?? ethers.keccak256(raw)); }, getTransactionReceipt: () => val(how.rc ?? null), getTransaction: (h) => val(typeof how.tx === 'function' ? how.tx(h) : how.tx ?? null) });
    const key = new ethers.Wallet('0x' + '01'.repeat(32));
    const wallet = (signed) => ({ SecureWallet: { signTransaction: async (x) => { signed.push(x); return { signedTx: await key.signTransaction({ to: x.to, data: x.data, value: BigInt(x.value), chainId: 1, nonce: Number(x.nonce), gasLimit: BigInt(x.gasLimit), maxFeePerGas: BigInt(x.maxFeePerGas), maxPriorityFeePerGas: BigInt(x.maxPriorityFeePerGas), type: 2 }) }; } } });
    const run = async (hows, agree, page = {}) => {
      const signed = [], nodes = hows.map(node), asked = [];
      const P = make(nodes.map((p) => ({ p })), wallet(signed), {}, async (_t, x) => { asked.push(x); return typeof agree === 'function' ? agree(x) : agree !== false; }, page);
      let err = null, r = null; try { r = await new P.SecureWalletSigner({ avMain: true }, key.address).sendTransaction({ to: '0x' + '22'.repeat(20), data: '0x' }); } catch (e) { err = P.perr(e); }
      page.told = page.told || []; return { signed, err, nodes, r, x: signed[0] || {}, asked, page };
    };
    const lock = no(sel('VaultTimelocked')), out = new Error('timeout');
    let r = await run([{ gas: lock }, { gas: lock }, { gas: lock }]);
    say(!r.signed.length && /задержка вывода/.test(r.err) && /Операция не отправлена, газ не потрачен/.test(r.err), 'сейф ещё под задержкой: подпись не запрошена, причина названа, газ цел', r.err);
    r = await run([{ gas: no(sel('Locked')) }, {}]); say(r.x.gasLimit === '130000', 'один узел отстал или лжёт об отказе — второй его опровергает, операция уходит', JSON.stringify(r.signed));
    r = await run([{ gas: out }, { gas: no(sel('Locked')) }, { gas: out }]); say(!r.signed.length && /заморожен/.test(r.err), 'часть узлов молчит, ответивший называет отказ — не отправляем', r.err);
    r = await run([{ gas: out }, { gas: out }]); say(r.x.gasLimit === '350000', 'прогнать операцию негде — берётся обычный запас газа', r.err);
    // «Отмена» на окне ожидания: пока операция не подписана, она отменяет; позже — честный ответ, а не «отменено».
    {
      const said = [], el = { lcan: {}, ltit: {}, lmsg: {}, lhsh: { textContent: '' }, lov: { on: false, classList: { add: () => { el.lov.on = true; }, remove: () => { el.lov.on = false; } } } };
      const W = new Function('t', 'tl', '$', 'toast', 'log', 'perr', 'confirmTx', 'checkGas', 'apBlocked', 'waitMined', 'sh', 'E', 'C', 'S', 'txDetails', 'setTimeout', 'console',
        'let LOOK=null, LOOK_T=0, LOOK_UP=false, LOV_N=0; const pendTick=()=>{};\n' + cut('let OP_NOW=null;', 'async function txc(').split('\nfunction ').filter((x, i) => !i || /^(opGo|showL|hideL|setLH)\(/.test(x)).map((x, i) => (i ? 'function ' : '') + x.split('\n')[0] + (i ? '' : '\n')).join('\n') + '\n'
        + cut('async function txc(', '\n}\n') + '\n}\n' + cut('function loaderCancel(){', '\n}\n') + '\n}\nreturn { txc, loaderCancel, opGo, showL, now: () => OP_NOW };')(
        (k) => k, (ru) => ru, (k) => el[k], (m, kind) => said.push(kind + ':' + m), () => {}, (e) => e.message, async () => {}, async () => true, () => false, async () => ({ status: 1, blockNumber: 1 }), (x) => x, (x) => x, {}, {}, () => '', (f) => { f(); return 0; }, { error() {} });
      const net = [], gates = [], start = (id, where = 'net') => { let open; const gate = new Promise((ok) => { open = ok; }); gates.push(open);
        return W.txc(id, async () => { const op = W.now(); await gate; W.opGo(op, where); net.push(id); if (id === 'поздно') await new Promise((ok) => { gates.push(ok); }); return { hash: '0x1' }; }); };
      const tick = () => new Promise((ok) => setImmediate(ok));
      let a = start('рано'); await tick(); await tick(); const label = el.lcan.textContent; W.loaderCancel(); const shut = !el.lov.on; const b = start('следующая'); await tick(); await tick(); gates[0](); const ra = await a, stays = el.lov.on; gates[1](); const rb = await b;
      say(/Отмена/.test(label) && shut && ra === null && stays && rb && net.join() === 'следующая' && said.join() === 'warning:op_cancelled,success:следующая', '«Отмена» до подписи: операция не уходит в сеть, а окно и итог следующей не задеты', JSON.stringify([label, shut, ra, stays, net, said]));
      said.length = net.length = gates.length = 0; a = start('поздно'); await tick(); await tick(); gates[0](); await tick(); await tick(); const late = el.lcan.textContent; W.loaderCancel(); gates[1](); await a;
      say(late === 'loader_hide' && net.join() === 'поздно' && said.join() === 'warning:op_sent,success:поздно', '«Отмена» после подписи: сказано, что операция уже ушла, и показан её итог', JSON.stringify([late, net, said]));
      said.length = net.length = gates.length = 0; a = start('поздно', 'phone'); await tick(); await tick(); gates[0](); await tick(); await tick(); W.loaderCancel(); gates[1](); await a; const tel = said.join(); said.length = 0; W.showL('x'); W.loaderCancel();
      say(tel === 'warning:op_phone,success:поздно' && said.join() === 'info:l_hidden' && /Скрыть/.test(el.lcan.textContent), 'запрос уже на телефоне или идёт подключение — об отмене не говорится', JSON.stringify([tel, said, el.lcan.textContent]));
      const signed = [], asked = [], op = {}, P2 = make([{ p: node({ nonce: (tag) => (tag === 'pending' ? 8 : 7), gas: () => { op.off = true; return Promise.resolve(100000n); } }) }], wallet(signed), {}, async (q) => { asked.push(q); return true; }); P2.setOp(op); let e2 = null; try { await new P2.SecureWalletSigner({ avMain: true }, key.address).sendTransaction({ to: '0x' + '22'.repeat(20), data: '0x' }); } catch (e) { e2 = P2.perr(e); }
      say(!signed.length && !asked.length && !op.gone && e2 === 'Отменено', '«Отмена», нажатая, пока отвечает сеть: ни подписи, ни новых вопросов', JSON.stringify([signed.length, asked, op, e2]));
    }
    // Сверка с сетью видна, второе нажатие ничего не запускает; сроки — по времени сети.
    {
      const said = [], el = { lcan: {}, ltit: {}, lmsg: {}, lhsh: {}, lov: { on: false } }; el.lov.classList = { add: () => { el.lov.on = true; }, remove: () => { el.lov.on = false; }, contains: () => el.lov.on };
      let timers = [], clock = 1000; const tick = () => new Promise((ok) => setImmediate(ok)), late = async () => { const q = timers; timers = []; q.forEach((f) => f && f()); await tick(); };
      const one = (n) => cut('function ' + n + '(', '\n');
      const L = new Function('t', 'tl', '$', 'toast', 'setTimeout', 'clearTimeout', 'Date', 'document',
        cut('let OP_NOW=null;', '\nfunction opGo') + '\n' + cut('let LOOK=null,', 'function showL(') + one('showL') + '\n' + one('hideL') + '\n' + one('askBusy') + '\n' + cut('function loaderCancel(){', '\n}\n') + '\n}\nreturn { opPress, lookOff, lookOn, loaderCancel, showL };')(
        (k) => k, (ru) => ru, (k) => el[k], (m) => said.push(m), (f) => timers.push(f), (i) => { if (i) timers[i - 1] = null; }, { now: () => clock }, { querySelector: () => null });
      let done = [], open = []; const job = (id) => L.opPress(() => new Promise((ok) => open.push(() => { done.push(id); ok(id); })));
      let a = job('первая'); const quick = el.lov.on; await late(); const seen1 = el.lov.on && el.ltit.textContent === 'l_look'; job('вторая'); await tick(); const none = open.length; open[0](); await a;
      say(!quick && seen1 && none === 1 && !el.lov.on && done.join() === 'первая', 'нажатие видно через треть секунды; второе, пока идёт сверка, ничего не запускает; ответ пришёл — окно ушло', JSON.stringify([quick, seen1, none, el.lov.on, done]));
      done = []; open = []; a = job('быстрая'); open[0](); await a; await late(); say(!el.lov.on, 'сеть ответила сразу — окно не мелькает');
      open = []; a = job('скрытая'); await late(); L.loaderCancel(); const hid = !el.lov.on && said.join() === 'l_hide_look'; job('ещё раз'); await tick(); const back = el.lov.on && open.length === 1; open[0](); await a;
      say(hid && back && !el.lov.on, 'окно сверки скрыли и нажали снова — окно вернулось, вторая операция не началась', JSON.stringify([hid, back, open.length]));
      open = []; a = job('вопрос'); await late(); const op = L.lookOff(), gone = !el.lov.on; L.lookOn(op); await late(); const again = el.lov.on; open[0](); await a; L.lookOn(op); await late(); say(gone && again && !el.lov.on, 'открылся вопрос — окно сверки уходит, после ответа возвращается, после конца операции — нет', JSON.stringify([gone, again, el.lov.on]));
      open = []; a = job('зависла'); clock += 21000; const b = job('новая'); const two = open.length; open.forEach((f) => f()); await a; await b; say(two === 2, 'сеть молчит дольше двадцати секунд — нажать снова можно');
      const NC = (blocks, now, S = {}) => { const log = []; const f = new Function('S', 'askNodes', 'ethNodes', 'ethDown', 'Date', 'log', 't', 'toast', 'tl', 'ERRS', cut('function chainNow(){', '/* Подписи ещё нет') + 'return { netClock, chainNow, sigOld };')(S, async (list, job2, need) => { const out = []; for (const n of list) { try { out.push(await job2(n)); } catch (e) {} if (out.length === need) break; } return out; },
        () => blocks.map((b2) => ({ getBlock: async () => { if (b2 instanceof Error) throw b2; return b2 && { timestamp: b2 }; } })), () => new Error('узлы молчат'), { now: () => now * 1000 }, (x) => log.push(x), (k) => k, (m) => log.push(m), (ru) => ru, { SignatureExpired: ['истекла'] }); return { ...f, S, log }; };
      let c = NC([5000, 5001, 4999], 1000); await c.netClock(); say(c.chainNow() === 5000 && c.sigOld(5010) && !c.sigOld(8600), 'часы устройства отстали — сроки считаются по сети', c.chainNow());
      c = NC([1012, 1009, 1011], 1000); await c.netClock(); say(c.chainNow() === 1000 && c.S.tskew === 0, 'расхождение в секунды поправки не требует');
      c = NC([new Error('нет'), 99999999, null, 1001, 1002], 1000); await c.netClock(); say(c.chainNow() === 1000, 'один узел лжёт о времени, двое молчат — берём среднее из трёх ответов', c.chainNow());
      c = NC([new Error('нет')], 1000); await c.netClock(); say(c.chainNow() === 1000 && !c.S.tAt, 'сеть молчит — часы устройства, спросим снова');
      const src = cut('window.signOp=async function(op){', '\n};\n');
      say(/await Promise\.all\(\[[^\n]*netClock\(\)\.catch\(\(\)=>\{\}\)\]\);[\s\S]*const dl=chainNow\(\)\+\(op==='TransferVault'\?43200:3600\);/.test(src) && !/Date\.now\(\)\/1000/.test(html.replace(cut('function chainNow(){', '/* Срок подписи вышел'), '').replace('const now=Math.floor(Date.now()/1000), v={};', '')), 'срок подписи и все сроки на странице — по времени сети');
      say((html.match(/\bsigOld\(/g) || []).length === 2 && (html.match(/\bnoSig\(/g) || []).length === 2 && Object.entries({ dWd: 'Withdraw', dTr: 'TransferVault', dInitTr: 'InitSecureTransfer', dEC: 'EarlyClose', dRS: 'RecoverToSafe', dEA: 'EmergencyWithdraw', dRK: 'RotateAuthKeys', dTL: 'SetTimelock', dVL: 'SetVoluntaryLock' }).every(([n, op]) => cut(`window.${n}=`, '\n};\n').includes(`formOf('${op}')`)), 'просроченную подпись видно до отправки: так и сказано, а не «неверная сумма»');
    }
    // Кошелёк на телефоне: сеть читает программа, через свои узлы; обречённая операция до телефона не доходит.
    {
      const H = '0x' + 'ab'.repeat(32), via = async (hows, reply = H) => {
        const sent = [], nodes = hows.map(node), P = make(nodes.map((p) => ({ p }))), sg = new P.PhoneSigner({ avMain: true, pollingInterval: 3 }, key.address, { request: async (q) => { sent.push(q); if (reply instanceof Error) throw reply; return reply; } });
        let r = null, err = null; try { r = await sg.sendTransaction({ to: '0x' + '22'.repeat(20), data: '0x1234', value: 5n }); } catch (e) { err = P.perr(e); } return { sent, r, err, sg, P };
      };
      const seen = (h) => Promise.resolve({ hash: h, from: key.address.toLowerCase(), nonce: 9 });
      let v = await via([{ gas: out, tx: out }, { gas: 200000n, tx: seen }, { gas: 200000n }]), q = v.sent[0] || {}, a = (q.params || [])[0] || {};
      say(v.sent.length === 1 && q.method === 'eth_sendTransaction' && a.from === key.address && a.value === '0x5' && a.data === '0x1234' && BigInt(a.gas) === 260000n && v.r.nonce === 9, 'кошелёк телефона: первый узел умер — операция всё равно посчитана, ушла на телефон и найдена в сети', JSON.stringify([v.sent, v.err]));
      v = await via([{ gas: lock }, { gas: lock }]); say(!v.sent.length && /задержка вывода/.test(v.err), 'кошелёк телефона: операция, которую контракт отвергнет, на телефон не отправляется', v.err);
      v = await via([{ tx: (h) => Promise.resolve({ hash: h, from: '0x' + '99'.repeat(20), nonce: 1 }) }]); say(v.r && v.r.hash === H && v.r.nonce === Infinity && v.r.from === key.address, 'кошелёк телефона: узлы ещё не видят операцию или показывают чужую — ждём итога по её номеру', JSON.stringify(v.err));
      const words = []; for (const e of ['User rejected the request.', 'Request expired. Please try again.', "No matching key. session topic doesn't exist: 1", 'Failed to publish custom payload, please try again. id:1 tag:1108']) words.push((await via([{}], new Error(e))).err);
      say(words.every((x) => /[а-я]/.test(x) && !/[a-z]{4}/.test(x)) && /не ушла ли операция/.test(words[1]) && (await via([{}], 'ok')).err === 'wc_nohash', 'кошелёк телефона: отказ, молчание и обрыв связи названы понятными словами', words.join(' ▸ '));
      const td = { name: 'X', version: '1', chainId: 1, verifyingContract: '0x' + '33'.repeat(20) }, ty = { M: [{ name: 'a', type: 'uint256' }, { name: 'to', type: 'address' }] }, ms = { a: 10n ** 20n, to: key.address };
      v = await via([{}]); await v.sg.signTypedData(td, ty, ms); const body = JSON.parse(v.sent.at(-1).params[1]);
      say(v.sent.at(-1).method === 'eth_signTypedData_v4' && body.message.a === '100000000000000000000' && body.primaryType === 'M' && v.sg.connect({ avMain: true }) instanceof v.P.PhoneSigner && /takeWallet\(user, node, new PhoneSigner\(node, user, \{ request:q=>wcdAsk\(prov,q\) \}\), 'wc'\);/.test(html), 'кошелёк телефона: подпись уходит на телефон целиком; смена узла кошелёк не теряет', JSON.stringify(body));
    }
    const gw = 10n ** 9n, fees = (x) => `${BigInt(x.maxFeePerGas || 0)} ${BigInt(x.maxPriorityFeePerGas || 0)}`;
    r = await run([{ fee: [5000n * gw, 4000n * gw] }, { fee: [9n * gw, gw] }, { fee: [10n * gw, 2n * gw] }]);
    say(fees(r.x) === '10001000000 2000000000' && !r.asked.length, 'лживый узел назвал плату в сотни раз выше — берётся средняя из трёх', fees(r.x));
    r = await run([{ fee: [1n, 1n] }, { fee: [9n * gw, gw] }, { fee: [10n * gw, 2n * gw] }]); say(fees(r.x) === '9001000000 1000000000', 'лживый узел назвал плату в копейку — операция всё равно не застрянет', fees(r.x));
    r = await run([{ fee: [12n * gw, 3n * gw] }, { fee: [9n * gw, gw] }]); say(fees(r.x) === '12001000000 1000000000', 'ответили двое — потолок больший, чаевые меньшие', fees(r.x));
    r = await run([{ fee: [gw, 0n] }]); say(fees(r.x) === '1001000000 1000000', 'нулевых чаевых не бывает: операцию с ними берут не все', fees(r.x));
    r = await run([{ fee: [5000n * gw, 4000n * gw] }], false); say(!r.signed.length && r.asked.length === 1 && /Отменено/.test(r.err), 'узел один и плата необычно велика — программа переспрашивает, отказ останавливает', `${r.asked.length} ${r.err}`);
    r = await run([{ nonce: 57 }, {}, {}]); say(r.x.nonce === '7', 'чужой номер операции от одного узла не принимается', r.x.nonce);
    r = await run([{ nonce: 6 }, { nonce: 7 }]); say(r.x.nonce === '7', 'из двух номеров берётся больший: один узел просто отстал', r.x.nonce);
    // прежняя операция ещё ждёт в сети
    const queue = { nonce: (tag) => Promise.resolve(tag === 'pending' ? 9 : 7), fee: [2n * gw, gw] };
    r = await run([queue, queue, queue], false); say(!r.signed.length && r.asked.join() === 'tx_q' && /Отменено/.test(r.err), 'прежняя операция застряла: новая не встаёт молча за ней в очередь, программа спрашивает', `${r.asked} ${r.err}`);
    r = await run([queue, queue, queue], true, { ls: { 'av-last-tx': [key.address, 7, 50n * gw, 3n * gw].join() } });
    say(r.x.nonce === '7' && fees(r.x) === '100000000000 6000000000', 'согласие — новая идёт с номером прежней и платой вдвое больше той', `${r.x.nonce} ${fees(r.x)}`);
    r = await run([queue, queue, queue], true, { ls: { 'av-last-tx': ['0xДругой', 7, 50n * gw, 3n * gw].join() } }); say(r.x.nonce === '7' && fees(r.x) === '4002000000 2000000000', 'чья прежняя операция — неизвестно: плата вдвое больше нынешней', fees(r.x));
    r = await run([{}, {}, {}], true, { ls: { 'av-last-tx': [key.address, 7, 50n * gw, 3n * gw].join() } }); say(r.asked.join() === 'tx_q' && r.x.nonce === '7' && fees(r.x) === '100000000000 6000000000', 'узлы забыли ждущую операцию — программа помнит её сама и спрашивает', `${r.asked} ${r.x.nonce}`);
    r = await run([{}, {}, {}], true, { ls: { 'av-last-tx': [key.address, 6, 50n * gw, 3n * gw].join() } }); say(!r.asked.length && r.x.nonce === '7', 'прежняя операция уже прошла — вопроса нет', String(r.asked));
    r = await run([queue, { nonce: 9 }, { nonce: 9 }]); say(r.x.nonce === '9' && !r.asked.length, 'один узел отстал, а операция уже прошла — лишнего вопроса нет', `${r.x.nonce} ${r.asked}`);
    { const dear = Object.assign(new Error('replacement fee too low'), { code: 'REPLACEMENT_UNDERPRICED' }); let k = 0;
      const how = { fee: [2n * gw, 1000n], sent: () => (++k < 3 ? Promise.reject(dear) : new Promise(() => {})) }; r = await run([how], (x) => k < 2 || x !== 'tx_more');
      say(r.signed.length === 2 && r.x.nonce === r.signed[1].nonce && BigInt(r.signed[1].maxPriorityFeePerGas) === 100000000n && r.asked.join() === 'tx_more,tx_more' && /Прежняя операция ещё ждёт/.test(r.err), 'сеть просит больше за замену — вопрос с суммой, отказ называет причину', `${r.signed.length} ${r.asked} ${r.err}`); }
    r = await run([{}], true, {}); say(r.page.ls['av-last-tx'] === [key.address, 7, r.x.maxFeePerGas, r.x.maxPriorityFeePerGas].join(), 'плата отправленной операции запоминается');
    { const t0 = Date.now(); r = await run([{ gas: never, nonce: never, fee: never, sent: never }, {}, {}]); say(r.signed.length === 1 && !!r.r && Date.now() - t0 < 75, 'молчащий узел не держит подпись и отправку', `${Date.now() - t0} мс ${r.err || ''}`); }
    r = await run([{ sent: () => Promise.resolve('0x' + '00'.repeat(32)) }, { sent: new Error('could not coalesce error (error={ "code": -32000, "message": "already known" })') }]);
    say(r.nodes.every((n) => n.got.length === 1) && !!r.r && r.r.hash === ethers.keccak256(r.nodes[0].got[0]), 'операция уходит всем узлам; «уже знаю» — тоже успех, чужой хеш — нет', r.err);
    r = await run([{ sent: out }, { sent: Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }) }]); say(!r.r && /Не хватает ETH/.test(r.err) && r.page.ls['av-last-tx'] === '', 'не принял никто — названа причина, а не обрыв связи; ждать нечего', r.err);
    // ответ на отправку потерялся: операция могла уйти
    const E_ = (code, m) => Object.assign(new Error(m || code), { code }), lost = [{ sent: out }, { sent: E_('SERVER_ERROR', 'server response 500') }, { sent: new TypeError('Failed to fetch') }];
    r = await run(lost); say(!!r.r && !r.err && r.page.told.join() === 'tx_unsure' && r.r.hash === ethers.keccak256(r.nodes[0].got[0]) && r.page.ls['av-last-tx'].startsWith(`${key.address},7,`), 'на отправку не ответил никто — не «повторите», а «возможно, принята», и программа ждёт ту же операцию', `${r.err} ${r.page.told}`);
    r = await run([...lost, { sent: E_('NONCE_EXPIRED') }]); say(!!r.r && r.page.told.join() === 'tx_unsure', 'номер уже занят, остальные молчат — может быть, занят ею самой: ждём итога', r.err);
    r = await run([{ sent: E_('NONCE_EXPIRED', 'nonce has already been used') }, { sent: E_('UNKNOWN_ERROR', 'could not coalesce error') }]); say(!r.r && /уже приняла другую/.test(r.err) && !r.page.told.length, 'ответили все, и все отказали — операция не ушла, причина названа', r.err);
    r = await run([{ sent: Object.assign(E_('UNKNOWN_ERROR', 'could not coalesce error'), { error: { code: -32000, message: 'max fee per gas less than block base fee: address 0x1' } }) }]); say(/Газ подорожал/.test(r.err), 'причина, которую библиотека не узнала, показана человеку понятно', r.err);

    // главный узел: переход на живой
    const good = (v) => ({ p: { n: 0, async _send(q) { this.n++; return [].concat(q).map((x) => ({ id: x.id, result: v })); } } });
    const sick = (f) => ({ p: { n: 0, _send() { this.n++; return f(); } } });
    const via = async (pool) => { pool.forEach((x, i) => { x.url = `http://n${i}`; }); const P = make(pool), m = P.mainNode(pool, 1n); try { return { r: (await m._send({ id: 1 }))[0], m, P }; } catch (e) { return { err: e.message, m, P }; } };
    let a = sick(() => Promise.reject(new Error('server response 500'))), b = good('0x1'), pool = [a, b]; let v = await via(pool);
    say(v.r && v.r.result === '0x1' && pool[0] === b && pool[1] === a && v.m.avMain, 'главный узел умер — ответил следующий, мёртвый встал в конец'); await v.m._send({ id: 2 }); say(a.p.n === 1 && b.p.n === 2, 'к мёртвому узлу больше не ходим');
    v = await via([sick(never), good('0x2')]); say(v.r && v.r.result === '0x2', 'главный узел завис — через срок ответил следующий');
    v = await via([sick(async () => [{ id: 1, error: { code: -32005, message: 'daily request limit' } }]), good('0x3')]); say(v.r && v.r.result === '0x3', 'лимит запросов у главного узла — отвечает следующий');
    { const c = good('0x4'); v = await via([sick(async () => [{ id: 1, error: { code: 3, message: 'execution reverted: quota' } }]), c]); say(v.r && v.r.error && c.p.n === 0, 'отказ контракта — это ответ, а не поломка узла: другого не спрашиваем'); }
    v = await via([sick(async () => []), good('0x5')]); say(v.r && v.r.result === '0x5', 'узел ответил не на все вопросы — спрашиваем следующий');
    v = await via([sick(() => Promise.reject(new Error('раз'))), sick(() => Promise.reject(new Error('два')))]); say(v.err === 'два', 'не ответил ни один узел — честная ошибка', v.err);
    { const w = [good(1), good(2)], P = make(w), other = {}; say(P.ethNodes({ avMain: true }).length === 2 && P.ethNodes(other)[0] === other && P.ethNodes(other).length === 3, 'в сверке главный узел программы не считается отдельным; кошелёк браузера — считается'); }

    // ожидание блока
    const rc = (h, st = 1) => ({ hash: '0x1', blockHash: h, status: st });
    const raw = await key.signTransaction({ to: '0x' + '22'.repeat(20), data: '0x', value: 0n, chainId: 1, nonce: 7, gasLimit: 100000n, maxFeePerGas: 4n * gw, maxPriorityFeePerGas: gw, type: 2 });
    const wait_ = async (hows, o = {}) => {
      const page = o.page || {}, S = { prov: { avMain: true, pollingInterval: 5 } }, nodes = hows.map(node), signed = [], asked = [], P = make(nodes.map((p) => ({ p })), wallet(signed), S, async (_t, x) => { asked.push(x); return o.agree !== false; }, page);
      S.sign = new P.SecureWalletSigner(S.prov, key.address); let done = null, err = null; if (o.tx) P.RAW_TX.set(o.tx.hash, { raw, sure: !o.lost });
      const job = P.waitMined(o.tx || { hash: '0x1', nonce: 7, from: key.address }).then((x) => { done = x; }, (e) => { err = e.message; }); await nap(70); const early = done; await Promise.race([job, nap(o.ms || 400)]); return { early, done, err, nodes, signed, asked, page };
    };
    let w = await wait_([{ rc: rc('A') }, { rc: rc('A') }, {}], { page: { ls: { 'av-last-tx': 'x,7,1,1' } } }); say(w.early && w.early.blockHash === 'A' && w.page.ls['av-last-tx'] === '', 'два узла видят операцию в одном блоке — готово, она больше не ждёт', JSON.stringify(w.page));
    w = await wait_([{ rc: rc('A') }, { rc: rc('A') }], { page: { ls: { 'av-last-tx': 'x,8,1,1' } } }); say(w.early && w.page.ls['av-last-tx'] === 'x,8,1,1', 'запись о следующей операции при этом цела');
    w = await wait_([{ rc: rc('ложь') }, {}, {}]); say(!w.early && w.done, 'один узел говорит «готово», остальные нет — ждём подтверждения, а не верим сразу');
    w = await wait_([{ rc: rc('A', 0) }, { rc: rc('A', 0) }]); say(w.early && w.early.status === 0, 'отклонённая операция — исход тоже по двум узлам');
    w = await wait_([{}, { rc: rc('B') }, { rc: rc('B') }]); say(w.early && w.early.blockHash === 'B', 'отставший главный узел не держит экран ожидания');
    w = await wait_([{ nonce: 8 }, { nonce: 8 }, {}]); say(w.err === 'tx_replaced', 'номер занят другой операцией — ожидание кончается честным ответом', w.err);
    w = await wait_([{ nonce: 8 }, {}, {}], { ms: 100 }); say(!w.err && !w.done, 'об этом говорит один узел — ждём дальше', w.err);
    const stuck = () => new ethers.ContractTransactionResponse(new ethers.Interface([]), {}, new ethers.TransactionResponse(ethers.Transaction.from(raw), {}));
    w = await wait_([{ fee: [30n * gw, gw] }, { fee: [30n * gw, gw] }], { tx: stuck(), ms: 125 });
    say(w.asked.join() === 'fee_up' && w.signed.length === 1 && w.signed[0].nonce === '7' && fees(w.signed[0]) === '30001000000 2000000000' && w.page.link === ethers.keccak256(w.nodes[0].got.at(-1)), 'операция застряла — предложена та же с тем же номером и большей платой', `${w.asked} ${JSON.stringify(w.signed)}`);
    say(w.nodes[1].got.includes(raw), 'застрявшая операция время от времени уходит узлам снова');
    { const often = async (lost) => (await wait_([{}, {}], { tx: stuck(), page: { busy: false }, ms: 60, lost })).nodes[0].got.length, a1 = await often(false), a2 = await often(true); say(a2 >= 1 && a2 <= a1 + 1, 'неизвестно, ушла ли операция, — она отдаётся снова сразу, а принятая — изредка', `${a1} ${a2}`); }
    w = await wait_([{}, {}], { tx: stuck(), agree: false, ms: 500 }); say(w.asked.length === 1 && !w.signed.length && !w.done, 'отказ от большей платы — больше не спрашиваем, ждём дальше', String(w.asked));
    w = await wait_([{}, {}], { tx: stuck(), page: { busy: false }, ms: 250 }); say(!w.asked.length, 'окно ожидания закрыто — вопросов нет');
    w = await wait_([{}, {}], { tx: stuck(), page: { modal: {} }, ms: 250 }); say(!w.asked.length, 'открыт другой вопрос — свой не поверх него');
    { let fast = false; const seen = (h) => (fast ? { ...rc('C'), hash: h } : null), S = { prov: { avMain: true, pollingInterval: 5 } }, page = {}, signed = [], pool = [0, 1].map(() => ({ p: node({}) }));
      pool.forEach((x) => { x.p.getTransactionReceipt = async (h) => (h === '0xновая' || h !== stuck().hash ? seen(h) : null); });
      const P = make(pool, wallet(signed), S, async () => true, page); S.sign = new P.SecureWalletSigner(S.prov, key.address); P.RAW_TX.set(stuck().hash, { raw, sure: true }); const job = P.waitMined(stuck()); await nap(170); fast = true; const x = await Promise.race([job, nap(300)]);
      say(signed.length >= 1 && x && x.hash === page.link, 'сеть приняла операцию с большей платой — ожидание кончается ею', `${signed.length} ${x && x.hash}`); }

    // смена узла: подпись переезжает вместе с ним
    { const fresh = { avMain: true, id: 'новый' }, S = { make: async () => fresh }, P = make([], {}, S); S.sign = new P.SecureWalletSigner({ avMain: true, id: 'старый' }, key.address, 'owner'); S.prov = S.sign.provider; await P.swapNode();
      say(S.prov === fresh && S.sign.provider === fresh && S.sign.walletId === 'owner' && S.vlt.runner === S.sign, 'новый узел получает и подпись: контракт больше не держится за мёртвый'); }

    const P = make([], {}); say(P.perr(no(sel('ERC20InsufficientAllowance', '(address,uint256,uint256)') + '00'.repeat(96))) === P.ERRS.ERC20InsufficientAllowance[0] && P.perr(no('0x12345678')) === 'Контракт отклонил операцию' && P.perr({ code: 'CALL_EXCEPTION', reason: 'require(false)', data: '0x', message: 'execution reverted' }) === 'Контракт отклонил операцию' && P.perr({ info: { error: { data: sel('BadSignature') } }, message: 'x' }) === P.ERRS.BadSignature[0], 'отказ узнаётся по коду ошибки, незнакомый — без технических слов');
    const all = ['BadVaultId', 'NotActive', 'ZeroAddress', 'InvalidAddress', 'Locked', 'ContractPaused', 'TokenNotSupported', 'DepositBelowMinimum', 'InvalidAmount', 'InvalidLevel', 'VaultLimitReached', 'TimelockTooLong', 'LockTooLong', 'AmountExceedsUint120', 'NoEmergencySet', 'TransferNotPending', 'TransferExpired',
      'TransferAlreadyExists', 'NotTransferRecipient', 'NotTransferSender', 'TransferStillValid', 'TransferNotFound', 'SignatureExpired', 'BadSignature', 'BadAuthKey', 'EmergencyAlreadySet', 'NoGlobalEmergencyChange', 'EmergencyTimelockNotExpired', 'VaultTimelocked'];
    const dumb = all.filter((n) => !P.ERRS[n] || P.perr(no(sel(n))) !== P.ERRS[n][0] || P.ERRS[n].length !== 3); say(!dumb.length, 'каждый отказ контракта, доступный пользователю, объяснён на трёх языках', dumb.join());
  }

  // ── состояние сейфа одной строкой: заморозка видна и после конца задержки ──
  {
    const vTl = new Function('t', 'fd', 'const chainNow=()=>Math.floor(Date.now()/1000);' + cut('function vTlText(v){', '\n}\n') + '\n}\nreturn vTlText;')((k) => ({ hm_ice_until: 'лёд {d}', hm_tl_until: 'закрыт {d}', hm_tl_open: 'открыт' })[k], (x) => `@${x}`);
    const now = Math.floor(Date.now() / 1000), day = 86400, at = (age, hours, ice) => vTl({ depositedAt: now - age, timelockHours: hours, voluntaryLockUntil: ice });
    say(at(10 * day, 72, now + 5 * day) === `лёд @${now + 5 * day}`, 'задержка давно прошла, но сейф заморожен — показана дата заморозки, а не «уже открыт»', at(10 * day, 72, now + 5 * day));
    say(at(0, 72, now + day) === `закрыт @${now + 3 * day}` && at(0, 72, 0) === `закрыт @${now + 3 * day}`, 'задержка кончится позже заморозки — показана задержка');
    say(at(10 * day, 72, now - day) === 'открыт' && at(10 * day, 0, 0) === 'открыт', 'оба срока вышли — сейф открыт');
  }

  // ── разрешение токена: USDT не даёт заменить ненулевое разрешение другим ──
  {
    const src = cut('async function apprTk(tk,a,w){', '\n}\n') + '\n}\n';
    const run = async (have, w, usdt, agree = () => true) => {
      const sent = []; let now = have;
      const erc = { allowance: async () => now, approve: Object.assign(async (_c, v) => { sent.push(v); now = v; return {}; }, { staticCall: async (_c, v, o) => { if (!o || o.from !== 'я') throw new Error('проверка не от имени кошелька'); if (usdt && v !== 0n && now !== 0n) throw Object.assign(new Error('revert'), { code: 'CALL_EXCEPTION', data: '0x' }); if (usdt === null) throw Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: null, info: { error: { message: 'Too Many Requests' } } }); return true; } }) };
      const f = new Function('ethers', 'ERC20', 'S', 'C', 'tl', 't', 'txc', 'txDetails', revertRule + src + 'return apprTk;')({ Contract: function () { return erc; } }, [], { user: 'я' }, { CONTRACT: 'сейф' }, (ru) => ru, (k) => k, async (n, p) => (agree(n) ? (await p(), {}) : null), (x) => x);
      return { r: await f({ address: 'x', symbol: 'T' }, '1', w), sent: sent.join() };
    };
    const got = await Promise.all([run(0n, 5n, true), run(5n, 5n, true), run(9n, 5n, false), run(3n, 5n, true), run(3n, 5n, false), run(3n, 5n, true, (n) => !/Сброс/.test(n)), run(3n, 5n, null)]);
    say(got.map((x) => `${!!x.r}:${x.sent}`).join(' ') === 'true:5 true: true: true:0,5 true:5 false: true:5', 'разрешение: выданного хватает — не просим; USDT — сначала сброс; отказ от сброса останавливает; занятый узел сброса не требует', got.map((x) => `${!!x.r}:${x.sent}`).join(' '));
  }

  // ── адрес перед глазами: целиком, с отметкой «знаком / новый / похож на подмену» ──
  if (html.includes('const adrKey=')) {
    const { ethers } = require('../../desktop/node_modules/ethers');
    const A = (x) => ethers.getAddress('0x' + x), OWN = A('1111'.repeat(9) + 'aaaa'), MAIN = A('2222'.repeat(9) + 'bbbb'), REC = A('3333'.repeat(9) + 'cccc'), EM = A('4444'.repeat(9) + 'dddd'), OLD = A('5e5f' + '0123'.repeat(8) + 'eabc');
    const FAKE = A('5e5f' + '9876'.repeat(8) + 'eabc'), NEW = A('77ab'.repeat(10)), BTC = 'bc1q' + 'w508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', RES = 'bc1q' + 'ar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', BFAKE = 'bc1q' + 'ar0zzzz7xfkvy5l643lydnw9re59gtzzwf5mdq';
    const CON = A('6666'.repeat(10)), TOKEN = A('8888'.repeat(9) + 'eeee');
    const lab = {}; for (const m of html.matchAll(/^\s*(ad_\w+):\{ru:"([^"]*)",en:"([^"]*)",zh:"([^"]*)"\},?$/gm)) lab[m[1]] = [m[2], m[3], m[4]];
    say(['ad_own', 'ad_used', 'ad_new', 'ad_nokey', 'ad_nosum', 'ad_like', 'ad_emkey', 'ad_sink'].every((k) => lab[k] && lab[k].every(Boolean) && !/[а-яё]/i.test(lab[k][1] + lab[k][2])) && lab.ad_like.every((x) => x.includes('{n}')), 'отметки у адреса — на трёх языках', Object.keys(lab).join());
    const mk = (o = {}) => {
      const st = o.store || {}, on = {};
      const f = new Function('ethers', 'S', 'UW', 'C', 'allTokens', 'lsGet', 'lsSet', 't', 'tl', 'E', 'window', 'document', 'txDetails', 'tokByAddr',
        "const NETSFX='';" + cut('const adrKey=', 'async function txc(name,p,details){') + 'return { adrKey, adrOk, adrFake, adrUse, adrUsed, adrNote, adrText, adrSink, adrHint, emOwn };')(
        ethers, { user: OWN, em: EM }, { bal: { receive: BTC }, mainnet: true }, { CONTRACT: CON }, () => ({ T: { address: TOKEN } }), (k, d) => (k in st ? st[k] : d), (k, v) => { st[k] = v; }, (k) => k, (ru) => ru, E,
        o.web ? {} : { SecureWallet: { listWallets: o.list || (async () => ({ wallets: [{ walletId: 'owner', address: OWN }, { walletId: 'main', address: MAIN }, { walletId: 'recovery', address: REC }] })) }, SecureVault: { reserveAddress: async ({ coin }) => ({ address: coin === 'btc' ? RES : null }) } },
        { addEventListener: (n, h) => { on[n] = h; }, createElement: () => ({ dataset: {}, classList: { contains: (c) => c === 'adrh' }, innerHTML: '' }) }, () => '', () => null);
      return { ...f, st, on };
    };
    const text = (h) => h.replace(/<[^>]+>/g, ''), red = (h) => (h.match(/<b>/g) || []).length;
    const strange = await mk().adrNote(EM);
    const p = mk(); p.adrUse(OLD); p.adrUse(RES.toUpperCase()); p.emOwn({ em: EM.toLowerCase() });
    say(/ad_new/.test(strange) && !/✓/.test(strange), 'аварийный адрес из сети, которого человек не признал своим, знакомым не считается', text(strange));
    const n = {}; for (const [k, a, kind] of [['own', OWN], ['main', MAIN, 'key'], ['rec', REC.toLowerCase(), 'key'], ['em', EM], ['old', OLD], ['btc', BTC], ['res', RES], ['neu', NEW], ['key', NEW, 'key'], ['fake', FAKE], ['bfake', BFAKE.toUpperCase()], ['low', NEW.toLowerCase()], ['emMain', MAIN, 'em'], ['emRec', REC, 'em'], ['emNew', NEW, 'em']]) n[k] = await p.adrNote(a, kind);
    say(text(n.own).startsWith(OWN) && text(n.neu).startsWith(NEW) && text(n.btc).startsWith(BTC) && text(n.fake).startsWith(FAKE), 'адрес показан целиком, ни один знак не пропущен', text(n.own));
    say(/✓ ad_own/.test(n.own) && /✓ key_main/.test(n.main) && /✓ key_backup/.test(n.rec) && /✓ nav_reserve/.test(n.em) && /✓ ad_used/.test(n.old) && /✓ ad_own/.test(n.btc) && /✓ nav_reserve/.test(n.res), 'знакомые адреса названы: свой, ключи, аварийный, уже использованный — и в BTC', JSON.stringify([n.main, n.res].map(text)));
    say(/ad_new/.test(n.neu) && !/✓/.test(n.neu) && /ad_nokey/.test(n.key) && !/ad_new/.test(n.key), 'незнакомый адрес — «новый», незнакомый ключ — «проверьте, что его фраза у вас»');
    const diff = [...OLD.toLowerCase()].filter((c, i) => c !== FAKE.toLowerCase()[i]).length;
    say(/ad_like/.test(n.fake) && !/✓|ad_new/.test(n.fake) && text(n.fake).includes(OLD.toLowerCase()) && red(n.fake) === diff * 2 && diff > 20, 'начало и конец как у знакомого, середина чужая — тревога, чужие знаки красные, рядом знакомый адрес', `${red(n.fake)} из ${diff * 2}`);
    say(/ad_like/.test(n.bfake) && text(n.bfake).includes(RES), 'то же для адреса Bitcoin, в любом регистре', text(n.bfake));
    p.adrUse(FAKE); const twice = await p.adrNote(FAKE); say(/ad_like/.test(twice) && !/✓/.test(twice), 'на поддельный уже отправляли — тревога остаётся', text(twice));
    const typo = (i) => OLD.slice(0, i) + (OLD[i] === '1' ? '2' : '1') + OLD.slice(i + 1);
    say([2, 20, 41].every((i) => p.adrFake(OLD, typo(i))) && !p.adrFake(OLD, OLD.toLowerCase()) && !p.adrFake(OLD, NEW) && !p.adrFake(OLD, BTC), 'опечатка в одном знаке замечена; тот же адрес другими буквами и чужой вид адреса — не подделка');
    say(/ad_emkey/.test(n.emMain) && !/✓/.test(n.emMain) && /ad_emkey/.test(n.emRec) && /ad_new/.test(n.emNew) && !/ad_emkey/.test(n.main), 'аварийный адрес из ключей этой же программы — предупреждение');
    say(/ad_nosum/.test(n.low) && !/ad_nosum/.test(n.neu + n.rec + n.btc), 'адрес без контрольной суммы — сказано, что опечатку не видно');
    say(p.adrSink(CON.toLowerCase()) && p.adrSink(TOKEN) && !p.adrSink(NEW) && !p.adrSink(OWN), 'контракт сейфов и контракт токена узнаются в любом регистре');
    const q = mk(); for (let i = 0; i < 130; i++) q.adrUse('0x' + String(i).padStart(40, '0')); q.adrUse('0x' + String(129).padStart(40, '0'));
    say(q.adrUsed().length === 100 && new Set(q.adrUsed()).size === 100 && q.adrUsed()[0].endsWith('129') && mk({ store: { 'av-rcp': '{"x":1}' } }).adrUsed().length === 0 && mk({ store: { 'av-rcp': '[1,"' + 'a'.repeat(200) + '","ok"]' } }).adrUsed().join() === 'ok', 'память получателей: сто последних, без повторов; испорченная запись не мешает');
    say(!/<img/.test(p.adrText('<img src=x>')) && /&lt;/.test(p.adrText('<img src=x>')), 'адрес не может стать разметкой');
    say(p.adrOk(OLD) && p.adrOk(BTC) && p.adrOk('LcHKkJbKJbKJbKJbKJbKJbKJbKJbKJbKJb') && !p.adrOk(OLD.slice(0, 41)) && !p.adrOk('') && !/ad_nokey/.test(await mk({ web: true }).adrNote(NEW, 'key')), 'подсказка — только у законченного адреса; на сайте о ключах приложения не говорится');
    // Подсказка под полем: поздний ответ о прежнем адресе не перекрывает новый; поле в строке с кнопкой — подсказка под строкой.
    let slow; const h = mk({ list: () => new Promise((r) => { slow ? r({ wallets: [] }) : (slow = r); }) }), row = { classList: { contains: (c) => c === 'flex' }, nextElementSibling: null, after(x) { this.nextElementSibling = x; } };
    const inp = { value: OWN, dataset: { adr: '' }, parentElement: row }, first = h.adrHint(inp); inp.value = NEW; await h.adrHint(inp); slow({ wallets: [] }); await first;
    const seen = row.nextElementSibling && row.nextElementSibling.innerHTML; inp.value = '0x12'; await h.adrHint(inp);
    say(/ad_new/.test(seen) && text(seen).startsWith(NEW) && row.nextElementSibling.innerHTML === '' && typeof h.on.input === 'function', 'подсказка под полем следует за последним вводом и исчезает у неполного адреса', text(String(seen)));
    const fields = ['wto', 'stto', 'tto', 'eto', 'eat', 'uw-to'].every((i) => html.includes(`id="${i}" data-adr class=`)) && ['stnm', 'stnr', 'tnm', 'tnr', 'rm', 'rr'].every((i) => html.includes(`id="${i}" data-adr="key" class=`)) && ['ge-a', 'ge2', 'emn'].every((i) => html.includes(`id="${i}" data-adr="em" class=`));
    const asks = [...html.matchAll(/cdlg\([^\n]*/g)].map((m) => m[0]).filter((x) => /[(]sh\(|\{sh\(/.test(x));
    say(fields && !asks.length && (html.match(/await adrBox\(/g) || []).length >= 14, 'поля адресов отмечены, в вопросах нет ни одного сокращённого адреса', asks[0]);

    // Вывод из сейфа: на контракт — отказ до вопроса; в вопросе получатель целиком; удачный получатель запомнен.
    for (const [name, src, ids, op] of [['обычный', 'window.dWd=', { wa: '2', wto: NEW, wdl: '9999999999', wsg: '0x1' }, 'Withdraw'], ['экстренный', 'window.dEA=', { eat: NEW, ead: '9999999999', eas: '0x1' }, 'EmergencyWithdraw']]) {
      const q = [], tst = [], mem = [], calls = [], w = { op }, data = {}, dst = name === 'обычный' ? 'wto' : 'eat', v = { withdrawFromVault: async (...a) => calls.push(a[2]), emergencyWithdrawToAny: async (...a) => calls.push(a[1]) };
      new Function('ethers', 'S', 'C', '$', 'window', 't', 'tl', 'E', 'toast', 'allTokens', 'UW', 'lsGet', 'lsSet', 'document', 'txDetails', 'tokByAddr', 'cdlg', 'txc', 'doneGo', 'readEm', cut('function chainNow(){', '\n') + '\n' + cut('const adrKey=', 'async function txc(name,p,details){') + cut('const emNo=', '\n') + '\n' + pays + forms + 'window.mark=()=>{ const c=SIGN_CFG[window.op]; $(c.sig).dataset.paramsHash=sigMark(S.user,S.vid,c.build().msg||{}); };' + cut(src, '\n};\n') + '\n};')(
        ethers, { user: OWN, vid: 1n, vlt: v, vd: { dec: 18, sym: 'X', amount: 10n ** 20n } }, { CONTRACT: CON }, (i) => (i === 'page' ? 'раздел' : i in ids ? { value: ids[i], dataset: data[i] = data[i] || {} } : null), w, (k) => k, (ru) => ru, E, (m) => tst.push(m), () => ({ T: { address: TOKEN } }), {}, () => '[]', (k, x) => mem.push(x), { addEventListener() {} }, txDetails, () => null,
        async (a, b) => { q.push(text(b)); return true; }, async (n, go) => { await go(); return { status: 1 }; }, async () => {}, async () => ({ em: EM }));
      const { mark, op: _op, ...rest } = w, f = Object.values(rest)[0]; mark(); await f('1'); for (const x of [CON.toLowerCase(), TOKEN]) { ids[dst] = x; await f('1'); }
      say(calls.join() === NEW && q.length === 1 && q[0].includes(NEW) && tst.filter((x) => x === 'ad_sink').length === 2 && mem.join().includes(NEW.toLowerCase()), `${name} вывод: получатель в вопросе целиком и запомнен; на контракт сейфов или токена — отказ`, JSON.stringify([calls, q, tst]));
      const [sg, dl] = name === 'обычный' ? ['wsg', 'wdl'] : ['eas', 'ead'], keep = ids[sg]; ids[dst] = NEW; tst.length = 0; ids[sg] = ''; await f('1'); ids[sg] = keep; ids[dl] = '1000'; await f('1'); ids[dst] = ''; await f('1');
      say(calls.length === 1 && q.length === 1 && tst.join() === 't_need_sig,срок,t_fill_all', `${name} вывод: нет подписи — «сначала шаг 1», срок вышел — «подпишите заново», пустое поле — «заполните»`, tst.join());
    }

    // Чужой перевод во время вопроса: ничего не всплывает поверх адреса и суммы, событие ждёт под колокольчиком.
    const pop = [], list = [], note = (open) => new Function('notifEnabled', 'notifGet', 'notifSave', 'notifBadge', 'toast', 'incomingPopup', 'trBeep', '$', 'document', cut('function notify(kind, title, text, key){', '\n}\n') + '\n}\nreturn notify;')(
      () => true, () => list, (l) => pop.push(`запись ${l.length}`), () => {}, () => pop.push('сообщение'), () => pop.push('окно'), () => {}, () => null, { querySelector: (q) => (open && q === '.mbg.show' ? {} : null) });
    note(true)('wallet', 'a', 'b', '1'); note(false)('wallet', 'a', 'b', '2');
    const layer = (re) => Number((html.match(re) || [])[1]), mbg = layer(/\.mbg\{[^}]*z-index:(\d+)/);
    say(pop.join() === 'запись 1,запись 2,сообщение,окно' && layer(/top:70px;transform:translateX\(-50%\);z-index:(\d+)/) < mbg && layer(/bottom:52px;z-index:(\d+)/) < mbg, 'поступление во время вопроса не закрывает его: событие записано, поверх ничего не всплыло', pop.join());

    // Простой перевод: на контракт нельзя, прежний токен вместо нового не уйдёт, получатель виден в окне и запоминается.
    const sent = [], shown = [], toasts = [], used = [], el = { etk: { value: '__custom' }, ecust: { value: TOKEN }, eto: { value: NEW }, ea: { value: '1.5' }, ebal: {}, ecustwrap: { style: {} } }, S = { user: OWN, prov: { getBalance: async () => 10n ** 20n }, sign: { sendTransaction: async (x) => { sent.push(['ETH', x.to, x.value]); return {}; } } };
    const T2 = A('9999'.repeat(10)), tok = { [TOKEN]: 6, [T2]: 18 };
    const make = (win) => new Function('ethers', 'S', 'C', '$', 'window', 't', 'tl', 'E', 'toast', 'log', 'allTokens', 'UW', 'lsGet', 'lsSet', 'document', 'txDetails', 'tokByAddr', 'txc', 'ethFees', 'refreshIB', 'ERC20', 'tr', 'fu', 'const ercCustLoad=()=>window.ercCustLoad(), checkBalance=async()=>window.poor!==true;' + cut('const amtOf=', '\n') + '\n' + cut('const adrKey=', 'async function txc(name,p,details){') + cut('let ERC_TOK=', '/* ================================================================\n   EIP-712 SIGN BUILDER') + 'return () => ERC_TOK;')(
      { ...ethers, Contract: function (a) { this.decimals = async () => { if (!(a in tok)) throw new Error('не токен'); return tok[a]; }; this.symbol = async () => 'T' + a.slice(2, 4); this.balanceOf = async () => 0n; this.transfer = async (to, w) => { sent.push([a, to, w]); return {}; }; } }, S, { CONTRACT: CON }, (i) => el[i], win,
      (k) => k, (ru) => ru, E, (m) => toasts.push(m), () => {}, () => ({ USDC: { address: TOKEN, decimals: 6, symbol: 'USDC' } }), {}, () => '[]', (k, v) => used.push(v), { addEventListener() {} }, txDetails, () => null, async (name, go, det) => { shown.push(det); await go(); return { status: 1 }; }, async () => ({ maxFee: 1n }), async () => {}, [], String, String);
    const W = {}; make(W);
    await W.ercTokChg(); await W.ercCustLoad(); el.ecust.value = T2; await W.dErc();
    say(sent.length === 1 && sent[0][0] === T2 && sent[0][2] === 15n * 10n ** 17n && text(shown[0]).includes(NEW) && text(shown[0]).includes(T2) && used.join().includes(NEW.toLowerCase()), 'сменили адрес токена и сразу нажали «Отправить» — уходит новый токен со своими знаками; в окне получатель и адрес токена целиком', JSON.stringify(sent.map(String)));
    el.ecust.value = A('abab'.repeat(10)); await W.dErc(); say(sent.length === 1 && toasts.includes('t_need_tok'), 'новый токен не прочитан — прежний вместо него не отправляется', JSON.stringify(sent.map(String)));
    toasts.length = 0; el.ecust.value = T2; for (const x of [CON, TOKEN, T2.toLowerCase()]) { el.eto.value = x; await W.dErc(); } const three = toasts.filter((x) => x === 'ad_sink').length;
    el.etk.value = '__eth'; await W.ercTokChg(); el.eto.value = CON; await W.dErc(); const four = toasts.filter((x) => x === 'ad_sink').length; el.eto.value = TOKEN; await W.dErc();
    say(three === 3 && four === 4 && sent.length === 2 && sent[1][0] === 'ETH' && sent[1][1] === TOKEN, 'токен на контракт сейфов, на чужой и на свой контракт — отказ; ETH на контракт сейфов — отказ, ETH на контракт WETH — можно', JSON.stringify([toasts, sent.map(String)]));
  }

  // ── сторож аварийного адреса: вор с одним кошельком назначает свой адрес и ждёт 7 дней ──
  {
    const { ethers } = require('../../desktop/node_modules/ethers'), Z = '0x' + '0'.repeat(40), A = (x) => ethers.getAddress('0x' + x);
    const ME = A('1111'.repeat(9) + 'aaaa'), OLD = A('5e5f' + '0123'.repeat(8) + 'eabc'), NEW = A('77ab'.repeat(10)), LIKE = A('5e5f' + '9876'.repeat(8) + 'eabc'), MAIN = A('2222'.repeat(9) + 'bbbb'), B = A('6666'.repeat(10));
    const lab = {}; for (const m of html.matchAll(/^\s*(ew_\w+):\{ru:"([^"]*)",en:"([^"]*)",zh:"([^"]*)"\},?$/gm)) lab[m[1]] = [m[2], m[3], m[4]];
    say(Object.keys(lab).length === 21 && Object.values(lab).every((x) => x.every(Boolean) && !/[а-яё]/i.test(x[1] + x[2])) && ['ew_plan'].every((k) => lab[k].every((x) => x.includes('{date}'))) && ['ew_done_no', 'ew_notyours'].every((k) => lab[k].every((x) => x.includes('{any}'))), 'тексты тревоги — на трёх языках', Object.keys(lab).join());
    // Каждое сообщение ведёт к одному верному шагу: новый кошелёк, обычный вывод за 0,5 %, не на прежний кошелёк, фразы не вводить.
    const every = (keys, re) => keys.every((k) => re.every((r, i) => r.test(lab[k][i]))), both = ['ew_plan_no', 'ew_done_no'];
    say(every(both, [/новый кошелёк/, /new wallet/, /新钱包/]) && every(both, [/обычный вывод основным ключом, комиссия 0,5 %/, /normal withdrawal with the main key, 0\.5% fee/, /用主密钥进行普通提款，手续费 0\.5%/])
      && every(both, [/На прежний кошелёк не выводите/, /Do not withdraw to the old wallet/, /不要提取到旧钱包/]) && every(both, [/Фразы никому не говорите и нигде не вводите/, /do not type them anywhere/, /不要在任何地方输入/])
      && lab.ew_plan_no.every((x) => x.includes('{date}')) && /_no`\)\.replace\('\{any\}',t\('em_any_short'\)\)\.replace\('\{date\}',fd\(a\.at\)\)/.test(html), 'тревога говорит один верный шаг: новый кошелёк, обычный вывод за 0,5 %, не на прежний, фразы не вводить; срок назван', JSON.stringify(both.map((k) => lab[k][0])));
    { const calm = {}; for (const m of html.matchAll(/^\s*(net_down|t_no_net|eth_down):\{ru:"([^"]*)",en:"([^"]*)",zh:"([^"]*)"\},?$/gm)) calm[m[1]] = [m[2], m[3], m[4]];
      const all = [...Object.values(lab), ...Object.values(calm)];
      say(Object.keys(calm).length === 3 && Object.values(calm).every((x) => /На деньги это не влияет|Сбой связи на деньги не влияет/.test(x[0]) && /does not affect your money/.test(x[1]) && /不影响您的资金|不会影响您的资金/.test(x[2])), 'сбой связи: сразу сказано, что на деньги он не влияет', JSON.stringify(calm));
      say(all.every((x) => !/рабоч|revault|программ|[А-ЯЁ]{4,}/.test(x[0]) && !/everyday|revault|\b[A-Z]{4,}\b/.test(x[1]) && !/日常|revault|程序/.test(x[2]) && !/!/.test(x.join(''))), 'тревоги без крика и старых слов', all.flat().filter((x) => /рабоч|revault|программ|!|everyday|日常|程序/.test(x)).join(' | ')); }
    // Форма вывода: пока тревога не снята, нынешний кошелёк сама не подставляет, а вписали его — переспрашивает.
    { const mkW = (al, yes) => { const q = [], S = { user: ME, emAl: al, lang: 'ru' }, F = new Function('S', 'cdlg', 't', 'tip', 'E', 'adrKey', 'const chainNow=()=>1000;' + cut('const emBad=()=>', '\n') + '\n' + cut('const emHere=async to=>', '\n') + '\n' + cut('function wdFrm(v){', '\n}\n') + '\n}\nreturn {emBad,emHere,wdFrm};')(S, async (ti) => { q.push(ti); return yes; }, (k) => k, () => '', (x) => String(x), (a) => String(a).toLowerCase()); return { ...F, q }; };
      const calm = mkW(null, false), first = mkW({ kind: 'first' }, false), plan = mkW({ kind: 'plan' }, false), done = mkW({ kind: 'done' }, true), form = (w) => w.wdFrm({ id: 1n, sym: 'USDT' });
      say([calm, first].every((w) => form(w).includes(`value="${ME}"`) && !form(w).includes('wd_alarm')) && [plan, done].every((w) => !form(w).includes(ME) && form(w).includes('wd_alarm')), 'тревога — форма вывода не подставляет нынешний кошелёк и объясняет почему; без тревоги всё как обычно');
      const r = [await calm.emHere(ME), await first.emHere(ME), await plan.emHere(NEW), await plan.emHere(ME.toLowerCase()), await done.emHere(ME)];
      say(r.join() === 'true,true,true,false,true' && !calm.q.length && !first.q.length && plan.q.join() === 'wd_same_t' && done.q.join() === 'wd_same_t', 'вывод на нынешний кошелёк при тревоге — только после прямого «да»; на другой адрес вопроса нет', JSON.stringify([r, plan.q, done.q]));
      const sg = cut('window.signOp=async function(op){', '\n};\n'), i = sg.indexOf('!await emHere(built.msg.to)) return;'); say(i > 0 && /\/\^\(Withdraw\|EmergencyWithdraw\)\$\/\.test\(op\)/.test(sg.slice(i - 60, i)) && i < sg.indexOf('getVaultAuth'), 'переспрос стоит до чтения ключей и подписи, для обоих выводов на свой адрес'); }
    const down = Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }), text = (h) => String(h).replace(/<[^>]+>/g, '');
    // nodes — ответы узлов: [действующий адрес, назначенный на замену, с какого времени] или 'нет' (узел молчит).
    const mk = (nodes, o = {}) => {
      const st = o.store || {}, marks = [], el = { emw: { innerHTML: '', classList: { on: true, toggle(c, v) { this.on = v; } }, scrollIntoView() { log.push('к тревоге'); } } }, log = [], bell = [], alarms = [], guard = [], asked = [], W = { SecureUi: { alarm: (k) => alarms.push(k) }, EthGuard: { set: (x) => guard.push(x) } };
      const S = { user: ME, prov: { avMain: true }, em: OLD, hasEm: true, emAl: null }, net = { nodes, ids: [3n, 0n], yes: true, high: () => 100 };
      S.vlt = {};          // о своём аварийном адресе один (главный) узел не спрашивают
      const C2 = { ...ethers, getAddress: ethers.getAddress, Contract: function (_a, _b, p) { const x = () => { const v = net.nodes[p.n]; if (v === 'нет') throw down; return v; }; this.globalEmergency = async () => x()[0]; this.globalEmergencyChange = async () => [x()[1], BigInt(x()[2] || 0)]; } };
      const f = new Function('ethers', 'S', 'C', 'ABI', '$', 'window', 't', 'tl', 'E', 'lsGet', 'lsSet', 'fd', 'notify', 'toast', 'cdlg', 'ethNodes', 'AV_NET', 'vaultTokens', 'NETSFX', 'UW', 'allTokens', 'document', 'txDetails', 'tokByAddr', 'route', 'txc', 'perr', 'wcwRead', 'ensureRpcPool', 'doneGo',
        revertRule + `const RPC_CUT_MS=${o.cut || 400}, RPC_LATE_MS=20, hmGo=(k,w)=>route(k+" "+w);` + cut('function cutAt(job, ms){', '\n}\n') + '\n}\n' + cut('async function askNodes(', '\n}\n') + '\n}\n' + cut('const adrKey=', 'async function txc(name,p,details){') + cut('const netErr=', 'async function ldV(retry=0){') + cut('async function emNext(){', '/* ====')
        + 'return { emWatch, emSure, emTo, emMine, emOwn, emBar, emShow, opEm, opHtml, adrNote };')(
        C2, S, { CONTRACT: B }, [], (i) => el[i] || null, W, (k) => (lab[k] ? lab[k][0] : k), (ru) => ru, E, (k, d) => (k in st ? st[k] : d), (k, v) => { st[k] = v; }, (x) => `дата${x}`, (...a) => bell.push(a), (m) => log.push(m), async (a, b) => { asked.push(text(b)); return net.yes; },
        () => net.nodes.map((_, n) => ({ n, getBlockNumber: async () => net.high(n) })), o.test ? 'test' : 'main', () => ({ X: { address: 'x' }, Y: { address: 'y' } }), '', {}, () => ({}), { addEventListener() {}, querySelectorAll: (q) => (q === '[data-em-now]' ? marks : []) }, (r) => JSON.stringify(r), () => null, (r) => log.push('в ' + r), async (n, go) => { await go(); log.push('отправлено ' + n); return o.sent === false ? null : {}; }, (e) => e.message, async () => { S.prov = { avMain: true }; }, async () => { net.pool = 1; }, async (rc, r) => { if (rc) log.push('готово, в ' + r); });
      S.vlt.activeVaultIdByToken = async (u, a) => { if (net.nodes.every((n) => n === 'нет')) throw down; return net.ids[a === 'x' ? 0 : 1]; };
      const sent = []; for (const m of ['confirmGlobalEmergencyChange', 'cancelGlobalEmergencyChange']) S.vlt[m] = async () => sent.push(m);
      return { ...f, W, S, st, marks, el: el.emw, log, bell, alarms, guard, asked, net, sent, run: async (n) => { if (n) net.nodes = n; await f.emWatch(); return S.emAl && S.emAl.kind; } };
    };
    const all = (...x) => [x, x, x], calm = [OLD, Z, 0], theft = [OLD, NEW, 1900], mine = { 'av-em': JSON.stringify({ [ME.toLowerCase()]: { em: OLD.toLowerCase() } }) }, own = () => ({ ...mine });

    // первое знакомство: чей адрес — спрашиваем один раз
    let p = mk(all(...calm)); const k1 = await p.run(), h1 = p.el.innerHTML;
    say(k1 === 'first' && text(h1).includes(OLD) && /emYes\(\)/.test(h1) && /emAlien\(\)/.test(h1) && !p.bell.length && !p.alarms.length && p.el.classList.on === false, 'новое устройство: программа показывает аварийный адрес целиком и спрашивает, ваш ли он; без сирены', text(h1));
    await p.W.emYes(); const k2 = await p.run(); say(k2 === null && p.el.innerHTML === '' && p.el.classList.on === true && !p.asked.length, '«Да, мой» — вопроса больше нет');
    p = mk(all(...calm)); await p.run(); await p.W.emAlien(); const k3 = await p.run(); say(k3 === 'done' && /ew|взломан/.test(text(p.el.innerHTML)) && p.alarms.join() === 'done', '«Нет, не мой» — тревога, и она остаётся', text(p.el.innerHTML));
    p = mk(all(Z, Z, 0)); say(await p.run() === null && await p.emSure(), 'адрес ещё не задан — спрашивать не о чем');

    // вор назначил смену
    p = mk(all(...theft), { store: own() }); const k4 = await p.run(), h4 = text(p.el.innerHTML);
    say(k4 === 'plan' && h4.includes(OLD) && h4.includes(NEW) && h4.includes('дата1900') && ['emOut()', "route('em')", 'dCXC()', 'emYes()'].every((x) => p.el.innerHTML.includes(`data-click="${x}"`)), 'смену назначили не здесь — тревога: оба адреса целиком, срок, «Вывести деньги», «Отменить смену», «Это я»', h4);
    p.el.innerHTML += '<!--под пальцем-->'; await p.run(); await p.run(); say(/под пальцем/.test(p.el.innerHTML) && p.alarms.join() === 'plan' && new Set(p.bell.map((x) => x[3])).size === 1 && p.bell[0][0] === 'warn' && /дата1900/.test(p.bell[0][2]), 'повторные проверки не перерисовывают кнопки и не включают сирену заново', JSON.stringify([p.alarms, p.bell.length]));
    say(await p.emSure() === false && p.log.includes(lab.ew_stop[0]) && p.log.includes('к тревоге'), 'пока человек не ответил, новых денег в сейф не кладём', JSON.stringify(p.log));
    p.net.yes = false; await p.W.emYes(); const no = await p.run(); p.net.yes = true; await p.W.emYes(); const yes = await p.run(); say(no === 'plan' && yes === null && p.asked.every((x) => x.includes(NEW)) && await p.emSure(), '«Это я» переспрашивает с полным адресом; «Отмена» тревогу не снимает', JSON.stringify([no, yes, p.asked]));
    const k5 = await p.run(all(OLD, B, 2500)); say(k5 === 'plan' && text(p.el.innerHTML).includes(B), 'вор заменил мою смену своей — тревога снова');
    p = mk(all(...theft), { store: own() }); await p.run(); await p.W.emYes(); const k6 = await p.run(all(NEW, Z, 0)); say(k6 === null && p.emMine().em === NEW.toLowerCase() && p.emMine().next === '' && await p.run(all(OLD, Z, 0)) === 'done', 'моя смена состоялась — тишина, и новый адрес запомнен; вернули старый без меня — тревога');
    p = mk(all(OLD, LIKE, 1900), { store: own() }); await p.run(); say((p.el.innerHTML.match(/<b>/g) || []).length > 20, 'назначенный адрес похож на прежний — чужие знаки красные');
    p = mk(all(NEW, Z, 0), { store: own() }); const k7 = await p.run(), h7 = text(p.el.innerHTML); say(k7 === 'done' && h7.includes(OLD) && h7.includes(NEW) && !/dCXC/.test(p.el.innerHTML) && p.alarms.join() === 'done', 'адрес уже сменили — тревога с прежним и новым адресом', h7);

    say(await mk(all(NEW, B, 2500), { store: own() }).run() === 'done' && await mk(all(NEW, B, 2500)).run() === 'plan', 'адрес уже чужой, и назначен ещё один — важнее первое: совет «на прежний аварийный» отдал бы деньги вору');
    for (const junk of ['[1]', '{"x":', '"a"', JSON.stringify({ [ME.toLowerCase()]: 5 }), JSON.stringify({ [ME.toLowerCase()]: { em: 'x', next: 7, bad: null } })]) { const k = await mk(all(...theft), { store: { 'av-em': junk } }).run(); if (k !== 'plan') say(false, `испорченная память устройства выключила тревогу: ${junk}`, String(k)); }
    p = mk(all(...calm), { store: own() }); const spot = { outerHTML: '' }; p.marks.push(spot); await p.run(); const green = spot.outerHTML; await p.run(all(NEW, Z, 0)); const redd = spot.outerHTML;
    say(text(green).includes(OLD) && /#22c55e/.test(green) && text(redd).includes(NEW) && /#ef4444/.test(redd) && text(p.emShow('—')) === '—' && text(p.emShow(Z)) === '—' && /data-em-now/.test(p.emShow('—')) && (html.match(/\$\{emShow\(em\)\}/g) || []).length === 2, 'адрес сменился, пока раздел открыт, — раздел показывает новый красным, набранное в полях цело', redd);
    p = mk(all(NEW, Z, 0), { store: own() }); p.S.selTok = 'Y'; await p.W.emOut(); p.net.ids = [0n, 0n]; await p.W.emOut(); p.net.ids = [5n, 6n]; await p.W.emOut(); say(p.log.join() === 'в X withdraw,в Y withdraw,в Y withdraw', '«Вывести деньги» открывает вывод того токена, в котором сейф есть', p.log.join());

    // узлы: один молчит, один лжёт
    const lie = async (n, store = own()) => mk(n, { store }).run();
    say(await lie([calm, theft, theft]) === 'plan' && await lie([theft, calm, calm]) === null && await lie([calm, theft]) === 'plan' && await lie([calm, theft, [NEW, Z, 0]]) === 'done' && await lie(['нет', theft, theft]) === 'plan' && await lie(['нет', 'нет', theft]) === 'plan', 'один узел не скроет смену и не выдумает её; двое разошлись — верим тревожному; молчащий узел не мешает');
    p = mk(all(...theft), { store: own() }); await p.run(); p.net.nodes = ['нет', 'нет', 'нет']; await p.emWatch().catch(() => {}); say(p.S.emAl && p.S.emAl.kind === 'plan' && p.el.innerHTML !== '' && await p.emSure() === false, 'сеть пропала — тревога не гаснет');

    // телефон: фоновому сторожу — чей кошелёк, что признано своим и сколько сейфов
    p = mk(all(...calm), { store: own() }); await p.run(); const g1 = p.guard.pop(); p = mk(all(...theft), { store: own() }); await p.run(); await p.W.emYes(); await p.run(); const g2 = p.guard.pop();
    p = mk(all(NEW, Z, 0), { store: own() }); await p.run(); const g3 = p.guard.pop(); p = mk(all(...calm)); await p.run(); const g4 = p.guard.pop(); await p.W.emAlien(); await p.run(); const g5 = p.guard.pop();
    const o = OLD.toLowerCase(), u = ME.toLowerCase(); say(JSON.stringify([g1, g2, g3, g4, g5]) === JSON.stringify([{ user: u, em: o, next: '', vaults: 1 }, { user: u, em: o, next: NEW.toLowerCase(), vaults: 1 }, { user: u, em: o, next: '', vaults: 1 }, { user: u, em: o, next: '', vaults: 1 }, { user: u, em: '', next: '', vaults: 1 }]), 'фоновому сторожу телефона передано то, что человек признал своим', JSON.stringify([g1, g2, g3, g4, g5]));
    p = mk(all(...calm), { store: own(), test: true }); await p.run(); say(!p.guard.length, 'тренировочная сеть фоновому сторожу не передаётся');

    // куда уйдут деньги: адрес целиком; не признанный своим — с предупреждением
    const err = (q) => q.then(() => '', (e) => e.message);
    p = mk(all(...calm), { store: own() }); const t1 = await p.emTo(); p.net.nodes = all(Z, Z, 0); const t3 = await err(p.emTo()); p.net.nodes = all(NEW, Z, 0); const t4 = await err(p.emTo()), seen4 = text(p.el.innerHTML);
    p = mk(all(...calm)); const t2 = await p.emTo(); p.emOwn({ bad: OLD.toLowerCase() }); const t5 = await err(p.emTo());
    say(text(t1).includes(OLD) && !/ncd/.test(t1) && text(t2).includes(OLD) && /ncd/.test(t2) && t3 === 't_need_emerg', 'аварийный вывод показывает адрес целиком; ещё не признанный своим — с предупреждением; не задан — отказ', text(t2));
    say(t4 === lab.ew_stop[0] && t5 === lab.ew_stop[0] && seen4.includes(NEW) && seen4.includes(OLD) && p.log.includes('к тревоге'), 'адрес сменили без человека или он сказал «не мой» — аварийного вывода нет, вместо него тревога', `${t4} | ${t5}`);
    for (const f of ['dPanic', 'dRS']) { const b = cut(`window.${f}=async function(vid){`, '\n};\n'); say(/try\{to=await emTo\(\);\}/.test(b) && b.indexOf('emTo()') < b.indexOf('cdlg(') && /cdlg\([^\n]*to/.test(b), `${f}: адрес прочитан до вопроса и показан в нём`); }
    say(['window.doOpen=async function(){', 'window.dDep=async function(vid){', 'window.trAccept=async function(id){'].every((f) => { const b = cut(f, '\n};\n'); return /if\(!await emSure\(\)\) return;/.test(b) && b.indexOf('emSure()') < b.indexOf('await txc('); }), 'открыть, пополнить и принять сейф можно только с понятным аварийным адресом');

    // применить и отменить смену: какой адрес — видно
    p = mk(all(OLD, NEW, 5), { store: own() }); await p.W.dCEC(); const c1 = p.asked.pop(), m1 = p.emMine(); p = mk(all(OLD, NEW, 5), { store: own() }); await p.run(); await p.W.dCXC(); const c2 = p.asked.pop(), m2 = p.emMine();
    say(c1.includes(NEW) && m1.em === NEW.toLowerCase() && c2.includes(NEW) && c2.includes(OLD) && m2.em === OLD.toLowerCase() && m2.next === '' && p.sent.join() === 'cancelGlobalEmergencyChange', 'применить или отменить смену: адреса в вопросе целиком, ответ запомнен', JSON.stringify([c1, c2, m1, m2]));
    p = mk(all(OLD, NEW, 5), { store: own(), sent: false }); await p.W.dCEC(); say(p.emMine().em === OLD.toLowerCase(), 'операция не прошла — своим новый адрес не записан');
    p = mk(all(OLD, Z, 0), { store: own() }); await p.W.dCEC(); await p.W.dCXC(); say(!p.asked.length && !p.sent.length && p.log.filter((x) => x === lab.ew_none[0]).length === 2 && p.log.includes('в emgr'), 'смены уже нет — программа говорит об этом, а не молчит', p.log.join());
    // главный узел отстал или лжёт: отменить смену можно всё равно, а аварийный вывод на чужой адрес не пройдёт
    p = mk([calm, theft, theft], { store: own() }); await p.run(); await p.W.dCXC(); const c3 = p.asked.pop() || ''; p.net.nodes = [calm, [NEW, Z, 0], [NEW, Z, 0]]; const t6 = await err(p.emTo());
    say(p.sent.join() === 'cancelGlobalEmergencyChange' && c3.includes(NEW) && t6 === lab.ew_stop[0] && p.net.pool === 1, 'первый узел отстал или лжёт — «Отменить смену» работает, вывод на подменённый адрес не предлагается', `${p.sent} ${t6}`);
    p = mk(['нет', 'нет', 'нет'], { store: own() }); await p.W.dCXC(); say(!p.sent.length && p.log.join() === 'eth_down', 'узлы молчат — так и сказано', p.log.join());
    { const late = [100, 100, 100], seen = []; p = mk([[OLD, NEW, 5], calm, calm], { store: own(), cut: 3000 }); p.S.mined = { n: 101, at: Date.now() }; p.net.high = (n) => { seen.push(n); return n ? late[n]++ : 101; }; const k = await p.run(); p.S.mined.at -= 121000; const before = seen.length; await p.run();
      p = mk(all(...calm), { store: own() }); p.net.high = () => 100; p.S.mined = { n: 101, at: Date.now() }; const none = await err(p.emWatch()); say(k === null && seen.filter((n) => n === 1).length > 1 && seen.length === before && none === 'eth_down', 'узел, не видевший нашей последней операции, отвечает только когда догонит; через две минуты об этом больше не спрашивают', JSON.stringify([k, seen, none])); }
    say(!/S\.vlt\.globalEmergency(Change)?\(S\.user/.test(html) && /S\.mined=\{ n:Number\(rc&&rc\.blockNumber\)/.test(cut('async function txc(name,p,details){', '\n}\n')), 'свой аварийный адрес нигде не читается у одного узла');
    // Главный узел отстал и смены вора не видит, а остальные видят: кнопка отмены обязана сработать.
    p = mk([[OLD, Z, 0], [OLD, NEW, 5], [OLD, NEW, 5]], { store: own() }); const lag = await p.run(); await p.W.dCXC();
    say(lag === 'plan' && p.asked.length === 1 && p.asked[0].includes(NEW) && p.sent.join() === 'cancelGlobalEmergencyChange', 'один отставший узел не выключает кнопку «Отменить смену»', JSON.stringify([lag, p.asked, p.sent]));
    // Адрес уже сменил вор, а главный узел отстал и называет прежний: аварийный вывод отдал бы деньги вору.
    p = mk([[OLD, Z, 0], [NEW, Z, 0], [NEW, Z, 0]], { store: own() }); const late = await err(p.emTo());
    say(late === lab.ew_stop[0] && text(p.el.innerHTML).includes(NEW), 'аварийный вывод не верит одному отставшему узлу', JSON.stringify(late));
    const q9 = text(await p.opHtml('panicWithdraw', [['vaultId', 'uint256', 1n]], () => null)); say(q9.includes(NEW) && !q9.includes(OLD), 'и в запросе с компьютера назван адрес, который возьмёт контракт', q9);
    // Узел выдумал другой адрес смены: в вопросе «применить» — тот, что назвали двое.
    p = mk([[OLD, LIKE, 5], [OLD, NEW, 5], [OLD, NEW, 5]], { store: own() }); await p.W.dCEC(); say(p.asked.length === 1 && p.asked[0].includes(NEW) && !p.asked[0].includes(LIKE), 'какой адрес вступит в силу, один узел не подменит', JSON.stringify(p.asked));
    // Пока человек думал, смена исчезла: тревога гаснет, а не остаётся с кнопкой, которая ничего не делает.
    p = mk(all(OLD, NEW, 5), { store: own() }); await p.run(); p.net.nodes = all(OLD, Z, 0); await p.W.dCXC(); say(!p.sent.length && p.S.emAl === null && !/dCXC/.test(p.el.innerHTML), 'смены больше нет — полоса тревоги гаснет', p.el.innerHTML.slice(0, 200));

    // подпись и запрос с компьютера: адрес, которого операция не называет
    p = mk(all(OLD, NEW, 5), { store: own() }); const q = {}; for (const f of ['RecoverToSafe', 'panicWithdraw', 'openVault', 'confirmGlobalEmergencyChange', 'Withdraw', 'rotateAuthKeys']) q[f] = text(await p.opHtml(f, [['vaultId', 'uint256', 1n]], () => null));
    say(['RecoverToSafe', 'panicWithdraw', 'openVault'].every((f) => q[f].includes(OLD)) && q.confirmGlobalEmergencyChange.includes(NEW) && !q.Withdraw.includes(OLD) && !q.rotateAuthKeys.includes(OLD), 'в окне подписи и запроса с компьютера виден аварийный адрес, который возьмёт контракт', JSON.stringify(q));
    p.net.nodes = ['нет', 'нет', 'нет']; const dark = text(await p.opHtml('panicWithdraw', [['vaultId', 'uint256', 1n]], () => null)), calmly = text(await p.opHtml('Withdraw', [['vaultId', 'uint256', 1n]], () => null)); p.net.nodes = all(...calm); p.S.prov = null; const alone = text(await p.opHtml('panicWithdraw', [['vaultId', 'uint256', 1n]], () => null));
    say(dark.includes(lab.ew_unread[0]) && !calmly.includes(lab.ew_unread[0]) && alone.includes(OLD) && !alone.includes(lab.ew_unread[0]), 'адрес прочитать не удалось — окно подписи прямо говорит, что не видно, куда уйдут деньги', dark);
    const re = cut('async function refreshIB(retry=0){', '\n}\n'); say(/await emWatch\(\);/.test(re) && /setInterval\(\(\)=>\{if\(S\.user\)refreshIB\(\);\},30000\)/.test(html), 'сторож смотрит при входе и каждые полминуты, при любом способе входа');
    say(cut('async function wcdTake(prov){', '\n}\n').includes('trPollStart();') && /forget\(\);/.test(cut('function disco(quiet){', '\n}\n')) && /S\.emAl=[^;]*null; [^\n]*emBar\(\);/.test(cut('function forget(){', '\n}\n')) && /applyI18n\(\); emBar\(\);/.test(html) && (html.match(/emOwn\(\{em:adrKey\(a\)\}\)/g) || []).length === 2 && /if\(rc\)\{emOwn\(\{next:adrKey\(a\)\}\)/.test(html), 'заданный здесь адрес сразу признан своим; выход гасит тревогу, смена языка её переводит; входящие сейфы видны и с кошельком телефона');
  }

  // ── быстрый переход: раздел, дождавшийся сети позже, не ложится поверх открытого после него ──
  {
    const src = revertRule + cut('const netErr=', 'const ethDown=') + "const netCard=()=>'НЕТ СЕТИ';" + cut('function blank(){', '\n}\nfunction route') + '\n}\n' + cut('function route(name){', '\n}\n') + '\n}\nreturn route;', boxes = [], St = { user: '0xПЕРВЫЙ' };
    let now = null; const node = () => { const n = { innerHTML: '', cloneNode: () => node(), replaceWith: (x) => { now = x; } }; boxes.push(n); return n; };
    now = node(); let slow, broken;
    const ROUTES = {
      home: async () => { const p = now; await new Promise((r) => { slow = r; }); p.innerHTML = 'ГЛАВНАЯ'; }, em: async () => { await new Promise((_, r) => { broken = r; }); },
      open: async () => { const p = now; await 0; p.innerHTML = 'ОТКРЫТЬ'; }, bad: async () => { throw new Error('поломка'); }, off: async () => { throw new Error('timeout'); },
      ops: async () => { const p = now, who = St.user; await new Promise((r) => { slow = r; }); if (St.user !== who) throw new Error('BadVaultId'); p.innerHTML = `СЕЙФ ${St.user}`; }, set: async () => { const p = now, who = St.user; await new Promise((r) => { slow = r; }); p.innerHTML = `СЕЙФ ${who}`; },
    };
    const go = new Function('S', 'document', 'ROUTES', 'rHome', '$', 'tl', 'E', 'console', src)(St, { body: { classList: { toggle() {} } }, querySelectorAll: () => [] }, ROUTES, ROUTES.home, () => now, (x) => x, String, { error: (e) => { St.loud = e.message; } });
    const tick = () => new Promise((r) => setTimeout(r, 5));
    go('home'); go('em'); go('open'); await tick(); slow(); broken(new Error('поздний сбой')); await tick();
    say(now.innerHTML === 'ОТКРЫТЬ' && boxes.some((b) => b.innerHTML === 'ГЛАВНАЯ'), 'быстрый переход: ни поздний прошлый раздел, ни его поздняя ошибка не перекрывают открытый сейчас', now.innerHTML);
    go('bad'); await tick(); say(/Ошибка/.test(now.innerHTML) && /поломка/.test(now.innerHTML), 'сбой открытого раздела виден на его месте', now.innerHTML);
    St.vid = 9n; St.vd = {}; go('open'); say(St.vid === 0n && St.vd === null, 'новый раздел начинает без чужого номера сейфа'); await tick();
    { const init = cut('  const shut=()=>', 'el.dataset.r);};});') + 'el.dataset.r);};});', st = new Set(['open', 'show']), items = [{ dataset: { r: 'ops' } }], went = []; new Function('$', 'document', 'route', init)(() => ({ classList: { remove: (c) => st.delete(c) } }), { querySelectorAll: () => items }, (r) => went.push(r)); items[0].onclick(); say(went.join() === 'ops' && !st.size && /\$\('sbb'\)\.onclick=shut;/.test(html), 'телефон: выбрали раздел — меню закрылось и не заслоняет его', `${went} ${[...st]}`); }
    { const f = cut('async function rOpen(){', '\n}\n'), i = f.indexOf('if(S.openKeep)'); say(i > f.indexOf("addEventListener('input',opPreview)") && /S\.openKeep=null; opPreview\(\);/.test(f) && (html.match(/keepOpen\(\);/g) || []).length === 3 && /S\.pend=S\.openKeep=null;/.test(cut('function forget(){', '\n}\n')), 'форма «Открыть сейф»: ключи и сумма переживают смену токена и языка, но не смену кошелька'); }
    go('off'); await tick(); say(now.innerHTML === 'НЕТ СЕТИ', 'сеть промолчала — раздел говорит об этом, а не показывает ошибку программы', now.innerHTML);
    const swaps = []; for (const r of ['ops', 'set']) { St.user = '0xПЕРВЫЙ'; St.loud = ''; go(r); await tick(); St.user = '0xВТОРОЙ'; slow(); await tick(); slow(); await tick(); swaps.push(now.innerHTML, St.loud); }
    St.user = '0xПЕРВЫЙ'; go('ops'); await tick(); go('open'); await tick(); St.user = '0xВТОРОЙ'; slow(); await tick(); say(now.innerHTML === 'ОТКРЫТЬ', 'кошелёк сменили — закрытый раздел не всплывает поверх открытого', now.innerHTML);
    say(swaps.join('|') === 'СЕЙФ 0xВТОРОЙ||СЕЙФ 0xВТОРОЙ|', 'кошелёк сменили, пока раздел читал сеть, — раздел открывается заново для нового, без ошибок и чужих данных', swaps.join('|'));
  }

  // ── кошелёк встаёт на место целиком; запуск без сети; телефон остаётся кошельком и после проверки связи ──
  {
    const src = cut('const firstNode=', '\n') + '\n' + cut('async function swapNode(){', '\n}\n') + '\n}\n' + cut('function forget(){', '\n}\n') + '\n}\n' + cut('function takeWallet(', '\n}\n') + '\n}\n' + cut('async function connect(){', '\n}\n') + '\n}\n'
      + 'const wcSlow=(x)=>x, adrKey=(x)=>String(x).toLowerCase();' + cut('let WCD=null, WCD_UP', '\nwindow.wcdShow=') + '\n' + cut('async function switchNet(){', '\n}\n') + '\n}\nreturn { connect, wcdConnect, switchNet };';
    const PHONE = '0x' + '22'.repeat(20), OWN = '0x' + '11'.repeat(20);
    const make = () => {
      const S = { user: null, route: 'ops', vid: 7n, hasEm: true, em: '0xem', vd: {}, emAl: {}, netOK: true }, gates = [], steps = [], st = { down: false };
      class Own { constructor(p, a) { this.provider = p; this.address = a; } connect(p) { return new this.constructor(p, this.address, this.wc); } } class Phone extends Own { constructor(p, a, wc) { super(p, a); this.wc = wc; } }
      const known = { S, C: { CHAIN: 1, CONTRACT: '0xC', ANCR: '0xA', EXP: '' }, ETH_NET: 'main', NET_CHAIN: { main: 1 }, WC_PROJECT_ID: '', ABI: [], ERC20: [], SecureWalletSigner: Own, PhoneSigner: Phone,
        window: { SecureWallet: { getAddress: async () => ({ address: OWN }) } }, ethers: { Contract: class { constructor(a, b, s) { this.s = s; } }, getAddress: (x) => x }, mainNode: (pool) => ({ avMain: true, pool }), blank: () => steps.push('погас'),
        createProvider: () => new Promise((ok, no) => gates.push(() => (st.down ? no(new Error('нет сети')) : ok({ avMain: true, id: gates.length })))), ensureNet: async () => true, route: (r) => steps.push(r), toast: (m, k) => steps.push(`${k}`), perr: (e) => e.message,
        wcLib: async () => ({ init: async () => ({ session: { peer: { metadata: { name: 'MetaMask' } }, namespaces: { eip155: { accounts: ['eip155:1:' + PHONE] } } }, accounts: [PHONE], on() {} }) }), Number, String, Promise, Object, Error, setTimeout };
      const env = new Proxy(known, { has: (o, k) => typeof k === 'string', get: (o, k) => (k === Symbol.unscopables ? undefined : k in o ? o[k] : k === '$' ? () => ({ style: {}, classList: { add() {}, remove() {} } }) : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
      return { S, gates, steps, st, ...new Function('env', `with(env){${src}}`)(env) };
    };
    const beat = () => new Promise((r) => setTimeout(r, 5)), whole = (S) => S.sign.address === S.user && S.sign.provider === S.prov && S.vlt.s === S.sign && S.erc.s === S.sign && (S.mode === 'wc') === !!S.sign.wc;
    let k = make(); k.connect(); await beat(); const early = k.S.user; k.gates[0](); await beat();
    say(early === null && k.S.user === OWN && whole(k.S) && k.S.vid === 0n && k.S.hasEm === null && k.S.vd === null && k.S.emAl === null && k.steps.indexOf('погас') < k.steps.indexOf('ops') && k.steps.includes('погас'), 'кошелёк появляется сразу целиком, всё о прежнем забыто, раздел погас до новых данных', JSON.stringify(k.steps));
    const pairs = []; for (const order of [[0, 1], [1, 0]]) { k = make(); k.connect(); k.wcdConnect(true); await beat(); for (const i of order) { k.gates[i](); await beat(); pairs.push(whole(k.S)); } pairs.push(k.S.user === (order[1] ? PHONE : OWN)); }
    say(pairs.every(Boolean), 'два подключения сразу (кошелёк программы и телефон): адрес, узел и подпись всегда от одного кошелька', pairs.join());
    k = make(); k.st.down = true; k.connect(); await beat(); k.gates[0](); await beat();
    say(k.S.user === OWN && whole(k.S) && k.S.prov.avMain && !k.S.prov.pool.length && k.steps.at(-1) === 'success' + '' || (k.S.user === OWN && whole(k.S) && k.S.prov.avMain && k.steps.includes('ops')), 'сети нет при запуске — кошелёк открыт, раздел показан, узел подхватится позже', JSON.stringify(k.steps));
    k = make(); k.wcdConnect(false); await beat(); k.gates[0](); await beat(); const before = k.S.prov; k.switchNet(); await beat(); k.gates[1](); await beat();
    say(k.S.user === PHONE && k.S.prov !== before && whole(k.S) && !!k.S.sign.wc, 'кошелёк в телефоне: проверка связи меняет узел, но не подпись — она остаётся за телефоном', JSON.stringify([k.S.user, !!k.S.sign.wc]));
    say(!/S\.sign\s*=\s*new SecureWalletSigner/.test(html) && (html.match(/S\.user=[^=]/g) || []).length === 2 && !/__fatal\('RPC',tl/.test(html), 'кошелёк назначается в одном месте; молчащая сеть не рисует красное окно ошибки каждые полминуты');
  }

  // ── «Настройки приложения»: версия и «Проверить обновление» на Android и ПК ──
  if (html.includes('window.asUpdCheck=async function(){')) {
    const root = path.join(__dirname, '..', '..');
    const J = (f) => fs.readFileSync(path.join(root, 'mobile/android-src/app/src/main/java/com/anchorvaultcoin/wallet', f), 'utf8');
    const upd = J('update/AppUpdater.java'), sec = J('security/SecurityPlugin.java'), br = fs.readFileSync(path.join(root, 'mobile/vault_bridge.js'), 'utf8');
    say(/public static void checkNow\(Activity activity, Result cb\)/.test(upd) && /u = VersionGate\.load\(app\)\.update;\s*VersionGate\.markChecked\(app\);/.test(upd)
      && /ReleaseList\.Status st = ReleaseList\.status\(sums, sig, ReleaseList\.releasePubkey\(\), installed\(c\), ReleaseList\.BASE\);/.test(J('update/VersionGate.java'))
      && /public void appInfo\(PluginCall call\)/.test(sec) && /public void checkUpdate\(PluginCall call\)/.test(sec) && /AppUpdater\.checkNow\(a,/.test(sec)
      && /async function appInfo\(\) \{\s+const i = \(await Dev\.appInfo\(\)\)/.test(br) && /await Dev\.checkUpdate\(\)/.test(br)
      && /id="as-ver"/.test(html) && /data-click="asUpdCheck\(\)"/.test(html)
      && ['as_upd_btn', 'as_upd_checking', 'as_upd_latest', 'as_upd_found', 'as_upd_err'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'настройки: номер версии и «Проверить обновление» — на телефоне подписанный список сверяется сразу (то же окно обновления), на ПК — через главный процесс');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
