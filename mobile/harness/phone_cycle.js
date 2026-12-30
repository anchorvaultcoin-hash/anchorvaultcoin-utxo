// СТЕНД (не входит в APK): программа для телефона проходит весь путь сейфа в НАСТОЯЩЕМ браузере.
// Страница, мост, движок и подписант (Web Worker) — те же, что в APK, под той же строгой политикой страницы.
// Подменены только нативные плагины (mock_capacitor.js) и сеть (fake_net.js — цепь в памяти). Ни один запрос
// наружу не уходит. Окна программы «нажимает» фальшивый человек.
//
// Собрать: node mobile/harness/make.js --cycle   →  mobile/harness/www/cycle_test.html и cycle_main.html
// Открыть страницу; через минуту-две window.__cycle = { done, ok, fail, lines }. Адрес: ?phase=1 (весь путь; coins=btc|ltc —
// одна монета), затем ?phase=2 (перезапуск), затем стереть localStorage, кроме mock.backup, и ?phase=3 (новый телефон, копия).
// Второе устройство: cycle_test.html?phase=4 на чистом телефоне — камера читает коды с «компьютера» (pc_side.js).
// Кнопка «Назад» телефона: cycle_main.html?phase=5 на чистом телефоне — каждое окно, меню и раздел настоящей страницы.
(function () {
  'use strict';
  const A = window.AVM, E = A.E;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const loaded = new Promise((r) => (document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r()));

  // ── сеть: общая с настольным стендом (fake_net.js) ───────────────────────
  const KEEP = 'cycle.net';
  const { nets, net, accept, mine, fund, known, paid, seen, fetch: fakeFetch } = window.createFakeNet({ engine: E, networks: A.NETWORKS,
    load: () => JSON.parse(sessionStorage.getItem(KEEP)), keep: (o) => sessionStorage.setItem(KEEP, JSON.stringify(o)) });
  window.fetch = fakeFetch(window.fetch.bind(window), (u) => u.startsWith(location.origin) || /^[./]/.test(u));

  // ── человек ───────────────────────────────────────────────────────────────
  const BACKUP = /запасн|backup phrase|备用助记词/i;        // так на экране называется запасная фраза сейфа
  const OWN = 'cycle.paper', paper = () => JSON.parse(sessionStorage.getItem(OWN) || '{}'), put = (a, o) => { const p = paper(); p[a] = { ...p[a], ...o }; sessionStorage.setItem(OWN, JSON.stringify(p)); };   // что человек записал и сохранил: адрес сейфа → фраза и файл
  const human = { words: null, wallet: null, revault: {}, vault: null, asked: [], refuse: null, stop: false, idle: false };
  (async () => {
    await loaded;
    for (; !human.stop; await wait(15)) {
      if (human.idle) continue;
      const w = [...document.body.children].reverse().find((x) => x.querySelector && x.querySelector('#m-ok,#m-chk')); if (!w) continue;
      const q = (s) => w.querySelector(s), title = (w.firstChild.firstChild || {}).textContent || '', cells = [...w.querySelectorAll('div')].filter((d) => !d.children[1] && /^\s*\d+\.\s*[a-z]+$/.test(d.textContent));
      const about = (/(?:bc1|tb1|ltc1|tltc1)[0-9a-z]{30,90}/.exec(w.innerText) || [])[0], tail = (/…([0-9a-z]{8})/.exec(w.innerText) || [])[1], who = about || Object.keys(paper()).find((a) => tail && a.endsWith(tail));      // запечатанная строка называет только конец адреса
      if (q('#m-send')) { q('#m-send').click(); await wait(40); const f = localStorage.getItem('mock.share') || ''; q('#m-tail').value = 'QQQQ'; q('#m-ok').click(); await wait(20); if (!w.isConnected) human.asked.push('ЧУЖИЕ ЗНАКИ НЕ ПОДОШЛИ БЫ, НО ОКНО ИХ ПРИНЯЛО: ФРАЗА НЕ ПОДОШЛА');
        put(about, { file: f }); q('#m-tail').value = f.trim().slice(-4).toLowerCase(); q('#m-ok').click(); await wait(20); if (w.isConnected) { human.asked.push('ЗНАКИ НЕ ПОДОШЛИ'); q('#m-no').click(); } continue; }
      if (q('#m-show')) { q('#m-show').click(); continue; }
      if (q('input[data-i]')) { for (const i of w.querySelectorAll('input[data-i]')) i.value = human.words[Number(i.dataset.i)]; q('#m-chk').click(); await wait(20); if (w.isConnected) human.asked.push('СЛОВА НЕ ПОДОШЛИ'); continue; }
      if (cells.length >= 12) { human.words = cells.map((c) => c.textContent.replace(/^\s*\d+\.\s*/, '')); const p = human.words.join(' '); if (BACKUP.test(title)) human.revault.last = p; else if (/кошел|wallet|钱包/i.test(title)) human.wallet = p; else { human.vault = p; if (about) put(about, { phrase: p }); } q('#m-ok').click(); continue; }
      if (q('#m-ph')) { q('#m-ph').value = BACKUP.test(title) ? human.revault.use || human.revault.last : who ? (paper()[who] || {}).phrase || 'нет такой' : human.wallet; human.asked.push('фраза: ' + title); q('#m-ok').click(); await wait(400); if (w.isConnected) { human.asked.push('ФРАЗА НЕ ПОДОШЛА: ' + (q('#m-err') || {}).textContent); q('#m-no').click(); } continue; }
      human.asked.push(`${title} | ${w.textContent.slice(title.length, 600).replace(/\s+/g, ' ')}`);
      (human.refuse && human.refuse.test(title) ? q('#m-no') : q('#m-ok')).click();
    }
  })();

  // ── путь ──────────────────────────────────────────────────────────────────
  const R = window.__cycle = { done: false, ok: 0, fail: 0, lines: [], seen, human, nets, mine, fund };
  const violations = []; document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  const errors = []; window.addEventListener('error', (e) => errors.push(e.message)); window.addEventListener('unhandledrejection', (e) => errors.push('promise: ' + (e.reason && e.reason.message)));
  const say = (g, l, d = '') => { g ? R.ok++ : R.fail++; R.lines.push(`${g ? 'OK  ' : 'FAIL'} ${l}${!g && d ? ' — ' + d : ''}`); };
  const code = async (fn) => { try { await fn(); return null; } catch (e) { return `${e.code || ''} ${e.message}`; } };
  const args = new URLSearchParams(location.search), phase = args.get('phase') || '1';
  const outAddr = (nk) => { const k = E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true); return E.btc.p2wpkh(k, A.NETWORKS[nk]).address; };

  // Обход сторожа. Если в эту минуту уже идёт свой обход программы — дождаться и пройти ещё раз.
  async function rounds() { for (;;) { const r = await window.__AV_SVC.svc.vault.watchAll(); if (r.events) return r.events; await wait(200); } }
  async function cycle(coin, mainnet) {
    const nk = A.W.netKeyOf(coin, mainnet), c = { coin, mainnet }, name = nk, U = window.SecureUtxo, V = window.SecureVault, { svc, FS } = window.__AV_SVC;
    const ltc = coin === 'ltc', AMT = ltc ? '1' : '0.005', MANY = ltc ? 4200 : 1100, UNIT = 1e8;
    const rec = (await U.receive(c)), adr = rec.receive && (rec.receive.address || rec.receive);
    for (let i = 0; i < 6; i++) fund(nk, adr, ltc ? 2.5 * UNIT : 0.02 * UNIT);
    const b = await U.balance(c); say(JSON.stringify(b, (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(ltc ? '15' : '0.12'), `${name}: деньги пришли, кошелёк их видит`, JSON.stringify(b, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 200));
    say(/адрес|address|地址/i.test(await code(() => V.create({ ...c, level: 'SAFE', amount: AMT }))), `${name}: без аварийного адреса сейф не открыть`);
    const reserve = outAddr(nk); await V.setReserveAddress({ ...c, address: reserve });
    const find = async (id) => (await V.list(c)).vaults.find((v) => v.id === id), files = (id) => JSON.parse(FS.readFileSync(`/av/utxo-vaults/${nk}/${id}/bundle.json`, 'utf8')).presigned.chain.levels;
    const watch = async () => (await rounds()).map((e) => e.kind + (e.error ? ':' + e.error : ''));
    const inNet = (id) => net(nk).txs.has(id), fingers = window.__fingers, F0 = fingers.length, finger = (f) => { window.__finger = f; };
    // Сколько раз телефон спросил «это вы?», пока шло дело: подпись — один раз, готовая отмена и сторож — ни разу.
    const touch = async (n, what, fn) => { const k = fingers.length, r = await fn(); say(fingers.length - k === n, `${name}: ${what} — телефон спросил «это вы?» ${n} раз`, fingers.slice(k).join(', ')); return r; };

    const v1 = await touch(1, 'открыть сейф', () => V.create({ ...c, level: 'SAFE', amount: AMT })); mine(nk);
    let it = await find(v1.id); say(it && !it.error && inNet(files(v1.id)[0].from.txid), `${name}: сейф открыт, фразы показаны и проверены`, JSON.stringify(it)); R.item = it;
    { const own = paper()[v1.address] || {}; say(!!own.phrase && own.phrase !== human.wallet && (own.file || '').includes('…' + v1.address.slice(-8)) && !own.file.includes(v1.address) && /\nAVCORE1[0-9A-Z]{900,}\n$/.test(own.file) && !(it.toSave || []).length, `${name}: строка восстановления отправлена с телефона, основная фраза записана — напоминать не о чем`, `${Object.keys(own)} ${it.toSave}`); }
    say(!(await watch()).some((k) => /ALERT|cancel/.test(k)), `${name}: сторож спокоен`);
    await touch(1, 'начать вывод', () => V.start({ id: v1.id })); say(inNet(files(v1.id)[0].transition.txid), `${name}: вывод начат`); mine(nk);
    say(!(await watch()).some((k) => /cancel/.test(k)), `${name}: свой вывод сторож не отменяет`);
    const to = outAddr(nk), early = await code(() => V.finish({ id: v1.id, to })); say(early !== null, `${name}: раньше срока не завершить`); mine(nk, MANY);
    const f = await touch(1, 'завершить вывод', () => V.finish({ id: v1.id, to })); mine(nk);
    say(paid(nk, to) > 0.97 * Number(AMT) * UNIT, `${name}: деньги пришли на указанный адрес`, `${paid(nk, to)} ${JSON.stringify(f).slice(0, 200)}`);

    const v2 = await V.create({ ...c, level: 'VAULT', amount: AMT }); mine(nk);
    const no = []; for (const f of ['closed', 'lost', 'lockout']) { finger(f); no.push(await code(() => V.start({ id: v2.id }))); } finger('yes');
    say(/^CANCELLED /.test(no[0]) && no.slice(1).every((x) => /^IDENTITY .*(на месте|in place|仍在原处)/.test(x)) && !inNet(files(v2.id)[0].transition.txid) && (await find(v2.id)).state === 'IDLE', `${name}: палец не приложен или проверка сорвалась — вывод не начат, сказано почему`, no.join(' | '));
    await V.start({ id: v2.id }); mine(nk); finger('error'); await touch(0, 'отменить свой вывод', () => V.cancel({ id: v2.id })); finger('yes'); say(inNet(files(v2.id)[0].cancel.txid), `${name}: свой вывод отменён кнопкой, даже когда датчик не работает`); mine(nk);
    // Вор: публикует готовый переход из украденных файлов. Сторож внутри программы отменяет сам.
    accept(net(nk), files(v2.id)[1].transition.raw); mine(nk); const said = await touch(0, 'сторож отменяет чужой вывод', watch);
    say(inNet(files(v2.id)[1].cancel.txid), `${name}: чужой вывод сторож отменил сам`, said.join()); mine(nk); await watch();
    const tail = reserve.slice(-4), rs = await touch(1, 'аварийный вывод', () => V.reserve({ id: v2.id, tail })); mine(nk); await watch(); mine(nk);
    say(paid(nk, reserve) > 0.85 * Number(AMT) * UNIT, `${name}: аварийный вывод дошёл до аварийного адреса`, `${paid(nk, reserve)} ${JSON.stringify(rs).slice(0, 200)}`);

    const v3 = await V.create({ ...c, level: 'FORTRESS', amount: AMT }); human.revault.use = human.revault.last; mine(nk);
    await V.start({ id: v3.id }); mine(nk); say(!(await watch()).some((k) => /cancel/.test(k)), `${name}: FORTRESS — вывод подтверждён фразой с бумаги`);
    mine(nk, MANY); const to3 = outAddr(nk); await V.finish({ id: v3.id, to: to3 }); mine(nk); human.revault.use = null;
    say(paid(nk, to3) > 0.97 * Number(AMT) * UNIT, `${name}: FORTRESS завершён`, String(paid(nk, to3)));
    const v4 = await V.create({ ...c, level: 'SAFE', amount: AMT }); mine(nk); say(!!(await find(v4.id)) && !(await watch()).some((k) => /ALERT/.test(k)), `${name}: четвёртый сейф остаётся под охраной`);
    const h = await U.history(c); say(JSON.stringify(h, (k, v) => (typeof v === 'bigint' ? String(v) : v)).length > 500, `${name}: история кошелька читается`);
    // Простой перевод; один из сайтов не отвечает.
    if (!ltc) seen.dead.add(new URL(A.createChain({ netKey: nk, genesis: A.NETWORKS[nk].genesis, fetch: window.fetch }).sources[0].replace(/^(?!http)/, 'https://')).host);
    const to4 = outAddr(nk), p = await U.prepare({ ...c, to: to4, amount: ltc ? '0.1' : '0.001' }); await touch(1, 'обычный перевод', () => U.send({ id: p.id })); say(paid(nk, to4) === (ltc ? 0.1 : 0.001) * UNIT, `${name}: обычный перевод ушёл${ltc ? '' : ', хотя первый сайт молчит'}`, String(paid(nk, to4)));
    seen.dead.clear();
  }

  // Камера: видео с экрана «компьютера», где сменяются коды. Дальше всё настоящее — кнопка, окно камеры, разбор кодов.
  function aim(codes) {
    const cv = document.createElement('canvas'), cx = cv.getContext('2d'); let i = 0; cv.width = cv.height = 720;
    const draw = () => { const rows = codes[i++ % codes.length], px = Math.floor(720 / (rows.length + 8)), at = Math.floor((720 - px * rows.length) / 2); cx.fillStyle = '#fff'; cx.fillRect(0, 0, 720, 720); cx.fillStyle = '#000';
      rows.forEach((r, y) => [...r].forEach((b, x) => { if (b === '1') cx.fillRect(at + x * px, at + y * px, px, px); })); };
    draw(); const t = setInterval(draw, 450), stream = cv.captureStream(12);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => stream } }); return () => clearInterval(t);
  }
  const until = async (f, n = 400) => { for (let i = 0; i < n; i++) { const r = await f(); if (r) return r; await wait(100); } return null; };
  async function second() {
    const P = window.PC_SIDE, nk = P.net, V = window.SecureVault, box = () => document.getElementById('ph-box'), txid = P.level.transition.txid;
    known(nk, P.funding); mine(nk);
    await until(() => document.body.innerText.includes('AnchorVaultCoin') && $('page') && $('page').children.length); await wait(1500);      // страница открылась и показала главную
    UW.mainnet = false; tokMenuPickCoin('ltc'); route('ops');                       // на телефоне выбрана другая монета
    const scan = async (codes) => { const b = await until(() => document.querySelector('[data-click="vlScan()"]')); if (!b) throw new Error('нет кнопки «Сканировать код»'); const stop = aim(codes); b.click(); const r = await until(box); stop(); return r ? r.textContent.replace(/\s+/g, ' ') : ''; };
    const got = await scan(P.give); say(got.replace(/ /g, '').includes(P.code) && got.includes(P.address) && got.includes(P.reserve), `новый телефон без кошелька принял сейф камерой: ${P.give.length} кодов, показаны цифры, адрес сейфа и аварийный адрес`, got);
    if (args.get('stop') === 'box') return;                              // посмотреть на окно с цифрами глазами
    document.getElementById('ph-x').click(); const card = async (re) => until(() => { const el = document.getElementById('vl-list'); return el && re.test(el.innerText) && el; }, 100);
    say(UW.coin === 'btc', 'телефон сам открыл список сейфов нужной монеты', UW.coin);
    const el = await card(/компьютере\. Вывод|on the computer\. Start|在电脑上打开/), v = (await V.list({})).vaults.find((x) => x.id === P.id);
    say(!!el && v && v.companion === true && v.state === 'IDLE' && !el.querySelector(`[data-click="vlStart('${P.id}')"]`) && !!el.querySelector(`[data-click="vlReserve('${P.id}')"]`), 'карточка сейфа: «Начать вывод» нет, закрыть сейф можно', el ? el.innerText.slice(0, 300) : 'карточки нет');
    say(!!(await until(() => window.__tower.plans[P.id], 60)), 'фоновый сторож телефона уже охраняет этот сейф');
    say(/компьютер|computer|电脑/i.test(await code(() => V.start({ id: P.id })) || '') && !net(nk).txs.has(txid), 'сам телефон вывод не начнёт');
    window.BarcodeDetector = class { static async getSupportedFormats() { return ['qr_code']; } async detect() { throw new Error('Barcode detection service unavailable.'); } };   // телефон без служб Google
    const asked = human.asked.length, sent = await scan(P.start); say(net(nk).txs.has(txid) && human.asked.length > asked && /✓/.test(sent), 'код разрешения прочитан и без служб Google, человек подтвердил, вывод начат', sent); document.getElementById('ph-x').click(); mine(nk);
    say(!(await rounds()).some((e) => /cancel|ALERT/.test(e.kind)), 'свой вывод сторож телефона не отменяет');
    say(window.__tower.owner.some((o) => o.id === P.id && o.trans === txid), 'фоновому сторожу сказано, что этот вывод — свой', JSON.stringify(window.__tower.owner));
    await V.reserve({ id: P.id, tail: P.reserve.slice(-4) }); mine(nk); say(paid(nk, P.reserve) > 400000, 'сейф закрыт с телефона, деньги на аварийном адресе', String(paid(nk, P.reserve)));
  }

  // Кнопка «Назад»: Android зовёт avBack(). Здесь настоящая страница и настоящие окна.
  async function backKey() {
    human.idle = true; await until(() => $('page') && $('page').children.length); await wait(800);
    const press = () => window.avBack(), box = () => [...document.querySelectorAll('[data-win]')].pop(), q = (x) => box() && box().querySelector(x), shown = (id) => $(id).classList.contains('show'), res = (p) => p.then(() => 'да', (e) => e.code || e.message);
    route('home'); await wait(200); say(press() === false, 'на главной: назад некуда — приложение сворачивается');
    const flat = []; for (const r of ['ops', 'send', 'faq', 'devsec', 'link', 'em', 'set', 'open', 'trin', 'trout', 'tracc']) { route(r); await wait(120); const a = press(), h = S.route; if (a !== true || h !== 'home') flat.push(`${r}: ${a} ${h}`); } say(!flat.length, 'из любого раздела — на главную', flat.join('; '));
    // вопросы и окна страницы
    const ask = cdlg('Вопрос', 'Текст'); await wait(50); const a1 = press(), v1 = await ask; say(a1 === true && v1 === false && !shown('cm'), 'вопрос: «Назад» — это «Отмена»', `${a1} ${v1}`);
    const dead = []; for (const [id, open] of [['kwz', () => openKW('sg-key', 'x')], ['swSetup', () => showWalletSetup()], ['gem', () => $('gem').classList.add('show')], ['apSetup', () => $('apSetup').classList.add('show')], ['lov', () => showL('x')], ['txConfirmModal', () => $('txConfirmModal').classList.add('show')]]) {
      if (id === 'gem' && !$('ge-cancel').onclick) $('ge-cancel').onclick = () => $('gem').classList.remove('show');            // без кошелька Ethereum это окно не открыть: кнопку вешает showGEM
      try { await open(); } catch (e) { dead.push(id + ' не открылось: ' + e.message); continue; } await wait(60); const was = shown(id), a = press(); await wait(60); if (!was || a !== true || shown(id)) dead.push(`${id}: ${was} ${a} ${shown(id)}`); }
    say(!dead.length, 'окна ключей, кода, адреса, подписи и ожидания закрываются по одному', dead.join('; '));
    const menu = []; tokMenuToggle(); await wait(50); if ($('tokMenu').style.display !== 'block' || press() !== true || $('tokMenu').style.display !== 'none') menu.push('список монет'); notifPanelToggle(); await wait(50); if (press() !== true || $('notifPanel').style.display !== 'none') menu.push('колокольчик');
    $('bbg').click(); await wait(50); if (!$('sidebar').classList.contains('open') || press() !== true || $('sidebar').classList.contains('open') || $('sbb').classList.contains('show')) menu.push('боковое меню'); incomingPopup('1 BTC', 'x'); await wait(50); if (press() !== true || $('in-pop')) menu.push('поступление'); say(!menu.length && press() === false, 'список монет, колокольчик, меню, «Вам поступило»', menu.join());
    // фразы
    const words = () => [...box().querySelectorAll('div')].filter((d) => !d.children[1] && /^\s*\d+\.\s*[a-z]+$/.test(d.textContent)).map((d) => d.textContent.trim()).join(' '), seed = () => res(window.SecureSeed.createWalletSeed({ wordCount: 12 })), warned = seed(); await until(box);
    say(press() === true && await warned === 'CANCELLED' && !box(), 'предупреждение «фразы могут подсмотреть»: назад — это отказ'); const made = seed(); await until(box); q('#m-ok').click(); await until(() => box() && words());
    const w1 = words(), a2 = press(); say(a2 === t('back_phrase') && words() === w1 && w1.split(' ').length === 24, 'слова на экране: окно стоит, сказано, как выйти', String(a2)); q('#m-ok').click(); await wait(50);
    q('input[data-i]').value = 'abandon'; const a3 = press(); await wait(50); say(a3 === true && words() === w1, 'проверка слов: назад — к тем же словам', `${a3}`); say(press() === t('back_phrase'), 'и там окно снова стоит'); q('#m-no').click(); say(await made === 'CANCELLED' && !box(), 'выйти можно только своей «Отменой»');
    const inl = res(window.SecureUtxo.login()); await until(() => q('#m-ph')); q('#m-ph').value = 'abandon ability'; const a4 = press(), still = !!q('#m-ph') && q('#m-ph').value === 'abandon ability'; q('#m-ph').value = ''; const a5 = press(); say(a4 === t('back_phrase') && still && a5 === true && await inl === 'CANCELLED' && !box(), 'ввод фразы: начатая не теряется, пустое окно закрывается', `${a4} ${a5}`);
    // начатая форма: кошелёк создаёт «человек», дальше снова одни нажатия «Назад»
    human.idle = false; await window.SecureSeed.createWalletSeed({ wordCount: 12 }); human.idle = true; tokMenuPickCoin('btc'); route('send');
    const inp = await until(() => [...$('page').querySelectorAll('input')].find((x) => !x.readOnly && !x.disabled && !/checkbox|hidden/.test(x.type)), 60); if (!inp) throw new Error('нет поля для ввода: ' + $('page').innerText.slice(0, 200)); inp.value = '0.5'; press(); await wait(60); const asks = shown('cm') && $('cmt').textContent; press(); await wait(60); const kept = S.route === 'send' && !shown('cm') && inp.isConnected && inp.value === '0.5';
    press(); await wait(60); await wait(800); $('cmy').click(); await wait(60); say(asks === t('back_q') && kept && S.route === 'home', 'начатая форма: сначала вопрос, второе «Назад» оставляет всё как есть, «Уйти» уводит', `${asks} ${kept} ${S.route}`);
    say(press() === false, 'всё закрыто — приложение сворачивается');
  }

  // Телефон пропал вместе с копией. На новом — только отправленный себе файл и основная фраза с бумаги; кошелька здесь ещё нет.
  async function lost(mainnet) {
    const own = Object.entries(paper()).slice(-1)[0], [address, { file }] = own, coin = /^t?ltc1/.test(address) ? 'ltc' : 'btc', nk = A.W.netKeyOf(coin, mainnet), V = window.SecureVault, all = async () => (await V.list({})).vaults;
    await until(() => $('page') && $('page').children.length); await wait(800); say(!(await all()).length, 'новый телефон: сейфов нет');
    UW.mainnet = mainnet; tokMenuPickCoin(coin); route('ops'); const b = await until(() => document.querySelector('[data-click="vlRestore()"]'), 80); if (!b) throw new Error('нет кнопки «Восстановить сейф»'); b.click();
    await until(() => $('vr-text'), 30); $('vr-text').value = file.slice(0, 40) + ' не то'; $('vr-go').click(); await until(() => !$('vr-go').disabled && $('vr-out').innerText, 60); say(/нет строки|no recovery string|没有恢复字符串/i.test($('vr-out').innerText) && !(await all()).length, 'не тот файл: сказано, что не так', $('vr-out').innerText);
    $('vr-text').value = file; $('vr-go').click(); const box = await until(() => { const x = document.getElementById('ph-box'); return x && /✓/.test(x.innerText) && x.innerText; }, 200), v = (await all())[0];
    say(!!box && v && v.address === address && v.state === 'IDLE' && !v.error && !v.needPhrase && !(v.toSave || []).length, 'сейф вернулся по файлу и основной фразе', `${box} ${JSON.stringify(v)}`);
    say(!!(await until(() => window.__tower.plans[v.id], 60)), 'фоновый сторож телефона охраняет его'); say(!(await rounds()).some((e) => /ALERT|cancel/.test(e.kind)), 'сторож спокоен');
    await V.start({ id: v.id }); mine(nk); say(!(await rounds()).some((e) => /cancel/.test(e.kind)), 'свой вывод сторож не отменяет'); mine(nk, coin === 'ltc' ? 4200 : 1100); const to = outAddr(nk); await V.finish({ id: v.id, to }); mine(nk);
    say(paid(nk, to) > (coin === 'ltc' ? 0.95e8 : 480000), 'деньги на своём адресе', String(paid(nk, to)));
  }

  async function run() {
    await loaded;
    for (let i = 0; i < 200 && !window.__AV_SVC; i++) await wait(50);
    if (!window.__AV_SVC) throw new Error('службы не поднялись');
    const mainnet = !(typeof AV_NET !== 'undefined' && AV_NET === 'test');
    if (phase === '4') { await second(); return; }
    if (phase === '5') { await backKey(); return; }
    if (phase === '6') { await lost(mainnet); return; }
    if (phase === '1') {
      const w = await window.SecureSeed.createWalletSeed({ wordCount: 12 }); say(/^(bc1|tb1)/.test(w.btc) && /^(ltc1|tltc1)/.test(w.ltc), 'кошелёк создан, фраза записана и проверена', JSON.stringify(w));
      sessionStorage.setItem('cycle.wallet', human.wallet);
      for (const c of (args.get('coins') || 'btc,ltc').split(',')) await cycle(c, mainnet);
      const st = await window.SecureBackup.save(); say(st && st.at > 0, 'копия сейфов сохранена', JSON.stringify(st));
      say(Object.keys(window.__tower.plans).length >= 1, 'фоновый сторож телефона получил планы сейфов', Object.keys(window.__tower.plans).join());
    } else {
      human.wallet = sessionStorage.getItem('cycle.wallet');
      const list = async () => (await window.SecureVault.list({})).vaults, n0 = Number(sessionStorage.getItem('cycle.count'));
      if (phase === '3') {
        say(!(await list()).length, 'новый телефон: сейфов нет'); await window.SecureUtxo.login(); const r = await window.SecureBackup.restore(); say(r.restored > 0 && !r.need, 'копия восстановлена по фразе кошелька, основные фразы введены с бумаги', JSON.stringify(r));
      }
      const l = await list(); say(l.length === n0 && l.every((v) => !v.error && !v.needPhrase), phase === '3' ? 'все сейфы вернулись' : 'после перезапуска все сейфы на месте', `${l.length} из ${n0}: ${l.map((v) => v.error).filter(Boolean).join()}`);
      const ev = (await rounds()).map((e) => e.kind); say(!ev.some((k) => /ALERT|cancel/.test(k)), 'сторож читает их и спокоен', ev.join());
      const open = l.filter((v) => /^[0-9a-f]{16}$/.test(v.id)).slice(-1)[0], nk = `${open.coin}-${mainnet ? 'mainnet' : open.coin === 'btc' ? 'signet' : 'testnet4'}`; R.open = open;
      const alive = []; for (const v of l) { const k = `${v.coin}-${mainnet ? 'mainnet' : v.coin === 'btc' ? 'signet' : 'testnet4'}`, lv = JSON.parse(window.__AV_SVC.FS.readFileSync(`/av/utxo-vaults/${k}/${v.id}/bundle.json`, 'utf8')).presigned.chain.levels; if (net(k).txs.has(lv[0].from.txid) && !net(k).spent.has(`${lv[0].from.txid}:${lv[0].from.vout}`)) alive.push({ v, k, lv }); }
      say(alive.length === new Set(l.map((v) => v.coin)).size, 'из них с деньгами — по одному на монету', String(alive.length));
      for (const { v, k, lv } of phase === '3' ? alive : []) { accept(net(k), lv[0].transition.raw); mine(k); await rounds(); say(net(k).txs.has(lv[0].cancel.txid), `${k}: восстановленный сейф защищает деньги`); mine(k); }
    }
    sessionStorage.setItem('cycle.count', String((await window.SecureVault.list({})).vaults.length));
  }
  run().catch((e) => say(false, 'путь оборвался', `${e.code || ''} ${e.message} ${(e.stack || '').split('\n').slice(1, 4).join(' ').slice(0, 300)}`)).finally(async () => {
    await wait(300); human.stop = true;
    say(!violations.length, 'строгая политика страницы ничего своего не запретила', [...new Set(violations)].join('; '));
    say(!errors.length, 'на странице не было необработанных ошибок', [...new Set(errors)].slice(0, 5).join('; '));
    say(!seen.unknown.size, 'все запросы к обозревателю известны', [...seen.unknown].slice(0, 5).join('; '));
    say(!human.asked.some((x) => /НЕ ПОДОШЛ/.test(x)), 'записанные фразы подошли', human.asked.filter((x) => /НЕ ПОДОШЛ/.test(x)).join('; '));
    R.done = true; R.lines.push(`ИТОГ: ${R.ok} пройдено, ${R.fail} провалено.`); console.log(R.lines.join('\n'));
  });
})();
