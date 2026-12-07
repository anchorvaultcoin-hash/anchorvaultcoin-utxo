// ПЕРЕКЛЮЧАТЕЛЬ КОМИССИИ UTXO ⇄ ANCR — кнопка Creator в пульте.
//
// Положение живёт в токене ANCR: разрешение (allowance), которое Creator
// ETH-контракта сейфов выдал адресу-метке монеты. 0 — комиссия в монете, иначе
// курс ANCR за 1 монету. Здесь проверяется: метки выводятся из строки и совпадают
// с пультом; узел Ethereum спрашивают ровно о том, о чём надо; любая странность
// (другая сеть, кривой ответ, «безлимитный» курс, запрещённый адрес) даёт
// комиссию в монете, а не сбой и не бесплатный вывод; медленный путь бесплатен.

const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { keccak_256 } = require('@noble/hashes/sha3.js');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const A = require('../../src/vault/fee_control/ancr_fee.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = async (fn) => { try { await fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };
const E18 = 10n ** 18n;
const word = (a) => '0x' + '0'.repeat(24) + a.slice(2);
const CREATOR = '0x' + '7c'.repeat(20);
const addrFor = (netKey) => btc.p2wpkh(secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)), true), NETWORKS[netKey]).address;

// Узел Ethereum понарошку: отвечает creator() контракта сейфов и allowance(creator, метка)
// токена; запоминает каждый вопрос. chainlink — цена фида BTC/USD (8 знаков);
// pay — перевод ANCR на адрес Creator { amount, opId, token } для проверки оплаты.
const H = '0x' + 'ab'.repeat(32), PAYER = '0x' + '33'.repeat(20);
const w64 = (n) => n.toString(16).padStart(64, '0');
function node({ chainId = '0xaa36a7', creator = CREATOR, rate = 0n, creatorReply, allowanceReply, throws, chainlink, pay } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (throws) throw new Error(throws);
    if (method === 'eth_chainId') return chainId;
    if (pay && method === 'eth_getTransactionByHash')
      return { hash: H, from: PAYER, to: pay.token, input: '0x' + A.TRANSFER_SELECTOR + word(creator).slice(2) + w64(pay.amount) + pay.opId };
    if (pay && method === 'eth_getTransactionReceipt')
      return { transactionHash: H, blockNumber: '0x64', status: '0x1',
               logs: [{ address: pay.token, topics: [A.TRANSFER_TOPIC, word(PAYER), word(creator)], data: '0x' + w64(pay.amount) }] };
    if (pay && method === 'eth_blockNumber') return '0x80';
    if (method !== 'eth_call') throw new Error('неожиданный вопрос ' + method);
    const { data } = params[0];
    if (data === '0x02d05d3f') return creatorReply !== undefined ? creatorReply : word(creator);
    if (data.startsWith('0xdd62ed3e')) return allowanceReply !== undefined ? allowanceReply : '0x' + rate.toString(16).padStart(64, '0');
    if (chainlink !== undefined && data === '0x313ce567') return '0x' + w64(8n);
    if (chainlink !== undefined && data === '0xfeaf968c') {
      const t = BigInt(Math.floor(Date.now() / 1000) - 60);
      return '0x' + [5n, chainlink, t, t, 5n].map(w64).join('');
    }
    throw new Error('неожиданный вызов ' + data);
  };
  rpc.calls = calls;
  return rpc;
}

const SIG = 'btc-signet';
const base = A.FEE_POLICY[SIG];
const vaultOf = (netKey, sats) => ({ netKey, funding: { txid: 'ab'.repeat(32), vout: 0, amount: String(sats) } });

