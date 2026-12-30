// Проверка телефона в приложении на Android: оценка результатов (страница), предупреждение
// перед фразами и защита экрана фраз (мост), нативный плагин и манифест (статически).
'use strict';
require('../finish.js');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
const bridge = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
const SRC = path.join(ROOT, 'mobile', 'android-src', 'app', 'src', 'main');
const java = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'security', 'SecurityPlugin.java'), 'utf8');
const mainAct = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'MainActivity.java'), 'utf8');
const manifest = fs.readFileSync(path.join(SRC, 'AndroidManifest.xml'), 'utf8');
const guard = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'security', 'PageGuard.java'), 'utf8');
const paths = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'security', 'PagePaths.java'), 'utf8');
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };

// ── тексты RU/EN/ZH ──
const I18N = {};
for (const m of html.matchAll(/^\s*(sc_\w+):\{ru:"((?:[^"\\]|\\.)*)",en:"((?:[^"\\]|\\.)*)",zh:"((?:[^"\\]|\\.)*)"\},?$/gm)) I18N[m[1]] = { ru: m[2], en: m[3], zh: m[4] };
const region = html.slice(html.indexOf('const SEC={'), html.indexOf('function vlLimit(coin){'));
const used = [...new Set([...region.matchAll(/'(sc_\w+)'/g)].map((m) => m[1]))];
say(used.length >= 20 && used.every((k) => I18N[k] && I18N[k].ru && I18N[k].en && I18N[k].zh), `все тексты проверки телефона есть на трёх языках (${used.length})`, used.filter((k) => !I18N[k]).join(','));
say(!Object.values(I18N).some((v) => /штраф|penalt|罚/i.test(v.ru + v.en + v.zh)), 'в текстах нет слова «штраф»');
say(/не антивирус/.test(I18N.sc_hint.ru) && /not an antivirus/.test(I18N.sc_hint.en), 'честно сказано: это не антивирус, вирусы ищут Play Protect и антивирус телефона');

// ── оценка результатов проверки (страница) ──
const tr = (k) => (I18N[k] ? I18N[k].ru : k);
const secAssess = new Function('t', region.slice(region.indexOf('function secAssess'), region.indexOf('async function vlSecPaint')) + '\nreturn secAssess;')(tr);
const clean = { sig: { ok: true, sha256: 'x' }, lock: true, root: [], adb: false, overlay: true, patch: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10),
  a11y: [{ pkg: 'com.google.android.marvin.talkback', name: 'TalkBack', sys: true }], admins: [{ pkg: 'com.google.android.gms', name: 'Google', sys: true }],
  ime: { pkg: 'com.google.android.inputmethod.latin', name: 'Gboard', sys: true } };
const c = secAssess(clean);
say(c.length >= 8 && c.every((x) => x.lvl === 'ok'), `чистый телефон: все ${c.length} пунктов в порядке`, JSON.stringify(c.filter((x) => x.lvl !== 'ok')));
const evil = { sig: { ok: false, sha256: 'ab' }, lock: false, root: ['/system/xbin/su', 'com.topjohnwu.magisk'], adb: true, overlay: false, patch: '2020-01-05',
  a11y: [{ pkg: 'com.evil.spy', name: 'Очистка', sys: false }, { pkg: 'com.google.android.marvin.talkback', name: 'TalkBack', sys: true }],
  admins: [{ pkg: 'com.evil.admin', name: 'Защита', sys: false }], ime: { pkg: 'com.kb.logger', name: 'SuperKeys', sys: false } };
const e = secAssess(evil);
const bad = e.filter((x) => x.lvl === 'bad'), warn = e.filter((x) => x.lvl === 'warn');
say(bad.length === 3 && bad.some((x) => /подпись/i.test(x.txt)) && bad.some((x) => x.open === 'lock') && bad.some((x) => /root/.test(x.txt) && /xbin/.test(x.txt)),
  'опасно: чужая подпись, нет блокировки (кнопка настроек), root', JSON.stringify(bad));
const a11y = warn.filter((x) => x.open === 'a11y');
say(a11y.length === 1 && a11y[0].pkg === 'com.evil.spy' && /Очистка/.test(a11y[0].txt), 'посторонняя служба спец. возможностей — замечание с кнопками; системная TalkBack — нет');
say(warn.some((x) => x.open === 'security' && x.pkg === 'com.evil.admin') && warn.some((x) => x.open === 'ime' && x.pkg === 'com.kb.logger') && warn.some((x) => x.open === 'dev') && warn.some((x) => /2020-01-05/.test(x.txt)),
  'администратор устройства, сторонняя клавиатура, отладка по USB, старое обновление — замечания', JSON.stringify(warn));
say(!e.some((x) => /скрываются/.test(x.txt)), 'Android до 12: пункт о скрытии чужих окон не показывается');
let threw = null; try { secAssess({ lock: true }); secAssess(null); secAssess({ root: 'x', a11y: 'x', admins: null, patch: 12 }); } catch (err) { threw = err; }
say(!threw, 'неполный ответ (старый Android) — без падений', threw && threw.message);

