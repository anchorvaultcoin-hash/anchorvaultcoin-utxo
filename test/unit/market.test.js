// КУРС ANCR ПО РЫНКУ (market.js) — офлайн, на подделках сервисов и узла Ethereum.
//
// Проверяется то, на чём держится «комиссия следует за рынком»: курс считается
// точно (BigInt, без float), источники сверяются между собой, тонкий пул и
// расхождение дают отказ, устаревший или кривой ответ не становится ценой, а
// там, где рынка нет (Sepolia, ANCR не торгуется), — отказ без лишних запросов.

const { keccak_256 } = require('@noble/hashes/sha3.js');
const { hex } = require('@scure/base');
const M = require('../../src/vault/fee_control/market.js');
const A = require('../../src/vault/fee_control/ancr_fee.js');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = async (fn) => { try { await fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };
const E18 = 10n ** 18n;

const ANCR = A.FEE_POLICY['btc-mainnet'].ancrToken;                      // в коде — строчными
const ANCR_MIXED = '0x52FBd42e9C9cBD3e1CED969ee4245C0E6ED9219B';         // DexScreener отдаёт с заглавными
const BIN = (s) => `https://data-api.binance.vision/api/v3/ticker/price?symbol=${s}`;
const DEX = `https://api.dexscreener.com/tokens/v1/ethereum/${ANCR}`;
const GECKO = `https://api.geckoterminal.com/api/v2/simple/networks/eth/token_price/${ANCR}`;
const pair = (o = {}) => ({ chainId: 'ethereum', dexId: 'uniswap', baseToken: { address: ANCR_MIXED, symbol: 'ANCR' },
  quoteToken: { address: '0x' + 'c0'.repeat(20), symbol: 'WETH' }, priceUsd: '1.25', liquidity: { usd: 50000 }, ...o });
const geckoOf = (p) => ({ data: { id: 'x', type: 'simple_token_price', attributes: { token_prices: p === undefined ? {} : { [ANCR]: p } } } });

// Рынок понарошку: ответ на каждый адрес; функция — значит бросить. Запоминает адреса.
function market({ btc = { symbol: 'BTCUSDT', price: '65084.01' }, ltc = { symbol: 'LTCUSDT', price: '44.93' },
                  dex = [pair()], gecko = geckoOf('1.24') } = {}) {
  const log = [];
  const table = { [BIN('BTCUSDT')]: btc, [BIN('LTCUSDT')]: ltc, [DEX]: dex, [GECKO]: gecko };
  const f = async (url) => {
    log.push(url);
    if (!(url in table)) throw new Error('неожиданный адрес ' + url);
    const v = table[url];
    if (typeof v === 'function') return v();
    return JSON.parse(JSON.stringify(v));
  };
  f.log = log;
  return f;
}
const down = () => { throw new Error('нет сети'); };

// Узел Ethereum понарошку с фидом Chainlink BTC/USD.
const now = () => Math.floor(Date.now() / 1000);
const w64 = (n) => (n < 0n ? (1n << 256n) + n : n).toString(16).padStart(64, '0');
// anyAddress — узел отвечает фидом с любого адреса (чужая сеть, где по тому же адресу что-то есть).
function chain({ chainId = '0x1', dec = 8n, answer = 6500012345678n, updatedAt = BigInt(now() - 60), decReply, roundReply, anyAddress } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'eth_chainId') return chainId;
    if (method !== 'eth_call') throw new Error('неожиданный вопрос ' + method);
    const { to, data } = params[0];
    if (!anyAddress && to !== M.CHAINLINK_BTC_USD[Number(BigInt(chainId))]) throw new Error('чужой адрес ' + to);
    if (data === '0x313ce567') return decReply !== undefined ? decReply : '0x' + w64(dec);
    if (data === '0xfeaf968c') return roundReply !== undefined ? roundReply : '0x' + [7n, answer, updatedAt, updatedAt, 7n].map(w64).join('');
    throw new Error('неожиданный вызов ' + data);
  };
  rpc.calls = calls;
  return rpc;
}

const MAIN = { coin: 'btc', ethChainId: 1, ancrToken: ANCR };
const rateOf = (o) => M.marketRate({ ...MAIN, ...o });

