'use strict';
// СТЕНД: путь сейфа Ethereum в настоящем окне программы. Контракт настоящий, цепь учебная (anvil из Foundry),
// адреса — те же, что в сети: токен и контракт заново создаёт тот же адрес с теми же номерами транзакций.
//
//   AV_COIN=eth  AV_ETH=<папка с AnchorCoin.json, AnchorVaultCoin.json, UsdtLike.json — файлы сборки Foundry>
//
// Страница ходит к своим публичным узлам по https; стенд отвечает за них сам, наружу не уходит ничего.
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const DEPLOYER = '0x391d669e82bccb8543badc09018caf14dd5c7699';
const VAULT = '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929', ANCR = '0x52FBd42e9c9CBD3E1CED969EE4245C0e6ED9219B', USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const GUARDIAN = '0x9A02D27Cf01c81717CAe7244096F45E9A8E454Ec', PAYOUT = '0x827c80b2cc3eBB7Cd317E754E424383F3fff6712';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function startChain(ethers) {
  const dir = process.env.AV_ETH, art = (n) => JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), 'utf8'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const node = spawn(process.env.AV_ANVIL || 'anvil', ['--chain-id', '1', '--port', String(port), '--silent', '--hardfork', 'cancun'], { stdio: 'ignore' });
  process.on('exit', () => node.kill());
  const raw = (body) => new Promise((done, bad) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => { const b = []; r.on('data', (x) => b.push(x)); r.on('end', () => done(Buffer.concat(b).toString('utf8'))); });
    q.on('error', bad); q.end(body);
  });
  const rpc = async (method, ...params) => { const r = JSON.parse(await raw(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))); if (r.error) throw new Error(`${method}: ${r.error.message}`); return r.result; };
  for (let i = 0; ; i++) { try { await rpc('eth_chainId'); break; } catch (e) { if (i > 100) throw new Error(`anvil не запустился: ${e.message}`); await wait(50); } }

  const as = async (from, to, data, value) => {      // транзакция от любого адреса: ключ на учебной цепи не нужен
    await rpc('anvil_impersonateAccount', from);
    const h = await rpc('eth_sendTransaction', { from, ...(to ? { to } : {}), data: data || '0x', ...(value ? { value: ethers.toQuantity(value) } : {}), gas: ethers.toQuantity(12_000_000) });
    let r = null; for (let i = 0; !r && i < 100; i++) { r = await rpc('eth_getTransactionReceipt', h); if (!r) await wait(20); }
    if (!r || r.status !== '0x1') throw new Error(`транзакция стенда отклонена: ${from} → ${to || 'создание'}`);
    return r;
  };
  const rich = (a, eth = '100') => rpc('anvil_setBalance', a, ethers.toQuantity(ethers.parseEther(eth)));
  const V = art('AnchorVaultCoin'), T = art('AnchorCoin'), U = art('UsdtLike'), code = ethers.AbiCoder.defaultAbiCoder();
  const vault = new ethers.Interface(V.abi), erc = new ethers.Interface(T.abi), usdt = new ethers.Interface(U.abi);
  await rich(DEPLOYER); await as(DEPLOYER, DEPLOYER, '0x');
  const t = await as(DEPLOYER, null, T.bytecode.object + code.encode(['address'], [DEPLOYER]).slice(2));
  const v = await as(DEPLOYER, null, V.bytecode.object + code.encode(['address', 'address', 'address'], [ANCR, GUARDIAN, PAYOUT]).slice(2));
  if (!same(t.contractAddress, ANCR) || !same(v.contractAddress, VAULT)) throw new Error(`адреса не совпали с сетью: ${t.contractAddress} ${v.contractAddress}`);
  await as(DEPLOYER, ANCR, erc.encodeFunctionData('transfer', [VAULT, ethers.parseEther('1000000')]));
  await as(DEPLOYER, VAULT, vault.encodeFunctionData('initializeDistribution'));
  await rpc('anvil_setCode', USDT, U.deployedBytecode.object);
  await as(DEPLOYER, VAULT, vault.encodeFunctionData('addSupportedToken', [USDT]));
  const ask = async (iface, to, fn, ...args) => { const r = iface.decodeFunctionResult(fn, await rpc('eth_call', { to, data: iface.encodeFunctionData(fn, args) }, 'latest')); return r.length === 1 ? r[0] : r; };
  return {
    raw, rpc, as, rich, vault, erc, usdt, stop: () => node.kill(),
    v: (fn, ...a) => ask(vault, VAULT, fn, ...a), bal: (tok, who) => ask(erc, tok, 'balanceOf', who), allow: (tok, who) => ask(erc, tok, 'allowance', who, VAULT),
    ancr: (to, n) => as(DEPLOYER, ANCR, erc.encodeFunctionData('transfer', [to, ethers.parseEther(n)])),
    mint: (to, n) => as(DEPLOYER, USDT, usdt.encodeFunctionData('mint', [to, ethers.parseUnits(n, 6)])),
  };
}

