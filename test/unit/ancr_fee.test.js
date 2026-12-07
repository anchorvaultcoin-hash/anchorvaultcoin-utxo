// ОПЛАТА БЫСТРОГО ВЫВОДА В ANCR (REPORT_32) — офлайн, на макете узла Ethereum.
//
// Проверяется то, на чём держится оплата: привязка к сейфу (одна оплата — один
// сейф), разбор перевода из байтов и из события токена, сеть Ethereum, число
// подтверждений, и правило «медленный путь бесплатен всегда».

const fs = require('fs'), path = require('path');
const { keccak_256 } = require('@noble/hashes/sha3.js');
const { hex } = require('@scure/base');
const F = require('../../src/vault/fee_control/ancr_fee.js');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = async (fn) => { try { await fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };

const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
const TOKEN = '0x' + '11'.repeat(20), FEE = '0x' + '22'.repeat(20), PAYER = '0x' + '33'.repeat(20);
const E18 = 10n ** 18n;
// Курс для ПРОВЕРОК, не тариф: 85 000 ANCR за 1 BTC (то есть 1 ANCR ≈ 1 $ при BTC ≈ 85 000 $).
const POLICY = { 'btc-signet': { mode: 'ancr', ethChainId: 11155111, ancrToken: TOKEN, feeAddress: FEE,
                                 feeBps: 50, ancrPerBtc: 85000n * E18, minFee: 0n, minConfirmations: 3 } };
const P0 = POLICY['btc-signet'];
const TARIFF = F.feeForVault(bundle, P0);
const P = { ...P0, amount: TARIFF };               // так политику получает проверка перевода
const pad = (a) => '0'.repeat(24) + a.slice(2);
const word = (n) => n.toString(16).padStart(64, '0');

(async () => {
  console.log('══ константы — посчитаны заново, а не переписаны ══\n');
  const enc = (s) => new TextEncoder().encode(s);
  say('0x' + hex.encode(keccak_256(enc('Transfer(address,address,uint256)'))) === F.TRANSFER_TOPIC, 'тема события Transfer совпадает с keccak256 сигнатуры');
  say(hex.encode(keccak_256(enc('transfer(address,uint256)'))).slice(0, 8) === F.TRANSFER_SELECTOR, 'селектор transfer совпадает с keccak256 сигнатуры');

  console.log('\n══ идентификатор операции = сейф ══\n');
  const op = F.feeOpId(bundle);
  say(/^[0-9a-f]{64}$/.test(op) && F.feeOpId(bundle) === op, 'идентификатор — 32 байта и не меняется от вызова к вызову');
  const other = { ...bundle, funding: { ...bundle.funding, vout: bundle.funding.vout + 1 } };
  say(F.feeOpId(other) !== op, 'у другого сейфа (другой выход пополнения) — другой идентификатор: одна оплата не подходит двум сейфам');
  const otherNet = { ...bundle, netKey: 'btc-regtest' };
  say(F.feeOpId(otherNet) !== op, 'тот же выход в другой сети — другой идентификатор: оплата за signet не годится для майнета');
  say(await codeOf(() => F.feeOpId({ netKey: 'btc-signet' })) === 'BAD_BUNDLE', 'без пополнения в паспорте идентификатор не считается');
  say(await codeOf(() => F.feeOpId({ ...bundle, netKey: 'bch-mainnet' })) === 'UNKNOWN_NETWORK', 'сеть без нулевого блока — отказ');

  console.log('\n══ политика: что записано в коде сегодня ══\n');
  say(Object.isFrozen(F.FEE_POLICY) && Object.values(F.FEE_POLICY).every(p => Object.isFrozen(p)), 'политика оплаты заморожена');
  say(F.FEE_POLICY['btc-mainnet'].mode === 'coin' && F.FEE_POLICY['btc-mainnet'].coinFeeAddress === 'bc1qjamr88znmhgpfgcnl9asa7krnauenhr90uv4zc',
      'BTC основная сеть: комиссия в монете на адрес Creator bc1qjamr88…v4zc');
  say(F.FEE_POLICY['ltc-mainnet'].mode === 'coin' && F.FEE_POLICY['ltc-mainnet'].coinFeeAddress === 'ltc1qudhplruxm7kcry77p2kfgn043kcup9nwp4ukvf',
      'LTC основная сеть: комиссия в монете на адрес Creator ltc1qudhpl…ukvf');
  say(Object.entries(F.FEE_POLICY).every(([k, p]) => ['btc-signet', 'btc-mainnet', 'ltc-mainnet'].includes(k) ? p.mode === 'coin' : (p.mode === 'off' && p.coinFeeAddress === null)),
      'боевые сети и regtest — комиссии нет (адрес проекта в монете не задан); signet — в монете на тестовый адрес репетиции');
  say(Object.values(F.FEE_POLICY).every(p => p.ancrPerBtc === null && p.feeAddress === null),
      'курса ANCR и адреса приёма ANCR в коде нет: их даёт только переключатель Creator в Ethereum');
  say(Object.values(F.FEE_POLICY).every(p => !('adminPub' in p) && !('policyUrl' in p)) && F.FEE_BPS_CEILING === 50,
      'без централизации: ни ключа администратора, ни адреса удалённой политики — только код; потолок ставки 0,5 %');
  say(Object.values(F.FEE_POLICY).every(p => p.feeBps === 50 && p.minFee === 0n),
      'правило тарифа — 0,5 % от суммы, как WITHDRAW_FEE_BPS = 50 в ETH-контракте');
  say(F.policyFor('ltc-testnet4') === null && F.policyFor('btc-regtest') === null, 'без включённой политики оплата не требуется');
  say(F.policyFor('ltc-mainnet').mode === 'coin' && F.policyFor('ltc-mainnet').coinFeeScript === '0014e36e1f8f86dfad8193de0aac944df58db1c0966e',
      'LTC: политика «в монете» собирается, адрес проекта разобран в скрипт segwit v0');
  say(F.policyFor('btc-mainnet').mode === 'coin' && F.policyFor('btc-mainnet').coinFeeScript === '00149776339c53ddd014a313f97b0efac39f7999dc65',
      'BTC: политика «в монете» собирается, адрес проекта разобран в скрипт segwit v0');
  const pol = (patch) => ({ 'btc-signet': { ...P0, ...patch } });
  say(await codeOf(() => F.policyFor('btc-signet', pol({ ancrPerBtc: null }))) === 'FEE_POLICY_INCOMPLETE',
      'включить оплату без курса ANCR и без минимума нельзя — отказ, а не «бесплатно молча»');
  say(await codeOf(() => F.policyFor('btc-signet', pol({ feeAddress: null }))) === 'FEE_POLICY_INCOMPLETE', 'и без адреса проекта');
  say(await codeOf(() => F.policyFor('btc-signet', pol({ minConfirmations: 0 }))) === 'FEE_POLICY_INCOMPLETE', 'и без подтверждений');
  say(await codeOf(() => F.policyFor('btc-signet', pol({ feeBps: 10001 }))) === 'FEE_POLICY_INCOMPLETE', 'и с процентом больше 100');
  say(F.policyFor('btc-signet', pol({ feeBps: 0, ancrPerBtc: null, minFee: 3n * E18 })) !== null, 'фиксированный тариф (только минимум, без курса) — допустим');
  // ANCR, отправленный прямо на контракт сейфов, не попадёт ни в один пул, а
  // rescueERC20 для ANCR запрещён — монеты застряли бы навсегда. На сам токен — то же.
  const real = (addr) => ({ 'btc-mainnet': { ...F.FEE_POLICY['btc-mainnet'], mode: 'ancr', ancrPerBtc: 85000n * E18, feeAddress: addr } });
  say(await codeOf(() => F.policyFor('btc-mainnet', real('0xac362d7bfce7a4475873c37a0a96f2ce5c00e929'))) === 'FEE_ADDRESS_FORBIDDEN',
      'адрес приёма ANCR = контракт сейфов — отвергнут: ANCR там застрял бы навсегда');
  say(await codeOf(() => F.policyFor('btc-mainnet', real(F.FEE_POLICY['btc-mainnet'].ancrToken))) === 'FEE_ADDRESS_FORBIDDEN',
      'адрес приёма ANCR = сам токен — отвергнут');
  say(F.policyFor('btc-mainnet', real('0x' + '22'.repeat(20))) !== null, 'обычный кошелёк проекта как адрес приёма — принят');

  console.log('\n══ расчёт тарифа: 0,5 % от суммы сейфа, в ANCR ══\n');
  const vaultOf = (sats) => ({ ...bundle, funding: { ...bundle.funding, amount: String(sats) } });
  say(F.feeForVault(vaultOf(1_000_000), P0) === 425n * E18 / 100n, 'сейф 0.01 BTC при 85 000 ANCR за BTC → 4.25 ANCR', F.formatAncr(F.feeForVault(vaultOf(1_000_000), P0)));
  say(F.feeForVault(vaultOf(100_000), P0) === 425n * E18 / 1000n, 'сейф 0.001 BTC → 0.425 ANCR');
  say(F.feeForVault(vaultOf(1), { ...P0, ancrPerBtc: 1n }) === 1n, 'округление вверх: недоплата на долю единицы вывод не открывает');
  say(F.feeForVault(vaultOf(100_000), { ...P0, minFee: 2n * E18 }) === 2n * E18, 'минимальный тариф действует, когда процент меньше');
  say(F.feeForVault(vaultOf(100_000), { ...P0, feeBps: 0, ancrPerBtc: null, minFee: 3n * E18 }) === 3n * E18, 'фиксированный тариф — ровно минимум');
  say(await codeOf(() => F.feeForVault({ ...bundle, funding: { ...bundle.funding, amount: '0' } }, P0)) === 'BAD_BUNDLE', 'сейф без суммы — тариф не считается');
  say(F.formatAncr(425n * E18 / 100n) === '4.25' && F.formatAncr(5n * E18) === '5' && F.formatAncr(1n) === '0.000000000000000001',
      'запись суммы ANCR для человека — без потери точности');

  console.log('\n══ проверка перевода ══\n');
  const H = '0x' + 'ab'.repeat(32);
  // Макет узла Ethereum: честная оплата, которую каждая проверка портит в одном месте.
  const node = (patch = {}) => {
    const tx = { hash: H, from: PAYER, to: TOKEN, input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(TARIFF) + op, ...patch.tx };
    const rc = patch.rc === null ? null : { transactionHash: H, blockNumber: '0x64', status: '0x1',
      logs: [{ address: TOKEN, topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad(FEE)], data: '0x' + word(TARIFF) }], ...patch.rc };
    return async (m) => {
      if (patch.fail === m) throw new Error('узел лежит');
      if (m === 'eth_chainId') return patch.chainId || '0xaa36a7';
      if (m === 'eth_getTransactionByHash') return patch.tx === null ? null : tx;
      if (m === 'eth_getTransactionReceipt') return rc;
      if (m === 'eth_blockNumber') return patch.tip || '0x70';
      throw new Error('лишний вызов ' + m);
    };
  };
  const check = (patch, hash = H, opId = op) => codeOf(() => F.verifyFeePayment({ ethRpc: node(patch), txHash: hash, opId, policy: P }));
  const good = await F.verifyFeePayment({ ethRpc: node(), txHash: H, opId: op, policy: P });
  say(good.amount === P.amount && good.confirmations === 13 && good.from === PAYER, 'честная оплата принята', JSON.stringify({ confirmations: good.confirmations }));
  say(await check({}, H.toUpperCase().replace('0X', '0x')) === 'прошло', 'регистр хэша не важен');
  const cases = [
    [{}, 'BAD_FEE_TX', 'хэш без 0x / не той длины', '12'.repeat(32)],
    [{ chainId: '0x1' }, 'WRONG_ETH_CHAIN', 'узел Ethereum в другой сети (боевая вместо Sepolia)'],
    [{ tx: null }, 'FEE_TX_NOT_FOUND', 'транзакции нет'],
    [{ tx: { hash: '0x' + 'cd'.repeat(32) } }, 'BAD_ETH_REPLY', 'узел вернул другую транзакцию'],
    [{ tx: { to: '0x' + '44'.repeat(20) } }, 'NOT_ANCR_TRANSFER', 'перевод не через контракт ANCR (чужой токен или посредник)'],
    [{ tx: { input: '0x' + '095ea7b3' + pad(FEE) + word(P.amount) + op } }, 'NOT_ANCR_TRANSFER', 'не transfer, а approve'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(P.amount) } }, 'NOT_ANCR_TRANSFER', 'перевод без идентификатора операции'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(P.amount) + op + '00'.repeat(32) } }, 'NOT_ANCR_TRANSFER', 'лишние данные после идентификатора'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad('0x' + '55'.repeat(20)) + word(P.amount) + op } }, 'WRONG_FEE_ADDRESS', 'ANCR ушёл не на адрес проекта'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + 'ff'.repeat(12) + FEE.slice(2) + word(P.amount) + op } }, 'WRONG_FEE_ADDRESS', 'мусор в старших байтах адреса'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(P.amount - 1n) + op } }, 'FEE_TOO_LOW', 'на одну единицу меньше тарифа'],
    [{ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(P.amount) + F.feeOpId(other) } }, 'WRONG_OP_ID', 'оплата за ДРУГОЙ сейф'],
    [{ rc: null }, 'FEE_TX_PENDING', 'транзакция ещё не в блоке'],
    [{ rc: { status: '0x0' } }, 'FEE_TX_FAILED', 'транзакция в блоке, но откатилась'],
    [{ rc: { transactionHash: '0x' + 'cd'.repeat(32) } }, 'BAD_ETH_REPLY', 'чек от другой транзакции'],
    [{ rc: { logs: [] } }, 'NO_TRANSFER_EVENT', 'нет события перевода (данные говорят «просили», событие — «произошло»)'],
    [{ rc: { logs: [{ address: '0x' + '44'.repeat(20), topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad(FEE)], data: '0x' + word(P.amount) }] } }, 'NO_TRANSFER_EVENT', 'событие от чужого контракта'],
    [{ rc: { logs: [{ address: TOKEN, topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad('0x' + '55'.repeat(20))], data: '0x' + word(P.amount) }] } }, 'NO_TRANSFER_EVENT', 'событие перевода не на адрес проекта'],
    [{ rc: { logs: [{ address: TOKEN, topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad(FEE)], data: '0x' + word(P.amount - 1n) }] } }, 'NO_TRANSFER_EVENT', 'событие на меньшую сумму'],
    [{ tip: '0x65' }, 'FEE_TX_UNCONFIRMED', 'два подтверждения при требуемых трёх'],
    [{ fail: 'eth_getTransactionReceipt' }, 'ETH_RPC_FAILED', 'узел Ethereum не ответил'],
  ];
  for (const [patch, want, label, hash] of cases) {
    const got = await check(patch, hash || H);
    say(got === want, `${label} → ${want}`, got === want ? '' : `получено ${got}`);
  }
  say(await check({}, H, 'zz') === 'BAD_OP_ID', 'кривой идентификатор операции → BAD_OP_ID');
  say(await codeOf(() => F.verifyFeePayment({ ethRpc: null, txHash: H, opId: op, policy: P })) === 'NO_ETH_RPC', 'без узла Ethereum → NO_ETH_RPC');

  console.log('\n══ решение для команды вывода ══\n');
  const slow = await F.assertFastWithdrawPaid({ bundle, path: 'deviceLoss', txHash: null, ethRpc: null, policy: POLICY });
  say(slow.required === false, 'медленный путь бесплатен даже там, где быстрый платный');
  const today = await F.assertFastWithdrawPaid({ bundle: { ...bundle, netKey: 'ltc-testnet4' }, path: 'normal', txHash: null, ethRpc: null });
  say(today.required === false, 'где политика выключена (LTC testnet4), быстрый вывод без оплаты проходит');
  const ltcMain = await F.assertFastWithdrawPaid({ bundle: { ...bundle, netKey: 'ltc-mainnet' }, path: 'normal', txHash: null, ethRpc: null });
  say(ltcMain.required === true && ltcMain.mode === 'coin' && ltcMain.output.address === 'ltc1qudhplruxm7kcry77p2kfgn043kcup9nwp4ukvf',
      'боевая сеть Litecoin: быстрый вывод несёт комиссию в LTC на адрес Creator');
  const btcMain = await F.assertFastWithdrawPaid({ bundle: { ...bundle, netKey: 'btc-mainnet' }, path: 'normal', txHash: null, ethRpc: null });
  say(btcMain.required === true && btcMain.mode === 'coin' && btcMain.output.address === 'bc1qjamr88znmhgpfgcnl9asa7krnauenhr90uv4zc',
      'боевая сеть Bitcoin: быстрый вывод несёт комиссию в BTC на адрес Creator (Ethereum не нужен)');
  let msg = '';
  try { await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: null, ethRpc: node(), policy: POLICY }); } catch (e) { msg = `${e.code}: ${e.message}`; }
  say(/^FEE_REQUIRED/.test(msg) && msg.includes(op) && msg.includes('deviceLoss') && msg.includes(F.formatAncr(TARIFF) + ' ANCR'),
      'быстрый вывод без оплаты отвергнут, в отказе — идентификатор для оплаты и бесплатный путь', msg.slice(0, 110));
  const paid = await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: node(), policy: POLICY });
  say(paid.required === true && paid.tariff === TARIFF, 'быстрый вывод с честной оплатой проходит', `тариф этого сейфа ${F.formatAncr(TARIFF)} ANCR`);
  let lowMsg = '';
  try { await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: node(), policy: { 'btc-signet': { ...P0, minFee: TARIFF + 1n } } }); } catch (e) { lowMsg = e.code; }
  say(lowMsg === 'FEE_TOO_LOW', 'тариф для проверки считается из политики, а не берётся у плательщика', lowMsg);
  say(!msg.includes('по рынку'), 'при фиксированном курсе отказ не говорит о рынке');

  console.log('\n══ курс по рынку: допуск оплаты ══\n');
  // Тариф 1001 единица: 90 % — это 900.9, принимается от 901 (округление вверх).
  const auto = (o = {}) => ({ 'btc-signet': { ...P0, feeBps: 0, ancrPerBtc: null, minFee: 1001n, auto: true,
                                              market: { coinUsd: '85000', ancrUsd: '1', sources: [] }, ...o } });
  const payNode = (amt) => node({ tx: { input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(amt) + op },
    rc: { logs: [{ address: TOKEN, topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad(FEE)], data: '0x' + word(amt) }] } });
  const payAuto = (amt, pol) => codeOf(() => F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: payNode(amt), policy: pol }));
  say(await payAuto(901n, auto()) === 'прошло' && await payAuto(900n, auto()) === 'FEE_TOO_LOW',
      'по рынку: принимается от ⌈90 % тарифа⌉ (901 из 1001), 900 — уже нет');
  say(await payAuto(1000n, auto({ auto: undefined })) === 'FEE_TOO_LOW', 'без отметки auto — строго тариф: 1000 из 1001 отвергнута');
  const r901 = await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: payNode(901n), policy: auto() });
  say(r901.tariff === 1001n && r901.accepted === 901n && r901.amount === 901n && r901.auto === true, 'ответ: полный тариф, принятый минимум, сколько заплачено');
  let low = '';
  try { await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: payNode(900n), policy: auto() }); } catch (e) { low = e.message; }
  say(low.includes('нужно не меньше ' + F.formatAncr(901n)) && low.includes('Доплатите ' + F.formatAncr(1n) + ' ANCR') && low.includes(`--fee-tx ${H},<хэш доплаты>`),
      'при недоплате названо, сколько нужно, сколько доплатить и как передать оба хэша', low);
  let need = '';
  try { await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: null, ethRpc: null, policy: auto() }); } catch (e) { need = e.message; }
  say(need.includes(F.formatAncr(1001n) + ' ANCR (курс по рынку: 1 BTC = $85000, 1 ANCR = $1)'), 'просьба об оплате называет полный тариф, а не 90 %');

  console.log('\n══ доплата: курс ушёл — платится разница, а не всё заново ══\n');
  {
    // Узел знает несколько переводов: хэш → сумма (и, при желании, чужой идентификатор).
    const H2 = '0x' + 'e2'.repeat(32), H3 = '0x' + 'e3'.repeat(32);
    const multi = (map) => async (m, params) => {
      if (m === 'eth_chainId') return '0xaa36a7';
      if (m === 'eth_blockNumber') return '0x70';
      const h = params[0], e = map[h];
      if (!e) return null;
      const amt = typeof e === 'bigint' ? e : e.amt, opx = typeof e === 'bigint' ? op : (e.op ?? op);
      if (m === 'eth_getTransactionByHash') return { hash: h, from: PAYER, to: TOKEN, input: '0x' + F.TRANSFER_SELECTOR + pad(FEE) + word(amt) + opx };
      if (m === 'eth_getTransactionReceipt') return { transactionHash: h, blockNumber: '0x64', status: '0x1',
        logs: [{ address: TOKEN, topics: [F.TRANSFER_TOPIC, '0x' + pad(PAYER), '0x' + pad(FEE)], data: '0x' + word(typeof e === 'bigint' ? amt : (e.moved ?? amt)) }] };
      throw new Error('лишний вызов ' + m);
    };
    const pay = (txHash, map, extra = {}) => F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash, ethRpc: multi(map), policy: auto(), ...extra });
    const two = await pay(`${H},${H2}`, { [H]: 600n, [H2]: 301n });
    say(two.amount === 901n && two.txs.length === 2 && two.payments.length === 2, 'два перевода с тем же идентификатором складываются: 600 + 301 = 901 принято');
    say(await codeOf(() => pay(`${H},${H2}`, { [H]: 600n, [H2]: 300n })) === 'FEE_TOO_LOW', 'сумма двух переводов меньше нужного — отказ');
    say(await codeOf(() => pay(`${H},${H}`, { [H]: 600n })) === 'BAD_FEE_TX', 'один перевод, названный дважды, не засчитывается дважды');
    say(await codeOf(() => pay(`${H}, ${H.toUpperCase().replace('0X', '0x')}`, { [H]: 600n })) === 'BAD_FEE_TX', 'тот же хэш в другом регистре — тоже повтор');
    say(await codeOf(() => pay(`${H},${H2}`, { [H]: 600n, [H2]: { amt: 301n, op: 'ab'.repeat(32) } })) === 'WRONG_OP_ID', 'доплата с идентификатором ДРУГОГО сейфа не засчитывается');
    say(await codeOf(() => pay(`${H},${H2}`, { [H]: 600n, [H2]: { amt: 301n, moved: 1n } })) === 'NO_TRANSFER_EVENT',
        'перевод, у которого событие показывает меньше, чем заявлено в данных, не засчитывается');
    {
      // Девять настоящих переводов по 101 — вместе 909, тарифа хватает: отказ
      // только из-за числа переводов, а не из-за самих хэшей.
      const many = Array.from({ length: 9 }, (_, i) => '0x' + (0xa0 + i).toString(16).repeat(32));
      const map9 = Object.fromEntries(many.map(h => [h, 101n]));
      say(await codeOf(() => pay(many.join(','), map9)) === 'BAD_FEE_TX', 'больше восьми переводов — отказ, даже если их суммы хватает');
      say((await pay(many.slice(0, 8).join(','), Object.fromEntries(many.slice(0, 8).map(h => [h, 113n])))).amount === 904n, 'восемь переводов — ещё можно');
    }
    say(await codeOf(() => pay(`${H},${H3}`, { [H]: 901n })) === 'FEE_TX_NOT_FOUND', 'неизвестный узлу хэш в списке — отказ, а не «остальных хватает»');
    // Повторный finish: оплата 850 уже была принята раньше (курс тогда был ниже).
    say((await pay(H, { [H]: 850n }, { acceptedBefore: 850n })).accepted === 850n, 'оплата, уже принятая раньше, после сдвига курса принимается без доплаты');
    say(await codeOf(() => pay(H, { [H]: 849n }, { acceptedBefore: 850n })) === 'FEE_TOO_LOW', 'но меньше принятого раньше — нет');
    say((await pay(H, { [H]: 901n }, { acceptedBefore: 5000n })).accepted === 901n, 'запись о прошлой оплате не поднимает планку выше текущей');
    say(await codeOf(() => pay(H, { [H]: 1n }, { acceptedBefore: 0n })) === 'FEE_TOO_LOW', 'нулевая «прошлая оплата» ничего не открывает');
  }

  console.log('\n══ комиссия не берётся дважды ══\n');
  {
    const btc = require('@scure/btc-signer');
    const { secp256k1 } = require('@noble/curves/secp256k1.js');
    const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
    const addr = btc.p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(7), true), NETWORKS['btc-signet']).address;
    const coin = { 'btc-signet': { ...F.FEE_POLICY['btc-signet'], mode: 'coin', coinFeeAddress: addr } };
    let m = '';
    try { await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: H, ethRpc: null, policy: coin }); } catch (e) { m = `${e.code}: ${e.message}`; }
    say(m.startsWith('FEE_TX_NOT_APPLICABLE') && m.includes('не была взята дважды') && m.includes('--path deviceLoss'),
        'оплата в ANCR передана, а комиссия сейчас в монете — вывод остановлен, выход в монете молча не добавляется', m.slice(0, 120));
    const noTx = await F.assertFastWithdrawPaid({ bundle, path: 'normal', txHash: null, ethRpc: null, policy: coin });
    say(noTx.mode === 'coin' && noTx.output.amount > 0n, 'без --fee-tx комиссия в монете берётся как обычно');
    const slow = await F.assertFastWithdrawPaid({ bundle, path: 'deviceLoss', txHash: H, ethRpc: null, policy: coin });
    say(slow.required === false, 'медленный путь бесплатен и с переданным --fee-tx');
  }

  console.log('\n══ команда вывода: проверка оплаты стоит ДО ключей и подписи ══\n');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'vault_withdraw.js'), 'utf8');
  const fin = src.indexOf("if (CMD === 'finish')");
  const iPaid = src.indexOf('assertFastWithdrawPaid({', fin), iPhrase = src.indexOf('await readPhrase()', fin), iBuild = src.indexOf('buildUnvaultSpend({', fin);
  say(fin > 0 && iPaid > fin && iPaid < iPhrase && iPaid < iBuild, 'vault_withdraw finish: оплата проверяется раньше, чем читается фраза и собирается вывод');
  say(/path: pathName/.test(src.slice(iPaid, iPaid + 200)), 'в проверку передаётся выбранный путь — медленный не требует оплаты');
  say(/rec\.opId === opId && Array\.isArray\(rec\.txs\) && rec\.txs\.length && rec\.txs\.every\(h => given\.includes\(h\)\)/.test(src),
      'прошлая оплата засчитывается только для этого сейфа и только если названы те же переводы');
  say(src.includes("const FEE_RECORD_FILE = 'fee-accepted.json';") && !/notes\[[^\]]*fee/i.test(src),
      'запись об оплате лежит отдельным файлом — файл разрешений, который читает сторож, не трогается');

  FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