(async () => {
  console.log('══ константы ══\n');
  const sel = (s) => '0x' + hex.encode(keccak_256(new TextEncoder().encode(s))).slice(0, 8);
  say(sel('decimals()') === '0x313ce567' && sel('latestRoundData()') === '0xfeaf968c', 'селекторы Chainlink посчитаны заново из сигнатур');
  say(A.FEE_SWITCH_AUTO === 1n && A.AUTO_TOLERANCE_PCT === 10, '«по рынку» — значение 1 на переключателе; допуск оплаты — 10 %');
  say(M.CHAINLINK_BTC_USD[1] === '0xf4030086522a5beea4988f8ca5b36dbc97bee88c' && M.CHAINLINK_BTC_USD[11155111] === '0x1b44f3514812d835eb1bdb0acb33d3fa3351ee43'
      && Object.keys(M.CHAINLINK_BTC_USD).length === 2 && Object.isFrozen(M.CHAINLINK_BTC_USD), 'адреса фидов BTC/USD закреплены (основная сеть и Sepolia), других нет');
  say(M.MIN_POOL_USD === 10000 && M.COIN_SPREAD_PCT === 3 && M.ANCR_SPREAD_PCT === 10 && M.CHAINLINK_MAX_AGE_S === 3 * 3600,
      'пороги: пул от $10 000, монета ±3 %, ANCR ±10 %, фид не старше 3 часов');

  console.log('\n══ десятичные строки → BigInt (без float) ══\n');
  const cases = [['1', E18], ['0.5', 5n * 10n ** 17n], ['65084.01000000', 6508401n * 10n ** 16n], ['1e-7', 10n ** 11n], ['1.5E+3', 1500n * E18],
                 ['0.000000000000000001', 1n], ['0.0000000000000000019', 1n]];
  say(cases.every(([s, v]) => M.toE18(s) === v), 'разбор точен, знаки после 18-го отбрасываются', cases.filter(([s, v]) => M.toE18(s) !== v).map(x => x[0]).join(', '));
  const junk = ['0', '0.0', '-1', '1,5', '', ' 1', '1 ', 'NaN', 'Infinity', '0x10', '1e', '.5', '1.', '١', 1.5, null, undefined, {}, ['1'], '0.0000000000000000001'];
  say(junk.every(s => M.toE18(s) === null), 'ноль, минус, число из JSON (float), пробелы, шестнадцатеричное, пустое — не цена');
  say(M.fmtE18(6508401n * 10n ** 16n) === '65084.01' && M.fmtE18(E18) === '1' && M.fmtE18(1n) === '0.000000000000000001', 'обратная запись без потери знаков');

  console.log('\n══ согласие источников ══\n');
  {
    const f = market(), r = chain();
    const m = await rateOf({ ethRpc: r, fetchJson: f });
    // Ручной расчёт: 65084.01 $ / 1.25 $ = 52067.208 ANCR за 1 BTC.
    say(m.rate === 52067208n * 10n ** 15n, 'курс = цена BTC / цена ANCR, в единицах ANCR: 65084.01 / 1.25 = 52067.208', A.formatAncr(m.rate));
    say(m.coinUsd === '65084.01' && m.ancrUsd === '1.25', 'цены для человека — строками, как пришли');
    say(m.sources.length === 4 && /^Binance BTCUSDT 65084\.01$/.test(m.sources[0]) && /^Chainlink BTC\/USD 65000\.12345678$/.test(m.sources[1])
        && /^DexScreener uniswap 1\.25 \(ликвидность \$50000\)$/.test(m.sources[2]) && /^GeckoTerminal 1\.24$/.test(m.sources[3]),
        'все четыре источника названы: Binance, Chainlink, DexScreener, GeckoTerminal', m.sources.join(' | '));
    say(f.log[0] === DEX && f.log[1] === GECKO && f.log[2] === BIN('BTCUSDT') && f.log.length === 3, 'спрошены ровно нужные адреса, адрес токена — строчными');
    const [cid, d, rd] = r.calls;
    say(cid.method === 'eth_chainId' && d.params[0].to === M.CHAINLINK_BTC_USD[1] && d.params[0].data === '0x313ce567' && rd.params[0].data === '0xfeaf968c'
        && rd.params[1] === 'latest', 'у узла: сначала сеть, потом decimals() и latestRoundData() фида основной сети');
  }
  {
    // Ровно 3 % — ещё согласие, чуть больше — уже нет.
    const edge = await rateOf({ ethRpc: chain({ answer: 10300000000000n }), fetchJson: market({ btc: { symbol: 'BTCUSDT', price: '100000' } }) });
    say(edge.coinUsd === '100000', 'расхождение ровно 3 % — принято, взят Binance');
    say(await codeOf(() => rateOf({ ethRpc: chain({ answer: 10300000000001n }), fetchJson: market({ btc: { symbol: 'BTCUSDT', price: '100000' } }) })) === 'MARKET_DISAGREE',
        'на одну единицу фида больше 3 % — отказ');
  }

  console.log('\n══ расхождение ══\n');
  say(await codeOf(() => rateOf({ ethRpc: chain({ answer: 6800000000000n }), fetchJson: market({ btc: { symbol: 'BTCUSDT', price: '65000' } }) })) === 'MARKET_DISAGREE',
      'BTC: Binance 65 000, Chainlink 68 000 (4,6 %) — отказ: кто-то из них врёт');
  say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ gecko: geckoOf('1.40') }) })) === 'MARKET_DISAGREE',
      'ANCR: DexScreener 1.25, GeckoTerminal 1.40 (12 %) — отказ');
  say((await rateOf({ ethRpc: chain(), fetchJson: market({ gecko: geckoOf('1.375') }) })).ancrUsd === '1.25', 'ANCR: ровно 10 % — принято');
  say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ gecko: geckoOf('1.3750001') }) })) === 'MARKET_DISAGREE', 'ANCR: чуть больше 10 % — отказ');
  say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ gecko: geckoOf('1.1') }) })) === 'MARKET_DISAGREE', 'ANCR: GeckoTerminal ниже на 13,6 % — тоже отказ');
  {
    const m = await rateOf({ ethRpc: chain(), fetchJson: market({ gecko: down }) });
    const n = await rateOf({ ethRpc: chain(), fetchJson: market({ gecko: geckoOf() }) });
    say(m.sources.length === 3 && n.sources.length === 3 && !m.sources.some(s => /Gecko/.test(s)), 'GeckoTerminal недоступен или цены нет — сверка пропущена, не мешает');
  }

  console.log('\n══ тонкий пул и выбор пары ══\n');
  say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ dex: [pair({ liquidity: { usd: 9999.99 } })] }) })) === 'MARKET_THIN_POOL',
      'ликвидность $9 999.99 — отказ: цену такого пула двигают одной сделкой');
  say((await rateOf({ ethRpc: chain(), fetchJson: market({ dex: [pair({ liquidity: { usd: 10000 } })] }) })).ancrUsd === '1.25', 'ровно $10 000 — принято');
  {
    // Тонкий пул с задранной ценой рядом с толстым: берётся толстый.
    const dex = [pair({ priceUsd: '50', liquidity: { usd: 300 }, dexId: 'sushiswap' }), pair({ priceUsd: '1.25', liquidity: { usd: 80000 } }), pair({ priceUsd: '1.2', liquidity: { usd: 20000 } })];
    const m = await rateOf({ ethRpc: chain(), fetchJson: market({ dex }) });
    say(m.ancrUsd === '1.25' && /ликвидность \$80000/.test(m.sources[2]), 'из нескольких пар берётся самая ликвидная, а не первая и не самая дорогая');
    const foreign = [pair({ chainId: 'bsc', liquidity: { usd: 9e9 }, priceUsd: '99' }), pair({ baseToken: { address: '0x' + 'c0'.repeat(20) }, liquidity: { usd: 9e9 }, priceUsd: '99' }), pair()];
    say((await rateOf({ ethRpc: chain(), fetchJson: market({ dex: foreign }) })).ancrUsd === '1.25',
        'пары в другой сети и пары, где ANCR не базовый токен, не учитываются, сколько бы в них ни было');
    say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ dex: [pair({ liquidity: { usd: '50000' } })] }) })) === 'MARKET_THIN_POOL',
        'ликвидность строкой (не число) — считается нулевой');
    say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ dex: [pair({ liquidity: null })] }) })) === 'MARKET_THIN_POOL', 'ликвидности нет вовсе — отказ');
  }

  console.log('\n══ нет пар: ANCR не торгуется (так сегодня) ══\n');
  {
    const f = market({ dex: [], gecko: geckoOf() });
    say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: f })) === 'MARKET_NO_ANCR_PRICE', 'DexScreener: [] — цены ANCR нет');
    say(f.log.length === 1 && f.log[0] === DEX, 'и монету тогда не спрашивают: сначала ANCR');
    say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ dex: down }) })) === 'MARKET_NO_ANCR_PRICE', 'DexScreener недоступен — цены ANCR нет');
    say(await codeOf(() => rateOf({ ethRpc: chain(), fetchJson: market({ dex: { pairs: [pair()] } }) })) === 'MARKET_NO_ANCR_PRICE', 'DexScreener ответил не списком — отказ');
  }

  console.log('\n══ Chainlink: устарел, кривой, чужая сеть ══\n');
  {
    const stale = await rateOf({ ethRpc: chain({ updatedAt: BigInt(now() - 4 * 3600) }), fetchJson: market() });
    say(stale.sources.length === 3 && !stale.sources.some(s => /Chainlink/.test(s)) && stale.coinUsd === '65084.01',
        'фид не обновлялся 4 часа — не источник; курс по одному Binance');
    say(await codeOf(() => rateOf({ ethRpc: chain({ updatedAt: BigInt(now() - 4 * 3600), answer: 9000000000000n }), fetchJson: market() })) === 'прошло',
        'устаревший фид не участвует и в сверке: его старая цена не роняет курс');
    let msg = '';
    try { await rateOf({ ethRpc: chain({ updatedAt: BigInt(now() - 4 * 3600) }), fetchJson: market({ btc: down }) }); } catch (e) { msg = `${e.code}: ${e.message}`; }
    say(/^MARKET_NO_COIN_PRICE/.test(msg) && /Binance: нет сети/.test(msg) && /не обновлялся/.test(msg), 'нет ни Binance, ни свежего фида — отказ, причины названы', msg);
    const bad = [
      [{ answer: 0n }, 'цена 0'], [{ answer: -6500000000000n }, 'цена отрицательна (int256)'], [{ dec: 19n }, 'decimals больше 18'],
      [{ decReply: '0x08' }, 'decimals не 32 байта'],
      [{ roundReply: '0x' + [7n, 9000000000000n, BigInt(now()), BigInt(now())].map(w64).join('') }, 'latestRoundData — четыре слова вместо пяти'],
      [{ updatedAt: BigInt(now() + 3600) }, 'обновлён «через час» — время из будущего'], [{ chainId: '0xaa36a7', anyAddress: true }, 'узел в Sepolia вместо основной сети, хоть и отвечает'],
    ];
    for (const [o, label] of bad) {
      const m = await rateOf({ ethRpc: chain({ ...o, answer: o.answer !== undefined ? o.answer : 9000000000000n }), fetchJson: market() });
      say(m.sources.length === 3 && !m.sources.some(s => /Chainlink/.test(s)), `Chainlink: ${label} — не источник (а не «цена 90 000» с потолка)`);
    }
  }

  console.log('\n══ только Binance; LTC без Chainlink ══\n');
  {
    const m = await rateOf({ ethRpc: null, fetchJson: market() });
    say(m.sources.length === 3 && /^Binance/.test(m.sources[0]), 'узла Ethereum нет — монета по одному Binance');
    const cl = await rateOf({ ethRpc: chain({ answer: 6500000000000n }), fetchJson: market({ btc: down }) });
    say(cl.coinUsd === '65000' && /^Chainlink/.test(cl.sources[0]), 'Binance недоступен — монета по одному Chainlink');
    const r = chain();
    const l = await M.marketRate({ coin: 'ltc', ethChainId: 1, ancrToken: ANCR, ethRpc: r, fetchJson: market() });
    say(r.calls.length === 0, 'LTC: узел Ethereum не спрашивают вовсе — фида LTC в коде нет');
    say(l.coinUsd === '44.93' && l.rate === 4493n * E18 / 125n && /^Binance LTCUSDT/.test(l.sources[0]), 'LTC: цена с LTCUSDT, курс 44.93 / 1.25 = 35.944 ANCR за LTC', A.formatAncr(l.rate));
    say(await codeOf(() => M.marketRate({ coin: 'ltc', ethChainId: 1, ancrToken: ANCR, ethRpc: r, fetchJson: market({ ltc: down }) })) === 'MARKET_NO_COIN_PRICE',
        'LTC: Binance недоступен — второго источника нет, отказ');
    say(await codeOf(() => M.marketRate({ coin: 'ltc', ethChainId: 1, ancrToken: ANCR, fetchJson: market({ ltc: { symbol: 'BTCUSDT', price: '65000' } }) })) === 'MARKET_NO_COIN_PRICE',
        'LTC: Binance ответил ценой другой пары — не цена LTC');
    say(await codeOf(() => M.marketRate({ coin: 'doge', ethChainId: 1, ancrToken: ANCR, fetchJson: market() })) === 'MARKET_BAD_COIN', 'монета без курса — отказ');
  }

  console.log('\n══ Sepolia: рынка ANCR нет ══\n');
  {
    const f = market(), r = chain({ chainId: '0xaa36a7' });
    say(await codeOf(() => M.marketRate({ coin: 'btc', ethChainId: 11155111, ancrToken: A.FEE_POLICY['btc-signet'].ancrToken, ethRpc: r, fetchJson: f })) === 'MARKET_NO_ANCR_PRICE',
        'тестовая сеть Ethereum — отказ: у тестового ANCR цены нет');
    say(f.log.length === 0 && r.calls.length === 0, 'и ни одного запроса наружу');
    const c = await M.coinPriceUsd({ coin: 'btc', ethChainId: 11155111, ethRpc: r, fetchJson: market() });
    say(c.sources.length === 2 && r.calls[1].params[0].to === M.CHAINLINK_BTC_USD[11155111], 'цена монеты в Sepolia берётся с фида Sepolia');
  }

  console.log('\n══ точность BigInt ══\n');
  {
    // Цена ANCR с 21 знаком после запятой: после 18-го отбрасывается.
    const m = await rateOf({ ethRpc: null, fetchJson: market({ dex: [pair({ priceUsd: '0.000123456789012345678' })], gecko: geckoOf('0.0001234') }) });
    const manual = 6508401n * 10n ** 16n * E18 / 123456789012345n;
    say(m.rate === manual, 'курс совпадает с ручным расчётом до единицы ANCR', `${m.rate}`);
    const viaFloat = BigInt(Math.floor(65084.01 / 0.000123456789012345678 * 1e18));
    say(viaFloat !== manual, 'через float получилось бы другое число — поэтому BigInt', `float: ${viaFloat}`);
    const big = await rateOf({ ethRpc: null, fetchJson: market({ btc: { symbol: 'BTCUSDT', price: '123456.78901234' }, dex: [pair({ priceUsd: '3.14159265358979323' })], gecko: geckoOf() }) });
    say(big.rate === 12345678901234n * 10n ** 10n * E18 / 3141592653589793230n && big.coinUsd === '123456.78901234' && big.ancrUsd === '3.14159265358979323',
        'произвольные цены: ровно цена × 10¹⁸ / цена, округление вниз');
    const sci = await rateOf({ ethRpc: null, fetchJson: market({ dex: [pair({ priceUsd: '2.5e-3' })], gecko: geckoOf('0.0025') }) });
    say(sci.ancrUsd === '0.0025' && sci.rate === 6508401n * 10n ** 16n * E18 / (25n * 10n ** 14n), 'запись с порядком (2.5e-3) разбирается точно');
  }

  console.log('\n══ границы курса ══\n');
  {
    const at = (btcPrice, ancrPrice) => rateOf({ ethRpc: null, fetchJson: market({ btc: { symbol: 'BTCUSDT', price: btcPrice }, dex: [pair({ priceUsd: ancrPrice })], gecko: geckoOf() }) });
    say(await codeOf(() => at('0.000000000000000001', '1')) === 'MARKET_BAD_RATE', 'курс ровно 1 — отказ: 1 на переключателе значит «по рынку», не курс');
    say(await codeOf(() => at('0.000000000000000001', '2')) === 'MARKET_BAD_RATE', 'курс 0 (монета дешевле единицы ANCR) — отказ, а не бесплатный вывод');
    say((await at('0.000000000000000002', '1')).rate === 2n, 'курс 2 — наименьший допустимый');
    say((await at('1000000000000', '1')).rate === A.FEE_SWITCH_MAX_RATE, 'курс ровно на потолке (10³⁰) — принят');
    say(await codeOf(() => at('1000000000000.000001', '1')) === 'MARKET_BAD_RATE', 'выше потолка — отказ: такой тариф нельзя заплатить');
  }

  console.log('\n══ мусор в ответах ══\n');
  {
    const btcJunk = [null, 'html', { symbol: 'BTCUSDT' }, { symbol: 'BTCUSDT', price: 65084.01 }, { symbol: 'BTCUSDT', price: '-65084' }, { symbol: 'ETHUSDT', price: '65084' },
                     { symbol: 'BTCUSDT', price: '65 084' }, [{ symbol: 'BTCUSDT', price: '65084' }]];
    let all = true;
    for (const b of btcJunk) {
      const m = await rateOf({ ethRpc: chain({ answer: 9000000000000n }), fetchJson: market({ btc: b }) });
      if (!(m.sources.length === 3 && /^Chainlink/.test(m.sources[0]) && m.coinUsd === '90000')) all = false;
    }
    say(all, 'кривой ответ Binance (не объект, без цены, цена числом, минус, другая пара, список) — Binance не источник');
    say(await codeOf(() => rateOf({ ethRpc: null, fetchJson: market({ btc: { symbol: 'BTCUSDT', price: 'abc' } }) })) === 'MARKET_NO_COIN_PRICE', 'и без второго источника — отказ, а не цена «0»');
    for (const [p, label] of [['abc', 'буквы'], ['-1.25', 'минус'], [1.25, 'число из JSON'], ['0', 'ноль'], [undefined, 'нет поля']]) {
      say(await codeOf(() => rateOf({ ethRpc: null, fetchJson: market({ dex: [pair({ priceUsd: p })] }) })) === 'MARKET_NO_ANCR_PRICE', `цена ANCR в паре — ${label}: отказ`);
    }
    const gj = [null, 'x', { data: null }, { data: { attributes: { token_prices: 'x' } } }, geckoOf('abc'), geckoOf(1.24), geckoOf('-1')];
    let gAll = true;
    for (const g of gj) {
      const m = await rateOf({ ethRpc: null, fetchJson: market({ gecko: g }) });
      if (!(m.sources.length === 2 && m.ancrUsd === '1.25')) gAll = false;
    }
    say(gAll, 'кривой ответ GeckoTerminal — сверка пропущена, курс по DexScreener');
    const esc = await rateOf({ ethRpc: null, fetchJson: market({ dex: [pair({ dexId: '\u001b[31mevil\u001b[0m' })] }) });
    say(esc.sources[1] === 'DexScreener ? 1.25 (ликвидность $50000)', 'управляющие знаки из чужого ответа в терминал не попадают');
    const arr = [null, 5, 'x', { chainId: 'ethereum' }, { chainId: 'ethereum', baseToken: null }, pair()];
    say((await rateOf({ ethRpc: null, fetchJson: market({ dex: arr }) })).ancrUsd === '1.25', 'мусорные элементы в списке пар пропускаются');
    say(await codeOf(() => M.marketRate({ coin: 'btc', ethChainId: 1, ancrToken: 'не адрес', fetchJson: market() })) === 'MARKET_NO_ANCR_PRICE', 'адрес токена не задан — отказ');
  }

  console.log('\n══ запрос по умолчанию ══\n');
  {
    const real = globalThis.fetch;
    const seen = [];
    try {
      globalThis.fetch = async (url, opt) => { seen.push({ url, opt }); return { ok: false, status: 503, json: async () => ({}) }; };
      const e1 = await codeOf(() => M.defaultFetchJson(DEX));
      globalThis.fetch = async (url, opt) => { seen.push({ url, opt }); return { ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }; };
      const e2 = await codeOf(() => M.defaultFetchJson(DEX));
      globalThis.fetch = async (url, opt) => { seen.push({ url, opt }); return { ok: true, status: 200, json: async () => [1] }; };
      const v = await M.defaultFetchJson(DEX);
      say(/ответил 503/.test(e1) && /не JSON/.test(e2) && Array.isArray(v), 'неуспешный ответ и не JSON — ошибка; JSON — данные');
      say(seen.every(s => s.opt.redirect === 'error' && s.opt.signal instanceof AbortSignal), 'без перенаправлений и с таймаутом');
    } finally { globalThis.fetch = real; }
  }

  FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
