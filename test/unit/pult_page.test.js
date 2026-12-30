// ПУЛЬТ КАК ФАЙЛ: то, что можно проверить без браузера.
//
// Правило проекта «JS пульта обязан парситься» до сих пор выполнялось руками
// (извлечь <script> и позвать node --check). Руками — значит иногда. Здесь оно
// стало обычным набором, а заодно проверяются вещи, которые ломались молча:
// ключ перевода, забытый в одном из трёх языков, показывается человеку как
// служебное имя вроде «u_w_bal», и заметить это можно только глазами.
//
// Плюс две регрессии на правки этой сессии:
//   * пункта «Мой сейф на Bitcoin» в меню больше нет (монета выбирается
//     переключателем), но маршрут utxo сохранён и достижим;
//   * в карточке переводов BTC/LTC не осталось поля «ваш узел» — подписывает
//     встроенный кошелёк, а адрес узла задаётся при запуске моста.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const FILE = path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html');
const html = fs.readFileSync(FILE, 'utf8');

console.log('══ 1. скрипты страницы разбираются ══\n');
{
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m, n = 0, bad = [];
  while ((m = re.exec(html))) {
    n++;
    const line = html.slice(0, m.index).split('\n').length;
    try { new vm.Script(m[1], { filename: `pulse_test_utxo.html#${n}` }); }
    catch (e) { bad.push(`скрипт ${n} (строка ${line}): ${e.message}`); }
  }
  say(n >= 1, `встроенных скриптов на странице: ${n}`);
  say(bad.length === 0, 'каждый разбирается как JavaScript', bad.join('; '));
}

console.log('\n══ 2. переводы: три языка у каждого ключа ══\n');
{
  const from = html.indexOf('const I18N = {');
  say(from > 0, 'словарь I18N найден');
  const seg = html.slice(from, html.indexOf('\n};', from));
  const defined = new Map();
  for (const m of seg.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:\s*\{(.*)\}\s*,\s*$/gm)) defined.set(m[1], m[2]);
  say(defined.size > 300, `объявлено ключей: ${defined.size}`);

  const used = new Set([...html.matchAll(/\bt\('([a-zA-Z0-9_]+)'\)/g)].map(m => m[1]));
  for (const m of html.matchAll(/data-i18n="([a-zA-Z0-9_]+)"/g)) used.add(m[1]);
  const missing = [...used].filter(k => !defined.has(k));
  say(missing.length === 0, `все использованные ключи (${used.size}) объявлены`, missing.slice(0, 10).join(', '));

  const incomplete = [...defined].filter(([, v]) => !(/\bru\s*:/.test(v) && /\ben\s*:/.test(v) && /\bzh\s*:/.test(v))).map(([k]) => k);
  say(incomplete.length === 0, 'у каждого ключа есть ru, en и zh', incomplete.slice(0, 10).join(', '));

  // Ключ может браться и не через t(): у подсказок своя обёртка tip('...'),
  // а часть имён собирается на месте. Поэтому «мёртвым» считается только тот,
  // чьё имя вообще нигде на странице не встречается, кроме объявления.
  const dead = [...defined.keys()].filter(k => {
    if (used.has(k)) return false;
    const hits = html.split(`'${k}'`).length - 1 + (html.split(`"${k}"`).length - 1);
    return hits === 0;
  });
  // Неиспользуемые ключи в словаре есть и в оригинальном пульте, и в блоке
  // Bitcoin от прошлых заходов — чинить чужое этот набор не должен. Провалом
  // считается мусор в карточке переводов: её правили сейчас, и осиротевший
  // ключ здесь означал бы, что строку убрали, а перевод на трёх языках забыли.
  const deadOwn = dead.filter(k => /^u_(w|send)_/.test(k));
  say(deadOwn.length === 0, 'в карточке переводов неиспользуемых ключей нет', deadOwn.slice(0, 10).join(', '));
  if (dead.length) console.log(`       (в словаре всего ${dead.length} ключей без ссылок — наследство прошлых версий)`);
}

