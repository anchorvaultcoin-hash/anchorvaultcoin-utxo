// СЕЙФ ETHEREUM НА СТРАНИЦЕ ПУЛЬТА: сроки вывода, ключи сейфа, наименьший вклад и список токенов.
//
// Правила здесь те же, что в контракте. Страница называет их ДО подписи и до платы за операцию: какого числа
// откроется вывод, почему этот адрес не годится в ключи, сколько надо внести. Куски берутся из самой страницы.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const { ethers } = require('../../desktop/node_modules/ethers');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const J = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
const A = (n) => ethers.getAddress('0x' + ethers.id('адрес ' + n).slice(26));
const ZERO = '0x' + '0'.repeat(40);
const line = (s) => cut(s, '\n') + '\n';

(async () => {
  // ── 1. когда откроется вывод ──
  {
    const src = cut('const delayEnd=', '/* Ключ сейфа только подписывает'), at = (now) => new Function('t', 'E', 'fd', 'chainNow', src + '\nreturn { shutTo, whyShut };')((k) => k + ' {date}', String, String, () => now);
    const now = 1_000_000, open = { depositedAt: BigInt(now - 3600), timelockHours: 0, voluntaryLockUntil: 0n }, wait = { ...open, timelockHours: 72 }, ice = { ...open, voluntaryLockUntil: BigInt(now + 500) }, both = { ...wait, voluntaryLockUntil: BigInt(now + 500) };
    const end = now - 3600 + 72 * 3600, W = at(now), ops = ['Withdraw', 'TransferVault', 'InitSecureTransfer', 'EarlyClose', 'RecoverToSafe', 'EmergencyWithdraw', 'RotateAuthKeys', 'SetTimelock'];
    const row = (v) => ops.map((op) => W.whyShut(op, v, {})).join('|');
    say(row(open) === '|||||||', 'задержки и заморозки нет — ни одна операция не остановлена', row(open));
    say(row(wait) === `lk_wd ${end}|lk_tr ${end}|lk_tr ${end}|||||`, 'задержка не прошла: вывод и передача ждут и дата названа, экстренные способы и смена ключей открыты', row(wait));
    say(row(ice) === `lk_wd ${now + 500}|lk_tr ${now + 500}|lk_tr ${now + 500}|lk_early ${now + 500}||||`, 'заморозка закрывает ещё и досрочное закрытие; аварийный адрес, вывод на любой адрес и смена ключей открыты', row(ice));
    say(row(both).startsWith(`lk_wd ${end}|`), 'задержка и заморозка вместе — названа более поздняя дата', row(both));
    const edge = at(end), last = at(end - 1), iceEdge = at(now + 500);
    say(edge.shutTo(wait) === 0 && last.shutTo(wait) === end && iceEdge.shutTo(ice) === 0, 'граница как в контракте: в ту самую секунду вывод уже открыт, за секунду до неё ещё нет', J([edge.shutTo(wait), last.shutTo(wait), iceEdge.shutTo(ice)]));
    const lock = (v, until) => W.whyShut('SetVoluntaryLock', v, { lockUntil: String(until) }), five = now + 5 * 365 * 86400;
    say(lock(ice, now + 400) === `lk_shorter ${now + 500}` && lock(ice, now + 500) === `lk_shorter ${now + 500}` && lock(ice, now + 501) === '' && lock(open, five) === '' && lock(open, five + 1).startsWith('lk_max'),
      'заморозка не укорачивается (контракт промолчал бы) и не длиннее пяти лет', J([lock(ice, now + 400), lock(ice, now + 501), lock(open, five), lock(open, five + 1)]));
  }

  // ── 2. что не может быть ключом ──
  {
    const sink = A('токен'), code = {}, S = { prov: { getCode: async (a) => { if (code[a] === 'сеть') throw new Error('timeout'); return code[a] || '0x'; } }, vlt: { globalEmergency: async () => A('аварийный') } };
    const K = new Function('S', 't', 'adrSink', line('const adrKey=') + cut('async function keyDead(', 'function vTlText(v){') + '\nreturn { keyDead, keyTrouble };')(S, (k) => k, (a) => String(a).toLowerCase() === sink.toLowerCase());
    code[A('контракт')] = '0x6080604052'; code[A('умный счёт')] = '0xef0100' + '11'.repeat(20); code[A('сеть молчит')] = 'сеть';
    const want = [['обычный', false], ['контракт', true], ['умный счёт', false], ['токен', true], ['сеть молчит', false]], got = [];
    for (const [n] of want) got.push(await K.keyDead(A('другой'), A(n)));
    say(got.join() === want.map((x) => x[1]).join(), 'ключом не станут контракт и адрес токена; обычный счёт и счёт в режиме smart account (EIP-7702) годятся; сеть молчит — не выдумываем', got.join());
    say(await K.keyDead('0x' + '0'.repeat(39) + '1', A('обычный')) && await K.keyDead(A('обычный'), '0x' + 'dead'.repeat(10)), 'почти пустой адрес и 0xdead… подписать не могут — в ключи не берём');
    say(await K.keyTrouble(A('я'), A('контракт'), A('б')) === 't_key_notkey' && await K.keyTrouble(A('я'), A('а'), A('аварийный').toLowerCase()) === 't_keys_res' && await K.keyTrouble(A('я'), A('а'), A('б')) === '',
      'контракт в роли ключа и ключ, равный аварийному адресу, названы до подписи');
  }

  // ── 3. наименьший вклад: сверяется то, что попадёт в сейф, после комиссии ──
  {
    const f = new Function('ethers', 't', line('const fu=') + cut('const minDep=', '/* Доход stETH') + '\nreturn { minDep, tooLow };')(ethers, () => '{m}|{n}'), bad = [];
    for (const d of [6, 8, 18]) for (const [lvl, bps] of [[0, 50n], [1, 150n], [2, 200n]]) {
      const m = (10n ** BigInt(d) + 99n) / 100n, net = (w) => w - w * bps / 10000n, tk = { decimals: d, symbol: 'X' };
      let w = m; while (net(w) < m) w += (m - net(w)) || 1n; while (net(w - 1n) >= m) w -= 1n;       // самый малый вклад, который примет контракт
      const no = f.tooLow(w - 1n, lvl, tk), [sm, sn] = no.split('|'), n = ethers.parseUnits(sn.replace(' X', ''), d);
      if (f.tooLow(w, lvl, tk) !== '' || !no || sm !== '0.01 X' || f.tooLow(n, lvl, tk) !== '' || n > w + w / 50n) bad.push(`${d}/${lvl}: ${w} ${no}`);
    }
    say(!bad.length, 'вклад на единицу меньше допустимого остановлен, ровно допустимый проходит; названная сумма действительно проходит — на всех уровнях и при 6, 8 и 18 знаках', bad.join(' ; '));
    say(f.tooLow(1n, 1, { dec: 6, sym: 'USDC' }).includes('USDC'), 'то же правило при пополнении открытого сейфа');
    // Мало — говорим до разрешения: оно стоит газа, а вклад всё равно не прошёл бы.
    const step = async (name, sum, vd) => {
      const did = [], w = {}, E = { opa: { value: sum }, da: { value: sum }, oplv: { value: '1' }, opob: {} };
      new Function('window', 'S', '$', 'ethers', 't', 'toast', 'amtOf', 'curTok', 'checkBalance', 'apprTk', line('const fu=') + cut('const minDep=', '/* Доход stETH') + cut(`window.${name}=async function(){`, '\n};\n') + '\n};\n')(
        w, { vd }, (i) => E[i], ethers, (k) => k + '{m}|{n}', (x) => did.push(String(x).split('{')[0].split('0')[0]), (i) => E[i].value, () => ({ address: '0xa', decimals: 18, symbol: 'X' }), async () => { did.push('баланс'); return true; }, async () => { did.push('разрешение'); return true; });
      await w[name](); return did.join();
    };
    const vd = { token: '0xa', dec: 18, sym: 'X', level: 2n }, got = [await step('doApr', '0.0101'), await step('doApr', '0.0102'), await step('dDA', '0.0102', vd), await step('dDA', '0.0103', vd)];
    say(got.join(' | ') === 't_below_min | баланс,разрешение,t_appr_done | t_below_min | баланс,разрешение,t_appr_dep', 'мало для сейфа — сказано до разрешения токенов, а не после него', got.join(' | '));
    const doOpen = cut('window.doOpen=async function(){', '\n};\n');
    say(doOpen.indexOf('tooLow(') > 0 && doOpen.indexOf('tooLow(') < doOpen.indexOf('.allowance(') && doOpen.indexOf('tooLow(') < doOpen.indexOf('supportedTokens('), 'при открытии сумма сверена раньше, чем спрошены узлы и разрешение');
  }

  // ── 4. «Всё»: сумма вывода без остатка ──
  {
    const got = [], S = {}, x = { value: '', dispatchEvent: (e) => got.push(e.type) };
    const w = {}; new Function('window', 'S', '$', 'ethers', 'Event', line('const fu=') + line('window.wdAll='))(w, S, (i) => (i === 'wa' ? x : null), ethers, class { constructor(t) { this.type = t; } });
    const run = (amount, dec) => { S.vd = { amount, dec }; x.value = ''; w.wdAll(); return x.value; };
    const vals = [[98500000000000000000n, 18], [100n * 10n ** 18n, 18], [1n, 18], [1234567n, 6], [10n ** 6n, 6]], bad = vals.filter(([a, d]) => ethers.parseUnits(run(a, d), d) !== a);
    say(!bad.length && run(100n * 10n ** 18n, 18) === '100' && got.length && got.every((t) => t === 'input'), '«Всё» ставит в поле весь остаток до последнего знака, и подпись прежней суммы это заметит', J(bad));
    S.vd = null; x.value = 'моё'; w.wdAll(); say(x.value === 'моё', 'сейф не прочитан — набранное не трогаем');
    say(/data-click="wdAll\(\)"/.test(html) && /\bwdAll\b/.test(cut('const ACTS={', '\n};')), 'кнопка «Всё» есть в списке разрешённых действий');
  }

  // ── 5. дешёвый путь назван рядом с дорогим ──
  {
    const src = line('const fu=') + line('const tr=(s,m=4)=>') + line('const E=s=>') + cut('function txDetails(obj) {', '\n}\n') + '\n}\n' + cut('/* Сколько уйдёт, комиссия и сколько придёт', '\n\n// Сеть теперь одна') + '\n' + line('const emBad=()=>') + cut('const delayEnd=', 'function whyShut(') + '\nreturn payAll;';
    const pay = (v, S = {}) => new Function('S', 't', 'fd', 'chainNow', 'ethers', src)({ lang: 'ru', vd: { amount: 127111250000000000000n, dec: 18, sym: 'ANCR', status: 0, depositedAt: 1n, timelockHours: 0, voluntaryLockUntil: 0n, ...v }, ...S }, (k) => (k === 'em_cheaper' ? 'ДЕШЕВЛЕ {x}' : k), String, () => 1000, ethers)(2000).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const free = pay({}), others = [pay({ status: 1 }), pay({ timelockHours: 72 }), pay({ voluntaryLockUntil: 5000n }), pay({}, { emAl: { kind: 'plan' } })];
    say(/ДЕШЕВЛЕ 126\.4756\d* ANCR/.test(free) && /101\.689 ANCR/.test(free), 'в вопросе о дорогом выводе сказано, сколько пришло бы обычным', free);
    say(others.every((x) => !/ДЕШЕВЛЕ/.test(x) && /101\.689/.test(x)), 'обычный вывод закрыт или идёт чужая смена аварийного адреса — ждать не советуем', others.join(' || '));
  }

  // ── 6. предупреждения при открытии ──
  {
    const S = {}, N = new Function('S', 't', 'E', line('const adrKey=') + line('const stNote=') + line('const pauseNote=') + 'return { stNote, pauseNote };')(S, (k) => k, String);
    say(/steth_note/.test(N.stNote('0xAE7ab96520DE3A18E5e111B5EaAb095312D7fE84')) && N.stNote(A('другой')) === '' && N.stNote('') === '', 'stETH: сказано, что его прибавка в сейф не попадёт; у других токенов — тихо');
    const p = [undefined, false, null, true].map((x) => { S.paused = x; return /pause_note/.test(N.pauseNote()); });
    say(p.join() === 'false,false,false,true', 'о паузе — только когда сеть ответила «да»; молчание сети паузой не названо', p.join());
    const body = cut('async function rOpen(){', '\n}\n');
    say(/\$\{pauseNote\(\)\}/.test(body) && /\$\{stNote\(tk\.address\)\}/.test(body), 'предупреждения стоят на странице открытия');
  }

  // ── 7. список токенов: только хвост журнала, снятый токен со своим сейфом остаётся ──
  {
    const src = 'let SYNC_AT=0;' + cut('const tokHave =', '/* Список токенов — украшение') + cut('async function syncChainTokensInner(force){', '\n}\nconst LS_TOKSEEN') + '\n}\nreturn syncChainTokensInner;';
    const X = A('новый токен'), me = A('я');
    const run = async (o = {}, force = false) => {
      const store = { tok: J(o.known || []), scn: String(o.scanned || 0) }, seen = [], said = [], shown = [], CT = o.have ? { [X]: { address: X, symbol: 'NEW', decimals: 18, off: false } } : {}, S = { user: me, route: 'home', prov: { getBlockNumber: async () => 150 }, vlt: { supportedTokens: async () => { if (o.askFail) throw new Error('timeout'); if (o.swap) S.user = A('другой'); return !!o.on; } } };
      const f = new Function('S', 'C', 'ethers', 'CHAIN_TOKENS', 'TOKENS', 'TOKKEY', 'SCNKEY', 'LIST_BLOCK', 'tokenSupportedTopic', 'ensureRpcPool', 'scanProviders', 'lsGet', 'lsSet', 'vidOf', 'readTokenMeta', 'fillTokSel', 'refreshIB', 'route', 'uiBusy', 'findDeployBlock', 'getLogsAdaptive', 'log', 'allTokens', 'tokSeenGet', 'tokSeenSet', 'notify', 'tl', 'sh', 'showNewTokenBanner', src)(
        S, { CONTRACT: A('сейф'), ANCR: A('ANCR') }, ethers, CT, { ANCR: { address: A('ANCR') } }, 'tok', 'scn', 100, () => '0x01', async () => {}, () => (o.noNodes ? [] : [{}]), (k, d) => store[k] ?? d, (k, v) => { store[k] = String(v); },
        async () => { if (o.vidFail) throw new Error('timeout'); return o.vault ? 7n : 0n; }, async (a) => ({ address: a, symbol: 'NEW', decimals: 18 }), () => shown.push('шапка'), async () => { shown.push('полоса'); }, (r) => shown.push('раздел ' + r), () => !!o.busy, async () => 20,
        async (_p, _c, _t, from, to) => { seen.push([from, to]); if (o.logFail) throw new Error('413'); return (o.logs || []).map((a) => ({ topics: ['0x01', ethers.zeroPadValue(a, 32)] })); }, (m) => said.push(m), () => ({}), () => null, () => {}, () => {}, (ru) => ru, (a) => a, () => {});
      await f(force); return { seen, said, shown, S, store, item: CT[X] ? (CT[X].off ? 'снят' : 'есть') : 'нет' };
    };
    let r = await run({}); const r2 = await run({ scanned: 120 }), r3 = await run({ logs: [A('ANCR')] }, true);
    say(J(r.seen) === '[[101,150]]' && J(r2.seen) === '[[121,150]]' && J(r3.seen) === '[[20,150]]', 'журнал читается с блока, до которого список зашит, и дальше с прошлого раза; кнопкой — с самого начала', J([r.seen, r2.seen, r3.seen]));
    r = await run({ logs: [X], on: true }); say(r.item === 'есть' && r.shown.join() === 'шапка,полоса,раздел home' && r.store.scn === '150' && JSON.parse(r.store.tok).includes(X), 'новый токен из журнала виден сразу: и в шапке, и на главной', J([r.item, r.shown, r.store]));
    r = await run({ logs: [X], on: true, busy: true }); say(r.shown.join() === 'шапка,полоса', 'человек заполняет форму — раздел под ним не перерисован', r.shown.join());
    const off = async (o) => (await run({ known: [X], have: true, ...o })).item;
    const got = [await off({ on: true }), await off({ vault: true }), await off({}), await off({ vidFail: true }), await off({ askFail: true }), await off({ swap: true })];
    say(got.join() === 'есть,снят,нет,снят,есть,есть', 'токен снят с поддержки: свой открытый сейф в нём виден и дальше; сейфа нет — уходит; про сейф сеть не ответила — остаётся; про сам токен не ответила или кошелёк сменили — ничего не меняем', got.join());
    r = await run({ known: [X], vault: true, logFail: true }); say(r.item === 'снят' && r.S.tokFail === true, 'журнал не прочитался — сейф в уже известном токене всё равно виден, а о неполном списке сказано', J([r.item, r.S.tokFail]));
    r = await run({ known: [X], on: true }); say(r.item === 'есть' && r.S.tokFail === false && r.shown.length === 3, 'известный токен показан один раз, без повторной перерисовки', J([r.item, r.shown]));
    r = await run({ known: [X], vidFail: true }); say(r.item === 'нет', 'снятый токен, про сейф в котором узнать не удалось, в список не добавлен');

    const vt = { ANCR: { address: A('ANCR') }, NEW: { address: X, off: true }, USDC: { address: A('usdc') } }, S = { selTok: 'ANCR' };
    const list = new Function('S', 'vaultTokens', 'UTXO_COINS', 'E', 'sh', cut('function openToks(){', '\n}\n') + '\n}\nreturn openToks;')(S, () => vt, ['btc', 'ltc'], String, (a) => a);
    const names = () => [...list().matchAll(/value="([^"]+)"/g)].map((m) => m[1]).join();
    const usual = names(); S.selTok = 'NEW'; const picked = names();
    say(usual === 'ANCR,coin:btc,coin:ltc,USDC' && picked === 'ANCR,coin:btc,coin:ltc,NEW,USDC', 'снятый токен для нового сейфа не предлагается, если его не выбрали сами', `${usual} / ${picked}`);
    let ms = 0; const slow = new Function('syncChainTokens', 'setTimeout', line('const tokSync =') + 'return tokSync;')(() => new Promise(() => {}), (f, n) => { ms = n; f(); });
    await slow(); say(ms > 0 && ms <= 3000, 'медленный журнал не держит шапку и главную дольше трёх секунд', String(ms));
  }

  // ── 8. подпись: причина отказа названа до вопроса и до кошелька ──
  {
    const src = cut('window.signOp=async function(op){', '\n};\n') + '\n};\n', me = A('я'), k1 = A('к1'), k2 = A('к2');
    const run = async (op, o = {}) => {
      const said = [], asked = [], signed = [], w = {}, S = { user: me, vid: 7n, vd: { sym: 'ANCR', dec: 18 }, mode: 'wc', sign: { signTypedData: async (_d, _t, m) => { signed.push(m); return '0x1'; } },
        vlt: { getVaultAuth: async () => [3n, k1, k2], getVaultCore: async () => [7n, A('ANCR'), 10n ** 20n, BigInt(o.status || 0), 0n], getVaultTimings: async () => [BigInt(o.from ?? 1), BigInt(o.ice || 0), BigInt(o.hours || 0)] } };
      const msg = op === 'RotateAuthKeys' ? { newMainKey: A('н1'), newRecoveryKey: A('н2') } : op === 'SetVoluntaryLock' ? { lockUntil: '2000' } : { amount: '5', to: A('получатель') };
      new Function('window', 'S', 'SIGN_CFG', 'T712', '$', 't', 'toast', 'perr', 'netClock', 'chainNow', 'E', 'fd', 'emHere', 'keyTrouble', 'signNote', 'opHtml', 'cdlg', 'quorumGuard', 'buildDom', 'sigMark', 'attachSigBadge', 'log', 'SIGN_WATCH', 'swKeyFor', cut('const delayEnd=', '/* Ключ сейфа только подписывает') + src)(
        w, S, { [op]: { key: 'main', sig: 'нет', dl: 'нет', build: () => ({ msg }) } }, { [op]: [] }, () => null, (k) => k + ' {date}', (m) => said.push(m), (e) => e.message, async () => {}, () => 1000, String, String, async () => true, async () => o.key || '', () => '', async () => '', async (h) => { asked.push(h); return true; }, async () => true, async () => ({}), () => '', () => {}, () => {}, {}, async () => '');
      await w.signOp(op); return `${said.join()}|${asked.length}|${signed.length}`;
    };
    const good = await run('Withdraw'), wait = await run('Withdraw', { hours: 72 }), ice = await run('InitSecureTransfer', { ice: 5000 }), held = await run('Withdraw', { status: 1 }), key = await run('RotateAuthKeys', { key: 'ключ не тот' }), rot = await run('RotateAuthKeys', { hours: 72, ice: 5000 }), short = await run('SetVoluntaryLock', { ice: 5000 });
    say(/\|1\|1$/.test(good), 'всё в порядке — вопрос и подпись', good);
    say(wait === `lk_wd ${1 + 72 * 3600}|0|0` && ice === 'lk_tr 5000|0|0' && short === 'lk_shorter 5000|0|0', 'срок не вышел — названа дата, ни вопроса, ни кошелька', [wait, ice, short].join(' ; '));
    say(/^tr_locked_now/.test(held) && /\|0\|0$/.test(held) && key === 'ключ не тот|0|0', 'сейф ждёт ответа получателя или ключ не годится — сказано сразу', [held, key].join(' ; '));
    say(/\|1\|1$/.test(rot), 'смена ключей при задержке и заморозке открыта: это путь спасения', rot);
  }

  // ── 9. даты: на языке страницы, месяц словом ──
  {
    const S = {}, fd = new Function('S', line('const LOC=') + line('const fdMs=') + line('const fd=') + 'return fd;')(S), d = Date.UTC(2027, 1, 1, 12) / 1000;
    const got = ['ru', 'en', 'zh', undefined].map((l) => { S.lang = l; return fd(d); });
    say(/^1 февр/.test(got[0]) && /^1 Feb 2027/.test(got[1]) && /2027年2月1日/.test(got[2]) && got[3] === got[1] && fd(0) === '—', 'первое февраля не спутать со вторым января: месяц словом, на языке страницы', J(got));
    say(!/new Date\((?:Number\([^)]*\)\*1000|n\.ts|ts\*1000)?\)\.toLocaleString\(\)/.test(html), 'ни одной даты в виде, зависящем от настроек чужого компьютера');
  }

  // ── 10. тексты: на трёх языках, дата на своём месте ──
  {
    const keys = ['lk_wd', 'lk_tr', 'lk_early', 'lk_shorter', 'lk_max', 'lk_delay_no', 'em_normal_shut', 'em_cheaper', 't_key_notkey', 't_below_min', 'steth_note', 'pause_note', 'wd_all', 'wd_left', 'wd_dust', 'tip_wd_amount', 'home_tokfail', 'open_other'], bad = [];
    const need = { lk_wd: '{date}', lk_tr: '{date}', lk_early: '{date}', lk_shorter: '{date}', em_normal_shut: '{date}', em_cheaper: '{x}', t_below_min: '{n}' };
    for (const k of keys) {
      const m = new RegExp('^\\s*' + k + ':\\{ru:"((?:[^"\\\\]|\\\\.)+)",en:"((?:[^"\\\\]|\\\\.)+)",zh:"((?:[^"\\\\]|\\\\.)+)"\\}', 'm').exec(html);
      if (!m) { bad.push(k + ': нет текста'); continue; }
      if (need[k] && !m.slice(1, 4).every((x) => x.includes(need[k]))) bad.push(k + ': нет места для ' + need[k]);
      if (/[а-яё]/i.test(m[2] + m[3]) || /[一-鿿]/.test(m[1] + m[2]) || !/[一-鿿]/.test(m[3])) bad.push(k + ': языки перепутаны');
    }
    say(!bad.length, 'новые тексты есть на трёх языках, дата и суммы на месте', bad.join(' ; '));
  }

  {
    // Уровень сам задержку не включает: выбрал «Крепость» и думаешь, что вор ждёт неделю, а срок нулевой, пока его не задать.
    const p = html.slice(html.indexOf('<div class="g3" id="lvg">')), near = p.slice(0, p.indexOf('id="oplv"')), m = /^  open_lvl_note:\{ru:"(.+?)",en:"(.+?)",zh:"(.+?)"\},$/m.exec(html) || [];
    say(near.includes("${t('open_lvl_note')}") && /Задержку вы включаете сами/.test(m[1]) && /turn the delay on yourself/.test(m[2]) && /自行开启/.test(m[3]), 'под выбором уровня сказано, что задержку включают самому после открытия', near.slice(-200));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL сбой проверки: ' + (e && e.stack || e)); process.exit(1); });