module.exports = async function ethCycle({ page, say, human, session, lang, desk, shot, kept, phase, watchPage }) {
  const { ethers } = require(path.join(desk, 'node_modules', 'ethers')), E18 = (n) => ethers.parseEther(String(n)), E6 = (n) => ethers.parseUnits(String(n), 6);
  const F = await startChain(ethers), liars = new Map(); const hosts = new Map(), sick = new Map();

  // Публичные узлы: каждый отвечает из учебной цепи; «лжецы» подменяют аварийный адрес в своих ответах.
  // sick: узел (или '*' — все) мёртв, молчит или жаден — называет огромную плату и чужой номер, а отправленное оставляет себе.
  const GREED = { eth_getTransactionCount: (r) => ethers.toQuantity(BigInt(r) + 50n), eth_maxPriorityFeePerGas: () => '0x82f79cd9000', eth_gasPrice: () => '0x82f79cd9000', eth_getBlockByNumber: (r) => (r ? { ...r, baseFeePerGas: '0x82f79cd9000' } : r) };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'content-type': 'application/json' };
  const EM = F.vault.getFunction('globalEmergency').selector;
  session.defaultSession.protocol.handle('https', async (req) => {
    const host = new URL(req.url).host; hosts.set(host, (hosts.get(host) || 0) + 1);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const text = req.method === 'POST' ? await req.text() : '';
    if (!/"jsonrpc"/.test(text)) return new Response('{}', { status: 503, headers: cors });
    const ill = sick.get(host) || sick.get('*');
    if (ill === 'dead') return new Response('', { status: 500, headers: cors });
    if (ill === 'mute') return new Promise(() => {});
    // Ответ на отправку теряется: «lost» — сеть операцию приняла, «drop» — нет.
    if ((ill === 'lost' || ill === 'drop') && /eth_sendRawTransaction/.test(text)) { if (ill === 'lost') await F.raw(text); return new Response('', { status: 500, headers: cors }); }
    if (ill === 'greedy') {
      const list = [].concat(JSON.parse(text)), a = await Promise.all(list.map(async (q) => { if (q.method === 'eth_sendRawTransaction') return { jsonrpc: '2.0', id: q.id, result: ethers.keccak256(q.params[0]) }; const r = JSON.parse(await F.raw(JSON.stringify(q))); if (r.result && GREED[q.method]) r.result = GREED[q.method](r.result); return r; }));
      return new Response(JSON.stringify(Array.isArray(JSON.parse(text)) ? a : a[0]), { status: 200, headers: cors });
    }
    let out = await F.raw(text);
    if (liars.has(host)) {
      const q = [].concat(JSON.parse(text)), a = [].concat(JSON.parse(out));
      a.forEach((r) => { const m = q.find((x) => x.id === r.id); if (m && m.method === 'eth_call' && String(m.params[0].data || m.params[0].input).startsWith(EM)) r.result = '0x' + '00'.repeat(12) + liars.get(host); });
      out = JSON.stringify(Array.isArray(JSON.parse(text)) ? a : a[0]);
    }
    return new Response(out, { status: 200, headers: cors });
  });

  // ── человек у страницы ───────────────────────────────────────────────────
  // Читает каждое окно вопроса и нажимает «да» (или «отмена», когда __h.no); всплывающие сообщения записывает.
  const eyes = () => page(`(() => { if (window.__h) return 1; window.__h = { asked: [], told: [], gem: [] }; ASK.hold = 60;
    const box = document.getElementById('tb'); new MutationObserver((l) => l.forEach((m) => m.addedNodes.forEach((n) => n.innerText && __h.told.push(n.innerText.replace(/\\s*✕\\s*$/, '').replace(/\\s+/g, ' ').trim())))).observe(box, { childList: true });
    setInterval(() => { const on = (id) => document.getElementById(id).classList.contains('show');
      const w = on('cm') ? 'cm' : on('txConfirmModal') ? 'txConfirmModal' : null, yes = w && document.querySelector(w === 'cm' ? (__h.no ? '#cmn' : '#cmy') : '#txConfirmModal [data-click="txConfirmApprove()"]');
      if (yes && !yes.disabled) { __h.asked.push(document.getElementById(w).innerText); yes.click(); }
      if (typeof S === 'object' && S.prov && S.prov.pollingInterval > 300) S.prov.pollingInterval = 300;
    }, 40); return 1; })()`); await eyes();
  const told = () => page('__h.told.slice()');
  const until = async (what, fn, ms = 20_000) => { const t0 = Date.now(); let last; for (;;) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } if (Date.now() - t0 > ms) throw new Error(`[${await page(`JSON.stringify({ спрошено: __h.asked.slice(-3).map((x) => x.replace(/\\s+/g, ' ').slice(0, 160)), окна: [...document.querySelectorAll('.mbg.show')].map((x) => x.id), ждём: document.getElementById('lov').classList.contains('show') && document.getElementById('ltit').textContent })`)}] не дождались: ${what} (${String(last).slice(0, 200)}); сообщения: ${(await told()).slice(-4).join(' ▸ ')}; на странице: ${(await page("document.getElementById('page').innerText")).replace(/\s+/g, ' ').slice(0, 300)}`); await wait(60); } };
  const press = (cmd) => page(`(() => { const b = [...document.querySelectorAll('[data-click]')].find((x) => x.dataset.click === ${JSON.stringify(cmd)} && x.offsetParent); if (!b) throw new Error('нет кнопки ' + ${JSON.stringify(cmd)}); if (b.disabled) throw new Error('кнопка выключена ' + ${JSON.stringify(cmd)}); b.click(); return 1; })()`);
  const fill = (id, v) => page(`(() => { const e = document.getElementById('${id}'); if (!e) throw new Error('нет поля ${id}'); e.value = ${JSON.stringify(String(v))}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  const go = async (r, need) => { await page(`(route('${r}'), 1)`); await until(`раздел ${r}`, () => page(`!!document.querySelector(${JSON.stringify(need)})`)); };
  const val = (id) => page(`(document.getElementById('${id}') || {}).value || ''`);
  const signed = async (op, field) => { await press(`signOp('${op}')`); await until(`подпись ${op}`, async () => /^0x[0-9a-f]{130}$/i.test(await val(field))); };
  const quiet = () => until('страница свободна', () => page(`!document.getElementById('lov').classList.contains('show') && !document.getElementById('cm').classList.contains('show') && !document.getElementById('txConfirmModal').classList.contains('show')`));
  // После операции пульт сам открывает нужный раздел заново: метка на узле раздела показывает, что это уже случилось.
  const mark = () => page(`(document.getElementById('page').__m = 1)`);
  const moved = async (r) => { await until(`пульт перешёл в ${r}`, () => page(`S.route === '${r}' && !document.getElementById('page').__m`)); await quiet(); };
  // «Последний блок» библиотека помнит четверть секунды: сразу после скачка пульт взял бы старое время сети и держал его десять минут.
  const travel = async (hours) => { await F.rpc('evm_increaseTime', hours * 3600); await F.rpc('evm_mine'); await wait(320); await page('(S.tAt = 0, 1)'); await page(`(() => { window.__shift = (window.__shift || 0) + ${hours * 3600_000}; if (!window.__D) { const D = window.__D = Date; window.Date = class extends D { constructor(...a) { a.length ? super(...a) : super(D.now() + window.__shift); } static now() { return D.now() + window.__shift; } }; } return 1; })()`); };

  // ── ключи ────────────────────────────────────────────────────────────────
  const key = {};
  if (phase === '1') {
    for (const id of ['owner', 'main', 'recovery']) {
      await page(`showWalletSetup('eth').then(() => 1)`); await fill('sw-wid', id); await press('swCreate()');
      await until(`ключ ${id}`, async () => { const w = (await page('SecureWallet.listWallets()')).wallets.find((x) => x.walletId === id); return w && (key[id] = w.address); }, 40_000);
      await until('пульт подключён', () => page(`!!S.user && S.netOK === true`)); await page(`document.getElementById('gem').classList.remove('show')`);
    }
    await page('(swClose(), 1)'); kept.eth = { ...key };
  } else { Object.assign(key, kept.eth); await page('(connect(), 1)'); await until('пульт подключён', () => page('!!S.user && S.netOK === true')); }
  say(new Set(Object.values(key).map((x) => x.toLowerCase())).size === 3 && same(await page('S.user'), key.owner), 'eth: три разных ключа, кошелёк подключён', JSON.stringify(key));
  if (phase !== '1') return F.stop;
  let me = key.owner; const reserve = ethers.Wallet.createRandom().address, stranger = ethers.Wallet.createRandom(), sMain = ethers.Wallet.createRandom(), sRec = ethers.Wallet.createRandom();
  await F.rich(me); await F.ancr(me, '100000'); await F.mint(me, '50000'); await F.rich(stranger.address); await F.ancr(stranger.address, '50000');

  // ── аварийный адрес ──────────────────────────────────────────────────────
  await page(`(showGEM(), 1)`); await fill('ge-a', reserve); await page(`['gc1','gc2','gc3'].forEach((i) => { const c = document.getElementById(i); c.checked = true; c.dispatchEvent(new Event('change')); })`);
  await page(`document.getElementById('ge-ok').click()`); await until('аварийный адрес', async () => same(await F.v('globalEmergency', me), reserve)); await quiet();
  say(true, 'eth: аварийный адрес записан в контракт');
  const noGem = () => page(`(() => { const g = showGEM; showGEM = function () { __h.gem.push(new Error().stack.split('\\n').slice(2, 5).map((x) => x.trim().replace(/file:.*?:(\\d+):.*/, '$1')).join(' < ')); return g(); }; return document.getElementById('gem').classList.contains('show'); })()`); await noGem().then((x) => say(!x, 'eth: окно аварийного адреса закрылось'));

  // ── открытие ─────────────────────────────────────────────────────────────
  const id = async (tok = ANCR, who = me) => F.v('activeVaultIdByToken', who, tok);
  const inVault = async (tok = ANCR, who = me) => { const n = await id(tok, who); return n ? (await F.v('getVaultCore', who, n))[2] : 0n; };
  const pickKey = async (field, addr) => { await page(`(openKW('${field}', 'x'), 1)`); await until('список ключей', () => page(`!!document.querySelector('#kwz-body [data-a]')`)); await page(`[...document.querySelectorAll('#kwz-body [data-a]')].find((b) => b.dataset.a.toLowerCase() === '${addr.toLowerCase()}').click()`); if (!same(await val(field), addr)) throw new Error(`ключ не выбран в поле ${field}`); };
  const open = async (sym, level, amount) => {
    const tok = sym === 'ANCR' ? ANCR : USDT; await quiet(); await page(`(S.selTok = '${sym}', fillTokSel(), 1)`); await go('open', '#opm');
    await page(`(sl(${level}), 1)`); await pickKey('opm', key.main); await pickKey('opr', key.recovery); await fill('opa', amount); await page(`document.getElementById('opag').checked = true`);
    await press('doApr()'); await until('разрешение токена', async () => (await F.allow(tok, me)) > 0n && !(await page(`document.getElementById('opob').disabled`))); await quiet();
    await mark(); await press('doOpen()'); await until(`сейф ${sym}`, async () => (await id(tok)) !== 0n); await moved('home');
  };
  const part = (n) => !process.env.AV_PART || process.env.AV_PART.split(',').includes(String(n));   // куски пути не зависят друг от друга
  let had, b0; const out = ethers.Wallet.createRandom().address;
  const tab = async (name, need) => { await quiet(); await page(`(localStorage.setItem('av45ot', '${name}'), 1)`); await go('ops', need); };
  if (part(1)) {
  await open('ANCR', 0, '1000'); say((await inVault()) === E18(995), 'eth: сейф SAFE открыт, в нём 995 из 1000 (комиссия 0,5 %)', String(await inVault()));

  await page(`(route('home'), route('emgr'), 1)`); await until('раздел аварийного адреса', () => page(`!!document.getElementById('emn')`)); await wait(1500); say(await page(`!!document.getElementById('emn')`), 'eth: главная, дождавшись сети позже, не легла поверх открытого раздела');

  // ── пополнение и вывод ───────────────────────────────────────────────────
  await tab('deposit', '#da'); await fill('da', '100'); await press('dDA()'); await until('разрешение на пополнение', async () => (await F.allow(ANCR, me)) === E18(100)); await quiet();
  await mark(); await page(`[...document.querySelectorAll('[data-click^="dDep("]')][0].click()`); await until('пополнение', async () => (await inVault()) === E18(1094.5)); await moved('ops'); say(true, 'eth: пополнение на 100 прошло');
  }
  const wd = async (amount, to) => { await tab('withdraw', '#wa'); await fill('wa', amount); await fill('wto', to); await signed('Withdraw', 'wsg'); };
  const wdSend = async () => { await mark(); await page(`[...document.querySelectorAll('[data-click^="dWd("]')][0].click()`); };
  // До срока пульт отказывает раньше вопроса и подписи, называет день, когда вывод откроется, и ничего не отправляет.
  const shut = async (amount, day) => {
    const count = async () => Number(await F.rpc('eth_getTransactionCount', me, 'latest'));
    await tab('withdraw', '#wa'); await fill('wa', amount); await fill('wto', out);
    const n = (await told()).length, q = await page('__h.asked.length'), c = await count(); await press(`signOp('Withdraw')`); await until('отказ до срока', async () => (await told()).length > n); await quiet(); await wait(300);
    const words = (await told()).slice(n).join(' ▸ '), date = await page(`fd(${Number(day)})`), text = await page(`t('lk_wd').split('{date}')[0].trim()`);
    return { ok: (await val('wsg')) === '' && (await page('__h.asked.length')) === q && (await count()) === c && words.includes(text) && words.includes(date), words: `${words} | ждали: ${date}` };
  };
  if (part(1)) {
  await wd('500', out); await fill('wa', '501'); say((await val('wsg')) === '', 'eth: сумма изменена после подписи — подпись сброшена');
  await fill('wa', '500'); await signed('Withdraw', 'wsg'); await wdSend(); await until('вывод', async () => (await F.bal(ANCR, out)) > 0n); await moved('ops');
  say((await F.bal(ANCR, out)) === E18(497.5) && (await inVault()) === E18(594.5), 'eth: вывод 500 дошёл (комиссия 0,5 %)', `${await F.bal(ANCR, out)} ${await inVault()}`);

  // ── узлы лгут об аварийном адресе: один не мешает и не обманет, а когда согласия нет, подпись не ставится ──
  // Список узлов собирают сразу из двух мест (нажали на индикатор сети): дважды в нём не должен стоять никто — лжец сам себе составил бы большинство.
  await page('(swapNode(), ensureRpcPool(), ensureRpcPool(), 1)'); await until('узлы собраны', () => page('!RPC_UP && RPC_POOL.length >= 3')); await wait(400);
  const firms = await page(`RPC_POOL.map((r) => new URL(r.url).hostname.split('.').slice(-2).join('.'))`); say(new Set(firms).size === firms.length, 'eth: список узлов пополняли из двух мест сразу — у каждого узла один голос', firms.join());
  await page('(RPC_POOL.length = 3, 1)'); await tab('withdraw', '#wa'); await fill('wa', '10'); await fill('wto', out); const odd = await page('new URL(RPC_POOL[1].url).host'); liars.set(odd, 'ba'.repeat(20));
  const n0 = (await told()).length; await press(`signOp('Withdraw')`); await until('подпись при одном лживом узле', async () => (await val('wsg')).length === 132);
  say(!(await page('RPC_POOL.map((r) => new URL(r.url).host)')).includes(odd) && !(await told()).slice(n0).some((x) => /baba/i.test(x)), 'eth: один узел лжёт — решает большинство, подпись готова, лжеца больше не спрашивают', (await told()).slice(n0).join(' ▸ '));
  await page('ensureRpcPool().then(() => 1)'); for (const h of await page('RPC_LISTS.mainnet.map((u) => new URL(u).host)')) liars.set(h, ethers.id(h).slice(-40));
  await tab('withdraw', '#wa'); await fill('wa', '10'); await fill('wto', out); const n1 = (await told()).length, no = await page(`t('qg_mismatch')`); await press(`signOp('Withdraw')`); await until('отказ из-за расхождения узлов', async () => (await told()).length > n1); await wait(600);
  say((await val('wsg')) === '' && (await told()).slice(n1).some((x) => x.includes(no)), 'eth: узлы разошлись — подпись не ставится', (await told()).slice(n1).join(' ▸ ')); liars.clear(); await page('swapNode().then(() => 1)');

  // ── настройки сейфа: заморозка и смена ключей ────────────────────────────
  await quiet(); await go('set', '#vld');
  const till = await page(`(() => { const d = new Date(Date.now() + 3 * 86400e3 - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); })()`);
  await fill('vld', till); await signed('SetVoluntaryLock', 'vls'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dVL("]')][0].click()`);
  const lockOf = async () => (await F.v('getVaultTimings', me, await id())).voluntaryLockUntil; await until('заморозка', async () => (await lockOf()) > 0n); await moved('set');
  await tab('withdraw', '#wa'); say(await page(`$('page').innerText.includes(t('hm_ice_until').split('{d}')[0].trim())`), 'eth: на карточке сейфа видно, до какого дня он заморожен');
  await press('wdAll()'); say((await val('wa')) === '594.5', 'eth: «Всё» ставит в поле весь остаток сейфа', await val('wa'));
  const ice = await shut('10', await lockOf()); say(ice.ok && (await F.bal(ANCR, out)) === E18(497.5), 'eth: сейф заморожен — вывод остановлен до вопроса и подписи, день назван, газ цел', ice.words);
  await travel(73); await wd('10', out); await wdSend(); await until('вывод после заморозки', async () => (await F.bal(ANCR, out)) === E18(507.45)); await moved('ops'); say(true, 'eth: срок заморозки вышел — вывод снова работает');
  await go('set', '#rm'); await pickKey('rm', key.recovery); await pickKey('rr', key.main); await signed('RotateAuthKeys', 'rs'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dRK("]')][0].click()`);
  const auth = async () => F.v('getVaultAuth', me, await id()); await until('смена ключей', async () => same((await auth())[1], key.recovery)); await moved('set');
  await wd('10', out); await wdSend(); await until('вывод новым ключом', async () => (await F.bal(ANCR, out)) === E18(517.4)); await moved('ops'); say(true, 'eth: ключи сейфа сменены, вывод подписывает новый основной ключ');
  await go('set', '#rm'); await pickKey('rm', key.main); await pickKey('rr', key.recovery); await signed('RotateAuthKeys', 'rs'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dRK("]')][0].click()`); await until('ключи возвращены', async () => same((await auth())[1], key.main)); await moved('set');

  }

  // ── экстренные пути: каждый закрывает сейф ───────────────────────────────
  const em = async (op, field, cmd, before) => { await go('em', '#eas'); if (before) await before(); if (op) await signed(op, field); await mark(); await page(`[...document.querySelectorAll('[data-click^="${cmd}("]')][0].click()`); await until(`${cmd}`, async () => (await id()) === 0n); await moved('home'); };
  if (part(2)) {
  if (!(await id())) await open('ANCR', 0, '1000');
  had = await inVault(); b0 = await F.bal(ANCR, me); await em('EarlyClose', 'ecs', 'dEC'); say((await F.bal(ANCR, me)) - b0 === had * 95n / 100n, 'eth: досрочное закрытие вернуло 95 % в кошелёк');
  await open('ANCR', 0, '1000'); had = await inVault(); await em('RecoverToSafe', 'rss', 'dRS'); say((await F.bal(ANCR, reserve)) === had * 90n / 100n, 'eth: вывод на аварийный адрес — 90 %');
  await open('ANCR', 0, '1000'); had = await inVault(); const any = ethers.Wallet.createRandom().address; await em('EmergencyWithdraw', 'eas', 'dEA', () => fill('eat', any)); say((await F.bal(ANCR, any)) === had * 85n / 100n, 'eth: экстренный вывод на любой адрес — 85 %');
  await open('ANCR', 0, '1000'); had = await inVault(); b0 = await F.bal(ANCR, reserve); await em(null, null, 'dPanic'); say((await F.bal(ANCR, reserve)) - b0 === had * 80n / 100n, 'eth: паника без ключей — 80 % на аварийный адрес');
  // Два сейфа сразу, в шапке выбран ANCR, а человек спасает USDT; шапка обновляется, пока он читает страницу.
  await open('USDT', 0, '100'); await open('ANCR', 0, '1000'); had = await inVault(USDT); const keep = await inVault(), pay = await F.bal(USDT, me);
  await go('em', '#eas'); await press("emPick('USDT')"); await until('сейф USDT на странице', () => page(`$('page').innerText.includes('USDT') && !!document.getElementById('eas') && !!document.querySelector('[data-click="emPick(\\'USDT\\')"].btng')`));
  await page('refreshIB().then(() => 1)'); await signed('EarlyClose', 'ecs'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dEC("]')][0].click()`); await until('сейф USDT закрыт', async () => (await id(USDT)) === 0n); await moved('home');
  say((await F.bal(USDT, me)) - pay === had * 95n / 100n && (await inVault()) === keep && (await page('S.selTok')) === 'ANCR', 'eth: аварийная страница спасает выбранный на ней сейф, даже если в шапке другой токен; второй сейф цел', `${(await F.bal(USDT, me)) - pay} из ${had}`);

  }

  // ── USDT, уровень VAULT, задержка вывода ─────────────────────────────────
  if (part(3)) {
  // USDT не меняет ненулевое разрешение на другое: повтор той же суммы и другая сумма не должны застревать
  const count = async () => Number(await F.rpc('eth_getTransactionCount', me, 'latest')), ready = () => page(`!document.getElementById('opob').disabled`);
  const allow = async (sum) => { await quiet(); await page(`(S.selTok = 'USDT', fillTokSel(), 1)`); await go('open', '#opm'); await fill('opa', sum); await press('doApr()'); await until(`разрешение USDT ${sum}`, ready); await quiet(); };
  await allow('100'); const u1 = await count(); await allow('100');
  say((await count()) === u1 && (await F.allow(USDT, me)) === E6(100), 'eth: уже выданное разрешение USDT второй раз не запрашивается, путь не застревает');
  await open('USDT', 1, '200'); say((await count()) === u1 + 3, 'eth: другая сумма USDT — прежнее разрешение сброшено и выдано новое', `транзакций ${(await count()) - u1}`); say((await inVault(USDT)) === E6(197), 'eth: сейф VAULT в USDT открыт (6 знаков, комиссия 1,5 %)', String(await inVault(USDT)));
  await go('set', '#tlh'); await fill('tlh', '48'); await signed('SetTimelock', 'tls'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dTL("]')][0].click()`);
  await until('задержка', async () => (await F.v('getVaultTimings', me, await id(USDT))).timelockHours === 48n); await moved('set');
  const late = await shut('50', (await F.v('getVaultTimings', me, await id(USDT))).depositedAt + 48n * 3600n); say(late.ok && (await F.bal(USDT, out)) === 0n, 'eth: до конца задержки вывод USDT остановлен до вопроса и подписи, день назван, газ цел', late.words);
  await travel(49); await wd('50', out); await wdSend(); await until('вывод USDT', async () => (await F.bal(USDT, out)) === E6(49.75)); await moved('ops'); say(true, 'eth: после задержки USDT выведены');

  // ── смена аварийного адреса: 7 дней ──────────────────────────────────────
  const other = ethers.Wallet.createRandom().address; await go('emgr', '#emn'); await fill('emn', other); await mark(); await press('dPEC()'); await moved('emgr'); await until('заявка на смену', () => page(`!!document.querySelector('[data-click="dCXC()"]')`));
  say(await page(`document.querySelector('[data-click="dCEC()"]').disabled`), 'eth: раньше 7 дней новый аварийный адрес не подтвердить');
  await mark(); await press('dCXC()'); await moved('emgr'); await until('отмена смены', () => page(`!!document.getElementById('emn')`)); await fill('emn', other); await mark(); await press('dPEC()'); await moved('emgr'); await until('вторая заявка', () => page(`!!document.querySelector('[data-click="dCEC()"]')`));
  await travel(169); await go('emgr', '[data-click="dCEC()"]'); await mark(); await press('dCEC()'); await until('новый адрес', async () => same(await F.v('globalEmergency', me), other)); await moved('emgr'); say(true, 'eth: через 7 дней аварийный адрес сменён, отмена заявки работает');

  }

  // ── передача сейфа: быстрая (отмена, приём) и расширенная ────────────────
  if (part(4)) {
  await F.as(stranger.address, VAULT, F.vault.encodeFunctionData('setGlobalEmergency', [ethers.Wallet.createRandom().address]));
  if (!(await id())) await open('ANCR', 0, '1000'); had = await inVault();
  const send = async () => { await quiet(); await page(`(S.trMode = 'fast', 1)`); await tab('transfer', '#stto'); await fill('stto', stranger.address); await fill('stnm', sMain.address); await fill('stnr', sRec.address); await signed('InitSecureTransfer', 'stsg'); const n = await F.v('nextSecureTransferId'); await mark(); await page(`[...document.querySelectorAll('[data-click^="dInitTr("]')][0].click()`); await until('передача создана', async () => (await F.v('nextSecureTransferId')) > n); await moved('trout'); return n; };
  let tid = await send(); const locked = await id(); await until('передача в списке', () => page(`!!document.querySelector('[data-click="trCancel(\\'${tid}\\')"]')`)); const heldBy = await page(`heldTr(S.user, ${locked}n)`); await press(`trCancel('${tid}')`); await until('передача отменена', async () => (await F.v('getVaultCore', me, await id())).status === 0n); await quiet();
  await until('список передач обновился', () => page(`!document.querySelector('[data-click="trCancel(\\'${tid}\\')"]')`)); say(true, 'eth: передача сейфа отменена отправителем, список обновился сам');
  say(heldBy === Number(tid), 'eth: номер запроса, держащего сейф, прочитан из памяти настоящего контракта', `${heldBy} ${tid}`);
  tid = await send(); await F.as(stranger.address, VAULT, F.vault.encodeFunctionData('confirmSecureTransfer', [tid])); say((await id()) === 0n && (await inVault(ANCR, stranger.address)) > had * 98n / 100n, 'eth: сейф передан другому человеку', String(await inVault(ANCR, stranger.address)));

  const dom = { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: VAULT }, a = (n) => ({ name: n, type: 'address' }), u = (n) => ({ name: n, type: 'uint256' });
  const vid = await id(ANCR, stranger.address), clock = async () => Number((await F.rpc('eth_getBlockByNumber', 'latest', false)).timestamp);
  const nonceOf = async () => (await F.v('getVaultAuth', stranger.address, vid))[0];
  const T712 = await page('JSON.stringify(T712)').then(JSON.parse); void a; void u;
  let dl = (await clock()) + 3600, msg = { owner: stranger.address, vaultId: vid, to: me, newMainKey: key.main, newRecoveryKey: key.recovery, nonce: await nonceOf(), deadline: dl };
  await F.as(stranger.address, VAULT, F.vault.encodeFunctionData('initSecureTransfer', [vid, me, key.main, key.recovery, dl, await sMain.signTypedData(dom, { InitSecureTransfer: T712.InitSecureTransfer }, msg)]));
  tid = (await F.v('nextSecureTransferId')) - 1n; await page('(trScanIncoming(), 1)'); await go('trin', `[data-click="trAccept('${tid}')"]`); await quiet(); await go('trin', `[data-click="trAccept('${tid}')"]`);
  const shown = await page(`document.getElementById('page').textContent.toLowerCase()`); say([key.main, key.recovery].every((k) => shown.includes(k.toLowerCase())) && shown.split('✓').length > 2, 'eth: входящий сейф: оба назначенных ключа видны до приёма и узнаны как свои', shown.slice(-500));
  await mark(); await press(`trAccept('${tid}')`); await until('сейф принят', async () => (await id()) !== 0n); await moved('home'); say((await inVault()) > 0n, 'eth: входящий сейф принят');

  await page(`(S.trMode = 'adv', 1)`); await tab('transfer', '#tto'); await fill('tto', stranger.address); await fill('tnm', sMain.address); await fill('tnr', sRec.address); await signed('TransferVault', 'tsg');
  const deal = JSON.parse(await val('tr-payload')); const acc = { from: deal.from, vaultId: deal.vaultId, to: deal.to, newMainKey: deal.newMainKey, newRecoveryKey: deal.newRecoveryKey, deadline: deal.deadline };
  const kept = await val('tr-payload'), kSig = await val('tsg'); await go('home', '#page'); await tab('transfer', '#tto');
  say((await val('tr-payload')) === kept && (await val('tsg')) === kSig && same(await val('tto'), stranger.address), 'eth: ушли из раздела и вернулись — подпись и данные для получателя на месте');
  const paid = await F.rpc('eth_getTransactionCount', me, 'latest'); await fill('tasg', await ethers.Wallet.createRandom().signTypedData(dom, { AcceptVaultTransfer: T712.AcceptVaultTransfer }, acc)); await page(`[...document.querySelectorAll('[data-click^="dTr("]')][0].click()`);
  await until('чужая подпись названа', () => page(`document.getElementById('tb').textContent.includes(t('t_acc_other'))`)); say((await F.rpc('eth_getTransactionCount', me, 'latest')) === paid, 'eth: согласие подписал не получатель — сказано сразу, платы нет'); await quiet();
  await fill('tasg', await stranger.signTypedData(dom, { AcceptVaultTransfer: T712.AcceptVaultTransfer }, acc)); await mark(); await page(`[...document.querySelectorAll('[data-click^="dTr("]')][0].click()`); await until('сейф передан с двумя подписями', async () => (await id()) === 0n); await moved('home'); say((await id(ANCR, stranger.address)) !== 0n, 'eth: передача с двумя подписями прошла');
  const vid2 = await id(ANCR, stranger.address); dl = (await clock()) + 3600; const give = { from: stranger.address, vaultId: String(vid2), to: me, newMainKey: key.main, newRecoveryKey: key.recovery, deadline: String(dl) };
  await go('tracc', '#acc-in'); await fill('acc-in', JSON.stringify(give)); await press('trParseHandoff()'); const parsed = () => until('данные разобраны', () => page(`!!(document.querySelector('[data-click="trSignAccept()"]') || {}).offsetParent`)); await parsed();
  const what = await page(`document.getElementById('acc-details').textContent`), many = ethers.formatUnits((await inVault(ANCR, stranger.address)), 18).split('.')[0]; say(what.includes('ANCR') && what.replace(/[\s,]/g, '').includes(many) && what.toLowerCase().includes(key.main.toLowerCase()), 'eth: до согласия видно, сколько в сейфе и какие ключи назначены', `${many} | ${what.slice(0, 300)}`);
  await go('home', '#page'); await go('tracc', '#acc-in'); say(JSON.parse(await val('acc-in')).deadline === give.deadline, 'eth: вставленные данные пережили уход из раздела'); await press('trParseHandoff()'); await parsed(); await press('trSignAccept()'); await until('согласие подписано', async () => /^0x[0-9a-f]{130}$/i.test(await val('acc-out')));
  const nn = (await F.v('getVaultAuth', stranger.address, vid2))[0], sg = await sMain.signTypedData(dom, { TransferVault: T712.TransferVault }, { owner: stranger.address, vaultId: vid2, to: me, newMainKey: key.main, newRecoveryKey: key.recovery, nonce: nn, deadline: dl });
  await F.as(stranger.address, VAULT, F.vault.encodeFunctionData('transferVault', [vid2, me, key.main, key.recovery, dl, sg, await val('acc-out')])); say((await id()) !== 0n, 'eth: согласие получателя, подписанное в программе, контракт принял');

  // ── простые переводы ─────────────────────────────────────────────────────
  const pay = ethers.Wallet.createRandom().address, sendTok = async (what, amount, custom) => { await quiet(); await go('send', '#etk'); await fill('etk', what); if (custom) { await fill('ecust', custom); await page(`ercCustLoad().then(() => 1)`); } await wait(300); await fill('eto', pay); await fill('ea', amount); await press('dErc()'); };
  await sendTok('__eth', '1.5'); await until('перевод ETH', async () => BigInt(await F.rpc('eth_getBalance', pay, 'latest')) === E18(1.5)); await sendTok('ANCR', '12.25'); await until('перевод ANCR', async () => (await F.bal(ANCR, pay)) === E18(12.25));
  await sendTok('__custom', '7.5', USDT); await until('перевод USDT', async () => (await F.bal(USDT, pay)) === E6(7.5)); await quiet(); say(true, 'eth: простые переводы ETH, ANCR и USDT дошли');

  }

  // ── узлы подводят, сеть дорожает ─────────────────────────────────────────
  if (part(5) || part(6) || part(7) || part(8)) {
  if (!(await id())) await open('ANCR', 0, '1000'); const first = () => page('new URL(RPC_POOL[0].url).host'), lastTx = async () => (await F.rpc('eth_getBlockByNumber', 'latest', true)).transactions.at(-1);
  const nth = async () => Number(await F.rpc('eth_getTransactionCount', me, 'latest')), asked = () => page('__h.asked.slice()'), words = (k) => page(`t('${k}').split('{e}')[0]`);
  const take = async (sum, what) => { const got = await F.bal(ANCR, out); await wd(sum, out); await wdSend(); await until(what, async () => (await F.bal(ANCR, out)) > got, 40_000); await moved('ops'); return (await F.bal(ANCR, out)) - got; };
  let n = await nth(), x, n3;
  if (part(5)) {
  let bad = await first(); sick.set(bad, 'greedy'); await take('10', 'вывод при жадном узле'); x = await lastTx();
  say(BigInt(x.maxFeePerGas) < 100n * 10n ** 9n && Number(x.nonce) === n, 'eth: главный узел называет плату в тысячи раз выше, чужой номер и прячет операцию — вывод прошёл по честной плате', `${bad}: ${BigInt(x.maxFeePerGas)} wei, номер ${Number(x.nonce)}`);
  sick.set(bad, 'dead'); await take('10', 'вывод при мёртвом узле'); say((await first()) !== bad, 'eth: главный узел умер посреди работы — программа перешла на живой, вывод прошёл', `${bad} → ${await first()}`);
  bad = await first(); sick.set(bad, 'mute'); await take('10', 'вывод при молчащем узле'); say((await first()) !== bad, 'eth: узел замолчал — программа перешла на живой, вывод прошёл', `${bad} → ${await first()}`);
  sick.clear();
  }
  // Сеть пропала совсем: ни «сейфа нет», ни нулей, ни «адрес не задан», ни ложного «списания» — только «сеть не отвечает».
  if (part(6)) {
  const text = () => page(`(() => { const c = $('page').cloneNode(true); c.querySelectorAll('#emgr-utxo').forEach((x) => x.remove()); document.body.append(c); const v = c.innerText; c.remove(); return v; })()`), W = {}; for (const k of ['net_down_t', 'ops_no_vault', 'home_novaults', 'home_rx_eth_unset', 'em_eth_none', 'emgr_not_set', 'hm_set_no', 'open_need_reserve', 'nt_out', 'tr_none']) W[k] = await page(`t('${k}')`);
  await page(`(route('home'), 1)`); await quiet(); await wait(1500); await page('(localStorage.removeItem(LS_NOTIF), 1)'); n3 = (await told()).length; sick.set('*', 'dead'); const lies = [];
  for (const r of ['home', 'ops', 'em', 'set', 'emgr', 'open', 'sign', 'keys', 'trin', 'trout']) {
    await page(`(route('${r}'), 1)`); try { await until(`раздел ${r} без сети`, async () => (await text()).includes(r === 'trout' ? await page(`t('tr_out_lost')`) : W.net_down_t), 12_000); } catch (e) { lies.push(`${r}: не сказано, что сети нет — ${(await text()).slice(0, 160)}`); }
    const now = await text(); for (const k of Object.keys(W)) if (k !== 'net_down_t' && now.includes(W[k])) lies.push(`${r}: «${W[k]}»`);
  }
  if (await page(`document.getElementById('gem').classList.contains('show')`)) lies.push('окно «задайте аварийный адрес»');
  const note = await page(`localStorage.getItem(LS_NOTIF) || ''`); if (note.includes(W.nt_out)) lies.push(`ложное уведомление: ${note.slice(0, 200)}`);
  say(!lies.length, 'eth: сети нет — все десять разделов говорят об этом прямо, без «сейфа нет» и нулей', lies.join(' ▸ ')); await shot('eth-offline');
  const down = (await told()).slice(n3).join(' ▸ '); sick.clear(); await page(`(route('ops'), 1)`); await wait(300); await page(`(netAgain(), 1)`); await until('сеть вернулась', async () => !(await text()).includes(W.net_down_t), 30_000);
  await take('10', 'вывод после обрыва сети'); say(!/SERVER_ERROR|undefined|\[object/.test(down), 'eth: все узлы пропали и вернулись — вывод снова работает', down);
  // Программу запустили, когда сеть Ethereum молчит: кошелёк открыт, BTC и LTC на месте, сеть подхватится сама.
  await page(`(route('home'), 1)`); await quiet(); await wait(800); sick.set('*', 'dead'); await page('(S.prov = S.sign = S.user = S.vlt = S.erc = null, RPC_POOL = [], connect().then(() => 1))'); await until('главная без сети', async () => (await text()).includes(W.net_down_t), 30_000);
  const cold = await page(`JSON.stringify({ кошелёк: S.user, btc: !!document.getElementById('hb-btc'), ltc: !!document.getElementById('hb-ltc'), красное: !!document.getElementById('__fatal'), кнопка: getComputedStyle($('bcon')).display })`), ct = await text(); await shot('eth-cold');
  say(cold === JSON.stringify({ кошелёк: ethers.getAddress(me), btc: true, ltc: true, красное: false, кнопка: 'none' }) && !['home_novaults', 'home_rx_eth_unset', 'hm_set_no'].some((k) => ct.includes(W[k])), 'eth: запуск без сети Ethereum — кошелёк открыт, BTC и LTC на главной, без красных окон и «сейфов нет»', cold);
  sick.clear(); await page('refreshIB().then(() => 1)'); await until('сеть подхватилась сама', async () => !(await text()).includes(W.net_down_t) && (await text()).includes('ANCR'), 30_000); await take('10', 'вывод после запуска без сети'); say(true, 'eth: сеть появилась — главная открылась сама, вывод работает');

  }
  if (part(7)) {
  // Газ подорожал в сто раз, когда операция уже ушла: программа предлагает ту же с большей платой.
  await page('(TX_WAIT.stuck = 1500, 1)'); const spike = async () => { await F.rpc('anvil_setNextBlockBaseFeePerGas', ethers.toQuantity(150n * 10n ** 9n)); await F.rpc('evm_mine'); };
  const pend = async () => Number(await F.rpc('eth_getTransactionCount', me, 'pending')) > n, got0 = await F.bal(ANCR, out);
  await F.rpc('evm_setAutomine', false); n = await nth(); await wd('20', out); await wdSend(); await until('операция в очереди', pend); await spike(); const up = await words('fee_up');
  await until('предложение заплатить больше', async () => (await asked()).some((q) => q.includes(up)), 40_000); await wait(1500); await F.rpc('evm_mine'); await until('вывод с большей платой', async () => (await F.bal(ANCR, out)) > got0, 20_000); await moved('ops'); x = await lastTx();
  say((await F.bal(ANCR, out)) - got0 === E18(19.9) && (await nth()) === n + 1 && BigInt(x.maxFeePerGas) > 150n * 10n ** 9n, 'eth: сеть подорожала, вывод застрял — та же операция с большей платой прошла один раз', `${BigInt(x.maxFeePerGas)} wei`);

  // Окно ожидания закрыли, начали другую операцию: прежняя ещё ждёт — программа спрашивает и заменяет.
  await page('(TX_WAIT.stuck = 600000, 1)'); await F.rpc('anvil_setNextBlockBaseFeePerGas', ethers.toQuantity(10n ** 9n)); await F.rpc('evm_mine'); n = await nth(); const got1 = await F.bal(ANCR, out); await wd('30', out); await wdSend(); await until('операция в очереди', pend); await spike();
  await until('ждём сеть', () => page(`!!$('lhsh').textContent`)); n3 = (await told()).length; await press('loaderCancel()'); await until('честный ответ', async () => (await told()).length > n3); const honest = (await told()).slice(n3).join(' ▸ ');
  say(honest.includes(await page(`t('op_sent')`)), 'eth: окно закрыто после отправки — сказано, что операция уже в сети', honest);
  await wd('40', out); await wdSend(); const q = await words('tx_q'); await until('вопрос о прежней операции', async () => (await asked()).some((v) => v.includes(q)), 20_000); await wait(2500); await F.rpc('evm_mine'); await until('замена прошла', async () => (await F.bal(ANCR, out)) > got1, 20_000);
  say((await F.bal(ANCR, out)) - got1 === E18(39.8) && (await nth()) === n + 1, 'eth: прежняя операция заменена новой, прошла только одна', String((await F.bal(ANCR, out)) - got1)); await wait(6000); await F.rpc('evm_setAutomine', true);

  // Приложение закрыли, пока операция в пути: после запуска видно, что она ещё идёт, а потом — чем кончилась.
  const bar = () => page(`(() => { const b = document.getElementById('pnw'); return b.classList.contains('hidden') ? '' : b.innerText; })()`), way = await page(`t('pend_bar')`), got2 = await F.bal(ANCR, out);
  await F.rpc('anvil_setNextBlockBaseFeePerGas', ethers.toQuantity(10n ** 9n)); await F.rpc('evm_mine'); await F.rpc('evm_setAutomine', false); n = await nth(); await wd('35', out); await wdSend(); await until('операция в очереди', pend); await until('ждём сеть', () => page(`!!$('lhsh').textContent`));
  const over = await bar(); await press('loaderCancel()'); await until('полоса под шапкой', async () => (await bar()).includes(way)); const shown = await bar(), keep = await page('JSON.stringify([__h.asked, __h.told, __h.gem])');
  await page('(setTimeout(() => location.reload(), 30), 1)'); await until('приложение открыто заново', () => page(`typeof connect === 'function' && typeof S === 'object' && !window.__h && document.readyState === 'complete'`), 40_000); await watchPage(); await eyes(); await noGem(); await page(`(() => { const [a, b, c] = ${keep}; __h.asked.unshift(...a); __h.told.unshift(...b); __h.gem.unshift(...c); return 1; })()`);
  await page('(TX_WAIT.stuck = 600000, connect(), 1)'); await until('после запуска операция видна', async () => (await bar()).includes(way), 40_000); const again = await bar(); await shot('eth-pend');
  n3 = (await told()).length; await F.rpc('evm_mine'); await F.rpc('evm_setAutomine', true); await page('(refreshIB(), 1)'); await until('итог показан', async () => !(await bar()) && (await told()).length > n3, 40_000); const end = (await told()).slice(n3).join(' ▸ ');
  say(!over && again === shown && end.includes('✓') && (await F.bal(ANCR, out)) - got2 === E18(34.825) && (await nth()) === n + 1, 'eth: приложение закрыли, пока вывод в пути, — после запуска видно, что он идёт, и показан итог', `${over} | ${shown} | ${again} | ${end}`);

  // Деньги вывели или ключи сменили не отсюда (другое устройство или вор): сказано сразу — что ушло, что осталось и что делать.
  const vid = await id(), bell = async () => JSON.parse(await page('JSON.stringify(notifGet())')).filter((x) => String(x.key).startsWith('ev:')), word = (k) => page(`t('${k}')`), calm = () => page(`(async () => { const m = evGet(S.user); m.own = 0; evPut(S.user, m); EVW.ids = ['${vid}']; await evWatch(); await evWatch(); return JSON.stringify(evGet(S.user)['${vid}'] || {}); })()`).then(JSON.parse);
  const by = (who, op, more) => page(`(async () => { const au = await S.vlt.getVaultAuth(S.user, ${vid}n), msg = { owner: S.user, vaultId: '${vid}', ...${JSON.stringify(more)}, nonce: String(au[0]), deadline: String(chainNow() + 3000) }; return JSON.stringify([msg.deadline, (await SecureWallet.signTypedData({ walletId: '${who}', domain: await buildDom(), primaryType: '${op}', types: { ${op}: T712.${op} }, message: msg })).signature]); })()`).then(JSON.parse);
  const rec = await calm(), before = (await bell()).length, sum = await inVault(), part15 = E18(15); let [dl15, sig15] = await by('main', 'Withdraw', { amount: String(part15), to: stranger.address });
  await F.as(me, VAULT, F.vault.encodeFunctionData('withdrawFromVault', [vid, part15, stranger.address, dl15, sig15])); await calm(); const b1 = (await bell()).slice(before);
  say(rec.a === String(sum) && b1.length === 1 && b1[0].title === (await word('ev_less_t')).replace('{x}', '15 ANCR') && b1[0].text.includes('ANCR') && b1[0].text.replace(/[\s,]/g, '').includes(ethers.formatEther(sum - part15).split('.')[0]), 'eth: часть денег вывели не отсюда — приложение заметило само: сколько ушло и сколько осталось', JSON.stringify([rec, b1]));
  [dl15, sig15] = await by('recovery', 'RotateAuthKeys', { newMainKey: sMain.address, newRecoveryKey: sRec.address }); await F.as(me, VAULT, F.vault.encodeFunctionData('rotateAuthKeys', [vid, sMain.address, sRec.address, dl15, sig15])); await calm(); const b2 = (await bell()).slice(before + 1);
  say(b2.length === 1 && b2[0].title === (await word('ev_keys_t')).replace('{k}', 'ANCR'), 'eth: ключи сейфа сменили не отсюда — сказано', JSON.stringify(b2)); await shot('eth-foreign');
  const au2 = await F.v('getVaultAuth', me, vid), dom2 = JSON.parse(await page('buildDom().then((d) => JSON.stringify(d))')), T2 = JSON.parse(await page('JSON.stringify(T712.RotateAuthKeys)')), back = { owner: me, vaultId: String(vid), newMainKey: key.main, newRecoveryKey: key.recovery, nonce: String(au2[0]), deadline: dl15 };
  await F.as(me, VAULT, F.vault.encodeFunctionData('rotateAuthKeys', [vid, key.main, key.recovery, dl15, await sRec.signTypedData(dom2, { RotateAuthKeys: T2 }, back)])); await calm(); await quiet();
  }
  // Ответ на отправку потерялся: программа не говорит «не вышло, повторите», а доводит ту же операцию до конца.
  if (part(8)) for (const [ill, sum, net, what] of [['lost', '50', 49.75, 'сеть приняла операцию, но ответ потерялся — вывод засчитан, один раз'], ['drop', '60', 59.7, 'операция не дошла ни до кого — программа сама отправила её снова, один раз']]) {
    const had = await F.bal(ANCR, out), un = await page(`t('tx_unsure')`); n = await nth(); n3 = (await told()).length; await wd(sum, out); sick.set('*', ill); await wdSend();
    await until('предупреждение', async () => (await told()).slice(n3).some((x) => x.includes(un)), 20_000); sick.clear(); await until(what, async () => (await F.bal(ANCR, out)) > had, 20_000); await moved('ops'); await wait(1500);
    say((await F.bal(ANCR, out)) - had === E18(net) && (await nth()) === n + 1, `eth: ${what}`, `${(await F.bal(ANCR, out)) - had} ${(await told()).slice(n3).join(' ▸ ')}`);
  }
  }

  // Подменённый похожий адрес, контракт вместо кошелька, токен не из списка, запрос с компьютера.
  if (part(9)) {
  const all = (x) => String(x).replace(/\s+/g, ''), hint = (i) => page(`(() => { const f = document.getElementById('${i}'), at = f.parentElement.classList.contains('flex') ? f.parentElement : f, h = at.nextElementSibling; return h && h.classList.contains('adrh') ? h.innerText : ''; })()`);
  const T = {}; for (const k of ['ad_new', 'ad_used', 'ad_own', 'ad_sink', 'ad_emkey', 'key_main']) T[k] = await page(`t('${k}')`); T.ad_like = (await page(`t('ad_like')`)).split('{n}')[0];
  const friend = ethers.Wallet.createRandom().address, fake = ethers.getAddress(friend.slice(0, 6).toLowerCase() + ethers.Wallet.createRandom().address.slice(6, 38).toLowerCase() + friend.slice(38).toLowerCase());
  const pay = async (what, to, sum, tok) => { await quiet(); await go('send', '#etk'); await fill('etk', what); if (tok) { await fill('ecust', tok); await page(`document.getElementById('ecust').dispatchEvent(new Event('blur'))`); } await fill('eto', to); await fill('ea', sum); };
  const txs = async () => Number(await F.rpc('eth_getTransactionCount', me, 'latest')), qs = () => page('__h.asked.slice()');
  await pay('USDT', friend, '3'); await until('подсказка под полем', async () => (await hint('eto')).includes(T.ad_new)); const h1 = await hint('eto'); let q0 = (await qs()).length;
  await press('dErc()'); await until('перевод USDT', async () => (await F.bal(USDT, friend)) === E6(3)); await quiet(); const w1 = (await qs()).slice(q0).join('\n');
  say(all(h1).startsWith(friend) && all(w1).includes(friend) && w1.includes(T.ad_new) && human.asked.at(-1).includes(friend), 'eth: новый получатель — адрес целиком под полем, в вопросе страницы и в системном окне, с просьбой сверить все знаки', w1);
  await pay('USDT', friend, '3'); await until('знакомый получатель', async () => (await hint('eto')).includes(T.ad_used)); await fill('eto', fake); await until('тревога о подмене', async () => (await hint('eto')).includes(T.ad_like)); const h2 = await hint('eto'); await shot('eth-adr-fake');
  say(all(h2).startsWith(fake) && all(h2).toLowerCase().includes(friend.toLowerCase()), 'eth: похожий чужой адрес (начало и конец те же) — тревога, рядом показан знакомый адрес', h2);
  let c0 = await txs(); q0 = (await told()).length; for (const x of [VAULT, USDT, ANCR.toLowerCase()]) { await fill('eto', x); await press('dErc()'); await wait(150); }
  await fill('etk', '__eth'); await fill('eto', VAULT); await press('dErc()'); await wait(150); await quiet();
  say((await told()).slice(q0).filter((x) => x.includes(T.ad_sink)).length === 4 && (await txs()) === c0, 'eth: токены на контракт сейфов или токена и ETH на контракт сейфов программа не отправляет', (await told()).slice(q0).join(' ▸ '));
  const extra = ethers.Wallet.createRandom().address; await F.rpc('anvil_setCode', extra, await F.rpc('eth_getCode', USDT, 'latest')); await F.as(DEPLOYER, extra, F.usdt.encodeFunctionData('mint', [me, E6(50)]));
  await pay('__custom', friend, '4', extra); await press('dErc()'); await until('перевод токена не из списка', async () => (await F.bal(extra, friend)) === E6(4)); await quiet();
  say(human.asked.at(-1).includes('⚠') && human.asked.at(-1).includes(extra) && human.asked.at(-1).includes(friend) && human.asked.at(-1).includes('4000000'), 'eth: токен не из списка отправлен, системное окно предупредило и показало адрес токена и получателя', human.asked.at(-1));
  await page('(showGEM(), __h.gem.length = 0, 1)'); await pickKey('ge-a', key.main); await until('предупреждение о ключе с этого же устройства', async () => (await hint('ge-a')).includes(T.ad_emkey)); await shot('eth-adr-em'); say(true, 'eth: аварийным адресом выбран ключ из этой же программы — предупреждение'); await page(`document.getElementById('gem').classList.remove('show')`);
  // Подпись вывода: в вопросе видно, что подписывается, сколько и куда.
  await open('ANCR', 0, '1000'); q0 = (await qs()).length; await wd('5', out); const sq = (await qs()).slice(q0).join('\n'); await wdSend(); await until('вывод', async () => (await F.bal(ANCR, out)) === E18(4.975)); await moved('ops'); const op = await page(`opName('Withdraw')`);
  say(sq.includes(op) && /5(\.0)? ANCR/.test(sq) && all(sq).includes(out) && all((await qs()).slice(q0).join('\n')).split(out).length >= 3, 'eth: и подпись, и сам вывод показывают операцию, сумму и получателя целиком', sq);
  // Запрос с компьютера, как его увидит человек на телефоне: те же слова и те же запреты.
  const ask = async (to, data, value) => page(`wcwCheckTx(${JSON.stringify({ from: me, to, data, value })}, ${JSON.stringify(me)}, async (v) => tokByAddr((await S.vlt.getVaultCore(S.user, v))[1])).then((r) => ({ ok: r.ok, err: r.err || '', text: (() => { const d = document.createElement('div'); d.innerHTML = r.html || ''; return d.textContent; })() }))`);
  const vid = await id(), r1 = await ask(VAULT, F.vault.encodeFunctionData('withdrawFromVault', [vid, E18(7), friend, 2000000000, '0x' + '11'.repeat(65)])), r2 = await ask(USDT, F.erc.encodeFunctionData('transfer', [VAULT, 5])), r3 = await ask(friend, '0x', '0xde0b6b3a7640000');
  say(r1.ok && r1.text.includes(op) && r1.text.includes('7.0 ANCR') && all(r1.text).includes(friend) && !r2.ok && r2.err === T.ad_sink && r3.ok && /1\.0 ETH/.test(r3.text) && all(r3.text).includes(friend), 'eth: запрос с компьютера показан на телефоне понятными словами, отправка на контракт отклонена', JSON.stringify([r1, r2, r3]));
  }

  // Кошелёк на телефоне. «MetaMask» держит чужой ключ, ключи сейфа — в программе; «наше приложение» — на том конце настоящий
  // обработчик телефона из этой же страницы. Подменена только библиотека связи: живой ретранслятор — отдельная проверка.
  if (part(10)) {
  const phone = ethers.Wallet.createRandom(), mm = phone.address; await F.rich(mm); await F.ancr(mm, '50000'); await F.as(mm, VAULT, F.vault.encodeFunctionData('setGlobalEmergency', [reserve]));
  await page(`(() => { const W = window.__wc = { seen: [], chains: new Set() }; askBusy = () => false;       // компьютер и телефон — одна страница: окно ожидания компьютера телефону не мешает
    W.meta = (r) => { const x = r.params[0]; W.seen.push(r.method); return new ethers.Wallet('${phone.privateKey}', S.prov).sendTransaction({ to: x.to, data: x.data, value: x.value, gasLimit: x.gas }).then((h) => h.hash); };
    W.app = (r) => new Promise((ok, no) => { W.seen.push(r.method); WCW.prov = { signer: { client: { session: { getAll: () => [{ topic: 'T' }] }, disconnect: async () => {}, respond: async ({ response: a }) => (a.error ? no(new Error(a.error.message)) : ok(a.result)) } } };
      wcwRequest({ topic: 'T', id: W.seen.length, params: { chainId: 'eip155:1', request: r } }); });
    W.sess = (...l) => ({ peer: { metadata: W.on === 'app' ? { name: 'AnchorVaultCoin', description: 'AnchorVaultCoin app — wallet for the panel' } : { name: 'MetaMask Wallet', description: 'MetaMask' } }, namespaces: { eip155: { accounts: l.map((a) => 'eip155:1:' + a.toLowerCase()) } } });
    wcLib = async () => ({ init: async () => { let ev = {}; const p = W.p = { session: W.keep ? W.sess(W.addr) : null, accounts: W.keep ? [W.addr] : [], disconnect: async () => {},
      on: (n, f) => { (ev[n] = ev[n] || []).push(f); }, removeListener: (n, f) => { ev[n] = (ev[n] || []).filter((x) => x !== f); }, emit: (n, x) => (ev[n] || []).forEach((f) => f(x)),
      signer: { client: { metadata: {} }, request: (r, chain) => { W.chains.add(chain); return W.hold ? (W.seen.push(r.method), new Promise((_, no) => { W.no = no; })) : W[W.on](r); } },
      async connect() { p.session = W.sess(W.addr); p.accounts = [W.addr]; p.emit('accountsChanged', p.accounts); },
      // Как настоящая библиотека: сперва отказ самому запросу, следом весть о закрытии.
      bye() { if (W.no) W.no({ code: 6000, message: 'User disconnected.' }); W.no = null; setTimeout(() => { p.session = undefined; p.accounts = []; p.emit('disconnect', { code: 6000 }); }, 30); } }; return p; } });
    return 1; })()`);
  const link = async (on, addr) => { await quiet(); await page(`(WCD = null, WCD_UP = null, __wc.hold = 0, __wc.on = '${on}', __wc.addr = '${addr}', __wc.seen.length = 0, wcdShow().then(() => 1))`); await until('телефон подключён', () => page(`S.mode === 'wc' && S.user === '${addr}' && $('haddr').textContent.startsWith('📱')`)); me = addr; await quiet(); };
  const trip = async (sum) => { const got = await F.bal(ANCR, out); await wd(sum, out); await wdSend(); await until('вывод через телефон', async () => (await F.bal(ANCR, out)) > got, 40_000); await moved('ops'); return (await F.bal(ANCR, out)) - got; }, seen = () => page(`[...new Set(__wc.seen)].sort().join()`);
  const card = () => page(`(() => { const b = document.getElementById('emw'); return b.classList.contains('hidden') ? '' : b.innerText; })()`), q1 = await page(`t('ew_first_t')`);
  // Аварийный адрес этого кошелька задан не здесь: программа один раз спрашивает, ваш ли он, и до ответа новых денег в сейф не кладёт.
  await link('meta', mm); await page('switchNet().then(() => 1)'); say((await page('S.sign.constructor.name')) === 'PhoneSigner' && same(await page('S.sign.address'), mm), 'eth: нажали на индикатор сети — кошельком остаётся телефон, а не кошелёк компьютера', await page('S.sign.constructor.name')); await until('вопрос об аварийном адресе', async () => (await card()).includes(q1)); const c0 = await card(); await press('emYes()'); await page('emWatch().then(() => 1)');
  say(c0.replace(/\s+/g, '').includes(reserve) && !(await card()), 'eth: первый вход новым кошельком — один вопрос «ваш ли аварийный адрес», адрес целиком, после ответа тишина', c0);
  const lone = await page('new URL(RPC_POOL[0].url).host'); sick.set(lone, 'dead'); sick.set('ethereum-rpc.publicnode.com', 'dead');
  await open('ANCR', 0, '1000'); const g1 = await trip('10'); say(g1 === E18(9.95) && (await seen()) === 'eth_sendTransaction' && (await inVault()) === E18(985), 'eth: кошелёк телефона (как MetaMask) при мёртвом узле — сейф открыт, вывод прошёл; ключи сейфа подписывают в программе', `${g1} ${await seen()}`);
  sick.clear();
  // Телефон закрыл подключение, пока ждали его согласия на вывод: операция не висит, дальше работает кошелёк компьютера.
  const gone = await page(`t('wcd_gone')`), pcw = `S.mode === '' && S.user === '${key.owner}' && !$('haddr').textContent.startsWith('📱')`, heard = async (n) => (await told()).slice(n).filter((x) => x.includes(gone.slice(0, 40))).length;
  await page('(window.__alive = 1, __wc.hold = 1, __wc.seen.length = 0, 1)'); await wd('3', out); let n = (await told()).length; await wdSend(); await until('операция ждёт телефон', async () => (await seen()) === 'eth_sendTransaction'); await wait(400); const was = await page(`$('lov').classList.contains('show') && $('ltit').textContent === t('l_confirm_wallet') && $('lcan').textContent === t('loader_hide')`); await shot('eth-wc-ask'); await page('(__wc.p.bye(), 1)');
  await until('кошелёк компьютера вернулся', () => page(pcw)); await quiet(); await wait(700); const wins = await page(`[...document.querySelectorAll('.mbg.show')].map((x) => x.id).join()`); await shot('eth-wc-gone');
  say(was && (await heard(n)) === 1 && !wins && (await page('window.__alive')) === 1 && (await inVault(ANCR, mm)) === E18(985), 'eth: пока ждём телефон, это написано на экране; закрыл подключение посреди вывода — сказано один раз, открыт кошелёк компьютера, страница та же, сейф цел', JSON.stringify([was, (await told()).slice(n), wins, String(await inVault(ANCR, mm))]));
  me = key.owner; await link('meta', mm); n = (await told()).length; await page('(__wc.p.bye(), 1)'); await until('кошелёк компьютера вернулся', () => page(pcw)); await wait(400); say((await heard(n)) === 1 && (await page('window.__alive')) === 1, 'eth: закрыл без дела — то же самое, одним сообщением', JSON.stringify((await told()).slice(n)));
  // На телефоне выбрали другой счёт: пульт берёт его сам. Весть о том же счёте набранного не трогает.
  me = key.owner; await link('meta', mm); await tab('withdraw', '#wa'); await fill('wa', '4'); await page(`(__wc.p.emit('accountsChanged', __wc.p.accounts), 1)`); await wait(300); const typed = await val('wa'); const other = ethers.Wallet.createRandom().address;
  await page(`(__wc.p.session = __wc.sess('${mm}', '${other}'), __wc.p.accounts = ['${other}', '${mm}'], __wc.p.emit('accountsChanged', __wc.p.accounts), 1)`); await until('другой счёт телефона', () => page(`S.user === '${other}' && S.mode === 'wc' && S.route === 'home'`)); await quiet();
  say(typed === '4' && same(await page('S.sign.address'), other) && (await page('window.__alive')) === 1, 'eth: на телефоне выбрали другой счёт — пульт берёт его без перезагрузки; весть о том же счёте набранное не стирает', typed);
  say((await page('[...__wc.chains].join()')) === 'eip155:1', 'eth: сеть названа в каждом запросе телефону', await page('[...__wc.chains].join()')); me = mm;
  // Программу перезапустили: телефон подключается сам, на экране его сейфы, а не «Подключите кошелёк».
  await page(`(__wc.keep = 1, __wc.addr = '${mm}', WCD = null, swClose(), disco(), 1)`); await wait(500); await page('(swClose(), wcdConnect(true).then(() => 1))'); await until('главная телефона', () => page(`S.route === 'home' && !!document.querySelector('.hm-v')`)); await quiet();
  const again = await page(`JSON.stringify([S.user, S.mode, getComputedStyle($('bcon')).display, $('haddr').textContent.startsWith('📱'), $('page').innerText.includes(t('home_intro'))])`); await page('(__wc.keep = 0, 1)');
  say(again === JSON.stringify([mm, 'wc', 'none', true, false]), 'eth: после перезапуска телефон подключается сам — видны его сейфы, без кнопки «Подключить»', again);
  await link('app', key.owner); await page('emWatch().then(() => 1)'); say(!(await card()), 'eth: снова свой кошелёк — программа помнит ответ и не переспрашивает', await card()); const a0 = (await page('__h.asked.length')); await open('ANCR', 0, '1000'); const g2 = await trip('20'), tail = (await page('__h.asked.slice()')).slice(a0), ts = await page(`t('wc_sign_title')`), tt = await page(`t('wc_tx_title')`), all = (x) => x.replace(/\s+/g, '');
  say(g2 === E18(19.9) && (await seen()) === 'eth_sendTransaction,eth_signTypedData_v4' && tail.some((x) => x.includes(ts) && all(x).includes(out) && x.includes('20.0 ANCR')) && tail.some((x) => x.includes(tt) && all(x).includes(out)), 'eth: наше приложение на телефоне — сейф открыт, вывод прошёл; каждую подпись и операцию телефон показал словами, с суммой и адресом целиком', `${g2} ${await seen()} ${tail.slice(-3).join(' ▸ ')}`);
  }

  // Вор украл один кошелёк. Ключей сейфа у него нет, и он назначает СВОЙ аварийный адрес: через 7 дней деньги ушли бы туда.
  if (part(11)) {
  if (!(await id())) await open('ANCR', 0, '1000');
  const all = (x) => String(x).replace(/\s+/g, ''), card = () => page(`(() => { const b = document.getElementById('emw'); return b.classList.contains('hidden') ? '' : b.innerText; })()`);
  const W = {}; for (const k of ['ew_plan_t', 'ew_done_t', 'ew_first_t', 'ew_stop']) W[k] = await page(`t('${k}')`); W.alien = (await page(`t('ew_notyours')`)).split('{any}')[0].trim();
  const cur = await F.v('globalEmergency', me), thief = ethers.Wallet.createRandom().address, mine = ethers.Wallet.createRandom().address, safe = ethers.Wallet.createRandom().address;
  const steal = (m, ...a) => F.as(me, VAULT, F.vault.encodeFunctionData(m, a)), look = () => page('(refreshIB(), 1)'), asked = async (n) => (await page('__h.asked.slice()')).slice(n).join('\n');
  const sys = (s) => require(path.join(desk, 'lib', 'texts.js')).trWindow(s, lang), planned = async () => (await F.v('globalEmergencyChange', me))[0];
  await look(); await wait(800); say(!(await card()), 'eth: аварийный адрес задан в этой программе — лишних вопросов нет', await card());

  let n = human.told.length; await steal('proposeGlobalEmergencyChange', thief); await until('тревога появилась сама', async () => (await card()).includes(W.ew_plan_t), 45_000);
  const c1 = await card(); await shot('eth-em-plan'); const blind = [];
  for (const r of ['home', 'open', 'ops', 'em', 'emgr', 'set', 'send', 'hist', 'keys', 'utxo']) { await page(`(route('${r}'), 1)`); await wait(80); if (!(await page(`(() => { const b = document.getElementById('emw').getBoundingClientRect(); return b.height > 60 && b.width > 200; })()`))) blind.push(r); }
  say(all(c1).includes(cur) && all(c1).includes(thief) && !blind.length, 'eth: вор назначил свой аварийный адрес — программа заметила сама, оба адреса целиком, тревога видна в каждом разделе', `${blind} ${c1}`);
  say(human.told.slice(n).filter((x) => x.includes(sys('Меняют аварийный адрес вашего сейфа Ethereum'))).length === 1, 'eth: и одно уведомление системы', human.told.slice(n).join(' ▸ '));

  n = (await told()).length;
  if (!(await id(USDT))) {
    await quiet(); await page(`(S.selTok = 'USDT', fillTokSel(), 1)`); await go('open', '#opm'); await page('(sl(0), 1)'); await pickKey('opm', key.main); await pickKey('opr', key.recovery); await fill('opa', '100'); await page(`document.getElementById('opag').checked = true`);
    await press('doApr()'); await until('разрешение токена', async () => (await F.allow(USDT, me)) > 0n && !(await page(`document.getElementById('opob').disabled`))); await quiet(); await press('doOpen()');
    await until('отказ открыть сейф', async () => (await told()).slice(n).some((x) => x.includes(W.ew_stop))); await quiet(); say((await id(USDT)) === 0n, 'eth: пока смена не признана своей, новый сейф не открывается: вор забрал бы и эти деньги');
    await page(`(S.selTok = 'ANCR', fillTokSel(), 1)`);
  }

  n = await page('__h.asked.length'); await press('dCXC()'); await until('смена отменена', async () => (await planned()) === ethers.ZeroAddress); await quiet(); await until('тревога погасла', async () => !(await card()));
  const a1 = await asked(n); say(all(a1).includes(thief) && all(a1).includes(cur), 'eth: смена отменена прямо из тревоги, в вопросе оба адреса целиком', a1);

  await steal('proposeGlobalEmergencyChange', mine); await look(); await until('тревога о смене с другого устройства', async () => (await card()).includes(W.ew_plan_t)); n = await page('__h.asked.length'); await press('emYes()'); await until('ответ принят', async () => !(await card()));
  const a2 = await asked(n); await look(); await wait(800); const still = await card(); await travel(169); await steal('confirmGlobalEmergencyChange'); await look(); await wait(1200);
  say(all(a2).includes(mine) && !still && !(await card()) && same(await F.v('globalEmergency', me), mine), 'eth: «Это я» — переспрошено с полным адресом; дальше тишина, и когда своя смена состоялась — тоже', `${a2} ${still} ${await card()}`);

  await steal('proposeGlobalEmergencyChange', thief); await travel(169); await steal('confirmGlobalEmergencyChange'); await look(); await until('тревога о сменённом адресе', async () => (await card()).includes(W.ew_done_t)); const c2 = await card(); await shot('eth-em-done');
  say(all(c2).includes(mine) && all(c2).includes(thief), 'eth: вор довёл смену до конца — тревога с прежним и новым адресом', c2);
  const inside = await inVault(), panic = `dPanic('${await id()}')`; await go('em', `[data-click="${panic}"]`); n = (await told()).length; let q0 = await page('__h.asked.length'); await press(panic); await until('отказ аварийного вывода', async () => (await told()).slice(n).some((x) => x.includes(W.ew_stop))); await quiet();
  say((await inVault()) === inside && !(await asked(q0)), 'eth: адрес уже чужой — аварийный вывод на него программа не отправляет и подтвердить не предлагает', await asked(q0));

  await page(`(localStorage.removeItem('av-em'), 1)`); await look(); await until('вопрос на новом устройстве', async () => (await card()).includes(W.ew_first_t)); const c3 = await card(); await shot('eth-em-first');
  q0 = await page('(__h.no = true, __h.asked.length)'); await press(panic); await until('вопрос аварийного вывода', async () => (await page('__h.asked.length')) > q0); await page('(__h.no = false, 1)'); await quiet();
  const a3 = await asked(q0); say(all(c3).includes(thief) && all(a3).includes(thief) && a3.includes(W.alien) && (await inVault()) === inside, 'eth: новое устройство спрашивает, ваш ли аварийный адрес, и предупреждает об этом в вопросе аварийного вывода', a3);
  await press('emAlien()'); await until('ответ «не мой»', async () => (await card()).includes(W.ew_done_t)); await look(); await wait(800); say((await card()).includes(W.ew_done_t) && all(await page(`document.querySelector('#page [data-em-now]').innerText`)) === thief, 'eth: «Нет, не мой» — тревога, и она остаётся; раздел показывает тот же адрес', await card());

  await page(`(S.selTok = 'USDC', fillTokSel(), 1)`); await press('emOut()'); await until('вывод открыт', () => page(`S.selTok === 'ANCR' && S.route === 'ops' && !!document.getElementById('wa')`)); await quiet();
  await wd(ethers.formatEther(inside), safe); await wdSend(); await until('деньги выведены основным ключом', async () => (await F.bal(ANCR, safe)) > 0n); await moved('ops'); say((await inVault()) === 0n && (await F.bal(ANCR, safe)) === inside * 995n / 1000n, 'eth: деньги спасены основным ключом на новый кошелёк, вору не досталось ничего', String(await F.bal(ANCR, safe)));
  }

  if (part(12)) {
  if (!(await id())) await open('ANCR', 0, '1000');   // с открытия сейфа и берётся комиссия, которую потом забирает Creator
  // ── роли: принять, увидеть обе запущенные передачи и отменить каждую, запросить и включить паузу, забрать комиссии ──
  const role = (from, fn, ...a) => F.as(from, VAULT, F.vault.encodeFunctionData(fn, a)), box = () => page(`(() => { const b = document.getElementById('prole'); return b.classList.contains('hidden') ? '' : b.innerText; })()`);
  const q = () => page('__h.asked.length'), since = async (n) => (await page(`__h.asked.slice(${n})`)).join(' ▸ '), roles = () => page('loadRoles().then(() => 1)'), T = (k) => page(`t('${k}')`), to = ethers.Wallet.createRandom().address, heir = ethers.Wallet.createRandom().address, other = stranger.address;
  await role(DEPLOYER, 'transferGuardianship', me); await roles(); const early = await page(`document.querySelectorAll('#prole [data-click]').length`), seen1 = await box(); await travel(49); await roles(); await press('dAG()'); await until('роль Guardian принята', async () => same(await F.v('guardian'), me)); await until('пульт знает о роли', () => page('S.isGd')); await quiet();
  say(!early && seen1.toLowerCase().includes(GUARDIAN.toLowerCase()), 'eth: передают роль Guardian — видно от кого, до срока кнопки нет, после срока роль принята', `${early} ${seen1}`);

  await go('guardian', '[data-click="dRP()"]'); let n = await q(); await press('dRP()'); await until('пауза запрошена', async () => (await F.v('pauseTimestamp')) > 0n); await until('срок паузы на экране', () => page(`!!document.getElementById('gd-req')`)); await quiet();
  const day = await page(`fd(${Number(await F.v('pauseTimestamp'))})`), wait1 = await page(`document.getElementById('gd-req').innerText`); say(wait1.includes(day) && (await since(n)).includes(await T('gd_do_req')), 'eth: паузу запросили — в вопросе сказано, что будет, на экране день, с которого её можно включить', `${wait1} ждали ${day}`);
  await travel(49); await go('guardian', '#gd-req'); const due = await page(`document.getElementById('gd-req').innerText`); n = await q(); await press('dExP()'); await until('пауза включена', () => F.v('paused')); await until('экран показывает паузу', async () => (await page(`document.getElementById('page').innerText`)).includes(await T('status_paused'))); await quiet();
  say(due === await T('gd_due') && (await since(n)).includes(await T('guardian_note')), 'eth: срок вышел — сказано, что паузу можно включить; в вопросе — что вывод на паузе работает', `${due} | ${await since(n)}`); await shot('eth-guardian'); await role(DEPLOYER, 'unpause');
  await F.rich(GUARDIAN); await role(DEPLOYER, 'transferGuardianship', GUARDIAN); await travel(49); await role(GUARDIAN, 'acceptGuardianship'); await roles();   // Creator и Guardian одним человеком быть не могут

  // Панель Creator — только на русском, поэтому её вопросы в общую проверку языков не идут.
  const mark0 = await q(), told0 = (await told()).length; await role(DEPLOYER, 'transferCreatorship', me); await travel(169); await roles(); await press('dAC()'); await until('роль Creator принята', async () => same(await F.v('creator'), me)); await until('пульт знает о роли', () => page('S.isCr')); await quiet(); await roles();
  await go('creator', '#nga'); await fill('nga', other); await press('dTG()'); await until('передача Guardian запущена', async () => same(await F.v('pendingGuardian'), other)); await quiet(); await go('creator', '#nca'); await fill('nca', heir); await press('dTC()'); await until('передача Creator запущена', async () => same(await F.v('pendingCreator'), heir)); await quiet(); await roles();
  const both = await box(); await shot('eth-roles'); say(both.includes(other) && both.includes(heir), 'eth: Creator передаёт обе роли — видны обе передачи и кому', both);
  await press('dCGT()'); await until('передача Guardian отменена', async () => (await F.v('pendingGuardian')) === ethers.ZeroAddress); await quiet(); await until('осталась одна передача', async () => !(await box()).includes(other)); const one = await box(); await press('dCCT()'); await until('передача Creator отменена', async () => (await F.v('pendingCreator')) === ethers.ZeroAddress); await quiet(); await until('передач нет', async () => !(await box()));
  say(one.includes(heir) && same(await F.v('guardian'), GUARDIAN) && same(await F.v('creator'), me), 'eth: каждая передача отменяется своей кнопкой, вторая остаётся, роли не ушли', one);

  const row = async () => { await go('creator', '#row_ANCR .prow-h'); await page(`(() => { const r = document.getElementById('cfa_ANCR'); if (!r || !r.offsetParent) document.querySelector('#row_ANCR .prow-h').click(); return 1; })()`); };
  await row(); await fill('cfa_ANCR', to); await fill('cfv_ANCR', '1'); n = await q(); await press(`dRCFT('ANCR')`); await until('заявка на комиссии', async () => (await F.v('creatorWithdrawalAmount', ANCR)) === E18(1)); await quiet(); const ask1 = (await since(n)).replace(/\s+/g, ''); await travel(169); await row(); n = await q(); await press(`dW1('cf','ANCR')`); await until('комиссии пришли', async () => (await F.bal(ANCR, to)) === E18(1)); await quiet();
  const ask2 = (await since(n)).replace(/\s+/g, ''); say([ask1, ask2].every((x) => x.includes(to) && x.includes('1.0ANCR') && x.includes(ANCR)), 'eth: заявка на комиссии и их получение — в вопросе токен, сумма и кому', `${ask1} | ${ask2}`); await page(`(__h.asked.length = ${mark0}, __h.told.length = ${told0}, route('home'), 1)`);
  }

  human.screens.push(...await page('__h.asked.slice()')); human.told.push(...await told()); const gem = await page('__h.gem.slice()'); say(!gem.length, 'eth: заданный аварийный адрес больше не просят', gem.join(' ▸ ')); void shot; void lang;
  say(hosts.size >= 3, 'eth: программа спрашивает несколько узлов', [...hosts].map((x) => x.join(' ')).join(', ')); return F.stop;
};