// ── вывод на экран (страница) ──
const paint = region.slice(region.indexOf('async function vlSecPaint'), region.indexOf('window.vlSecPaint=vlSecPaint'));
say(/\$\{E\(x\.txt\)\}/.test(paint) && /data-p="\$\{E\(x\.pkg\)\}"/.test(paint) && !/vlSecOpen\('app','\$\{/.test(paint),
  'имена чужих приложений экранируются, пакеты — через data-атрибуты, не в коде onclick');
say(/if\(!window\.SecureDevice\)\{ box\.innerHTML=''; return; \}/.test(paint), 'на компьютере (без SecureDevice) раздела нет');
say(/async function rDevsec\(\)\{[\s\S]{0,4000}?\$\{window\.SecureDevice\?'<div id="vl-sec"><\/div>':''\}[\s\S]{0,200}?if\(window\.SecureDevice\) await vlSecPaint\(true\);/.test(html), 'раздел — в «Настройках приложения» (только на телефоне), проверяется при открытии');
say(/visibilitychange[\s\S]{0,120}vlSecPaint\(true\)/.test(html), 'после возврата из настроек проверка повторяется');
// appInfo (номер версии) и checkUpdate (подписанный список выпусков) ничего не читают о других приложениях
say((html.match(/window\.SecureDevice\.[a-zA-Z]+\(/g) || []).every((x) => /\.(scan|open|appInfo|checkUpdate)\(/.test(x)), 'со страницы к SecureDevice — только scan, open, appInfo и checkUpdate');

// ── мост: предупреждение перед фразами и защита экрана ──
const L = (ru) => ru;
const devRisks = new Function('L', bridge.slice(bridge.indexOf('function devRisks'), bridge.indexOf('let warnedAt')) + '\nreturn devRisks;')(L);
say(devRisks(clean, true).length === 0, 'чистый телефон — без предупреждения перед фразами');
const r1 = devRisks(evil, false), r2 = devRisks(evil, true);
say(r1.length === 4 && r1.some((x) => /подпись/.test(x)) && r1.some((x) => /root/.test(x)) && r1.some((x) => /Очистка/.test(x)) && r1.some((x) => /Защита.*администратор/.test(x)) && !r1.some((x) => /TalkBack/.test(x)),
  'показ фраз: чужая подпись, root, посторонняя служба спец. возможностей, посторонний администратор устройства', JSON.stringify(r1));
say(r2.length === 5 && r2.some((x) => /SuperKeys/.test(x)), 'ввод фразы: ещё и сторонняя клавиатура', JSON.stringify(r2));
{ // фразу на экран выводит только показ под защитой: showOne зовут showPhrase, showPhrasesRaw и он сам («Назад»)
  const calls = [...bridge.matchAll(/^.*\bshowOne\(.*$/gm)].map((m) => m[0].trim()).filter((x) => !x.startsWith('function showOne('));
  say(calls.length === 4 && calls.filter((x) => /^function showPhrase\(title, note, phrase\) \{ return shielded\(/.test(x)).length === 1 && calls.filter((x) => /#m-back/.test(x)).length === 1
    && calls.filter((x) => /await showOne\(step\(\) \+ L\('(Основная фраза сейфа|Запасная фраза)'/.test(x)).length === 2 && (bridge.match(/\bshowPhrasesRaw\(/g) || []).length === 2 && (bridge.match(/\baskPhraseRaw\(/g) || []).length === 2,
    'фразы показывает и принимает только окно под защитой экрана — обходного пути нет', calls.join('\n       ')); }
say(/window\.SecureDevice = \{\s*scan: async \(\) => Dev\.scan\(\),\s*open: async/.test(bridge) && /withErr\(window\.SecureDevice\)/.test(bridge), 'SecureDevice: только scan и open, ошибки переводятся');
{ const { trError } = require(path.join(ROOT, 'desktop', 'lib', 'texts.js'));
  const native = [...java.matchAll(/reject\("([^"]+)"/g)].map((m) => (/: $/.test(m[1]) ? m[1] + 'IOException' : m[1]));
  say(native.length >= 4 && native.every((m) => { const en = trError(m, null, 'en'), zh = trError(m, null, 'zh'); return !/[а-яё]/i.test(en) && !/[а-яё]/i.test(zh) && /[\u4e00-\u9fff]/.test(zh); }),
    `ответы нативного плагина переведены на три языка (${native.length})`, native.filter((m) => /[а-яё]/i.test(trError(m, null, 'en'))).join(' | ')); }

const svcSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'utxo_service.js'), 'utf8');
say(/receive: async \(a\) => \{[\s\S]{0,300}return s\.utxo\.receive\(\{ \.\.\.c, index: a && a\.index \}\);/.test(bridge) && !/lastRecv/.test(bridge)
  && /receive: watch\.at\(84, 0, recvIdx\)\.address, receiveIndex: recvIdx/.test(svcSrc)
  && /balance: async \(a\) => \(await ready\)\.utxo\.scan\(\{ \.\.\.coinArgs\(a \|\| \{\}\), index: a && a\.index \}\)/.test(bridge),
  'адрес для приёма не «прыгает»: основной или выбранный человеком — одинаково на телефоне и компьютере');
{ const calls = html.match(/window\.SecureUtxo\.(balance|receive)\(\{[^}]*\}/g) || [];
  say(calls.length >= 6 && calls.every((x) => /index:/.test(x)), `страница везде передаёт выбранный номер адреса (${calls.length})`, calls.filter((x) => !/index:/.test(x)).join(' | ')); }
say(/const UW_RECV_MAX=10;/.test(html) && /data-click="uwNewAddr\(\)"/.test(html) && /data-click="uwMainAddr\(\)"/.test(html)
  && ['uw_addr_main', 'uw_addr_extra', 'uw_addr_new', 'uw_addr_back', 'uw_addr_hint', 'uw_addr_limit'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}', 'm').test(html)),
  'кнопки «Новый адрес» и «Основной адрес», тексты на трёх языках');

{ const W = (f) => fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'watch', f), 'utf8');
  const esp = W('Esplora.java'), store = W('WatchStore.java'), plug = W('WatchtowerPlugin.java'), eng = W('WatchEngine.java');
  { const { NETWORKS } = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js'));
    const { SOURCES } = require(path.join(ROOT, 'desktop', 'lib', 'utxo_chain.js')), { WITNESSES } = require(path.join(ROOT, 'desktop', 'lib', 'utxo_witness.js'));
    const nets = ['btc-mainnet', 'btc-signet', 'ltc-mainnet', 'ltc-testnet4'];
    const gOk = nets.every((n) => new RegExp('case "' + n + '": return "' + NETWORKS[n].genesis + '";').test(esp));
    const sOk = nets.every((n) => new RegExp('case "' + n + '": return Arrays\\.asList\\(' + [...SOURCES[n].map((u) => '"' + u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '"'), ...(WITNESSES[n] || []).map((w) => ({ blockcypher: 'CYPHER', bitaps: 'BITAPS' })[w.kind])].join(', ') + '\\);').test(esp))
      && WITNESSES['ltc-mainnet'].every((w) => esp.includes(({ blockcypher: 'CYPHER', bitaps: 'BITAPS' })[w.kind] + ' = "' + w.base + '"'));
    say(gOk && sOk && (esp.match(/setInstanceFollowRedirects\(false\)/g) || []).length === 2 && /tip = tipFrom\(sources, this::checkedGet\);/.test(esp)
      && /heightFrom\(sources, this::checkedGet, txid\)/.test(esp) && /settledFrom\(sources, this::checkedGet, txid\)/.test(esp)
      && /ensure\(src\); return getter\.get\(url, code\);/.test(esp) && /ensure\(sourceOf\(url\)\); return poster\.post\(url, body\);/.test(esp)
      && /public Esplora\(String net\) \{ this\(net, Esplora::get, Esplora::post, BUDGET_MS\); \}/.test(esp),
      'сторож Android: те же обозреватели и генезисы, что на компьютере; перенаправления запрещены; каждый источник проверен по генезису; высота — наибольшая'); }
  say(/Map<String, Esplora> chains/.test(W('WatchRunner.java')) && /chains\.put\(e\.plan\.net, chain = new Esplora\(e\.plan\.net\)\)/.test(W('WatchRunner.java')),
    'сторож Android: на весь обход один набор обозревателей — молчащий сайт ждём один раз, а не на каждом сейфе');
  {
    const eth = W('EthWatch.java'), run = W('WatchRunner.java'), bell = W('WatchNotifier.java'), { ethers } = require('../../desktop/node_modules/ethers');
    const page = (html.match(/^ {2}CONTRACT: '(0x[0-9a-fA-F]{40})',\s+\/\/ AnchorVaultCoin — mainnet/m) || [])[1], pool = html.slice(html.indexOf('  mainnet: ['), html.indexOf(']', html.indexOf('  mainnet: [')));
    const nodes = [...(eth.match(/NODES = Arrays\.asList\(([\s\S]*?)\);/) || ['', ''])[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]), alien = nodes.filter((n) => !pool.includes(`"${n}"`));
    say(page && eth.includes(`CONTRACT = "${page.toLowerCase()}"`) && eth.includes(`EM = "${ethers.id('globalEmergency(address)').slice(0, 10)}"`) && eth.includes(`CHANGE = "${ethers.id('globalEmergencyChange(address)').slice(0, 10)}"`)
      && nodes.length >= 5 && new Set(nodes).size === nodes.length && !alien.length, 'сторож аварийного адреса: контракт, вопросы и узлы — те же, что у страницы', alien.join());
    say(/if \(eth != null\) try \{\s*EthWatch\.Found f = EthWatch\.check\(eth\);\s*if \(f\.kind != EthWatch\.Kind\.OK && store\.dueEth\(f\.key\(\), System\.currentTimeMillis\(\)\)\) WatchNotifier\.eth\(ctx, f\);\s*\} catch \(Throwable t\) \{ err = "ETH: "/.test(run)
      && /setInstanceFollowRedirects\(false\)/.test(eth) && !/Log\.|SharedPreferences|Intent/.test(eth), 'обход проверяет его каждый раз, сбой виден на экране, перенаправления запрещены');
    say(['eth_plan_body', 'eth_done_body'].every((k) => new RegExp(`tr\\("${k}", f\\.to[,)]`).test(bell)) && ['eth_plan_title', 'eth_plan_body', 'eth_done_title', 'eth_done_body'].every((k) => { const c = bell.slice(bell.indexOf(`case "${k}"`)), v = [...c.slice(0, c.indexOf('break;')).matchAll(/[?:] "([^"]+)"/g)].map((m) => m[1]); return v.length === 3 && /[а-яё]/i.test(v[0]) && /[\u4e00-\u9fff]/.test(v[1]) && !/[а-яё]/i.test(v[1] + v[2]) && new Set(v.map((x) => (x.match(/%s/g) || []).length)).size === 1; }), 'уведомление показывает адрес целиком, на трёх языках');
  }
  // Уведомления телефона: что случилось, где деньги, один шаг. Без крика; кнопки названы так же, как в пульте.
  {
    const bell = W('WatchNotifier.java'), txt = {}, BTN = ['btn_me', 'btn_cancel', 'btn_reserve'];
    for (const m of bell.matchAll(/case "(\w+)": s = l\.equals\("ru"\) \? "([^"]*)"\s*: l\.equals\("zh"\) \? "([^"]*)"\s*: "([^"]*)"; break;/g)) txt[m[1]] = [m[2], m[4], m[3]];
    const cases = [...bell.slice(bell.indexOf('static String tr('), bell.indexOf('default: s = key;')).matchAll(/case "(\w+)"/g)].map((m) => m[1]).filter((k) => !/^why_/.test(k));
    say(cases.length >= 30 && cases.every((k) => txt[k]), `тексты уведомлений телефона — на трёх языках (${cases.length})`, cases.filter((k) => !txt[k]).join(', '));
    const MONEY = [/деньги/i, /money/i, /资金/], quiet = ['ask_body', 'ask_body_f', 'sent_body', 'fail_body', 'blind_body', 'term_body', 'last_body', 'resfail_body', 'stuck_body', 'res_body', 'eth_plan_body', 'eth_done_body']
      .flatMap((k) => (txt[k] || ['', '', '']).map((v, i) => (MONEY[i].test(v) ? '' : `${k}/${'ru en zh'.split(' ')[i]}`))).filter(Boolean);
    say(!quiet.length, 'в каждом сказано, что с деньгами', quiet.join(', '));
    const loud = Object.entries(txt).filter(([, v]) => /тревог|срочно|взлом|[!！]|\balert\b|\burgent\b|hacked|警报|紧急：|резерв|revault|reserve\b|watchtower|foreign|备用地址|看守者/i.test(v.join(' '))).map(([k]) => k);
    say(!loud.length, 'без крика и старых названий', loud.join(', '));
    const ALL = [...html.matchAll(/^ {2}\w+:\{ru:"((?:[^"\\]|\\.)*)",en:"((?:[^"\\]|\\.)*)",zh:"((?:[^"\\]|\\.)*)"\},?/gm)];
    const names = [1, 2, 3].map((i) => new Set(ALL.map((m) => m[i].replace(/^[^\p{L}]+/u, '').trim()).concat(BTN.map((k) => txt[k][i - 1]))));
    const lost = Object.entries(txt).flatMap(([k, v]) => v.flatMap((x, i) => [...x.matchAll(i ? /“([^”]+)”/g : /«([^»]+)»/g)].filter((q) => !names[i].has(q[1])).map((q) => `${k}: ${q[1]}`)));
    say(BTN.every((k) => txt[k]) && ALL.length > 300 && !lost.length, 'кнопки в уведомлениях названы так же, как в пульте', lost.join(', '));
  }
  say(/if \(reject != null\) throw reject;\s*if \(ok != null\) return ok;\s*if \(dup != null\) throw dup;/.test(esp)
    && /static final long DUP_GRACE_MS/.test(eng) && /if \(!m\.startsWith\("http 400"\)\) return false;/.test(eng)
    && !/if \(st\.sent\.contains\(L\.cancelTxid\)\) \{ st\.lastStatus = "cancel:"/.test(eng),
    'сторож: отказ одного обозревателя не прячется за «принято» или «уже знаю»; «уже знаю» без видимой отмены дольше 20 минут — тревога');
  say(/if \(v\.missing >= Math\.min\(2, sources\.size\(\)\)\) return null;/.test(esp), 'обозреватели: «транзакции нет» — по слову двух; один «нет» при молчании остальных — «не знаю»');
  say(/return hs\.get\(hs\.size\(\) >= 3 \? 1 : 0\);/.test(esp), 'высоту один источник не завысит: от трёх ответов берётся второй сверху');
  say(/int need = Math\.min\(2, sources\.size\(\)\);/.test(esp) && /chain\.settled\(L\.cancelTxid\)/.test(eng) && /chain\.settled\(L\.reserveTxid\)/.test(eng) && !/chain\.height\(L\.(cancel|reserve)Txid\)/.test(eng),
    'сторож: «отмена уже в сети» — только по слову двух обозревателей, а не одного');
  say(/public List<String> corruptIds\(\)/.test(store) && /r\.put\("corrupt", bad\);/.test(plug) && /corrupt\.isEmpty\(\)\)\);/.test(plug),
    'испорченные планы сторожа не пропадают молча: статус их показывает и перестаёт быть «в порядке»');
  say(/for \(const id of \(st && Array\.isArray\(st\.corrupt\) \? st\.corrupt : \[\]\)\) if \(!ids\.has\(id\)\)/.test(bridge) && /st\.corrupt\.length \? String\(st\.corrupt\.length\)/.test(bridge),
    'при запуске планы сейфов переписываются заново, мусор без сейфа убирается, о сбое — сообщение');
  say(/const p = saving\.then\(\(\) => Box\.save\(\{ data \}\)\);[\s\S]{0,500}toast\(L\('Данные не сохранились на телефоне: '/.test(bridge), 'ошибка сохранения на телефоне видна человеку, а не только в консоли'); }
{ const vs = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'), 'utf8');
  say(/publishing = true;[\s\S]{0,1200}FUNDING_UNCERTAIN/.test(vs) && /if \(!funded && !publishing\) \{/.test(vs), 'после попытки отправить пополнение сейф и его ключи не удаляются (ответ сети мог потеряться)'); }

// ── нативный плагин и манифест ──
say(/@CapacitorPlugin\(name = "DeviceSecurity"\)/.test(java) && /registerPlugin\(com\.anchorvaultcoin\.wallet\.security\.SecurityPlugin\.class\)/.test(mainAct), 'плагин DeviceSecurity зарегистрирован');
{ const cert = java.slice(java.indexOf('static String releaseCert(String pkg)'), java.indexOf('private static final String[] SU_PATHS'));
  say(/STORE_PACKAGE = "com\.anchorvaultcoin\.app"/.test(java) && /if \(STORE_PACKAGE\.equals\(pkg\)\) return "9444d086a6014a2414f76a84d103efc65b69a2bd55a26dc1e7d96ad3d8087836";/.test(cert)
    && /if \("com\.anchorvaultcoin\.wallet"\.equals\(pkg\)[^)]*\)\)\s*return "ca12f4453ca6c0927dae262dba373b9d8c5ff8b948a6611b2ddb8dff1cfd591f";/.test(cert) && /return "";\s*\}\s*$/.test(cert.trimEnd())
    && /want = releaseCert\(c\.getPackageName\(\)\)/.test(java) && /getApkContentsSigners\(\)/.test(java),
    'подпись приложения сверяется с отпечатком своего ключа: у сборки с сайта — один, у сборки для магазинов — другой, чужой пакет — никакой'); }
say(!/java\.net|HttpURLConnection|okhttp|Socket/.test(java), 'плагин ничего не отправляет в сеть');
say(/setHideOverlayWindows\(true\); overlayHidden = true;/.test(mainAct) && /android\.permission\.HIDE_OVERLAY_WINDOWS/.test(manifest), 'Android 12+: чужие окна поверх кошелька скрываются');
say(/r\.put\("overlay", com\.anchorvaultcoin\.wallet\.MainActivity\.overlayHidden\)/.test(java) && !/r\.put\("overlay", Build\.VERSION/.test(java), 'проверка телефона показывает, включилось ли скрытие чужих окон на деле, а не версию Android');
{ const m = html.match(/^\s*vl_watch_phone:\{ru:"([^"]*)",en:"([^"]*)",zh:"([^"]*)"\}/m);
  say(m && /при закрытом приложении/.test(m[1]) && /может отложить её на несколько часов/.test(m[1]) && m[2] && m[3] && /t\(window\.Capacitor\?'vl_watch_phone':'vl_watch'\)/.test(html), 'на телефоне честно сказано: сторож работает в фоне, но Android может откладывать проверку'); }
say(/FLAG_SECURE/.test(java) && /clearFlags\(WindowManager\.LayoutParams\.FLAG_SECURE\)/.test(java), 'запрет снимков экрана включается и снимается');
say(/<queries>[\s\S]*android\.accessibilityservice\.AccessibilityService[\s\S]*android\.view\.InputMethod[\s\S]*DEVICE_ADMIN_ENABLED[\s\S]*<\/queries>/.test(manifest) && !/QUERY_ALL_PACKAGES/.test(manifest),
  'видимость — только нужных приложений, без QUERY_ALL_PACKAGES');
say(/case "app":[\s\S]{0,80}matches\("\^\[A-Za-z0-9_\.\]\{1,200\}\$"\)/.test(java), 'экран «О приложении» — только для правильного имени пакета');

const pkgList = (name) => { const m = java.match(new RegExp(name + ' = \\{([^}]*)\\}')); return m ? (m[1].match(/"[A-Za-z0-9_.]+"/g) || []).map((x) => x.slice(1, -1)) : []; };
const queried = new Set([...manifest.matchAll(/<package android:name="([^"]+)" \/>/g)].map((m) => m[1]));
const gms = (java.match(/GMS = "([^"]+)", PLAY_STORE = "([^"]+)"/) || []).slice(1);
const need = [...pkgList('ROOT_APPS'), ...gms];
say(need.length === 7 && need.every((p) => queried.has(p)) && queried.size === need.length, `каждый проверяемый пакет объявлен в <queries>, лишних нет (${need.length}) — иначе Android 11+ его не покажет`, need.filter((p) => !queried.has(p)).join(','));
say(!/MAKER_AV|securitycenter|systemmanager|phonemaster|samsung|"maker"/i.test(java + manifest) && !/maker/.test(paint),
  'без привязки к производителям: никаких приложений Xiaomi, Samsung, Tecno и т. п. — для всех телефонов одинаково');
say(/case "play": \{[\s\S]{0,400}VerifyAppsSettingsActivity[\s\S]{0,300}PLAY_STORE[\s\S]{0,200}\}/.test(java) && /if \(!ok\) ok = start\(a, new Intent\(Settings\.ACTION_SECURITY_SETTINGS\)\)/.test(java),
  'проверка на вирусы — Google Play Protect; если его нет — Google Play, иначе настройки безопасности телефона');
say(/if\(d\) av\.push\(`<button class="btn btnxs" data-click="vlSecOpen\('play',''\)">\$\{E\(t\(d\.play\?'sc_av_play':'sc_av_sys'\)\)\}<\/button>`\);/.test(paint),
  'кнопка проверки на вирусы есть на любом телефоне: с Google — Play Protect, без Google — настройки безопасности');

// ── поведение: защита экрана, предупреждение, ключи Ethereum (код моста — как есть, вокруг — подставное) ──
const cancelled = () => Object.assign(new Error('Отменено пользователем'), { code: 'CANCELLED' });
const tick = () => new Promise((r) => setTimeout(r, 0));
const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };
function shieldStand({ test = false, risks = [], secureFails = false, answer = null } = {}) {
  const log = [], nodes = {}, src = bridge.slice(bridge.indexOf('let shieldN = 0;'), bridge.indexOf('async function showPhrasesRaw'));
  const stop = src.indexOf('function devRisks'), body = src.slice(0, src.lastIndexOf('// То, через что фразы', stop)) + src.slice(src.indexOf('let warnedAt = 0;'));
  const modal = () => ({ q: (s) => (nodes[s] = nodes[s] || {}), close() { log.push('окно закрыто'); } });
  const api = new Function('training', 'Dev', 'devRisks', 'modal', 'esc', 'btn', 'L', 'cancelled', 'confirm', 'showPhrasesRaw', 'askPhraseRaw', 'showOne', body + '\nreturn { shielded, showPhrases, showPhrase, askPhrase };')(
    () => test, { scan: async () => { log.push('проверка'); return {}; }, secure: async ({ on }) => { log.push(on ? 'запрет' : 'снят'); if (on && secureFails) throw new Error('нет окна приложения'); } },
    () => risks, modal, String, () => '', (ru) => ru, cancelled, async (title) => { log.push('вопрос: ' + title); return answer; },
    async () => { log.push('ФРАЗЫ'); return 'показано'; }, async () => { log.push('ВВОД'); return 'слова'; }, async () => { log.push('ФРАЗА'); });
  return { api, log, nodes };
}
function keysStand({ have = {}, broken = [], agree = true, write = true, migrated = null, liar = false } = {}) {
  const { ethers } = require('../../desktop/node_modules/ethers');
  const log = [], store = { ...have }, src = bridge.slice(bridge.indexOf('const ETH_PATH ='), bridge.indexOf('// «Проверить фразу» кошелька BTC/LTC'));
  const addr = (ph) => ethers.HDNodeWallet.fromPhrase(ph, undefined, "m/44'/60'/0'/0/0").address;
  const plugin = { getAddress: async ({ walletId }) => { if (broken.includes(walletId)) throw new Error('keystore'); return { address: store[walletId] || null }; },
    importWallet: async ({ walletId, mnemonic }) => { log.push('запись ' + walletId); store[walletId] = liar ? '0x' + '1'.repeat(40) : addr(mnemonic); return { address: store[walletId] }; },
    createWallet: async () => { throw new Error('плагин не должен сам создавать ключ'); }, listWallets: async () => ({ wallets: Object.keys(store) }) };
  // Как настоящий Capacitor: Proxy, который на любое имя отвечает функцией.
  const window = { ethers, SecureWallet: new Proxy({}, { get: (_, k) => (k in plugin ? plugin[k] : async () => { throw new Error('not implemented'); }) }) };
  const W = require(path.join(ROOT, 'desktop', 'lib', 'utxo_wallet.js')), { newMnemonic } = require(path.join(ROOT, 'src', 'vault', 'keys', 'keys.js'));
  const st = { typed: null, shown: null, detail: null, log, store, window, addr };
  let chain = Promise.resolve();
  const wrap = new Function('window', 'A', 'L', 'serial', 'confirm', 'cancelled', 'showPhrase', 'askPhrase', 'loginUtxoSilently', 'withErr', 'localStorage', src + '\nreturn window.AVBridgeWrap;')(
    window, { E: { keys: { newMnemonic } }, W }, (ru) => ru, (fn) => (a) => { const r = chain.then(() => fn(a || {})); chain = r.catch(() => {}); return r; },
    async (title, message, detail) => { log.push('вопрос'); st.detail = detail; return agree; }, cancelled,
    async (title, note, phrase) => { log.push('показ'); st.shown = phrase; if (!write) throw cancelled(); },
    async (title, note, check) => { log.push('ввод'); if ((await check(st.typed)) !== true) throw new Error('не та фраза'); return st.typed; },
    async () => { log.push('BTC/LTC'); }, (o) => o, { getItem: () => migrated });
  wrap(); st.wrap = wrap;
  return st;
}
(async () => {
  {   // мост и фоновый сторож аварийного адреса
    const src = bridge.slice(bridge.indexOf("let ethSaid = '';"), bridge.indexOf('  // Фоновый сторож Android получает план каждого сейфа сам')), sent = [], w = {}; let asks = 0, broken = false;
    new Function('window', 'Tower', 'ensureBackground', 'console', src)(w, { eth: async (g) => { sent.push(JSON.stringify(g)); if (broken) throw new Error('x'); } }, () => { asks++; }, { error() {} });
    const g = { user: '0x1', em: '0x2', next: '', vaults: 1 }, tick = () => new Promise((r) => setTimeout(r, 5));
    w.EthGuard.set({ ...g, phrase: 'лишнее' }); w.EthGuard.set({ ...g }); await tick(); const one = sent.splice(0); const bg = asks;
    w.EthGuard.set({ ...g, vaults: 0 }); await tick(); const off = sent.splice(0); w.EthGuard.set({}); await tick(); const twice = sent.splice(0);
    broken = true; w.EthGuard.set(g); await tick(); broken = false; w.EthGuard.set(g); await tick(); const again = sent.splice(0);
    say(one.join() === JSON.stringify(g) && bg === 1 && off.join() === '{}' && !twice.length && asks === 2 && again.length === 2, 'мост передаёт сторожу кошелёк, признанный адрес и число сейфов — один раз; сейфов нет — снимает с охраны; сбой — повторяет', JSON.stringify([one, bg, off, twice, asks, again]));
  }
  { const s = shieldStand(); const r = await s.api.showPhrases({}); await s.api.showPhrase('т', 'п', 'ф'); await s.api.askPhrase('т', 'п', null);
    say(r === 'показано' && s.log.join(',') === 'запрет,проверка,ФРАЗЫ,снят,запрет,проверка,ФРАЗА,снят,запрет,проверка,ВВОД,снят', 'основная сеть: запрет снимков → проверка телефона → фраза → запрет снят; так для сейфа, кошелька и ввода', s.log.join(',')); }
  { const s = shieldStand(); const e = await caught(s.api.shielded(async () => { throw new Error('сбой'); })); say(e && e.message === 'сбой' && s.log.join(',') === 'запрет,снят', 'запрет снимается и после ошибки'); }
  { const s = shieldStand({ test: true }); await s.api.showPhrases({}); say(!s.log.includes('запрет') && s.log.includes('ФРАЗЫ'), 'тренировка — без запрета снимков'); }
  { const s = shieldStand({ risks: ['риск'] }), p = caught(s.api.showPhrases({})); await tick(); await tick(); s.nodes['#m-no'].onclick(); const e = await p;
    say(e && e.code === 'CANCELLED' && !s.log.includes('ФРАЗЫ') && s.log.at(-1) === 'снят', 'предупреждение можно отменить — фразы не показываются, сейф не пополняется', s.log.join(',')); }
  { const s = shieldStand({ risks: ['риск'] }), p = s.api.showPhrases({}); await tick(); await tick(); s.nodes['#m-ok'].onclick(); await p; await s.api.askPhrase('т', 'п', null);
    say(s.log.filter((x) => x === 'окно закрыто').length === 1 && s.log.includes('ФРАЗЫ') && s.log.includes('ВВОД'), '«Всё равно продолжить» — показ идёт дальше, второй раз подряд не спрашивает', s.log.join(',')); }
  { const no = shieldStand({ secureFails: true, answer: false }), e = await caught(no.api.showPhrase('т', 'п', 'ф')), yes = shieldStand({ secureFails: true, answer: true }); await yes.api.showPhrase('т', 'п', 'ф');
    say(e && e.code === 'CANCELLED' && !no.log.includes('ФРАЗА') && no.log.some((x) => /вопрос: Экран не защищён/.test(x)) && yes.log.includes('ФРАЗА'), 'запрет снимков не включился — фраза показывается только после «Всё равно продолжить»', no.log.join(',')); }

  { const s = keysStand(), SW = s.window.SecureWallet, r = await SW.createWallet({ walletId: 'main', wordCount: 24 });
    say(SW.ownWindow === true && JSON.stringify(Object.keys(r)) === '["address"]' && r.address === s.addr(s.shown) && s.shown.split(' ').length === 24 && s.log.join(',') === 'показ,запись main',
      'телефон: новый ключ — сначала показ и проверка записи, потом хранилище; странице — только адрес', s.log.join(','));
    say((await SW.listWallets()).wallets.length === 1, 'остальные вызовы плагина идут как раньше');
    const same = s.window.SecureWallet; s.wrap(); say(s.window.SecureWallet === same, 'обёртка ставится один раз — и ставится на настоящий плагин, который на любое имя отвечает функцией'); }
  { const s = keysStand({ write: false }), e = await caught(s.window.SecureWallet.createWallet({ walletId: 'recovery' })); say(e && e.code === 'CANCELLED' && !s.store.recovery, 'не записал фразу — ключ не сохраняется', s.log.join(',')); }
  { const old = '0x' + 'a1'.repeat(20), no = keysStand({ have: { main: old }, agree: false }), e = await caught(no.window.SecureWallet.createWallet({ walletId: 'main' }));
    const yes = keysStand({ have: { main: old } }); await yes.window.SecureWallet.createWallet({ walletId: 'main' });
    say(e && e.code === 'CANCELLED' && no.store.main === old && no.log.join(',') === 'вопрос' && no.detail.includes(old) && yes.log.join(',') === 'вопрос,показ,запись main' && yes.store.main !== old,
      'ключ уже есть — вопрос со старым адресом; без согласия новый не показывается и старый цел', no.log.join(',')); }
  { const s = keysStand({ broken: ['main'], agree: false }); s.typed = 'test test test test test test test test test test test junk'; const e = await caught(s.window.SecureWallet.importWallet({ walletId: 'main' }));
    say(e && e.code === 'CANCELLED' && /не читается/.test(s.detail) && !s.log.includes('запись main'), 'прежний ключ не читается — это не «ключа нет»: о замене всё равно спрашивает', s.log.join(',')); }
  { const phrase = 'test test test test test test test test test test test junk', s0 = keysStand(), a = s0.addr(phrase);
    const clash = keysStand({ have: { owner: a } }); clash.typed = phrase; const e = await caught(clash.window.SecureWallet.importWallet({ walletId: 'main' }));
    const leg = keysStand({ have: { main: a } }); leg.typed = phrase; const r = await leg.window.SecureWallet.importWallet({ walletId: 'owner' });
    const mig = keysStand({ have: { main: a }, migrated: '1' }); mig.typed = phrase; const e2 = await caught(mig.window.SecureWallet.importWallet({ walletId: 'owner' }));
    say(e && /уже стоит как «Кошелёк Ethereum»/.test(e.message) && !clash.store.main && e2 && /Основной ключ/.test(e2.message), 'фраза кошелька не может стать основным ключом, и наоборот', e && e.message);
    say(r.address === a && leg.log.join(',') === 'ввод,запись owner,BTC/LTC', 'прежняя версия держала кошелёк под именем main — его фраза принимается как фраза кошелька; BTC/LTC открывается ею же', leg.log.join(',')); }
  { const s = keysStand(), SW = s.window.SecureWallet; s.typed = 'abandon '.repeat(12).trim();
    const bad = []; for (const id of ['', 'x', '__proto__', 'constructor', 'toString', null, undefined, 7, {}]) bad.push(await caught(SW.createWallet({ walletId: id })));
    const e1 = await caught(SW.importWallet({ walletId: 'main', mnemonic: 'test test' })), e2 = await caught(SW.importWallet({ walletId: 'main' }));
    say(bad.every((x) => x && /Неизвестный ключ/.test(x.message)) && e1 && /от страницы не принимается/.test(e1.message) && e2 && !s.log.some((x) => /запись/.test(x)), 'чужое имя ключа, фраза от страницы, фраза с ошибкой — отказ без записи', s.log.join(',')); }
  { const s = keysStand({ liar: true }), e = await caught(s.window.SecureWallet.createWallet({ walletId: 'main' })); say(e && /не тот ключ/.test(e.message), 'хранилище вернуло другой адрес — ошибка, а не «готово»'); }
  say(/await putKey\(\{ walletId: 'owner', mnemonic: phrase \}\);/.test(bridge) && !/SW\.importWallet\(\{ walletId: 'owner'/.test(bridge), 'вход одной фразой пишет ключ прямо в хранилище телефона, без второго окна ввода');

  // Старые телефоны (Android 5–7): системный браузер без Object.hasOwn и AbortSignal.timeout. Движок обязан загрузиться и посчитать адрес.
{ const { execFileSync } = require('child_process'), R = path.join(__dirname, '..', '..');
  execFileSync(process.execPath, [path.join(R, 'mobile', 'build.js')], { stdio: 'pipe' });
  let out = ''; try { out = execFileSync(process.execPath, ['-e', `delete Object.hasOwn; delete AbortSignal.timeout; const A = require(${JSON.stringify(path.join(R, 'mobile', 'test', 'node_env.js'))});
    A.W.init().then(() => { console.log(A.W.makeWatch(A.W.seedFromMnemonic('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'), 'btc-mainnet').at(84, 0, 0).address); process.exit(0); });`], { stdio: 'pipe', encoding: 'utf8' }).trim(); } catch (e) { out = String(e.stderr || e).split('\n').slice(0, 6).join(' '); }
  say(out === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'движок телефона работает и на старом системном браузере', out.slice(0, 300)); }

// ── распаковка строки резерва: короткая строка не разворачивается в гигабайты ──
{
  const r = require('child_process').spawnSync(process.execPath, ['-e', `
    const m = require(${JSON.stringify(path.join(ROOT, 'mobile', 'shims', 'zlib.js'))}), z = require('zlib');
    const same = m.inflateRawSync(z.deflateRawSync(Buffer.from('строка резерва')), { maxOutputLength: 100 }).toString() === 'строка резерва' && z.inflateRawSync(m.deflateRawSync(Buffer.from('abc'))).toString() === 'abc';
    let big = 'развернулась'; try { m.inflateRawSync(z.deflateRawSync(Buffer.alloc(30e6)), { maxOutputLength: 65536 }); } catch (e) { big = e.code; }
    let bad = 'принята'; try { m.inflateRawSync(Buffer.from('мусор, а не сжатые данные')); } catch (e) { bad = 'отказ'; }
    console.log(JSON.stringify([same, big, bad]));`], { encoding: 'utf8', env: { ...process.env, NODE_PATH: path.join(ROOT, 'mobile', 'nm') } });
  say(r.stdout.trim() === '[true,"ERR_BUFFER_TOO_LARGE","отказ"]', 'распаковка на телефоне держит предел размера, как на компьютере', r.stdout + r.stderr);
}

// ── чужая страница от имени приложения (посредник Capacitor, CVE-2026-103922) ──
{
  const at = mainAct.indexOf('getBridge().setWebViewClient(new com.anchorvaultcoin.wallet.security.PageGuard(getBridge()));');
  say(at > mainAct.indexOf('super.onCreate(savedInstanceState);') && at < mainAct.indexOf('        enter();'), 'заслон ставится сразу после запуска окна, до входа');
  say(/path\.startsWith\("\/_capacitor_"\)/.test(paths) && /PagePaths\.closed\(u\.getPath\(\)\)/.test(guard), 'закрыты все служебные адреса Capacitor, по тому же раскодированному пути, что видит он сам');
  say((guard.match(/closed\(/g) || []).length === 5 && /403, "Forbidden"/.test(guard) && (guard.match(/shouldOverrideUrlLoading\(WebView view, (WebResourceRequest request|String url)\)/g) || []).length === 2,
    'закрыты и запросы, и переходы — новые и старые телефоны');
  // Пульт сам этими адресами не пользуется — иначе заслон сломал бы его.
  const uses = ['docs/pulse_test_utxo.html', 'mobile/vault_bridge.js', 'mobile/make_page.js', 'mobile/entry.js'].filter((f) => /_capacitor_|convertFileSrc|CapacitorHttp/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  const cfg = JSON.parse(fs.readFileSync(path.join(SRC, 'assets', 'capacitor.config.json'), 'utf8'));
  say(!uses.length && !(cfg.plugins || {}).CapacitorHttp && JSON.stringify(cfg.server.allowNavigation) === '[]' && !cfg.server.url, 'пульту служебные адреса не нужны, переходы на чужие сайты в окне не разрешены', uses.join());
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