console.log('\n══ 3. меню: отдельного пункта «сейф на Bitcoin» нет ══\n');
{
  const nav = html.slice(html.indexOf('<nav id="nav"'), html.indexOf('</nav>'));
  say(!/data-r="utxo"/.test(nav), 'пункта меню с маршрутом utxo нет: монета выбирается переключателем');
  say(!/nav_utxo/.test(nav) && !/nav_section_utxo/.test(nav), 'и заголовка раздела тоже нет');
  say(/ROUTES\.utxo\s*=\s*rUtxo/.test(html), 'сам маршрут utxo сохранён и зарегистрирован');
  say(/uxAssetBar\(\)/.test(html), 'переключатель монеты Ξ / ₿ на месте — через него и открывается сейф на Bitcoin');
}

console.log('\n══ 4. переводы BTC/LTC: узел у человека больше не спрашивают ══\n');
{
  say(!/id="uxs-node"/.test(html), 'поля ввода адреса узла в карточке переводов нет');
  say(!/u_send_neednode|u_send_node\s*:/.test(html), 'строки «укажите свой узел» в словаре не осталось');
  say(/\/wallet\/prepare/.test(html) && /\/wallet\/send/.test(html), 'перевод идёт через ручки встроенного кошелька');
  say(!/'\/prepare-send'/.test(html) && !/'\/broadcast'/.test(html), 'старые ручки «через кошелёк узла» страницей не вызываются');
  say(/uxCall\('\/wallet'\)/.test(html), 'состояние кошелька спрашивается у моста, а не угадывается страницей');
  // Ключей в этом контуре нет: страница не отправляет мосту ни фразу, ни пароль.
  // Ищем именно ПОЛЯ запроса: слово «AV_WALLET_PASSWORD» в подсказке-команде
  // безвредно, а `password:` в теле POST означало бы секрет через страницу.
  // Адреса сейфа и кошелька выглядят одинаково, а последствия разные: монета,
  // отправленная на адрес сейфа обычным переводом, оттуда не выйдет никогда.
  // Сравнение обязано быть нечувствительным к регистру и пробелам: адрес сейфа
  // ЗАГЛАВНЫМИ допустим по BIP-173, и побуквенное сравнение его пропускало.
  // Сами адреса — ниже, «адреса загруженного сейфа — на всех уровнях».
  say(html.split('if(uxVaultAddrs(UX.verified).has(toKey)){').length === 3,
      'перевод на адрес загруженного сейфа не даётся отправить');
  say(/const toKey=String\(to\)\.trim\(\)\.toLowerCase\(\)/.test(html),
      'и эта проверка не обходится ни регистром, ни пробелами');
  say(/u_w_vault_addr/.test(html), 'и человеку объясняется, почему именно');

  // Отправка — единственное необратимое действие на странице. Если мост не
  // ответил вовсе, неизвестно, ушёл перевод или нет, и показывать сырую ошибку
  // браузера («Failed to fetch») нельзя: человек нажмёт «Отправить» ещё раз.
  say(/e\.code \? uxErr\(e\.message, e\.code\) : uxErr\(t\('u_w_send_unknown'\)\)/.test(html),
      'молчание моста при отправке отличается от отказа моста');
  say(/u_w_send_unknown[\s\S]{0,200}Не отправляйте второй раз/.test(html),
      'и человеку сказано не отправлять второй раз, а сначала проверить');
  say(/if\(!UXS\.prepared\|\|UXS\.sending\) return;/.test(html) && /finally\{ UXS\.sending=false; \}/.test(html),
      'второй клик по «Отправить» во время отправки ничего не делает, и флаг снимается всегда');
  say(/acknowledgeReorg:!!UXS\.ackReorg/.test(html),
      'ответ человека про откат блока доходит и до отправки, а не только до подготовки');

  const script = html.slice(html.indexOf('const UXS'), html.indexOf('ROUTES.utxo'));
  const leaks = [...script.matchAll(/\b(mnemonic|passphrase|password|priv|seed|xprv)\s*:/gi)].map(m => m[0]);
  say(leaks.length === 0, 'в теле запросов страницы нет полей с секретами', leaks.join(', '));

  // ── суммы на экране обязаны совпадать с уходящими ДО САТОШИ ──
  // Пересчёт сатоши в монеты через число с плавающей точкой врёт в последнем
  // знаке: 7360568430333250 сатоши показывались как 73605684.30333249 вместо
  // 73605684.3033325. Ошибалась примерно каждая семнадцатая сумма от десяти
  // миллионов монет — то есть в пределах существующих биткоинов.
  {
    const src = html.match(/const uxFmt = \(sats\) => \{[\s\S]*?\n\};/);
    say(!!src, 'функция показа сумм найдена в странице');
    const uxFmt = src ? eval(src[0].replace('const uxFmt = ', '')) : () => '';
    const exact = (v) => {
      const s = BigInt(v), f = String(s % 100000000n).padStart(8, '0').replace(/0+$/, '');
      return (s / 100000000n).toString() + (f ? '.' + f : '');
    };
    // детерминированная выборка по ДЛИНЕ числа: ошибка живёт в длинных суммах
    let seed = 20260929;
    const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
    const bad = [];
    for (let L = 1; L <= 16 && bad.length < 3; L++)
      for (let i = 0; i < 400 && bad.length < 3; i++) {
        let d = String(1 + Math.floor(rnd() * 9));
        for (let k = 1; k < L; k++) d += String(Math.floor(rnd() * 10));
        if (BigInt(d) > 8400000000000000n) continue;
        if (uxFmt(d).trim() !== exact(d)) bad.push(`${d}: ${uxFmt(d).trim()} вместо ${exact(d)}`);
      }
    say(bad.length === 0, 'показ суммы точен до сатоши на любой длине числа', bad.join('; '));
    say(uxFmt('7360568430333250').trim() === '73605684.3033325', 'та самая сумма, на которой ловилась ошибка');
    say(uxFmt('0').trim() === '0' && uxFmt('1').trim() === '0.00000001', 'ноль и одна сатоши показываются верно');
  }
}

