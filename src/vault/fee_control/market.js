// КУРС ANCR К МОНЕТЕ ПО РЫНКУ (REPORT_32, «Курс по рынку»).
//
// Зачем. Решение владельца: комиссия в ANCR «должна следовать за рынком». Когда
// переключатель стоит на FEE_SWITCH_AUTO (1), курс не задан кнопкой, а считается
// в момент команды: цена монеты в долларах / цена ANCR в долларах.
//
// Источники — публичные, без ключей и без сервера проекта:
//   монета — Binance (спот к USDT); для BTC вторым — фид Chainlink BTC/USD в
//            Ethereum. Оба есть и расходятся больше 3 % — отказ: один из них врёт
//            или рынок рвёт, и угадывать, кто прав, мы не берёмся;
//   ANCR   — DexScreener (пара с наибольшей ликвидностью), перекрёстно —
//            GeckoTerminal (больше 10 % — отказ).
// Тонкий пул (ликвидность меньше $10 000) — отказ: там цену двигают одной
// сделкой, и курс комиссии стал бы ручкой в руках того, кто её сделал.
//
// Отказ здесь ничего не ломает: livePolicy тогда берёт комиссию в монете, как до
// листинга. Медленный вывод, отмена и сторож Ethereum и рынка не касаются вовсе.
//
// Арифметика — только BigInt по десятичным строкам: float у «65084.01» уже теряет
// младшие знаки, а курс — это деньги.

const { FeeError, FEE_SWITCH_AUTO, FEE_SWITCH_MAX_RATE } = require('./ancr_fee.js');

const E18 = 10n ** 18n;
const BINANCE = 'https://data-api.binance.vision/api/v3/ticker/price?symbol=';
const DEXSCREENER = 'https://api.dexscreener.com/tokens/v1/ethereum/';
const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2/simple/networks/eth/token_price/';
const BINANCE_SYMBOL = Object.freeze({ btc: 'BTCUSDT', ltc: 'LTCUSDT' });
// Фиды Chainlink BTC/USD по сети Ethereum (description() = 'BTC / USD', проверено
// живым вызовом в обеих сетях). Для LTC фида нет: адрес не подтверждён — лучше
// один источник, чем выдуманный второй.
const CHAINLINK_BTC_USD = Object.freeze({ 1: '0xf4030086522a5beea4988f8ca5b36dbc97bee88c', 11155111: '0x1b44f3514812d835eb1bdb0acb33d3fa3351ee43' });
const CHAINLINK_MAX_AGE_S = 3 * 3600;         // фид BTC/USD обновляется не реже часа; 3 часа тишины — фид стоит
const COIN_SPREAD_PCT = 3;                    // Binance против Chainlink
const ANCR_SPREAD_PCT = 10;                   // DexScreener против GeckoTerminal: у малого токена разброс шире
const MIN_POOL_USD = 10000;

