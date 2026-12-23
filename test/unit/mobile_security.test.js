// Проверка телефона в приложении на Android: оценка результатов (страница), предупреждение
// перед фразами и защита экрана фраз (мост), нативный плагин и манифест (статически).
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
const bridge = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
const SRC = path.join(ROOT, 'mobile', 'android-src', 'app', 'src', 'main');
const java = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'security', 'SecurityPlugin.java'), 'utf8');
const mainAct = fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'MainActivity.java'), 'utf8');
const manifest = fs.readFileSync(path.join(SRC, 'AndroidManifest.xml'), 'utf8');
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
say(/function showPhrases\(a\) \{ return shielded\(async \(\) => \{ await phraseWarn\(true\); return showPhrasesRaw\(a\); \}\); \}/.test(bridge)
  && /function askPhrase\(title, note, check\) \{ return shielded\(async \(\) => \{ await phraseWarn\(true\); return askPhraseRaw\(title, note, check\); \}\); \}/.test(bridge),
  'показ и ввод фраз идут через проверку и защиту экрана');
say(/async function shielded\(fn\) \{\s*if \(training\(\)\) return fn\(\);\s*if \(shieldN\+\+ === 0\) \{ try \{ await Dev\.secure\(\{ on: true \}\); \} catch \(_\) \{\} \}\s*try \{ return await fn\(\); \} finally \{ if \(--shieldN === 0\) \{ try \{ await Dev\.secure\(\{ on: false \}\); \} catch \(_\) \{\} \} \}/.test(bridge),
  'основная сеть: снимки экрана запрещены на время фраз и всегда снимаются после (finally); тренировка — без запрета');
say(/m\.q\('#m-no'\)\.onclick = \(\) => \{ m\.close\(\); rej\(new Error\(L\('Отменено пользователем'/.test(bridge.slice(bridge.indexOf('async function phraseWarn'), bridge.indexOf('function showPhrases(a)'))),
  'предупреждение можно отменить — фразы не показываются, сейф не пополняется');
say(/window\.SecureDevice = \{\s*scan: async \(\) => Dev\.scan\(\),\s*open: async/.test(bridge) && /withErr\(window\.SecureDevice\)/.test(bridge), 'SecureDevice: только scan и open, ошибки переводятся');
say(['проверка телефона не удалась: x', 'не удалось открыть настройки', 'нет окна приложения', 'не удалось защитить экран: x'].every((m) => {
  const re = bridge.match(/\/\^([^\n]*?)\$\/, '[^']*', '[^']*', '[^']*'\]/g) || [];
  return re.some((line) => { try { return new RegExp('^' + line.slice(2, line.indexOf('$/,'))+ '$').test(m); } catch (_) { return false; } });
}), 'ответы нативного плагина переведены на три языка');

const svcSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'utxo_service.js'), 'utf8');
say(/receive: async \(a\) => \{[\s\S]{0,300}return s\.utxo\.receive\(\{ \.\.\.c, index: a && a\.index \}\);/.test(bridge) && !/lastRecv/.test(bridge)
  && /receive: watch\.at\(84, 0, recvIdx\)\.address, receiveIndex: recvIdx/.test(svcSrc)
  && /balance: async \(a\) => \(await ready\)\.utxo\.scan\(\{ \.\.\.coinArgs\(a \|\| \{\}\), index: a && a\.index \}\)/.test(bridge),
  'адрес для приёма не «прыгает»: основной или выбранный человеком — одинаково на телефоне и компьютере');
{ const calls = html.match(/window\.SecureUtxo\.(balance|receive)\(\{[^}]*\}/g) || [];
  say(calls.length >= 6 && calls.every((x) => /index:/.test(x)), `страница везде передаёт выбранный номер адреса (${calls.length})`, calls.filter((x) => !/index:/.test(x)).join(' | ')); }
say(/const UW_RECV_MAX=10;/.test(html) && /onclick="uwNewAddr\(\)"/.test(html) && /onclick="uwMainAddr\(\)"/.test(html)
  && ['uw_addr_main', 'uw_addr_extra', 'uw_addr_new', 'uw_addr_back', 'uw_addr_hint', 'uw_addr_limit'].every((k) => new RegExp('^\\s*' + k + ':\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}', 'm').test(html)),
  'кнопки «Новый адрес» и «Основной адрес», тексты на трёх языках');

{ const W = (f) => fs.readFileSync(path.join(SRC, 'java', 'com', 'anchorvaultcoin', 'wallet', 'watch', f), 'utf8');
  const esp = W('Esplora.java'), store = W('WatchStore.java'), plug = W('WatchtowerPlugin.java'), eng = W('WatchEngine.java');
  { const { NETWORKS } = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js'));
    const { SOURCES } = require(path.join(ROOT, 'desktop', 'lib', 'utxo_chain.js'));
    const nets = ['btc-mainnet', 'btc-signet', 'ltc-mainnet', 'ltc-testnet4'];
    const gOk = nets.every((n) => new RegExp('case "' + n + '": return "' + NETWORKS[n].genesis + '";').test(esp));
    const sOk = nets.every((n) => new RegExp('case "' + n + '": return Arrays\\.asList\\(' + SOURCES[n].map((u) => '"' + u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '"').join(', ') + '\\);').test(esp));
    say(gOk && sOk && (esp.match(/setInstanceFollowRedirects\(false\)/g) || []).length === 2 && /return tipFrom\(sources, checkedGet\);/.test(esp)
      && /heightFrom\(sources, checkedGet, txid\)/.test(esp) && /ensure\(sourceOf\(url\)\); return post\(url, body\);/.test(esp),
      'сторож Android: те же обозреватели и генезисы, что на компьютере; перенаправления запрещены; каждый источник проверен по генезису; высота — наибольшая'); }
  say(/if \(reject != null\) throw reject;\s*if \(ok != null\) return ok;\s*if \(dup != null\) throw dup;/.test(esp)
    && /static final long DUP_GRACE_MS/.test(eng) && /if \(!m\.startsWith\("http 400"\)\) return false;/.test(eng)
    && !/if \(st\.sent\.contains\(L\.cancelTxid\)\) \{ st\.lastStatus = "cancel:"/.test(eng),
    'сторож: отказ одного обозревателя не прячется за «принято» или «уже знаю»; «уже знаю» без видимой отмены дольше 20 минут — тревога');
  say(/if \(missing && last == null\) return null;/.test(esp), 'обозреватели: «транзакции нет» — только если ВСЕ ответили 404; молчание одного — «не знаю»');
  say(/public List<String> corruptIds\(\)/.test(store) && /r\.put\("corrupt", bad\);/.test(plug) && /corrupt\.isEmpty\(\)\)\);/.test(plug),
    'испорченные планы сторожа не пропадают молча: статус их показывает и перестаёт быть «в порядке»');
  say(/for \(const id of \(st && Array\.isArray\(st\.corrupt\) \? st\.corrupt : \[\]\)\) if \(!ids\.has\(id\)\)/.test(bridge) && /st\.corrupt\.length \? String\(st\.corrupt\.length\)/.test(bridge),
    'при запуске планы сейфов переписываются заново, мусор без сейфа убирается, о сбое — сообщение');
  say(/const p = saving\.then\(\(\) => Box\.save\(\{ data \}\)\);[\s\S]{0,500}toast\(L\('Данные не сохранились на телефоне: '/.test(bridge), 'ошибка сохранения на телефоне видна человеку, а не только в консоли'); }
{ const vs = fs.readFileSync(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'), 'utf8');
  say(/publishing = true;[\s\S]{0,1200}FUNDING_UNCERTAIN/.test(vs) && /if \(!funded && !publishing\) \{/.test(vs), 'после попытки отправить пополнение сейф и его ключи не удаляются (ответ сети мог потеряться)'); }

// ── нативный плагин и манифест ──
say(/@CapacitorPlugin\(name = "DeviceSecurity"\)/.test(java) && /registerPlugin\(com\.anchorvaultcoin\.wallet\.security\.SecurityPlugin\.class\)/.test(mainAct), 'плагин DeviceSecurity зарегистрирован');
say(/RELEASE_CERT_SHA256 = "[0-9a-f]{64}"/.test(java) && /getApkContentsSigners\(\)/.test(java), 'подпись приложения сверяется с отпечатком сертификата выпусков');
say(!/java\.net|HttpURLConnection|okhttp|Socket/.test(java), 'плагин ничего не отправляет в сеть');
say(/setHideOverlayWindows\(true\); overlayHidden = true;/.test(mainAct) && /android\.permission\.HIDE_OVERLAY_WINDOWS/.test(manifest), 'Android 12+: чужие окна поверх кошелька скрываются');
say(/r\.put\("overlay", com\.anchorvaultcoin\.wallet\.MainActivity\.overlayHidden\)/.test(java) && !/r\.put\("overlay", Build\.VERSION/.test(java), 'проверка телефона показывает, включилось ли скрытие чужих окон на деле, а не версию Android');
{ const m = html.match(/^\s*vl_watch_phone:\{ru:"([^"]*)",en:"([^"]*)",zh:"([^"]*)"\}/m);
  say(m && /при закрытом приложении/.test(m[1]) && /откладывать/.test(m[1]) && m[2] && m[3] && /t\(window\.Capacitor\?'vl_watch_phone':'vl_watch'\)/.test(html), 'на телефоне честно сказано: сторож работает в фоне, но Android может откладывать проверку'); }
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
say(/if\(d\) av\.push\(`<button class="btn btnxs" onclick="vlSecOpen\('play',''\)">\$\{E\(t\(d\.play\?'sc_av_play':'sc_av_sys'\)\)\}<\/button>`\);/.test(paint),
  'кнопка проверки на вирусы есть на любом телефоне: с Google — Play Protect, без Google — настройки безопасности');

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
