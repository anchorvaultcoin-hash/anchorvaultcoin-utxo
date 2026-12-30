// ПУЛЬТ: КЛЮЧИ, СИДЫ, КУРС И УЗЛЫ.
//
// Браузерная версия ключей не генерирует: страницу из интернета могут подменить
// вместе со «случайными» ключами. Генерация — только в настольной версии, через
// главный процесс (window.SecureWallet / window.SecureSeed). Здесь проверяется:
// в странице нет ни одного генератора; подсветка слов и контрольная сумма BIP39
// в странице совпадают с эталонной библиотекой; курс на лету считается верно и
// не подставляется по устаревшим данным; список узлов — проверенный.

const fs = require('fs'), path = require('path'), vm = require('vm');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const { tr, total: trTotal } = require('./desktop_update_i18n.js');   // AV_TEST_LANG=en — подписи по-английски
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${tr(l)}`); if (d) console.log(`       ${d}`); };
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8');
const between = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); if (i < 0 || j < 0) throw new Error('нет куска ' + a); return html.slice(i, j); };

(async () => {
  console.log('══ в браузерной версии генерации нет ══\n');
  for (const [re, what] of [[/createRandom/, 'ethers.Wallet.createRandom'], [/getRandomValues/, 'crypto.getRandomValues'],
                            [/randomBytes/, 'randomBytes'], [/generateMnemonic|entropyToMnemonic|fromEntropy/, 'генератор фраз'],
                            [/HDNodeWallet|new ethers\.Wallet\(/, 'кошелёк ethers из страницы']])
    say(!re.test(html), `в странице нет: ${what}`);
  say(!/KW_GEN|kwGen|kwDownload/.test(html), 'мастер ключей больше не создаёт и не скачивает ключи');
  say(/function kwChoose\(\)\{[\s\S]*?kw_desktop_only[\s\S]*?kwMM\(\)/.test(html) && !/kwgenbtn/.test(html),
      'мастер ключей в браузере: только MetaMask и ручной ввод, с объяснением, где создать ключ');
  say(/window\.SecureWallet\.createWallet\(/.test(html) && /window\.SecureSeed\.createUtxoSeed\(/.test(html),
      'создание ключа и фразы — только вызовом настольного приложения');
  say((html.match(/window\.SecureSeed\.[a-zA-Z]+\(/g) || []).every(x => /createUtxoSeed|checkUtxoSeed|createWalletSeed|checkWalletSeed|restoreAll/.test(x)),
      'со страницы к SecureSeed — только создание и проверка фраз (UTXO и кошелька BTC/LTC) и единое восстановление');
  say((html.match(/window\.SecureUtxo\.[a-zA-Z]+\(/g) || []).every(x => /status|login|logout|balance|receive|history|prepare|send/.test(x)) && /window\.SecureUtxo\.login\(/.test(html),
      'со страницы к SecureUtxo — вход, баланс, перевод; фраза и ключи туда не передаются');
  say(!/SecureUtxo\.[a-z]+\(\{[^}]*mnemonic/i.test(html) && !/restoreAll\(\{[^}]*mnemonic/i.test(html), 'страница не отправляет фразу ни во вход, ни в восстановление');
  say(/function raChecks[\s\S]*?activeVaultIdByToken[\s\S]*?getVaultAuth[\s\S]*?ra_missing/.test(html), 'после восстановления пульт сверяет ключи Main/Recovery каждого сейфа с ключами приложения');
  say(/ra_utxo/.test(html) && /function raReport[\s\S]*?ra_utxo/.test(html), 'и прямо говорит, что нужно для сейфов BTC/LTC');
  say(/balRows=\[\.\.\.anc, \{ sym:'ETH', bal:ethBal/.test(html) && /const balHtml=balRows\.map\(balRow\)\.join\(''\)\+utxoRows;/.test(html) && /data-net="\$\{c\}"/.test(html), 'на главной (шаблон v2): вкладка ERC-20 — ANCR, ETH, остальные; BTC и LTC — на своих вкладках');
  // Переключатель «основная сеть / тренировка»
  say(/const AV_NET = \(\(\)=>\{ try\{ return localStorage\.getItem\('av-net'\)==='test' \? 'test' : 'main'/.test(html), 'режим сети читается при загрузке; по умолчанию — основная');
  say(/CONTRACT: '0xbE5546e9BB99C4f9769d1Ae38F6E56FA56dE5BFB'/.test(html) && /address:'0xa867828b458B35060e6241919e9DA77bA59471Da'/.test(html), 'тренировка: контракт сейфов и ANCR в Sepolia');
  say(/const DEPLOY = AV_NET==='test' \? DEPLOY_TEST : DEPLOY_MAIN;/.test(html) && /CHAIN:    AV_NET==='test' \? 11155111 : 1,/.test(html), 'контракт и номер сети выбираются по режиму');
  say(!/createProvider\('mainnet'\)/.test(html) && /sepolia: \[/.test(html) && /NET_CHAIN = \{ mainnet: 1n, sepolia: 11155111n \}/.test(html), 'узлы Ethereum — по режиму, у Sepolia свой список и номер сети');
  say(/window\.netToggle=async function[\s\S]*?cdlg\([\s\S]*?localStorage\.setItem\('av-net'[\s\S]*?location\.reload\(\)/.test(html), 'смена режима — с подтверждением и перезагрузкой');
  say(/const NETSFX = AV_NET==='test' \? '\.sepolia' : '';/.test(html) && /const TOKKEY = 'av45tok'\+NETSFX;/.test(html) && /const LS_SNAP = 'av45\.snap'\+NETSFX;/.test(html), 'данные сетей в памяти страницы не смешиваются; ключи основной сети прежние');
  say(/UW\.mainnet = AV_NET!=='test';/.test(html), 'кошелёк BTC/LTC следует режиму: тренировка — signet и testnet4');
  // Сейфы BTC/LTC в приложении
  say((html.match(/window\.SecureVault\.[a-zA-Z]+\(/g) || []).every(x => /\.(list|create|start|finish|cancel|reservePreview|reserve|reserveAddress|setReserveAddress|cancelReserveAddress|core|saveCore|pickCore|restore|addPhrase|watchPlan|phoneGive|phoneLost|scan)\(/.test(x)) && /window\.SecureVault\.create\(/.test(html),
      'со страницы к SecureVault — список, создание, вывод, отмена, аварийный вывод, строка восстановления, восстановление сейфа, строка сторожа, второе устройство');
  // Восстановление: страница отдаёт только запечатанную строку, фразу спрашивает отдельное окно.
  { const got = (html.match(/SecureVault\.(saveCore|pickCore|restore|addPhrase)\((\{[^}]*\})?\)/g) || []).map((x) => x.replace(/\s+/g, '')).sort();
    say(JSON.stringify(got) === JSON.stringify(["SecureVault.addPhrase({id,lang:S.lang})", "SecureVault.pickCore()", "SecureVault.restore({text:$('vr-text').value,mainnet:UW.mainnet,lang:S.lang})", "SecureVault.saveCore({id,lang:S.lang})"]),
      'восстановление и сохранение строки: со страницы уходят только номер сейфа, строка, сеть и язык', JSON.stringify(got)); }
  // Аварийный вывод: подтверждение — 4 последних символа аварийного адреса и удержание 3 с; сервис сверяет символы сам.
  say(/window\.vlReserve=async function[\s\S]*?reservePreview\([\s\S]*?rv-tail[\s\S]*?SecureVault\.reserve\(\{ id, tail: typed, lang:S\.lang \}\)[\s\S]*?\/3000/.test(html),
      'аварийный вывод: окно с суммами, ввод 4 символов адреса, удержание 3 секунды');
  say(!/SecureVault\.[a-z]+\(\{[^}]*(mnemonic|phrase|priv)/i.test(html), 'страница не передаёт сейфу ни фраз, ни ключей');
  say(/if\(window\.SecureVault\)\{[\s\S]{0,700}?setTimeout\(vlRefresh, 0\);\s*return page==='open' \? vlNewCard\(\) : vlListCard\(\);/.test(html) && /UX\.start = window\.SecureVault \? '' : 'create';/.test(html), 'в приложении экран BTC/LTC — сейфы и кошелёк кнопками, без команд терминала (и при «Открыть сейф»)');
  say(/function vlItem[\s\S]*?vl_start[\s\S]*?vl_finish[\s\S]*?vl_cancel/.test(html), 'у сейфа кнопки «Начать вывод», «Завершить», «Отменить»');
  for (const k of ['vl_title', 'vl_how', 'vl_st_alien', 'vl_core_note', 'vl_watch', 'vl_limit_btc', 'vl_limit_ltc'])
    say(new RegExp(`^  ${k}:\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}`, 'm').test(html), `строка ${k} есть на трёх языках`);
  say(/id="trainbar"/.test(html) && /^  net_train_bar:\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\}/m.test(html), 'в тренировке видна полоса «ТРЕНИРОВКА» на трёх языках');
  say(/id="hb-\$\{c\}"/.test(html) && /function uwHomeBalances[\s\S]*?SecureUtxo\.balance/.test(html), 'на главной — строки BTC и LTC из кошелька приложения');
  for (const k of ['ra_title', 'ra_missing', 'ra_utxo', 'uw_title', 'uw_login', 'uw_main_closed', 'uw_check'])
    say(new RegExp(`^  ${k}:\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}`, 'm').test(html), `строка ${k} есть на трёх языках`);

  console.log('\n══ настольное приложение: фразы в страницу не попадают ══\n');
  {
    const cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); return html.slice(i, j); };
    const utxo = cut('async function utxoGen()', '// Кошелёк BTC и LTC. Фразу создаёт,');
    say(!/mnemonic|words\b(?!:24)/.test(utxo) && /createUtxoSeed\(\{ words:24, lang:S\.lang \}\)/.test(utxo) && /checkUtxoSeed\(\{ lang:S\.lang \}\)/.test(utxo),
        'фраза UTXO: страница получает только отпечаток — ни слов, ни сохранения в файл');
    say(!/saveUtxoSeedFile|utxoSave|kind:'utxo'/.test(html), 'в странице не осталось кода, который держит или сохраняет фразу UTXO');
    const wal = cut('function walletShow(r)', 'window.walletGen=walletGen');
    say(!/mnemonic|words\b/.test(wal) && /createWalletSeed\(\{ wordCount:wc, lang:S\.lang \}\)/.test(wal) && /checkWalletSeed\(\{ lang:S\.lang \}\)/.test(wal),
        'кошелёк BTC/LTC: страница передаёт только число слов и язык и получает только адреса — ни слов, ни файла');
    say(/<select id="wallet-wc"[\s\S]{0,200}value="12"[\s\S]{0,120}value="24"/.test(html), 'при создании кошелька можно выбрать 12 или 24 слова');
  }

  console.log('\n══ секретные фразы: странице их не показывают и у неё не спрашивают ══\n');
  {
    // Ни словаря, ни полей для слов, ни разбора ответа с фразой: показ, проверка записи и ввод — в окне приложения
    // (desktop_seedwin.test.js — компьютер, mobile_security.test.js — телефон).
    const js = html.replace(/<!--[\s\S]*?-->/g, '');
    say(!/abandon ability able about/.test(js) && !/BIP39/.test(js) && !/seed-w|sw-seed-grid|seed-v\b/.test(js), 'в странице нет словаря и полей для слов фразы');
    say(!/\.mnemonic\b|mnemonic\s*:|\.words\b/.test(js), 'страница не читает фразу из ответов приложения и сама её не передаёт');
    const own = (win) => { const c = { window: win }; vm.createContext(c); vm.runInContext(between('const swOwnWindow=', "let SW_TAB='eth';") + ';this.r=swOwnWindow();', c); return c.r; };
    const proxy = new Proxy({}, { get: () => () => Promise.resolve({ address: '0x', mnemonic: 'секрет' }) });
    say(own({}) === false && own({ SecureWallet: proxy }) === false && own({ SecureWallet: { ownWindow: true } }) === true && own({ SecureWallet: {}, __ELECTRON__: true }) === true,
      'создать или ввести фразу можно только там, где есть своё окно фраз; голый плагин телефона (на любое имя отвечает функцией) таким не считается');
    const run = async (name, win, sel = 'main') => {
      const log = [], c = { window: win, S: { lang: 'ru' }, parseInt, t: (k) => k, swName: (x) => x, sh: (x) => x, toast: (m, k) => log.push(k + ':' + m), swClose: () => log.push('close'), connect: () => log.push('connect'),
        $: (id) => ({ value: id === 'sw-wid' ? sel : '24' }) };
      vm.createContext(c);
      vm.runInContext(between('const swOwnWindow=', "let SW_TAB='eth';") + between('const vlCancelled=', '/* Доплата за скорость') + between('async function swShowImport() {', '// Человеческое имя ключа') + between('async function swCreate() {', "// Основная фраза сейфа: 24 слова") + `;this.p=${name}();`, c);
      await c.p; return log;
    };
    const asked = [];
    const good = { __ELECTRON__: true, SecureWallet: { createWallet: async (a) => { asked.push(a); return { address: '0xabc' }; }, importWallet: async (a) => { asked.push(a); return { address: '0xdef' }; } } };
    const made = await run('swCreate', good), rest = await run('swShowImport', good, 'recovery');
    say(made.join('|') === 'success:t_wallet_mademain · 0xabc|close|connect' && rest.join('|') === 'success:t_wallet_importedrecovery · 0xdef|close|connect'
      && JSON.stringify(asked) === JSON.stringify([{ walletId: 'main', wordCount: 24, lang: 'ru' }, { walletId: 'recovery', lang: 'ru' }]), 'создание и восстановление: странице приходит только адрес', JSON.stringify([made, rest, asked]));
    const leak = await run('swCreate', { SecureWallet: proxy }), leak2 = await run('swShowImport', { SecureWallet: proxy });
    say(leak.join('|') === 'warning:kw_desktop_only' && leak2.join('|') === 'warning:kw_desktop_only', 'плагин без своего окна — отказ: ключ без показанной фразы не создаётся', leak.join('|'));
    const no = await run('swCreate', { __ELECTRON__: true, SecureWallet: { createWallet: async () => { throw Object.assign(new Error('Отменено пользователем'), { code: 'CANCELLED' }); } } });
    const err = await run('swCreate', { __ELECTRON__: true, SecureWallet: { createWallet: async () => { throw new Error('заранее подписанная отмена не принята'); } } });
    say(no.length === 0 && err.length === 1 && /^error:/.test(err[0]), 'человек сам закрыл окно — без ошибки; настоящая ошибка показывается', JSON.stringify([no, err]));
  }
  say(/function swClose\(\)\{\s*\$\('swSetupBody'\)\.innerHTML='';/.test(html) && html.includes('data-click="swClose()">✕'), 'закрытие окна ключей стирает его содержимое');
  say(/async function showWalletSetup\(tab\) \{[\s\S]{0,200}if \(!swOwnWindow\(\)\) \{[\s\S]{0,200}kw_desktop_only[\s\S]{0,160}return;/.test(html),
      'в браузере экран ключей только объясняет, где создать ключ');

  console.log('\n══ курс на лету ══\n');
  const mctx = { C: { ANCR: '0x52FBd42e9c9CBD3E1CED969EE4245C0e6ED9219B' }, Date: { now: () => mctx.__now }, __now: 1_000_000, Number, String, AbortSignal };
  vm.createContext(mctx);
  vm.runInContext(between('const MKT={', 'async function mktRest()') + between('// Курс ANCR за 1 монету строкой', 'const mktUsd=') +
                  ';this.MKT=MKT;this.mktSet=mktSet;this.mktRate=mktRate;', mctx);
  mctx.mktSet('BTCUSDT', '64000');
  say(mctx.mktRate('btc') === null, 'цены ANCR нет (до листинга) — курс не подставляется');
  mctx.MKT.px.ancr = 0.8; mctx.MKT.at.ancr = mctx.__now;
  say(mctx.mktRate('btc') === '80000.000000', 'курс = цена монеты / цена ANCR (64 000 / 0,8 = 80 000 ANCR за 1 BTC)');
  mctx.mktSet('LTCUSDT', 'мусор');
  say(mctx.MKT.px.ltc === null && mctx.mktRate('ltc') === null, 'мусор вместо цены не принимается');
  mctx.mktSet('BTCUSDT', '-5');
  say(mctx.MKT.px.btc === 64000, 'отрицательная цена не принимается');
  mctx.__now += 61_000;
  say(mctx.mktRate('btc') === null, 'цена монеты старше минуты — курс не подставляется');
  say(/if\(inp&&inp\.dataset\.manual!=='1'\)\{/.test(html) && /id="fsr_\$\{coin\}"[^>]*data-input="fsTyped\(this\)"/.test(html) && /function fsTyped\(el\)\{ el\.dataset\.manual=el\.value\?'1':''; el\.dataset\.auto=''; \}/.test(html),
      'своё число Creator не перетирается курсом рынка');
  say(/else if\(inp\.dataset\.auto==='1'\)\{ inp\.value=''; inp\.dataset\.auto=''; \}/.test(html), 'устаревший курс рынка стирается из поля');
  say(/if\(inp&&inp\.dataset\.auto==='1'&&!mktRate\(coin\)\)\{toast\(t\('fs_rate_stale'\)/.test(html), 'кнопка «в ANCR» не отправляет устаревший рыночный курс');
  say(/const FEE_SWITCH_AUTO=1n;/.test(html) && html.includes("} else if(mode==='auto') w=FEE_SWITCH_AUTO;"), 'кнопка «по рынку» ставит на переключатель 1');
  say(/if\(w<=FEE_SWITCH_AUTO\|\|w>FEE_SWITCH_MAX_RATE\)/.test(html), 'фиксированный курс не может совпасть с меткой «по рынку»');
  {
    const A = require('../../src/vault/fee_control/ancr_fee.js');
    say(A.FEE_SWITCH_AUTO === 1n, 'значение «по рынку» в пульте (1) — то же, что читает программа вывода');
  }
  say(/if\(!\$\('fsm_btc'\)\)\{ mktStop\(\); return; \}/.test(html), 'ушли со страницы «Владелец» — поток курса закрывается');
  {
    // Цена ANCR для подстановки — по тем же правилам, что у программы вывода.
    const pctx = { Number, String, Array, Math };
    vm.createContext(pctx);
    vm.runInContext('const mktNum=(v)=>{ const n=Number(v); return Number.isFinite(n)&&n>0?n:null; };' +
      between('const MKT_MIN_POOL_USD=', 'async function mktAncr(){') + ';this.pick=mktPickPair;this.apart=mktApart;this.MIN=MKT_MIN_POOL_USD;this.SPREAD=MKT_ANCR_SPREAD_PCT;', pctx);
    const A = '0x52fbd42e9c9cbd3e1ced969ee4245c0e6ed9219b';
    const pair = (o) => ({ chainId: 'ethereum', baseToken: { address: A.toUpperCase().replace('0X', '0x') }, liquidity: { usd: 50000 }, priceUsd: '1.25', ...o });
    say(pctx.pick([pair({})], A).px === 1.25, 'пара с достаточной ликвидностью даёт цену (регистр адреса не важен)');
    say(pctx.pick([pair({ liquidity: { usd: 9999 } })], A).why === 'thin', 'пул тоньше 10 000 $ — цены нет: курс Creator’у не подставляется');
    say(pctx.pick([pair({ liquidity: { usd: 20000 }, priceUsd: '9' }), pair({ liquidity: { usd: 80000 }, priceUsd: '1.1' })], A).px === 1.1, 'из нескольких пар берётся самая ликвидная, а не первая');
    say(pctx.pick([pair({ chainId: 'bsc' })], A).why === 'none', 'пара в другой сети не считается');
    say(pctx.pick([pair({ baseToken: { address: '0x' + '1'.repeat(40) } })], A).why === 'none', 'пара, где ANCR не базовый токен, не считается');
    say(pctx.pick([], A).why === 'none' && pctx.pick(null, A).why === 'none' && pctx.pick({ error: 1 }, A).why === 'none', 'пусто или мусор вместо списка пар — цены нет');
    say(pctx.pick([pair({ priceUsd: 'мусор' })], A).why === 'none' && pctx.pick([pair({ priceUsd: '-1' })], A).why === 'none', 'мусор или минус вместо цены — цены нет');
    say(pctx.apart(1, 1.11, 10) === true && pctx.apart(1, 1.09, 10) === false, 'расхождение источников больше 10 % ловится');
    const M = require('../../src/vault/fee_control/market.js');
    say(pctx.MIN === 10000 && pctx.SPREAD === 10 && /MIN_POOL_USD = 10000/.test(fs.readFileSync(path.join(__dirname, '..', '..', 'src/vault/fee_control/market.js'), 'utf8')) && typeof M.marketRate === 'function',
        'порог пула и допуск расхождения в пульте те же, что в программе вывода');
  }

  console.log('\n══ узлы Ethereum ══\n');
  const list = [...html.match(/const RPC_LISTS = \{\s*mainnet: \[([\s\S]*?)\]/)[1].matchAll(/"(https:\/\/[^"]+)"/g)].map(x => x[1]);
  say(!list.some(u => /gateway\.fm|flashbots|meowrpc|pokt\.nodies|merkle|ethereum-public\.nodies/.test(u)), 'убраны закрытый узел, узлы без eth_call и узлы без предварительного запроса CORS');
  {
    const csp = require('../../desktop/lib/csp.js');
    const host = (u) => new URL(u).origin;
    say(list.every(u => csp.RPC_HOSTS.includes(host(u))), 'каждый узел пульта разрешён политикой настольной версии');
    say(!csp.RPC_HOSTS.some(h => /pokt\.nodies|merkle|ethereum-public\.nodies/.test(h)), 'в политике настольной версии нет убранных узлов');
  }
  say(list.length === 12 && new Set(list).size === 12, 'в списке 12 разных узлов');
  say(/p\.call\(\{ to: C\.CONTRACT, data: '0x02d05d3f' \}\)/.test(html), 'проверка узла читает контракт');
  {
    // Сама проверка узла — на поддельном узле: номер блока отдаёт, а eth_call
    // отвечает пусто (так ведут себя узлы «только для отправки»).
    const fake = (callReply) => function () {
      return { getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 123,
               call: async () => { if (callReply instanceof Error) throw callReply; return callReply; } };
    };
    const made = [];
    const run = async (reply) => {
      const pctx = { RPC_CUT_MS: 900, ethers: { JsonRpcProvider: function (rq, net, o) { made.push([rq.timeout, rq.tries, o.batchMaxCount]); return new (fake(reply))(); }, FetchRequest: class { setThrottleParams(x) { this.tries = x.maxAttempts; } } }, C: { CONTRACT: '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929' }, BigInt, Promise, setTimeout, Error, String };
      vm.createContext(pctx);
      vm.runInContext(between('async function probeRpc(', '/* Сырой запрос к узлу') + ';this.probeRpc=probeRpc;', pctx);
      try { await pctx.probeRpc('https://x', 1n, 1000); return 'принят'; } catch (e) { return 'отвергнут'; }
    };
    say(await run('0x') === 'отвергнут', 'узел, который на eth_call отвечает пусто, в пул не попадает');
    say(await run(new Error('not whitelisted')) === 'отвергнут', 'узел, который на eth_call отвечает ошибкой, в пул не попадает');
    say(await run('0x' + '0'.repeat(24) + 'd3f9fee2e0500d856b11b9fe619fdf4658e482fe') === 'принят', 'исправный узел принимается');
    say(made.every((x) => x.join() === '900,2,3'), 'запрос к узлу Ethereum: свой срок, без долгих повторов, не больше трёх вопросов разом', JSON.stringify(made));
  }
  {
    // Вход не ждёт молчащие узлы: проверку прошли трое — остальным ещё немного; первым остаётся узел, который выше в списке.
    const src = between('let RPC_POOL = [];', 'async function probeRpc(').replace('RPC_LATE_MS = 1500', 'RPC_LATE_MS = 60') + between('async function createProvider(', '/* ── Сверка данных перед подписью');
    const run = async (how) => {
      const nap = (ms) => new Promise((r) => setTimeout(r, ms)), bare = (u) => u.slice(8, -1);
      const c = { ETH_NET: 'mainnet', URL, RPC_LISTS: { mainnet: Object.keys(how).map((k) => `https://${k}/`) }, NET_CHAIN: { mainnet: 1n }, tl: (r) => r, log() {}, window: {}, console: { log() {} }, setTimeout, setInterval, clearInterval, Promise, Number, parseInt, Error,
        ethers: { JsonRpcProvider: class { constructor(u) { this.u = u; } } }, clearTimeout, String,
        rpcRaw: async (u) => { u = bare(u); await nap(Math.abs(how[u])); return how[u] < 0 ? { ok: false, err: 'нет ответа' } : { ok: true, chain: '0x1' }; }, probeRpc: async (u) => u };
      vm.createContext(c); vm.runInContext(src + ';this.go=async()=>(await createProvider()).u;this.pool=()=>RPC_POOL.map((x)=>x.url.slice(8,-1)).join();', c);
      const t = Date.now(); let p; try { p = bare(await c.go()); } catch (e) { p = 'отказ: ' + e.message; }
      return { p, ms: Date.now() - t, pool: c.pool, nap };
    };
    const a = await run({ молчит: -900, второй: 30, быстрый: 2, четвёртый: 10, поздний: 300 });
    say(a.p === 'второй' && a.ms < 280 && a.pool() === 'второй,быстрый,четвёртый', 'молчащий узел Ethereum не держит вход; главный — по списку, а не самый быстрый', `${a.p}, ${a.ms} мс, ${a.pool()}`);
    await a.nap(320); say(a.pool() === 'второй,быстрый,четвёртый,поздний', 'опоздавший узел добавляется к проверенным сам', a.pool());
    const b = await run({ молчит: -200, один: 5, два: 10 });
    say(b.p === 'один' && b.ms >= 190 && b.pool() === 'один,два', 'проверенных меньше трёх — ждём всех', `${b.p}, ${b.ms} мс`);
    const z = await run({ раз: -5, два: -5 });
    say(/^отказ: Узлы Ethereum недоступны/.test(z.p), 'не ответил никто — честный отказ', z.p);
  }
  say(/connect-src 'self' https: wss: http:\/\/127\.0\.0\.1:8777;/.test(html), 'политика страницы пускает к мосту UTXO только 127.0.0.1:8777');

  console.log('\n══ настольный режим: владелец и ключи подписи разделены ══\n');
  say(/getAddress\(\{walletId:'owner'\}\)/.test(html) && /new SecureWalletSigner\(node, wRes\.address, 'owner'\)/.test(html),
      'транзакции шлёт кошелёк Ethereum (owner), а не основной ключ');
  say(!/walletId:\s*'main'/.test(html) && !/'main' : 'recovery'/.test(html), 'нигде нет подписи «вслепую» ключом main');
  {
    const sctx = { window: { SecureWallet: { listWallets: async () => ({ wallets: [
      { walletId: 'owner', address: '0xAAAaaAAAaaaAAAaaaaaaAAAAaaaaaaaaAAAAaAaa' },
      { walletId: 'main', address: '0xBbbbbbBBBbbbBbbbBBbbbbbbBBbBBbbBbbbBbbBb' } ] }) } },
      uxSub: (str, m) => String(str).replace(/\{(\w+)\}/g, (_, k) => m[k]), t: (k) => k, String, Error };
    vm.createContext(sctx);
    vm.runInContext(between('async function swKeyFor(', '// ── Ключи и фразы') + ';this.swKeyFor=swKeyFor;', sctx);
    const r = async (f) => { try { return await f(); } catch (e) { return 'ОТКАЗ:' + e.message; } };
    say(await r(() => sctx.swKeyFor('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')) === 'main', 'ключ подписи выбирается по адресу из контракта (регистр не важен)');
    say(String(await r(() => sctx.swKeyFor('0x' + 'c'.repeat(40)))).startsWith('ОТКАЗ:sw_no_key_for'), 'нужного ключа нет — отказ до подписи, а не подпись другим');
    say(String(await r(() => sctx.swKeyFor('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).startsWith('ОТКАЗ:sw_owner_not_auth'), 'кошелёк Ethereum не подписывает за основной ключ (2FA контракта)');
    say(await r(() => sctx.swKeyFor('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', true)) === 'owner', 'приём сейфа подписывает кошелёк Ethereum — так требует контракт');
  }

  console.log('\n══ BTC и LTC в списке токенов ══\n');
  {
    // Список токенов: монеты UTXO-сейфов стоят рядом с токенами контракта.
    let slow = null; const form = {}; const store = {}; const routes = []; const menu = { innerHTML: '', style: {} }, lbl = { textContent: '' };
    const cctx = { UX: {}, S: { selTok: 'ANCR', route: 'home', user: null }, localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
      document: { getElementById: (id) => (id === 'tokMenu' ? menu : id === 'tokSelLbl' ? lbl : null) }, vaultTokens: () => ({ ANCR: {}, USDC: {} }),
      E: (x) => String(x), t: (k) => k, log: () => {}, route: (r) => routes.push(r), refreshIB: () => slow || Promise.resolve(), window: {}, Object, String, $: (id) => form[id] || null };
    vm.createContext(cctx);
    vm.runInContext(between('function fillTokSel(){', '/* Открыть/закрыть список токенов. */') + between('const UTXO_COINS=', '/* Клик мимо списка — закрыть.') +
      ';this.fill=fillTokSel;this.pickCoin=tokMenuPickCoin;this.pick=tokMenuPick;this.coinNow=uxCoinNow;', cctx);
    cctx.fill();
    say(/tokMenuPickCoin\('btc'\)/.test(menu.innerHTML) && /tokMenuPickCoin\('ltc'\)/.test(menu.innerHTML) && />BTC</.test(menu.innerHTML) && />LTC</.test(menu.innerHTML) && lbl.textContent === 'ANCR',
        'в списке токенов есть BTC и LTC; по умолчанию выбран токен контракта');
    cctx.pickCoin('ltc');
    say(cctx.UX.asset === 'btc' && store['ux-coin'] === 'ltc' && lbl.textContent === 'LTC' && routes[routes.length - 1] === 'ops' && cctx.coinNow() === 'ltc',
        'выбор LTC открывает «Мой сейф» в режиме UTXO, в шапке — LTC');
    cctx.pickCoin('doge');
    say(store['ux-coin'] === 'ltc', 'монеты не из списка не принимаются');
    await cctx.pick('USDC');
    say(cctx.UX.asset === 'eth' && store['ux-asset'] === 'eth' && cctx.S.selTok === 'USDC' && lbl.textContent === 'USDC' && cctx.coinNow() === null,
        'выбор токена контракта возвращает из режима UTXO к сейфам контракта');
    cctx.pickCoin('btc'); await cctx.pick('USDC');
    say(cctx.UX.asset === 'eth' && lbl.textContent === 'USDC', 'повторный выбор того же токена после монеты тоже возвращает к контракту');
    // Медленная сеть: раздел открывается сразу, а набранное в форме «Открыть сейф» переживает смену токена.
    for (const [i, v] of Object.entries({ opm: '0xM', opr: '0xR', opa: '5', oplv: '2' })) form[i] = { value: v };
    const n0 = routes.length; cctx.S.user = '0xu'; slow = new Promise(() => {}); cctx.pick('ANCR'); await 0;
    say(routes.length === n0 + 1 && JSON.stringify(cctx.S.openKeep) === JSON.stringify([['opm', '0xM'], ['opr', '0xR'], ['opa', '5'], ['oplv', '2']]), 'смена токена при медленной сети: раздел сразу новый, ключи и сумма сохранены', JSON.stringify([routes.length - n0, cctx.S.openKeep]));
  }

  console.log(tr('\n══ антифишинг ══\n'));
  {
    const actx = { window: {}, location: { protocol: 'https:', hostname: 'x', origin: 'https://x' }, localStorage: { getItem: () => null } };
    vm.createContext(actx);
    vm.runInContext(between('const OFFICIAL_ORIGINS=', 'const AP_FRAMED=') + ';this.apOfficial=apOfficial;', actx);
    const at = (u) => { const x = new URL(u); return actx.apOfficial({ protocol: x.protocol, hostname: x.hostname, origin: x.origin }); };
    say(at('https://anchorvaultcoin.com/pulse.html') && at('https://anchorvaultcoin-hash.github.io/anchor-vault-frontend/pulse.html'), 'официальные адреса принимаются');
    say(at('file:///opt/AnchorVaultCoin-UTXO/resources/app.asar/www/pulse_test_utxo.html') && at('http://127.0.0.1:8777/pulse_test_utxo.html'), 'настольное приложение и своя машина принимаются');
    say(!at('https://anchorvaultcoin.co/pulse.html') && !at('https://anchorvaultcoin.com.evil.io/') && !at('http://anchorvaultcoin.com/') && !at('https://anchorvau1tcoin.com/'),
        'похожие и чужие адреса, а также http вместо https — не официальные');
  }
  say(/async function txc\(name,p,details\)\{\s*if\(apBlocked\(\)\)\{ toast\(t\('ap_blocked'\)/.test(html), 'на чужом адресе транзакции заблокированы');
  say(/async function buildDom\(\)\{[\s\S]{0,120}if\(apBlocked\(\)\) throw new Error\(t\('ap_blocked'\)\);/.test(html), 'на чужом адресе подписи EIP-712 заблокированы');
  say(/if\(!apGuard\(\)\) return;/.test(html) && /window\.top!==window\.self/.test(html), 'во фрейме чужой страницы пульт не запускается');
  say(html.includes("$('cmb').innerHTML=apLine()+body;") && html.includes("$('txc-details').innerHTML = apLine() + details;"), 'код защиты показывается в каждом окне подтверждения');
  say(/const AP_CODE_OK=location\.protocol!=='file:'\|\|!!window\.__ELECTRON__;/.test(html) && /function apGet\(\)\{ if\(!AP_CODE_OK\) return '';/.test(html)
      && /window\.apSave=function\(\)\{\s*if\(!AP_CODE_OK\) return;/.test(html),
      'для файла с диска в обычном браузере код защиты не хранится и не показывается (хранилище там общее для всех локальных файлов)');
  say(/function apLine\(\)\{[\s\S]{0,400}\$\{E\(c\)\}/.test(html) && /b\.textContent=c\?'🛡 '\+c:'🛡 \?';/.test(html), 'код вставляется безопасно (экранирование, textContent)');

  FINISHED = true;
  console.log(trTotal(ok, fail) || `\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(x => { console.error(x); process.exit(2); });