// Запрос JSON по умолчанию: 10 секунд, без перенаправлений (подменённый ответ с
// чужого адреса не примем), только успешный ответ и только JSON.
async function defaultFetchJson(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} ответил ${r.status}`);
  try { return await r.json(); } catch { throw new Error(`${new URL(url).host} ответил не JSON`); }
}

// Десятичная строка → целое с 18 знаками после запятой. Только строка: число из
// JSON уже прошло через float. Знаки дальше 18-го отбрасываются (доля меньше
// 10⁻¹⁸ доллара). Ноль, минус, мусор — null.
function toE18(s) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,40})(?:\.(\d{1,40}))?(?:[eE]([+-]?\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] || '';
  const exp = 18 - frac.length + Number(m[3] || 0);
  const v = BigInt(m[1] + frac);
  const r = exp >= 0 ? v * 10n ** BigInt(exp) : v / 10n ** BigInt(-exp);
  return r > 0n ? r : null;
}
function fmtE18(v) {
  const s = v.toString().padStart(19, '0');
  const frac = s.slice(-18).replace(/0+$/, '');
  return s.slice(0, -18) + (frac ? '.' + frac : '');
}
// Расходятся больше чем на pct процентов от меньшего.
const apart = (a, b, pct) => (a > b ? a - b : b - a) * 100n > BigInt(pct) * (a < b ? a : b);
// Строки от чужих сервисов печатаются в терминал — только безопасные знаки.
const safe = (s) => /^[A-Za-z0-9_.-]{1,32}$/.test(String(s)) ? String(s) : '?';

// Chainlink BTC/USD: { usd, src } или бросает. ethRpc — узел Ethereum той же сети.
async function chainlinkBtcUsd({ ethChainId, ethRpc }) {
  const feed = CHAINLINK_BTC_USD[ethChainId];
  if (!feed) throw new Error(`фида нет для сети ${ethChainId}`);
  if (typeof ethRpc !== 'function') throw new Error('узел Ethereum не задан');
  const chainId = await ethRpc('eth_chainId', []);
  if (!/^0x[0-9a-fA-F]{1,16}$/.test(String(chainId)) || BigInt(chainId) !== BigInt(ethChainId))
    throw new Error(`узел Ethereum в сети ${chainId}, фид — в сети ${ethChainId}`);
  const call = async (data) => String(await ethRpc('eth_call', [{ to: feed, data }, 'latest']));
  const d = await call('0x313ce567');                                    // decimals()
  if (!/^0x[0-9a-fA-F]{64}$/.test(d) || BigInt(d) > 18n) throw new Error('decimals() — не число знаков');
  const r = await call('0xfeaf968c');                                    // latestRoundData()
  if (!/^0x[0-9a-fA-F]{320}$/.test(r)) throw new Error('latestRoundData() — не пять слов');
  const w = (i) => BigInt('0x' + r.slice(2 + 64 * i, 66 + 64 * i));
  const answer = w(1), updatedAt = w(3);
  // answer — int256: старший бит — минус. Ноль и минус — не цена.
  if (answer <= 0n || answer >= 1n << 255n) throw new Error('цена в фиде не положительна');
  const age = BigInt(Math.floor(Date.now() / 1000)) - updatedAt;
  if (age > BigInt(CHAINLINK_MAX_AGE_S)) throw new Error(`фид не обновлялся ${age / 60n} мин`);
  if (age < -900n) throw new Error('время обновления фида в будущем');
  const usd = answer * 10n ** (18n - BigInt(d));
  return { usd, src: `Chainlink BTC/USD ${fmtE18(usd)}` };
}

// Цена монеты в долларах: { usd (18 знаков), sources }.
async function coinPriceUsd({ coin, ethChainId, ethRpc, fetchJson = defaultFetchJson }) {
  const sym = BINANCE_SYMBOL[coin];
  if (!sym) throw new FeeError('MARKET_BAD_COIN', `курса по рынку для монеты «${coin}» нет`);
  const got = [], why = [];
  try {
    const j = await fetchJson(BINANCE + sym);
    const usd = j && j.symbol === sym ? toE18(j.price) : null;
    if (!usd) throw new Error('ответ без цены');
    got.push({ usd, src: `Binance ${sym} ${fmtE18(usd)}` });
  } catch (e) { why.push(`Binance: ${e.message}`); }
  if (coin === 'btc') {
    try { got.push(await chainlinkBtcUsd({ ethChainId, ethRpc })); }
    catch (e) { why.push(`Chainlink: ${e.message}`); }
  }
  const T = coin.toUpperCase();
  if (!got.length) throw new FeeError('MARKET_NO_COIN_PRICE', `цена ${T} в долларах не получена (${why.join('; ')})`);
  if (got.length === 2 && apart(got[0].usd, got[1].usd, COIN_SPREAD_PCT))
    throw new FeeError('MARKET_DISAGREE', `цена ${T} у источников расходится больше ${COIN_SPREAD_PCT} %: ${got.map(g => g.src).join(' / ')}`);
  // Оба согласны — берётся Binance (он первый в списке): спот свежее фида.
  return { usd: got[0].usd, sources: got.map(g => g.src) };
}

// Цена ANCR в долларах: { usd (18 знаков), sources }. Рынок ANCR — только в
// основной сети Ethereum; в Sepolia его нет и не будет.
async function ancrPriceUsd({ ethChainId, ancrToken, fetchJson = defaultFetchJson }) {
  if (ethChainId !== 1) throw new FeeError('MARKET_NO_ANCR_PRICE', `у ANCR в сети Ethereum ${ethChainId} рынка нет — курс по рынку только для основной сети`);
  const token = String(ancrToken || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(token)) throw new FeeError('MARKET_NO_ANCR_PRICE', 'адрес токена ANCR не задан');
  let pairs;
  try { pairs = await fetchJson(DEXSCREENER + token); }
  catch (e) { throw new FeeError('MARKET_NO_ANCR_PRICE', `DexScreener недоступен: ${e.message}`); }
  if (!Array.isArray(pairs)) throw new FeeError('MARKET_NO_ANCR_PRICE', 'DexScreener ответил не списком пар');
  // Только пары в Ethereum, где ANCR — базовый токен: priceUsd пары — цена базового.
  const own = pairs.filter(p => p && p.chainId === 'ethereum' && p.baseToken && String(p.baseToken.address).toLowerCase() === token);
  if (!own.length) throw new FeeError('MARKET_NO_ANCR_PRICE', 'у ANCR нет пар на DexScreener — токен не торгуется');
  const liq = (p) => p.liquidity && Number.isFinite(p.liquidity.usd) && p.liquidity.usd > 0 ? p.liquidity.usd : 0;
  const best = own.reduce((a, b) => (liq(b) > liq(a) ? b : a));
  if (liq(best) < MIN_POOL_USD)
    throw new FeeError('MARKET_THIN_POOL', `самый ликвидный пул ANCR — $${Math.floor(liq(best))}, нужно не меньше $${MIN_POOL_USD}: цену такого пула двигают одной сделкой`);
  const usd = toE18(best.priceUsd);
  if (!usd) throw new FeeError('MARKET_NO_ANCR_PRICE', 'DexScreener: в паре нет цены');
  const sources = [`DexScreener ${safe(best.dexId)} ${fmtE18(usd)} (ликвидность $${Math.floor(liq(best))})`];
  // GeckoTerminal — только сверка: нет ответа или нет цены — не мешает.
  let g = null;
  try {
    const j = await fetchJson(GECKOTERMINAL + token);
    const tp = j && j.data && j.data.attributes && j.data.attributes.token_prices;
    const k = tp && typeof tp === 'object' ? Object.keys(tp).find(x => x.toLowerCase() === token) : undefined;
    g = k ? toE18(tp[k]) : null;
  } catch { g = null; }
  if (g) {
    if (apart(usd, g, ANCR_SPREAD_PCT))
      throw new FeeError('MARKET_DISAGREE', `цена ANCR расходится больше ${ANCR_SPREAD_PCT} %: DexScreener ${fmtE18(usd)} / GeckoTerminal ${fmtE18(g)}`);
    sources.push(`GeckoTerminal ${fmtE18(g)}`);
  }
  return { usd, sources };
}

// Курс для комиссии: единиц ANCR (18 знаков) за 1 монету.
//   rate = цена монеты × 10¹⁸ / цена ANCR   (обе цены — в 18 знаках)
// Округление вниз: доля единицы ANCR на целую монету.
async function marketRate({ coin, ethChainId, ancrToken, ethRpc, fetchJson = defaultFetchJson } = {}) {
  if (!BINANCE_SYMBOL[coin]) throw new FeeError('MARKET_BAD_COIN', `курса по рынку для монеты «${coin}» нет`);
  // Сначала ANCR: сегодня он не торгуется, и тогда монету спрашивать незачем.
  const a = await ancrPriceUsd({ ethChainId, ancrToken, fetchJson });
  const c = await coinPriceUsd({ coin, ethChainId, ethRpc, fetchJson });
  const rate = c.usd * E18 / a.usd;
  // 0 и 1 на переключателе — «в монете» и «по рынку»; курс обязан быть больше.
  if (rate <= FEE_SWITCH_AUTO || rate > FEE_SWITCH_MAX_RATE)
    throw new FeeError('MARKET_BAD_RATE', `курс по рынку вне допустимого: ${rate} единиц ANCR за 1 ${coin.toUpperCase()}`);
  return { rate, coinUsd: fmtE18(c.usd), ancrUsd: fmtE18(a.usd), sources: [...c.sources, ...a.sources] };
}

module.exports = { marketRate, coinPriceUsd, ancrPriceUsd, toE18, fmtE18, defaultFetchJson,
  CHAINLINK_BTC_USD, BINANCE_SYMBOL, MIN_POOL_USD, COIN_SPREAD_PCT, ANCR_SPREAD_PCT, CHAINLINK_MAX_AGE_S };