console.log('\n══ подтверждение перевода показывает ВСЕ выходы ══\n');
{
  // Подтверждение в терминале печатает КАЖДЫЙ выход именно потому, что лишний
  // выход на чужой адрес иначе выглядит как часть сдачи. На странице показывались
  // только получатель и сдача — а подтверждает человек по этому экрану.
  const send = html.slice(html.indexOf('window.uxPrepare='), html.indexOf('window.uxBroadcast='));
  say(send.length > 500, 'блок подготовки перевода найден', `${send.length} символов`);
  say(/\(p\.outputs\s*\|\|\s*\[\]\)\.map/.test(send), 'подтверждение обходит ВСЕ выходы транзакции, а не только получателя и сдачу');
  say(send.includes("t('u_out_all')") && send.includes("t('u_out_vault')")
      && send.includes("t('u_out_mine')") && send.includes("t('u_out_other')"),
      'каждый выход подписан: ваш, чужой или адрес СЕЙФА');
  say(/vaultSet\.has\(a\.toLowerCase\(\)\)/.test(send),
      'метка адреса сейфа не обходится сменой регистра');
  // Адрес получателя обязан показываться ЦЕЛИКОМ: обрезанный адрес не даёт
  // заметить подмену буфера обмена с похожими началом и концом.
  say(send.includes('word-break:break-all') && /E\(p\.toAddress\)/.test(send),
      'адрес получателя показывается целиком, без обрезки');
  say(!/E\(String\(p\.toAddress\)\.slice\(/.test(send), 'адрес получателя нигде не обрезается');
}

console.log('\n══ адреса загруженного сейфа — на всех уровнях ══\n');
{
  // У нынешнего вида сейфа адрес вывода у каждого уровня свой. Монета, отправленная обычным переводом на любой из них, не вернётся.
  const at = html.indexOf('function uxVaultAddrs(v){'), addrs = new Function(html.slice(at, html.indexOf('\n}\n', at) + 3) + 'return uxVaultAddrs;')();
  const v = { ok: true, vault: 'BC1QA0', unvault: 'bc1qu0', levels: [{ vault: 'BC1QA0', unvault: 'bc1qu0' }, { vault: 'bc1qa1', unvault: 'BC1QU1' }, { vault: 'bc1qa2', unvault: 'bc1qu2' }] };
  say([...addrs(v)].sort().join() === 'bc1qa0,bc1qa1,bc1qa2,bc1qu0,bc1qu1,bc1qu2', 'собраны адреса хранения и вывода каждого уровня, регистр не важен');
  say([...addrs({ vault: 'bc1qa0', unvault: 'bc1qu0' })].length === 2 && addrs(null).size === 0 && addrs({ ...v, ok: false }).size === 0, 'паспорт без уровней, без сейфа и непринятый — без ошибок');
  say(html.includes('const vaultSet=uxVaultAddrs(UX.verified);'), 'и подтверждение перевода помечает по ним адреса сейфа');
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
