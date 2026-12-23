// ПУЛЬТ: КЛЮЧИ, СИДЫ, КУРС И УЗЛЫ.
//
// Браузерная версия ключей не генерирует: страницу из интернета могут подменить
// вместе со «случайными» ключами. Генерация — только в настольной версии, через
// главный процесс (window.SecureWallet / window.SecureSeed). Здесь проверяется:
// в странице нет ни одного генератора; подсветка слов и контрольная сумма BIP39
// в странице совпадают с эталонной библиотекой; курс на лету считается верно и
// не подставляется по устаревшим данным; список узлов — проверенный.

const fs = require('fs'), path = require('path'), vm = require('vm');
const { webcrypto } = require('crypto');
const bip39 = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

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
  say(/CONTRACT: '0x8E1F46fC913c4928303BbCEB92ccb7c54cD95BA4'/.test(html) && /address:'0x6a837125eeB63cc4D3d38E93e2adCd30a2603cF7'/.test(html), 'тренировка: контракт сейфов и ANCR в Sepolia');
  say(/const DEPLOY = AV_NET==='test' \? DEPLOY_TEST : DEPLOY_MAIN;/.test(html) && /CHAIN:    AV_NET==='test' \? 11155111 : 1,/.test(html), 'контракт и номер сети выбираются по режиму');
  say(!/createProvider\('mainnet'\)/.test(html) && /sepolia: \[/.test(html) && /NET_CHAIN = \{ mainnet: 1n, sepolia: 11155111n \}/.test(html), 'узлы Ethereum — по режиму, у Sepolia свой список и номер сети');
  say(/window\.netToggle=async function[\s\S]*?cdlg\([\s\S]*?localStorage\.setItem\('av-net'[\s\S]*?location\.reload\(\)/.test(html), 'смена режима — с подтверждением и перезагрузкой');
  say(/const NETSFX = AV_NET==='test' \? '\.sepolia' : '';/.test(html) && /const TOKKEY = 'av45tok'\+NETSFX;/.test(html) && /const LS_SNAP = 'av45\.snap'\+NETSFX;/.test(html), 'данные сетей в памяти страницы не смешиваются; ключи основной сети прежние');
  say(/UW\.mainnet = AV_NET!=='test';/.test(html), 'кошелёк BTC/LTC следует режиму: тренировка — signet и testnet4');
  // Сейфы BTC/LTC в приложении
  say((html.match(/window\.SecureVault\.[a-zA-Z]+\(/g) || []).every(x => /\.(list|create|start|finish|cancel|reservePreview|reserve|reserveAddress|setReserveAddress|cancelReserveAddress|core|watchPlan)\(/.test(x)) && /window\.SecureVault\.create\(/.test(html),
      'со страницы к SecureVault — список, создание, вывод, отмена, резервный вывод, резервная строка, строка сторожа');
  // Резервный вывод: подтверждение — 4 последних символа резервного адреса и удержание 3 с; сервис сверяет символы сам.
  say(/window\.vlReserve=async function[\s\S]*?reservePreview\([\s\S]*?rv-tail[\s\S]*?SecureVault\.reserve\(\{ id, tail: typed \}\)[\s\S]*?\/3000/.test(html),
      'резервный вывод: окно с суммами, ввод 4 символов адреса, удержание 3 секунды');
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
    const create = cut('async function swCreate()', 'async function utxoGen()');
    const iEl = create.indexOf('if (window.__ELECTRON__) {'), iRet = create.indexOf('swClose(); connect(); return;'), iMn = create.indexOf('r.mnemonic');
    say(iEl > 0 && iRet > iEl && iMn > iRet, 'создание ключа: в настольном приложении страница выходит раньше, чем читает r.mnemonic');
    const imp = cut('async function swShowImport()', '// Человеческое имя ключа');
    say(/if \(window\.__ELECTRON__\) \{[\s\S]*?importWallet\(\{ walletId: wid, lang: S\.lang \}\)[\s\S]*?return;\s*\}/.test(imp) && !/mnemonic/.test(imp.slice(0, imp.indexOf("const el = $('sw-import')"))),
        'импорт ключа: в настольном приложении страница не собирает фразу и не передаёт её — только имя ключа');
    const utxo = cut('async function utxoGen()', '// Проверка записи: человек вводит три слова');
    say(!/mnemonic|words\b(?!:24)/.test(utxo) && /createUtxoSeed\(\{ words:24, lang:S\.lang \}\)/.test(utxo) && /checkUtxoSeed\(\{ lang:S\.lang \}\)/.test(utxo),
        'фраза UTXO: страница получает только отпечаток — ни слов, ни сохранения в файл');
    say(!/saveUtxoSeedFile|utxoSave|kind:'utxo'/.test(html), 'в странице не осталось кода, который держит или сохраняет фразу UTXO');
    const wal = cut('function walletShow(r)', 'window.walletGen=walletGen');
    say(!/mnemonic|words\b/.test(wal) && /createWalletSeed\(\{ wordCount:wc, lang:S\.lang \}\)/.test(wal) && /checkWalletSeed\(\{ lang:S\.lang \}\)/.test(wal),
        'кошелёк BTC/LTC: страница передаёт только число слов и язык и получает только адреса — ни слов, ни файла');
    say(/<select id="wallet-wc"[\s\S]{0,200}value="12"[\s\S]{0,120}value="24"/.test(html), 'при создании кошелька можно выбрать 12 или 24 слова');
  }

  console.log('\n══ подсветка слов и контрольная сумма ══\n');
  const ctx = { window: { crypto: webcrypto }, crypto: webcrypto, Uint8Array, Array, Set, String, Math, parseInt };
  vm.createContext(ctx);
  vm.runInContext(between("const BIP39_EN=", "// Цвет поля:") + ';this.seedWordState=seedWordState;this.seedChecksumOk=seedChecksumOk;this.BIP39_EN=BIP39_EN;', ctx);
  say(ctx.BIP39_EN.length === 2048 && ctx.BIP39_EN.every((w, i) => w === wordlist[i]), 'словарь в странице — ровно английский BIP39 из 2048 слов');
  const S = ctx.seedWordState;
  say(S('abandon') === 'ok' && S(' Abandon ') === 'ok', 'слово из словаря — зелёное (регистр и пробелы не мешают)');
  say(S('aban') === 'partial', 'начало слова — жёлтое, пока дописывается');
  say(S('qqq') === 'bad' && S('abandonn') === 'bad', 'слова нет в словаре — красное');
  say(S('') === 'empty', 'пустое поле — без цвета');
  let agree = 0, total = 0, mism = '';
  for (let i = 0; i < 150; i++) {
    for (const bits of [128, 256]) {
      const m = bip39.generateMnemonic(wordlist, bits).split(' ');
      const variants = [m, [...m.slice(0, -1), m[0]], [m[1], m[0], ...m.slice(2)], [...m.slice(0, 5), wordlist[(wordlist.indexOf(m[5]) + 1) % 2048], ...m.slice(6)]];
      for (const v of variants) {
        total++;
        const mine = await ctx.seedChecksumOk(v), ref = bip39.validateMnemonic(v.join(' '), wordlist);
        if (mine === ref) agree++; else if (!mism) mism = v.join(' ');
      }
    }
  }
  say(agree === total, `контрольная сумма в странице совпадает с эталоном @scure/bip39 (${agree} из ${total}: верные, подмена последнего слова, перестановка, соседнее слово)`, mism);
  say(await ctx.seedChecksumOk('test test test test test test test test test test test junk'.split(' ')) === true, 'известная верная фраза принята');
  say(await ctx.seedChecksumOk(Array(12).fill('abandon')) === false, '12 × abandon — контрольная сумма не сходится');
  say(await ctx.seedChecksumOk(Array(15).fill('abandon')) === false, 'длина не 12 и не 24 — отказ');
  say(/sw-import-btn" disabled/.test(html) && /b\.disabled = !ok/.test(html), 'кнопка «Восстановить» закрыта, пока фраза не прошла проверку');
  say(/v===want \? 'ok' : \(BIP39_SET\.has\(v\) \? 'wrong'/.test(html), 'при проверке записи слово из словаря, но не то — красное');
  say(/function swClose\(\)\{\s*SEED_SHOWN=null;[\s\S]{0,260}\$\('swSetupBody'\)\.innerHTML='';/.test(html) && html.includes('onclick="swClose()">✕'),
      'фраза стирается при закрытии окна — и из памяти страницы, и из разметки');
  say(/async function showWalletSetup\(tab\) \{[\s\S]{0,200}if \(!window\.SecureWallet\) \{[\s\S]{0,200}kw_desktop_only[\s\S]{0,160}return;/.test(html),
      'в браузере экран ключей не показывает полей для слов — только где создать ключ');
  say(/if\(words\.length!==n\)\{[\s\S]{0,200}seed_paste_len/.test(html), 'вставка фразы другой длины не обрезается молча');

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
  say(/if\(inp&&inp\.dataset\.manual!=='1'\)\{/.test(html) && /oninput="this\.dataset\.manual=this\.value\?'1':'';this\.dataset\.auto=''"/.test(html),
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
    const run = async (reply) => {
      const pctx = { ethers: { JsonRpcProvider: fake(reply) }, C: { CONTRACT: '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929' }, BigInt, Promise, setTimeout, Error, String };
      vm.createContext(pctx);
      vm.runInContext(between('async function probeRpc(', '/* Сырой запрос к узлу') + ';this.probeRpc=probeRpc;', pctx);
      try { await pctx.probeRpc('https://x', 1n, 1000); return 'принят'; } catch (e) { return 'отвергнут'; }
    };
    say(await run('0x') === 'отвергнут', 'узел, который на eth_call отвечает пусто, в пул не попадает');
    say(await run(new Error('not whitelisted')) === 'отвергнут', 'узел, который на eth_call отвечает ошибкой, в пул не попадает');
    say(await run('0x' + '0'.repeat(24) + 'd3f9fee2e0500d856b11b9fe619fdf4658e482fe') === 'принят', 'исправный узел принимается');
  }
  say(/connect-src 'self' https: wss: http:\/\/127\.0\.0\.1:8777;/.test(html), 'политика страницы пускает к мосту UTXO только 127.0.0.1:8777');

  console.log('\n══ настольный режим: владелец и ключи подписи разделены ══\n');
  say(/getAddress\(\{walletId:'owner'\}\)/.test(html) && /new SecureWalletSigner\(S\.prov, S\.user, 'owner'\)/.test(html),
      'транзакции шлёт кошелёк владельца (owner), а не рабочий ключ');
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
    say(String(await r(() => sctx.swKeyFor('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).startsWith('ОТКАЗ:sw_owner_not_auth'), 'кошелёк владельца не подписывает за рабочий ключ (2FA контракта)');
    say(await r(() => sctx.swKeyFor('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', true)) === 'owner', 'приём сейфа подписывает кошелёк владельца — так требует контракт');
  }

  console.log('\n══ BTC и LTC в списке токенов ══\n');
  {
    // Список токенов: монеты UTXO-сейфов стоят рядом с токенами контракта.
    const store = {}; const routes = []; const menu = { innerHTML: '', style: {} }, lbl = { textContent: '' };
    const cctx = { UX: {}, S: { selTok: 'ANCR', route: 'home', user: null }, localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
      document: { getElementById: (id) => (id === 'tokMenu' ? menu : id === 'tokSelLbl' ? lbl : null) }, vaultTokens: () => ({ ANCR: {}, USDC: {} }),
      E: (x) => String(x), t: (k) => k, log: () => {}, route: (r) => routes.push(r), refreshIB: async () => {}, window: {}, Object, String };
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