(async () => {
  console.log('══ метки монет ══\n');
  const mk = (c) => '0x' + hex.encode(keccak_256(new TextEncoder().encode(`anchorvaultcoin:utxo-fee-switch:v1:${c}`))).slice(-40);
  say(A.FEE_SWITCH_MARKS.btc === mk('btc') && A.FEE_SWITCH_MARKS.ltc === mk('ltc'), 'метка — последние 20 байт keccak256 от строки: ключа от неё нет ни у кого');
  say(A.FEE_SWITCH_MARKS.btc !== A.FEE_SWITCH_MARKS.ltc, 'у BTC и LTC разные метки: курс у каждой монеты свой');
  say(Object.isFrozen(A.FEE_SWITCH_MARKS), 'метки заморожены');
  say(A.FEE_SWITCH_MARKS.btc === '0x1648d6711dac983449f5cddc016f9defbd085f5c' && A.FEE_SWITCH_MARKS.ltc === '0xc965f3c2466cd33cda65c20daf1ebda431f34c96',
      'метки закреплены: их смена молча сбросила бы переключатель у всех');

  console.log('\n══ что спрашивают у Ethereum ══\n');
  {
    const r = node({ rate: 85000n * E18 });
    const s = await A.readFeeSwitch({ ethRpc: r, netKey: SIG, base });
    say(s.creator === CREATOR && s.rate === 85000n * E18, 'прочитаны Creator и курс');
    const [cid, cr, al] = r.calls;
    say(cid.method === 'eth_chainId' && cr.params[0].to === base.ethVault && cr.params[0].data === '0x02d05d3f',
        'сначала сеть Ethereum, потом creator() у контракта сейфов из кода');
    say(al.params[0].to === base.ancrToken && al.params[0].data === '0xdd62ed3e' + word(CREATOR).slice(2) + word(A.FEE_SWITCH_MARKS.btc).slice(2),
        'затем allowance(Creator, метка BTC) у токена ANCR из кода');
    const l = node({ chainId: '0xaa36a7' });
    const ltcBase = { ...A.FEE_POLICY['ltc-testnet4'] };
    await A.readFeeSwitch({ ethRpc: l, netKey: 'ltc-testnet4', base: ltcBase });
    say(l.calls[2].params[0].data.endsWith(A.FEE_SWITCH_MARKS.ltc.slice(2)), 'для Litecoin спрашивается метка LTC, а не BTC');
  }
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ chainId: '0x1' }), netKey: SIG, base })) === 'WRONG_ETH_CHAIN',
      'узел Ethereum в другой сети — отказ: положение с основной сети не применяется к Sepolia и наоборот');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ chainId: 'мусор' }), netKey: SIG, base })) === 'WRONG_ETH_CHAIN', 'мусор вместо номера сети — отказ');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ creatorReply: '0x1234' }), netKey: SIG, base })) === 'BAD_ETH_REPLY', 'creator() вернул не 32 байта — отказ');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ creatorReply: '0x' + '0'.repeat(64) }), netKey: SIG, base })) === 'BAD_ETH_REPLY', 'creator() вернул нулевой адрес — отказ');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ creatorReply: '0x' + 'ff'.repeat(12) + '7c'.repeat(20) }), netKey: SIG, base })) === 'BAD_ETH_REPLY',
      'в старших байтах ответа creator() мусор — отказ, а не «обрезать до адреса»');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node({ allowanceReply: '0x' }), netKey: SIG, base })) === 'BAD_ETH_REPLY', 'allowance вернул пусто — отказ');
  say(await codeOf(() => A.readFeeSwitch({ ethRpc: node(), netKey: 'doge-mainnet', base })) === 'NO_FEE_SWITCH', 'у монеты без метки переключателя нет');

  console.log('\n══ решение: монета или ANCR ══\n');
  {
    const l = await A.livePolicy(SIG, { ethRpc: node({ rate: 0n }) });
    const p = A.policyFor(SIG, l.policy);
    say(p.mode === 'coin' && l.note === null, 'разрешение 0 — комиссия в монете, как до листинга');
  }
  {
    const R = 85000n * E18;
    const l = await A.livePolicy(SIG, { ethRpc: node({ rate: R }) });
    const p = A.policyFor(SIG, l.policy);
    say(p.mode === 'ancr' && p.ancrPerBtc === R && p.feeAddress === CREATOR, 'разрешение R — комиссия в ANCR по курсу R на адрес Creator');
    say(p.feeBps === base.feeBps && p.ancrToken === base.ancrToken && p.ethChainId === base.ethChainId,
        'ставка, токен и сеть Ethereum — из кода, переключатель их не трогает');
    const v = vaultOf(SIG, 1_000_000);
    say(A.feeForVault(v, p) === 1_000_000n * 50n * R / (10000n * 100000000n), 'тариф: 0,5 % суммы сейфа по курсу переключателя (0.01 sBTC → 4.25 ANCR)');
    say(await codeOf(() => A.assertFastWithdrawPaid({ bundle: v, path: 'normal', txHash: null, ethRpc: null, policy: l.policy })) === 'FEE_REQUIRED',
        'в режиме ANCR быстрый вывод без оплаты отвергнут');
    const slow = await A.assertFastWithdrawPaid({ bundle: v, path: 'deviceLoss', txHash: null, ethRpc: null, policy: l.policy });
    say(slow.required === false, 'медленный путь бесплатен и в режиме ANCR');
  }
  {
    const l = await A.livePolicy(SIG, { ethRpc: node({ rate: (1n << 256n) - 1n }) });
    say(A.policyFor(SIG, l.policy).mode === 'coin' && /неверно/.test(l.note), '«безлимитное» разрешение из кошелька — не курс: комиссия в монете, человеку сказано почему');
    const edge = await A.livePolicy(SIG, { ethRpc: node({ rate: A.FEE_SWITCH_MAX_RATE }) });
    say(A.policyFor(SIG, edge.policy).mode === 'ancr', 'курс ровно на потолке ещё принимается');
  }
  {
    const l = await A.livePolicy(SIG, { ethRpc: node({ throws: 'нет сети' }) });
    say(A.policyFor(SIG, l.policy).mode === 'coin' && /не прочитан/.test(l.note), 'Ethereum недоступен — комиссия в монете, а не сбой вывода');
    const n = await A.livePolicy(SIG, { ethRpc: null });
    say(A.policyFor(SIG, n.policy).mode === 'coin' && /не задан/.test(n.note), 'узел Ethereum не задан (AV_ETH_RPC=off) — комиссия в монете');
    const w = await A.livePolicy(SIG, { ethRpc: node({ chainId: '0x1', rate: 85000n * E18 }) });
    say(A.policyFor(SIG, w.policy).mode === 'coin', 'узел в другой сети Ethereum — комиссия в монете');
  }
  {
    // Creator — сам контракт сейфов (так не бывает, но если бы): ANCR застрял бы там навсегда.
    const l = await A.livePolicy(SIG, { ethRpc: node({ creator: base.ethVault, rate: 85000n * E18 }) });
    say(A.policyFor(SIG, l.policy).mode === 'coin' && /не принята/.test(l.note), 'адрес Creator запрещён для приёма ANCR — комиссия в монете');
  }
  {
    const r = node({ rate: 85000n * E18 });
    const off = await A.livePolicy('ltc-testnet4', { ethRpc: r });
    say(off.policy === A.FEE_POLICY && A.policyFor('ltc-testnet4', off.policy) === null && r.calls.length === 0,
        'сеть без комиссии (LTC testnet4) — Ethereum даже не спрашивают, и переключатель не включает ANCR');
    const rg = await A.livePolicy('btc-regtest', { ethRpc: r, policy: { 'btc-regtest': { ...A.FEE_POLICY['btc-regtest'], mode: 'coin', coinFeeAddress: addrFor('btc-regtest') } } });
    say(A.policyFor('btc-regtest', rg.policy).mode === 'coin' && r.calls.length === 0, 'сеть без контракта сейфов (regtest) — переключателя нет, Ethereum не спрашивают');
  }
  {
    const ltcPol = { 'ltc-testnet4': { ...A.FEE_POLICY['ltc-testnet4'], mode: 'coin', coinFeeAddress: addrFor('ltc-testnet4') } };
    const l = await A.livePolicy('ltc-testnet4', { ethRpc: node({ rate: 300n * E18 }), policy: ltcPol });
    const p = A.policyFor('ltc-testnet4', l.policy);
    say(p.mode === 'ancr' && p.ancrPerBtc === 300n * E18, 'Litecoin: переключатель работает так же, курс — ANCR за 1 LTC');
  }

  console.log('\n══ по рынку: значение 1 на переключателе ══\n');
  {
    // Рынок понарошку: Binance, DexScreener, GeckoTerminal. Функция вместо ответа — бросить.
    const MAINNET_ANCR = A.FEE_POLICY['btc-mainnet'].ancrToken;
    const mk = ({ dex, gecko = '1.24', btc = '65084.01', ltc = '44.93', all } = {}) => {
      const log = [];
      const f = async (url) => {
        log.push(url);
        if (all) throw new Error(all);
        if (url.endsWith('symbol=BTCUSDT')) return { symbol: 'BTCUSDT', price: btc };
        if (url.endsWith('symbol=LTCUSDT')) return { symbol: 'LTCUSDT', price: ltc };
        if (url === `https://api.dexscreener.com/tokens/v1/ethereum/${MAINNET_ANCR}`)
          return dex || [{ chainId: 'ethereum', dexId: 'uniswap', baseToken: { address: MAINNET_ANCR }, priceUsd: '1.25', liquidity: { usd: 50000 } }];
        if (url === `https://api.geckoterminal.com/api/v2/simple/networks/eth/token_price/${MAINNET_ANCR}`)
          return { data: { attributes: { token_prices: { [MAINNET_ANCR]: gecko } } } };
        throw new Error('неожиданный адрес ' + url);
      };
      f.log = log;
      return f;
    };
    // Основная сеть с комиссией в монете — так будет после открытия майнета.
    const MN = 'btc-mainnet';
    const mainPol = { [MN]: { ...A.FEE_POLICY[MN], mode: 'coin', coinFeeAddress: addrFor(MN) } };
    const RATE = 52067208n * 10n ** 15n;          // 65084.01 $ / 1.25 $ — ANCR за 1 BTC
    const l = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: A.FEE_SWITCH_AUTO, chainlink: 6500012345678n }), policy: mainPol, fetchJson: mk() });
    const p = A.policyFor(MN, l.policy);
    say(l.note === null && p.mode === 'ancr' && p.auto === true && p.ancrPerBtc === RATE && p.feeAddress === CREATOR,
        'значение 1 — комиссия в ANCR по курсу рынка на адрес Creator', p && A.formatAncr(p.ancrPerBtc));
    say(p.market.coinUsd === '65084.01' && p.market.ancrUsd === '1.25' && p.market.sources.length === 4,
        'к политике приложены цены и все источники — их видит человек');
    say(p.feeBps === A.FEE_POLICY[MN].feeBps && p.ancrToken === A.FEE_POLICY[MN].ancrToken, 'ставка и токен — по-прежнему из кода');

    const off = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 1n }), policy: mainPol, fetchJson: mk({ all: 'нет сети' }) });
    say(A.policyFor(MN, off.policy).mode === 'coin' && /курс по рынку не получен/.test(off.note) && /MARKET_NO_ANCR_PRICE/.test(off.note),
        'рынок недоступен — комиссия в монете, человеку сказано почему', off.note);
    const thin = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 1n }), policy: mainPol,
      fetchJson: mk({ dex: [{ chainId: 'ethereum', baseToken: { address: MAINNET_ANCR }, priceUsd: '1000', liquidity: { usd: 500 } }] }) });
    say(A.policyFor(MN, thin.policy).mode === 'coin' && /MARKET_THIN_POOL/.test(thin.note), 'тонкий пул ANCR — комиссия в монете, а не курс, сдвинутый одной сделкой');
    const dis = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 1n, chainlink: 7000000000000n }), policy: mainPol, fetchJson: mk() });
    say(A.policyFor(MN, dis.policy).mode === 'coin' && /MARKET_DISAGREE/.test(dis.note), 'источники цены BTC расходятся — комиссия в монете');
    const none = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 1n }), policy: mainPol, fetchJson: mk({ dex: [] }) });
    say(A.policyFor(MN, none.policy).mode === 'coin' && /не торгуется/.test(none.note), 'ANCR не торгуется (так сегодня) — комиссия в монете');

    const sf = mk();
    const sep = await A.livePolicy(SIG, { ethRpc: node({ rate: 1n }), fetchJson: sf });
    say(A.policyFor(SIG, sep.policy).mode === 'coin' && /MARKET_NO_ANCR_PRICE/.test(sep.note) && sf.log.length === 0,
        'signet (Sepolia): рынка тестового ANCR нет — комиссия в монете, наружу ни одного запроса');

    const ff = mk();
    const two = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 2n }), policy: mainPol, fetchJson: ff });
    const p2 = A.policyFor(MN, two.policy);
    say(p2.mode === 'ancr' && p2.ancrPerBtc === 2n && p2.auto === undefined && ff.log.length === 0,
        'значение 2 — уже фиксированный курс: рынок не спрашивают');
    const fx = await A.livePolicy(MN, { ethRpc: node({ chainId: '0x1', rate: 85000n * E18 }), policy: mainPol, fetchJson: ff });
    say(A.policyFor(MN, fx.policy).auto === undefined && ff.log.length === 0, 'фиксированный курс 85 000 — тоже без рынка');

    const LN = 'ltc-mainnet';
    const ltcPol = { [LN]: { ...A.FEE_POLICY[LN], mode: 'coin', coinFeeAddress: addrFor(LN) } };
    const lr = node({ chainId: '0x1', rate: 1n, chainlink: 6500012345678n });
    const lf = mk();
    const lt = await A.livePolicy(LN, { ethRpc: lr, policy: ltcPol, fetchJson: lf });
    const pl = A.policyFor(LN, lt.policy);
    say(pl.mode === 'ancr' && pl.ancrPerBtc === 4493n * E18 / 125n && lf.log.some(u => u.endsWith('LTCUSDT')) && !lf.log.some(u => u.endsWith('BTCUSDT')),
        'Litecoin: курс по цене LTC, а не BTC (44.93 / 1.25 ANCR за LTC)', pl && A.formatAncr(pl.ancrPerBtc));
    say(!lr.calls.some(c => c.params && c.params[0] && /^0x(313ce567|feaf968c)$/.test(c.params[0].data)), 'для LTC фид Chainlink BTC/USD не спрашивается');

    console.log('\n══ допуск 10 % в режиме «по рынку» ══\n');
    const v = vaultOf(MN, 1_000_000);
    const op = A.feeOpId(v);
    const T = A.feeForVault(v, p);
    say(T === 1_000_000n * 50n * RATE / (10000n * 100000000n), 'тариф по рыночному курсу: 0,5 % от 0.01 BTC при 52 067.208 ANCR за BTC', A.formatAncr(T));
    let msg = '';
    try { await A.assertFastWithdrawPaid({ bundle: v, path: 'normal', txHash: null, ethRpc: null, policy: l.policy }); } catch (e) { msg = `${e.code}: ${e.message}`; }
    say(/^FEE_REQUIRED/.test(msg) && msg.includes(`${A.formatAncr(T)} ANCR`) && msg.includes('по рынку: 1 BTC = $65084.01, 1 ANCR = $1.25') && msg.includes(op),
        'отказ без оплаты называет полный тариф и курс рынка', msg.slice(0, 160));
    const tok = A.FEE_POLICY[MN].ancrToken;
    const payWith = (amount, policy) => codeOf(() => A.assertFastWithdrawPaid({ bundle: v, path: 'normal', txHash: H,
      ethRpc: node({ chainId: '0x1', pay: { amount, opId: op, token: tok } }), policy }));
    say(await payWith(T * 91n / 100n, l.policy) === 'прошло', 'по рынку: оплата 91 % тарифа принята — курс мог сдвинуться между оплатой и finish');
    say(await payWith(T * 89n / 100n, l.policy) === 'FEE_TOO_LOW', 'по рынку: 89 % тарифа — отвергнута');
    const okPaid = await A.assertFastWithdrawPaid({ bundle: v, path: 'normal', txHash: H, ethRpc: node({ chainId: '0x1', pay: { amount: T, opId: op, token: tok } }), policy: l.policy });
    say(okPaid.tariff === T && okPaid.accepted === (T * 90n + 99n) / 100n && okPaid.auto === true, 'в ответе — полный тариф и принятый минимум');
    const fixed = { [MN]: { ...l.policy[MN], auto: undefined, market: undefined } };
    say(await payWith(T * 99n / 100n, fixed) === 'FEE_TOO_LOW', 'фиксированный курс: 99 % тарифа — отвергнута, допуска нет');
    say(await payWith(T, fixed) === 'прошло', 'фиксированный курс: ровно тариф — принят');
    const truthy = { [MN]: { ...l.policy[MN], auto: 'да' } };
    say(await payWith(T * 91n / 100n, truthy) === 'FEE_TOO_LOW', 'допуск — только при auto === true, а не при любом «истинном» значении');
  }

  console.log('\n══ пульт и команда вывода ══\n');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'pulse_test_utxo.html'), 'utf8');
  say(html.includes(`btc:'${A.FEE_SWITCH_MARKS.btc}'`) && html.includes(`ltc:'${A.FEE_SWITCH_MARKS.ltc}'`),
      'метки в пульте те же, что в коде: кнопка двигает именно то, что читает программа вывода');
  say(html.includes('const FEE_SWITCH_MAX_RATE=10n**30n;') && A.FEE_SWITCH_MAX_RATE === 10n ** 30n, 'потолок курса в пульте тот же, что в коде');
  say(html.includes('S.erc.approve(mark,w)') && html.includes('S.erc.allowance(S.user,mark)'), 'кнопка — approve токена ANCR метке; показ — allowance(Creator, метка)');
  say(html.includes('const FEE_SWITCH_AUTO=1n;') && A.FEE_SWITCH_AUTO === 1n, '«по рынку» в пульте — то же значение 1, что в коде');
  say(/if\(w<=FEE_SWITCH_AUTO\|\|w>FEE_SWITCH_MAX_RATE\)/.test(html),
      'пульт не даёт поставить фиксированным курсом 0, 1 («по рынку») или запредельное число');
  const keys = ['fs_title', 'ti_fs', 'fs_unknown', 'fs_now_coin', 'fs_now_ancr', 'fs_rate_ph', 'fs_btn_ancr', 'fs_btn_coin', 'fs_confirm_ancr', 'fs_confirm_coin',
                'u_act_payancr', 'u_why_payancr', 'u_pay_op', 'u_pay_btn', 'u_pay_bad_op', 'u_pay_no_creator', 'u_pay_testnet', 'u_pay_done'];
  const missing = keys.filter(k => !new RegExp(`\\n  ${k}:\\{ru:"[^"]+",en:"[^"]+",zh:"[^"]+"\\}`).test(html));
  say(missing.length === 0, 'все новые строки пульта — на трёх языках', missing.join(', '));
  say(html.includes("encodeFunctionData('transfer',[to,w])+op") && html.includes('to=await S.vlt.creator()'),
      'оплата в ANCR: перевод на адрес Creator из контракта, к данным дописан идентификатор операции');
  say(/if\(nk&&!\/-mainnet\$\/\.test\(nk\)\)/.test(html), 'оплата настоящими ANCR за сейф тестовой сети не уходит');

  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'vault_withdraw.js'), 'utf8');
  const iLive = src.indexOf('await livePolicy(netKey, { ethRpc })'), iPaid = src.indexOf('paid = await assertFastWithdrawPaid(');
  say(iLive > 0 && iLive < iPaid && /ethRpc, policy, acceptedBefore \}\);/.test(src.slice(iPaid, iPaid + 180)),
      'команда вывода решает «монета или ANCR» по переключателю до проверки оплаты');
  say(src.includes('      const policy = live.policy;'), 'проверка оплаты получает политику ПОСЛЕ переключателя, а не таблицу из кода');
  say(src.includes("const ethRpc = pathName === 'normal' ? makeEthRpc(netKey) : null;"), 'медленному выводу Ethereum не нужен вовсе');
  say(src.includes("env === 'off' ? null"), 'AV_ETH_RPC=off — к Ethereum не обращаться');
  const iFeeId = src.indexOf("if (CMD === 'fee-id')"), iFin = src.indexOf("if (CMD === 'finish')");
  const iShowId = src.indexOf('showMarket(p, netKey);'), iShowFin = src.indexOf('showMarket(policy[netKey], netKey);');
  say(iShowId > iFeeId && iShowId < src.indexOf('return;', iFeeId), 'fee-id в режиме «по рынку» показывает цены и источники');
  say(iShowFin > iFin && iShowFin < iPaid, 'finish показывает цены и источники ДО проверки оплаты');
  say(/p\.market\.sources\.join/.test(src) && /p\.market\.coinUsd/.test(src) && /p\.market\.ancrUsd/.test(src), 'показ берёт цены и источники из политики, а не считает заново');

  FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(x => { console.error(x); process.exit(2); });
