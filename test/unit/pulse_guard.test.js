// Пульт: сверка данных сейфа на нескольких узлах перед подписью, явное «не проверено» при
// сбое сети и экранирование деталей транзакции. Замечания внешнего обзора (09.12.2026),
// проверенные по текущему коду пульта (общий для телефона и компьютера).
'use strict';
const fs = require('fs');
const path = require('path');
// PULT_FILE — проверить тем же тестом другой пульт (например, пульт сайта anchor-vault-frontend/docs/pulse.html).
const html = fs.readFileSync(process.env.PULT_FILE || path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };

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
  const src = cut('async function quorumGuard(){', '\nconst C = Object.freeze({');
  const run = async (nodes) => {
    const asked = [], tags = [];
    let fails = 0;
    class Contract {
      constructor(a, abi, p) { this.p = p; }
      // Узел не может прочитать блок, которого у него ещё нет (отстал) — как настоящий RPC.
      at(o) { if (o && typeof o.blockTag === 'number' && o.blockTag > this.p.h) { fails++; throw new Error('block not found'); } }
      async getVaultAuth(u, v, o) { tags.push(o && o.blockTag); this.at(o); return this.p.call('auth'); }
      async getVaultCore(u, v, o) { tags.push(o && o.blockTag); this.at(o); return this.p.call('core'); }
      async globalEmergency(u, o) { tags.push(o && o.blockTag); this.at(o); return this.p.call('em'); }
    }
    const pool = nodes.map((n, i) => ({ url: 'u' + i, p: { h: n.h,
      getBlockNumber: async () => { if (n.down || n.noHeight) throw new Error('down'); return n.h; },
      call: async (what) => { if (n.down || n.bad) throw new Error('down'); return what === 'auth' ? [5n, '0xM', '0xR'] : what === 'core' ? [0n, '0xT', 100n, 0n, 2] : (n.em || '0xEM'); },
    } }));
    const f = new Function('S', 'ensureRpcPool', 'RPC_POOL', 'log', 't', 'cdlg', 'toast', 'perr', 'C', 'ABI', 'ethers', src + '\nreturn quorumGuard;')(
      { user: '0xU', vid: 1n }, async () => {}, pool, () => {}, (k) => k, async (ti, m) => { asked.push(m); return true; }, () => {}, (e) => e.message,
      { CONTRACT: '0xC' }, [], { Contract });
    const r = await f();
    return { r, asked, tags, fails };
  };
  let x = await run([{ h: 102 }, { h: 100 }, { h: 101 }]);
  say(x.r === true && x.asked.length === 0 && x.tags.length === 9 && x.tags.every((g) => g === 100), 'три узла согласны — подпись идёт; все читают один блок (самый ранний из их высот)', JSON.stringify(x));
  x = await run([{ h: 5000 }, { h: 100 }, { h: 5001 }]);
  say(x.r === true && x.asked.length === 0 && x.tags.length === 9 && x.tags.every((g) => g === 5000) && x.fails === 3,
    'узел отстал на тысячи блоков (или подставной) — сверка не уходит в старое состояние; его ответ не засчитан, два свежих согласны', JSON.stringify(x));
  x = await run([{ h: 5000 }, { h: 100 }, { h: 100 }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_unconfirmed' && x.tags.length === 9 && x.tags.every((g) => g === 5000) && x.fails === 6,
    'свежий ответ только у одного узла (двое отстали) — прямой вопрос «подписать без сверки?»', JSON.stringify(x));
  x = await run([{ h: 100 }, { h: 100 }, { h: 100, em: '0xEVIL' }]);
  say(x.r === false && x.asked.length === 0, 'один узел подменил аварийный адрес — подпись остановлена', JSON.stringify(x));
  x = await run([{ h: 100 }, { h: 100, bad: true }, { h: 100, down: true }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_unconfirmed', 'ответил только один узел — спрашивает явно «подписать без сверки?»', JSON.stringify(x));
  x = await run([{ h: 100 }]);
  say(x.asked.length === 1 && x.asked[0] === 'qg_single', 'доступен один узел — тот же явный вопрос «без сверки»', JSON.stringify(x));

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
  say(!/kwUse\('\$\{/.test(html) && /data-a="\$\{E\(a\)\}" onclick="kwUse\(this\.dataset\.a\)"/.test(html) && /data-a="\$\{E\(w\.address\)\}" onclick="kwUse\(this\.dataset\.a\)"/.test(html)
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

  // ── плашка «Сейфы»: Ethereum + BTC/LTC; окно резервного вывода — одно и с подсказкой ──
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
    const a = await mkv({ vid: 0n }, V), b = await mkv({ vid: 3n }, V), c = await mkv({ vid: 0n }, []);
    say(a['ibv-lu'].textContent === '0.000305 sBTC · 0.5 tLTC' && a['ibv-vu'].textContent === 'sBTC ×2 (SAFE, VAULT) · tLTC ×1 (SAFE)'
      && a['ibv-v'].style.display === 'none' && a['ibv-l'].style.display === 'none' && /vs_unvault/.test(a.ibvv.title) && a.ibll.title === a.ibvv.title
      && b['ibv-lu'].textContent === ' · 0.000305 sBTC · 0.5 tLTC' && b['ibv-vu'].textContent === ' · sBTC ×2 (SAFE, VAULT) · tLTC ×1 (SAFE)' && b['ibv-v'].style.display === ''
      && c['ibv-vu'].textContent === '' && c['ibv-lu'].textContent === '' && c['ibv-v'].style.display === '' && c['ibv-l'].style.display === '',
      '«В сейфе» — какие активы и сколько; «Сейфы» — сколько сейфов и каких уровней (пустые не считаются); «нет»/«0» Ethereum прячутся, если есть BTC/LTC', JSON.stringify([a, b, c]));
    say(/if\(document\.getElementById\('rv-modal'\)\) return;\s*\/\/ окно уже открыто/.test(html) && /w\.id='rv-modal';/.test(html)
      && /^\s*rv_how:\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\},?$/m.test(html) && /\$\{E\(t\('rv_how'\)\)\}/.test(html),
      'окно резервного вывода не открывается второй раз и подсказывает: сначала 4 символа, потом удерживать 3 секунды');
  }

  // ── после пополнения сейфа — понятное окно «Отправлено в сейф» ──
  if (html.includes('function vlSentModal(')) {
    const keys = ['vs_sent_title', 'vs_sent_amount', 'vs_sent_to', 'vs_sent_wait', 'vs_sent_ok', 'vl_st_empty'];
    say(keys.every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)) && /vlSentModal\(r\);/.test(html)
      && !/Сейф пуст: деньги выведены/.test(html) && /\{m\}/.test(html),
      'после пополнения — окно: сумма, адрес сейфа, транзакция и «ждёт подтверждения, 0 в строке — нормально»; без пугающего «деньги выведены»');
    const msrc = cut('function vlSentModal(r){', '\n}\n');
    const made = []; const doc = { getElementById: () => null, body: { appendChild: (w) => made.push(w) }, createElement: () => {
      const q = {}; return { style: {}, set innerHTML(h) { this._h = h; }, get innerHTML() { return this._h; }, querySelector: (sel) => (q[sel] = q[sel] || {}), remove() {} }; } };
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
      'BTC/LTC по местам: «Открыть сейф» — форма, «Мой сейф» — список, «Аварийный вывод» — резервный вывод, «Настройки сейфа» — копия; пункт называется «Аварийный вывод»');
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
      'крестик ✕ на окне подтверждения (= «Отмена»), резервного вывода и «Отправлено в сейф»; поступление — окно «Вам поступило» с крестиком');
    const psrc = cut('function incomingPopup(title, text){', '\n}\n');
    const made = []; const doc = { getElementById: () => null, body: { appendChild: (w) => made.push(w) }, createElement: () => {
      const q = {}; return { style: {}, set innerHTML(h) { this._h = h; }, get innerHTML() { return this._h; }, querySelector: (sel) => (q[sel] = q[sel] || {}), remove() { this.gone = true; } }; } };
    new Function('document', 'E', 't', psrc + '\n}\nreturn incomingPopup;')(doc, (x) => String(x).replace(/</g, '&lt;'), (k) => k)('Пополнение кошелька · <b>BTC</b>', 'Стало больше на 0.001');
    say(made.length === 1 && /in_pop_title/.test(made[0]._h) && /&lt;b>BTC/.test(made[0]._h) && /0\.001/.test(made[0]._h) && /id="in-pop-x"/.test(made[0]._h),
      'окно «Вам поступило»: сумма, экранированный текст, крестик');
  }

  // ── главная — разметка шаблона v2: активы | сейфы | карточка сейфа ──
  if (html.includes('// Главная — разметка шаблона')) {
    const home = cut('// Главная — разметка шаблона', '\n}\n');
    const hcalls = (home.match(/on(?:click|input)="(?:event\.stopPropagation\(\);)?(?:if\(this\.dataset\.a\))?([a-zA-Z]+)\(/g) || []).map((x) => x.replace(/^on(?:click|input)="(?:event\.stopPropagation\(\);)?(?:if\(this\.dataset\.a\))?/, '').slice(0, -1));
    say(!/t\('home_wallet'\)/.test(home) && /\$\{!S\.hasEm\?/.test(home) && !/showGEM/.test(home)
      && /class="card col hm-tok"/.test(home) && /class="card col hm-vaults"/.test(home) && /id="hv-card"/.test(home)
      && /\(wcdAvail\(\)&&S\.mode!=='wc'\)\?[^`]*`[^`]*onclick="wcdShow\(\)"/.test(home)
      && hcalls.length >= 8 && hcalls.every((f) => ['wcdShow', 'cpA', 'hmNet', 'hmTab', 'hmFilter', 'hmView', 'route', 'hmSel', 'hbCopy'].includes(f))
      && /S\.isCr\?`<button class="addbtn"/.test(home) && !/E-001|0x4a1e|248 430|999 990/.test(home),
      'главная по шаблону: активы, сейфы, карточка; напоминание — лишь если не задан резервный адрес; «Показать QR» — только ПК без телефона; кнопки только переходят и фильтруют; «+» — только Creator; цифр из макета нет', hcalls.join(','));
    const card = cut('async function hmCard(key){', '\n}\n'), go = cut('window.hmGo=async function(key,where){', '\n};\n');
    const calls = (card.match(/onclick="([a-zA-Z]+)\(/g) || []).map((x) => x.slice(9, -1));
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
      RPL: '0x4e155ed98afe9034b7a5962f6c84c86d869daa9d', WBTC_BTC: '0xfdfd9c85ad200c506cf9e21f1fd8dd01932fbb23', RETH_ETH: '0x536218f9e9eb48863970252233c8f271f554c2d0' };
    const got = {}; feeds.replace(/(\w+):\['(0x[0-9a-fA-F]{40})',(\d+)\]/g, (m, k, a) => { got[k] = a.toLowerCase(); });
    say(JSON.stringify(got) === JSON.stringify(want) && !/fetch\(|XMLHttpRequest|WebSocket|binance|dexscreener|gecko/i.test(load + paint)
      && /latestRoundData/.test(load) && /ETH_NET!=='mainnet'/.test(load) && /ETH_NET!=='mainnet'/.test(paint) && /stale/.test(paint) && !/ANCR|LTC/.test(cut('const PX_MAP={', '\n')),
      'доллары: только ончейн-фиды Chainlink с проверенными адресами, без внешних API; тестовая сеть — без $; ANCR и LTC без цены; устаревшая цена помечена');
  }

  // ── под каждой строкой баланса — задан ли резервный адрес ──
  if (html.includes('function homeRxPaint(){')) {
    say(!/\$\{rxLine\(!!S\.hasEm\)\}/.test(html) && /if\(window\.SecureVault\) setTimeout\(homeRxPaint, 0\);/.test(html)
      && ['rx_set_short', 'rx_unset_short'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'балансы: подпись о резервном адресе — только у BTC и LTC (у токенов Ethereum один адрес — плашка сверху)');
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
    const nsrc = cut('const emEthNote=', '\n');
    const E = (x) => String(x ?? '').replace(/[&<>"']/g, '');
    const mk = (S, vt) => {
      const host = { innerHTML: '' };
      const f = new Function('S', 'E', 't', 'vaultTokens', 'EM_TOK', 'ldV', 'tr', 'fu', 'sh', 'tip', '$',
        nsrc + '\n' + esrc + '\n}\nreturn rEmEth;')(S, E, (k) => k, () => vt, null,
        async () => ({ id: 7n, sym: 'ANCR', dec: 18, amount: 5n * 10n ** 18n }), (x) => x, () => '5', (a) => a, () => '', () => null);
      return f(host).then(() => host.innerHTML);
    };
    const vt = { ANCR: { address: '0xa', symbol: 'ANCR', decimals: 18 }, USDC: { address: '0xb', symbol: 'USDC', decimals: 6 } };
    const none = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async () => 0n, globalEmergency: async () => '0xe' } }, vt);
    const off = await mk({ user: '', selTok: 'ANCR', vlt: {} }, vt);
    const one = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async (u, a) => (a === '0xb' ? 3n : 0n), globalEmergency: async () => '0xe' } }, vt);
    const two = await mk({ user: '0xu', selTok: 'ANCR', vlt: { activeVaultIdByToken: async () => 3n, globalEmergency: async () => '0xe' } }, vt);
    say(/em_eth_none/.test(none) && !/dPanic/.test(none)
      && /em_eth_nowallet/.test(off) && /connect\(\)/.test(off)
      && /dPanic\('7'\)/.test(one) && !/emPick/.test(one) && !/em_eth_none/.test(one)
      && /emPick\('ANCR'\)/.test(two) && /emPick\('USDC'\)/.test(two) && /dPanic\('7'\)/.test(two),
      'аварийный вывод Ethereum: сейфа нет — «нет»; кошелёк не подключён — «не подключён» и кнопка; сейф есть (в любом токене, не только выбранном) — кнопки; несколько — выбор токена');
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
      && /if\(!await cdlg\(t\('wc_sign_title'\), chk\.html\)\) return fail\('User rejected the request\.', 4001\);/.test(html)
      && /if\(!await cdlg\(t\('wc_tx_title'\), chk\.html\)\) return fail\('User rejected the request\.', 4001\);/.test(html)
      && /types:\{ \[td\.primaryType\]:T712\[td\.primaryType\] \}, message:chk\.msg/.test(html),
      'подключение: только anchorvaultcoin.com, без «INVALID»/«scam», только сеть приложения; каждая подпись и транзакция — окно подтверждения; подписываются свои типы и проверенные поля');
    const { ethers } = require(path.join(root, 'desktop', 'node_modules', 'ethers'));
    const T712 = new Function(cut('const T712 = {', '\n};\n') + '\n};\nreturn T712;')();
    const ABI = new Function(cut('const ABI = [', '\n];') + '\n];\nreturn ABI;')();
    const ERC20 = new Function(cut('const ERC20=[', '];\n') + '];\nreturn ERC20;')();
    const C = { CONTRACT: '0x' + '11'.repeat(20), CHAIN: 1, DOM_NAME: 'AnchorVaultCoin', DOM_VER: '45' };
    const TOK = '0x' + '22'.repeat(20), O = ethers.getAddress('0x' + '33'.repeat(20)), MK = '0x' + '44'.repeat(20), RK = '0x' + '55'.repeat(20);
    const txD = (o) => Object.entries(o).map(([k, v]) => k + '=' + v).join(';');
    const tokByAddr = (a) => (String(a).toLowerCase() === TOK ? { symbol: 'ANCR', decimals: 18 } : null);
    const wk = cut('const WC_KEY={', '};') + '};';
    const chkTyped = new Function('C', 'T712', 'ethers', 't', 'txDetails', wk + '\n' + cut('async function wcwCheckTyped(td, owner, deps){', '\n}\n') + '\n}\nreturn wcwCheckTyped;')(C, T712, ethers, (k) => k, txD);
    const chkTx = new Function('C', 'ABI', 'ERC20', 'ethers', 't', 'txDetails', 'tokByAddr', cut('function wcwCheckTx(tx, owner){', '\n}\n') + '\n}\nreturn wcwCheckTx;')(C, ABI, ERC20, ethers, (k) => k, txD, tokByAddr);
    const dom = { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: C.CONTRACT };
    const pay = (pt, msg, d = dom, types = { [pt]: T712[pt] }) => JSON.parse(JSON.stringify(ethers.TypedDataEncoder.getPayload(d, types, msg)));
    const called = [];
    const deps = { auth: async () => [0n, MK, RK], keyFor: async (a, own) => { called.push(a.toLowerCase() + (own ? '+own' : '')); return a.toLowerCase() === MK ? 'main' : a.toLowerCase() === RK ? 'recovery' : 'owner'; } };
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
    const dep = chkTx({ from: O, to: C.CONTRACT, data: vi.encodeFunctionData(vfn, [1n, 100n]) }, O);
    const depV = chkTx({ from: O, to: C.CONTRACT, value: '0x1', data: vi.encodeFunctionData(vfn, [1n, 100n]) }, O);
    const apOk = chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('approve', [C.CONTRACT, 5n]) }, O);
    const apBad = chkTx({ from: O, to: TOK, data: ei.encodeFunctionData('approve', [MK, 5n]) }, O);
    const unkTx = chkTx({ from: O, to: TOK, data: '0xdeadbeef' }, O);
    const eth = chkTx({ from: O, to: MK, value: '0x' + (10n ** 16n).toString(16) }, O);
    const fromBad = chkTx({ from: MK, to: MK, value: '0x1' }, O);
    say(dep.ok && /depositToVault/.test(dep.html) && !depV.ok && apOk.ok && /ANCR · approve/.test(apOk.html) && !apBad.ok && apBad.err === 'approve'
      && !unkTx.ok && eth.ok && /0\.01 ETH/.test(eth.html) && !fromBad.ok && fromBad.err === 'from',
      'транзакция от пульта: вызов контракта сейфов, перевод ETH, approve только контракту; чужой approve, незнакомый вызов, чужой отправитель, ETH в контракт — отказ',
      JSON.stringify({ dep, depV, apOk, apBad, unkTx, eth, fromBad }, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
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
    const conn = html.slice(html.indexOf('async function wcdConnect(restoreOnly){'), html.indexOf('\nwindow.wcdShow='));
    say(/function wcdSiteUrl\(prov\)\{\s*try\{ const md=prov&&prov\.signer&&prov\.signer\.client&&prov\.signer\.client\.metadata; if\(md\) md\.url='https:\/\/anchorvaultcoin\.com'; \}catch\(e\)\{\}\s*\}/.test(html)
      && /WCD=prov;\s*wcdSiteUrl\(prov\);\s*if\(!prov\.session\)/.test(conn)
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

  // ── «Настройки приложения»: версия и «Проверить обновление» на Android и ПК ──
  if (html.includes('window.asUpdCheck=async function(){')) {
    const root = path.join(__dirname, '..', '..');
    const J = (f) => fs.readFileSync(path.join(root, 'mobile/android-src/app/src/main/java/com/anchorvaultcoin/wallet', f), 'utf8');
    const upd = J('update/AppUpdater.java'), sec = J('security/SecurityPlugin.java'), br = fs.readFileSync(path.join(root, 'mobile/vault_bridge.js'), 'utf8');
    say(/public static void checkNow\(Activity activity, Result cb\)/.test(upd) && /u = ReleaseList\.check\(sums, sig, ReleaseList\.releasePubkey\(\), installed, ReleaseList\.BASE\);\s*markChecked\(app\);/.test(upd)
      && /public void appInfo\(PluginCall call\)/.test(sec) && /public void checkUpdate\(PluginCall call\)/.test(sec) && /AppUpdater\.checkNow\(a,/.test(sec)
      && /appInfo: async \(\) => Dev\.appInfo\(\),/.test(br) && /checkUpdate: async \(\) => Dev\.checkUpdate\(\),/.test(br)
      && /id="as-ver"/.test(html) && /onclick="asUpdCheck\(\)"/.test(html)
      && ['as_upd_btn', 'as_upd_checking', 'as_upd_latest', 'as_upd_found', 'as_upd_err'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\},?$', 'm').test(html)),
      'настройки: номер версии и «Проверить обновление» — на телефоне подписанный список сверяется сразу (то же окно обновления), на ПК — через главный процесс');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
