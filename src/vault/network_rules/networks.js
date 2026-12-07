// Карточки сетей. Добавление новой монеты = новая запись здесь,
// правка кода не требуется. Поле support честно говорит, какую защиту
// сеть способна дать: полную или урезанную.
//
// ВАЖНО: monetaryPrefix у BTC и LTC разный, но SegWit-адреса обеих сетей
// внешне похожи. Именно поэтому проверка сети в построителе обязательна.

const NETWORKS = {
  'btc-mainnet': {
    maxMoney: 21000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Bitcoin', ticker: 'BTC', chain: 'main',
    genesis: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
    bech32: 'bc', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80,
    coinType: 0,               // BIP-44
    blockSeconds: 600,
    // packageRelay: узел принимает родителя и ребёнка одним пакетом
    // (submitpackage, Bitcoin Core 28+) и заменяет чужого ребёнка у якоря
    // независимо от сигнала RBF. Без этого разгон отмены внутри окна N — гонка.
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: true, packageRelay: true, trDescriptors: true },
    // Якорь для CPFP — КЛЮЧЕВОЙ (U-8, REPORT_23). P2A «кто угодно может
    // потратить» даёт держателю bundle поверхность для пиннинга отмены через
    // якорь ПЕРЕХОДА: на узлах с лимитом потомков (Core < 30) 24 мусорных
    // ребёнка закрывают отмене вход в мемпул. Ключевой якорь тратит только
    // сторож — поверхности нет ни на одной версии узла. Цена: +126 сат на
    // транзакцию против P2A. Пакетный релей работает с любым якорем.
    anchor: 'p2wsh-key',
    // U-9 (REPORT_23): пол ставки и на Bitcoin. Пакетный релей вытянет скупого
    // родителя только на узлах Core 28+; старые пиры транзакцию ниже своего
    // minrelay не ретранслируют вовсе. 2 сат/вБ — ниже этого мемпул BTC не
    // опускался годами, а цена вопроса — сотни сатоши на транзакцию.
    presignMinFeeRate: 2,
    dustRelayFee: 3000,        // сат/квБ, как в Bitcoin Core
    support: 'full',           // full | reduced | none
    // Решение по выпуску (REPORT_22, вопрос 4): в первый выпуск входит только
    // Bitcoin. v1 | deferred | test | rejected.
    release: 'v1',
    rpc: null,
  },
  'btc-regtest': {
    maxMoney: 21000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Bitcoin regtest', ticker: 'tBTC', chain: 'regtest',
    genesis: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef,
    coinType: 1,               // BIP-44: все тестовые сети используют 1
    blockSeconds: 600,
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: true, packageRelay: true, trDescriptors: true },
    anchor: 'p2wsh-key',
    dustRelayFee: 3000,
    support: 'full',
    release: 'test',
    rpc: 'http://127.0.0.1:18443/',
  },
  // Signet: публичная тестовая сеть с боевыми правилами ретрансляции и
  // настоящими задержками блоков. Репетиция майнета (REPORT_22, вопрос 5):
  // те же уровни SAFE/VAULT/FORTRESS, что на майнете, TEST_FAST здесь нет.
  'btc-signet': {
    maxMoney: 21000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Bitcoin signet', ticker: 'sBTC', chain: 'signet',
    genesis: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
    bech32: 'tb', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef,
    coinType: 1,
    blockSeconds: 600,
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: true, packageRelay: true, trDescriptors: true },
    anchor: 'p2wsh-key',
    dustRelayFee: 3000,
    support: 'full',
    release: 'test',
    rpc: 'http://127.0.0.1:38332/',
  },
  'ltc-mainnet': {
    maxMoney: 84000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Litecoin', ticker: 'LTC', chain: 'main',
    genesis: '12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2',
    bech32: 'ltc', pubKeyHash: 0x30, scriptHash: 0x32, wif: 0xb0,
    coinType: 2,
    blockSeconds: 150,         // вчетверо быстрее биткоина — см. ниже
    // P2A-якоря нет: выход появился в Bitcoin Core 28, Litecoin Core 0.21.4
    // такой выход считает нестандартным и не ретранслирует.
    // packageRelay: НЕТ. Litecoin Core 0.21.4 не знает ни submitpackage, ни
    // полного RBF: чужой ребёнок без сигнала RBF занимает якорь навсегда
    // (REPORT_18, F2). Консенсусно сейф полноценен, но разгон отмены — гонка.
    // trDescriptors: НЕТ (B-8). Litecoin Core 0.21.4 не знает tr(): холодное
    // восстановление через importdescriptors невозможно. Путь восстановления на
    // LTC — ядро резерва (recovery/core.js), оно от дескрипторов не зависит.
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: false, packageRelay: false, trDescriptors: false },
    // P2A появился в Bitcoin Core 28; Litecoin Core 0.21.4 считает такой выход
    // нестандартным. Но CPFP от P2A не зависит: годится P2WSH(OP_TRUE) —
    // обычный segwit-выход, который может потратить кто угодно.
    // Ключевой якорь (docs/RELAY_RBF_DECISION.md, вариант A): без full-RBF
    // якорь «кто угодно» пиннится чужим ребёнком; якорь по ключу сторожа — нет.
    anchor: 'p2wsh-key',
    // Пол ставки предподписей (вариант B): 50 сат/вБ, чтобы порог мемпула
    // без пакетного релея никогда не стал выше комиссии подписанного на годы.
    presignMinFeeRate: 50,
    // Litecoin держит порог пыли ВДЕСЯТЕРО выше биткоиновского.
    // Это не мелочь: якорный выход в 330 сат узел отвергает как пыль.
    dustRelayFee: 30000,
    support: 'full',
    // В ВЫПУСКЕ (REPORT_22 §13). Был deferred из-за ретрансляции (нет пакетного
    // релея и полного RBF). Закрыто ключевым якорём + полом ставки
    // (docs/RELAY_RBF_DECISION.md) и доказано на живой сети: репетиция на
    // testnet4 15.09.2026, 12/12, разгон отмены ключом сторожа 63.8 → 114.1 сат/вБ.
    release: 'v1',
    rpc: null,
  },
  // Litecoin testnet4 — репетиция LTC на живой сети (RELAY_RBF_DECISION,
  // условие снятия deferred). Карточка зеркалит ltc-mainnet: ключевой якорь,
  // пол ставки, те же уровни.
  'ltc-testnet4': {
    maxMoney: 84000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Litecoin testnet4', ticker: 'tLTC', chain: 'test',
    genesis: '4966625a4b2851d9fdee139e56211a0d88575f59ed816ff5e6a63deb4e3e29a0',
    bech32: 'tltc', pubKeyHash: 0x6f, scriptHash: 0x3a, wif: 0xef,
    coinType: 1,
    blockSeconds: 150,
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: false, packageRelay: false, trDescriptors: false },
    anchor: 'p2wsh-key',
    presignMinFeeRate: 50,
    dustRelayFee: 30000,
    support: 'full',
    release: 'test',
    rpc: 'http://127.0.0.1:19332/',
  },
  'ltc-regtest': {
    maxMoney: 84000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Litecoin regtest', ticker: 'tLTC', chain: 'regtest',
    genesis: '530827f38f93b43ed12af0b3ad25a288dc02ed74d6d7857862df51fc56c416f9',
    bech32: 'rltc', pubKeyHash: 0x6f, scriptHash: 0x3a, wif: 0xef,
    coinType: 1,
    blockSeconds: 150,
    supports: { segwit: true, taproot: true, cltv: true, csv: true, p2aAnchor: false, packageRelay: false, trDescriptors: false },
    anchor: 'p2wsh-key',
    // Пола на regtest нет намеренно: тесты разгона строят отмены со скупой
    // комиссией; сам пол проверяется юнит-тестом на карточке ltc-mainnet.
    presignMinFeeRate: 0,
    dustRelayFee: 30000,
    support: 'full',
    release: 'test',
    rpc: 'http://127.0.0.1:19443/',
  },

  // ── Монеты без Taproot. Проверено по спискам BIP в их репозиториях. ──

  'bch-mainnet': {
    maxMoney: 21000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Bitcoin Cash', ticker: 'BCH', chain: 'main',
    bech32: null, pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80,
    coinType: 145,
    blockSeconds: 600,
    // SegWit был удалён в v0.14.1. Зато BIP-62 поддержан целиком с v0.19.12,
    // то есть все семь правил против ковкости транзакций — txid стабилен,
    // и предподписанная транзакция не теряет свой вход.
    supports: { segwit: false, taproot: false, cltv: true, csv: true, malleabilityFixed: true },
    support: 'reduced',
    release: 'rejected',
    rpc: null,
  },
  'dash-mainnet': {
    maxMoney: 18900000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Dash', ticker: 'DASH', chain: 'main',
    bech32: null, pubKeyHash: 0x4c, scriptHash: 0x10, wif: 0xcc,
    coinType: 5,
    blockSeconds: 150,
    // CLTV и CSV есть. Полного набора BIP-62 в списке нет — только строгий DER
    // по BIP-66. Значит ковкость закрыта не полностью, и предподписанный путь
    // требует проверки на узле перед включением.
    supports: { segwit: false, taproot: false, cltv: true, csv: true, malleabilityFixed: false },
    // НАХОДКА B-13. Здесь стояло 'reduced', а capabilityOf() по тем же supports
    // считает 'weak': BIP-62 целиком не поддержан, значит предподписанный
    // аварийный путь ненадёжен. Ярлык был мягче реального уровня — ровно та
    // ошибка, которая в интерфейсе ПУЛЬТа показала бы монету безопаснее, чем она
    // есть. Значение приведено к вычисляемому; расхождение теперь ловит тест.
    support: 'weak',
    release: 'rejected',
    rpc: null,
  },
  'doge-mainnet': {
    maxMoney: 200000000000,  // всего монет в этой сети — предел у BTC и LTC разный
    name: 'Dogecoin', ticker: 'DOGE', chain: 'main',
    bech32: null, pubKeyHash: 0x1e, scriptHash: 0x16, wif: 0x9e,
    coinType: 3,
    blockSeconds: 60,
    // В списке BIP Dogecoin значится ТОЛЬКО BIP-65 (CLTV).
    // Ни BIP-68, ни BIP-112 — то есть относительных таймлоков нет вовсе.
    supports: { segwit: false, taproot: false, cltv: true, csv: false, malleabilityFixed: false },
    support: 'minimal',
    release: 'rejected',
    rpc: null,
  },
};

// ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-02): ошибки этого модуля были безкодовыми `Error`.
// Весь остальной код различает отказы по `e.code` (сторож, например, любую
// ошибку без кода считает «узел недоступен» — NODE_DOWN). Значит отказ «сеть
// не поддерживается» приходил к вызывающему как невнятный сбой, а не как
// решение политики. Теперь класс и код есть.
class NetworkError extends Error {
  constructor(code, msg) { super(msg); this.name = 'NetworkError'; this.code = code; }
}

// Что именно способна дать сеть. Уровень считается из возможностей,
// а не проставляется вручную: рассинхрон невозможен.
function capabilityOf(netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const s = net.supports;
  if (!s.cltv && !s.csv)
    return { tier:'none', paths:0, note:'таймлоков нет — сейф построить нельзя' };
  if (!s.csv)
    return { tier:'minimal', paths:2,
      note:'только абсолютные таймлоки: обходной путь привязан к дате, сейф требует периодической пересборки' };
  if (!s.taproot && !s.malleabilityFixed)
    return { tier:'weak', paths:3,
      note:'относительные таймлоки есть, но ковкость txid не закрыта: предподписанный аварийный путь ненадёжен' };
  if (!s.taproot)
    return { tier:'reduced', paths:4,
      note:'все четыре пути работают, но лежат в одном видимом скрипте: приватность ниже' };
  return { tier:'full', paths:4, note:'все четыре пути, невыбранные ветви скрыты' };
}

// Таймлоки заданы в блоках, а блоки в разных сетях идут с разной скоростью.
// 432 блока — это трое суток в биткоине и всего 18 часов в лайткоине.
// Пользователю обещаны СУТКИ, а не блоки, поэтому пересчитываем.
function blocksForDays(net, days) {
  const perDay = Math.round(86400 / net.blockSeconds);
  const blocks = Math.round(days * perDay);
  if (blocks > 65535) throw new NetworkError('CSV_RANGE', `${days} суток в сети ${net.ticker} — это ${blocks} блоков, лимит CSV 65535`);
  return blocks;
}

// Уровни задаются в сутках, а не в блоках: одинаковое обещание во всех сетях.
const LEVEL_DAYS = {
  SAFE:     { soloDays: 1,  recoveryDays: 3  },
  VAULT:    { soloDays: 3,  recoveryDays: 7  },
  FORTRESS: { soloDays: 7,  recoveryDays: 14 },
};

function levelsFor(netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const out = {};
  for (const [lvl, d] of Object.entries(LEVEL_DAYS)) {
    out[lvl] = { N: blocksForDays(net, d.soloDays), M: blocksForDays(net, d.recoveryDays) };
  }
  return out;
}

// ЖЁСТКОЕ ПРАВИЛО ПРОЕКТА.
// Сейф собирается только для сетей уровня full. Всё, что даёт меньше четырёх
// путей или не закрывает ковкость txid, не поддерживается — не «поддерживается
// частично», не «с оговорками», а не поддерживается совсем.
//
// Причина не техническая, а репутационная: сейф, из которого однажды спокойно
// вынесли деньги, обнуляет доверие ко всему проекту, включая ту его часть,
// которая работала правильно. Половина защиты хуже, чем честное «эта монета
// не поддерживается».
//
// Карточки монет ниже уровня full оставлены НАМЕРЕННО: они документируют,
// что именно проверялось и почему монета отклонена. Удалить их — значит
// однажды снова потратить день на тот же анализ.
// Сети, которые разрешено показывать пользователю как боевые. Интерфейс
// обязан брать список отсюда, а не из support: 'full' — LTC тоже full, но
// в выпуск не входит.
function releasedMainnets() {
  return Object.keys(NETWORKS).filter(k => NETWORKS[k].release === 'v1');
}

function requireFullSupport(netKey) {
  const net = NETWORKS[netKey];
  if (!net) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  const cap = capabilityOf(netKey);
  if (cap.tier !== 'full')
    throw new NetworkError('NETWORK_REJECTED',
      `сеть ${net.ticker} отклонена: уровень «${cap.tier}», путей ${cap.paths} из 4. ${cap.note}. ` +
      `Проект поддерживает только уровень full.`);
  return net;
}


// ── ИСПРАВЛЕНИЕ B-5 (аудит REPORT_15) ──────────────────────────────────────
// Экспортируемые таблицы замораживаются НАВСЕГДА. Без этого любой код в том же
// процессе — зависимость, плагин, будущая сборка внутри ПУЛЬТа — двумя
// присваиваниями поднимает потолок комиссии или сжимает окно отмены до одного
// блока. Проверено на живом узле: комиссия 90 % от суммы и N=1 вместо 432.
function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}
// A-2 (REPORT_24): таблица без прототипа. NETWORKS['__proto__'] у обычного
// объекта — это Object.prototype, и проверка «неизвестная сеть» проходила;
// 11 мест в коде ищут по внешней строке. Один null-prototype закрывает все.
const bare = Object.assign(Object.create(null), NETWORKS);
for (const k of Object.keys(NETWORKS)) delete NETWORKS[k];
Object.setPrototypeOf(NETWORKS, null); Object.assign(NETWORKS, bare);
deepFreeze(NETWORKS);
deepFreeze(LEVEL_DAYS);

// НОРМАЛИЗАЦИЯ АДРЕСА ПОЛУЧАТЕЛЯ — ОДНА для всех путей денег.
// Правило было своё в каждом из трёх мест, и они расходились:
//   * встроенный кошелёк обрезал пробелы, путь через кошелёк узла — нет, и
//     адрес, скопированный с пробелом на конце (это происходит постоянно),
//     получал «адрес не разбирается в сети» — неверное объяснение верного
//     адреса, человек начинал искать ошибку в сети;
//   * запрет «не переводить на адрес своего СЕЙФА» сравнивал строку побуквенно,
//     поэтому адрес сейфа, набранный ЗАГЛАВНЫМИ, этот запрет не срабатывал.
//     Сейчас это не приводило к потере только потому, что заглавный адрес
//     отвергала обратная сборка — два дефекта гасили друг друга. Стоило
//     разрешить заглавную запись, не тронув запрет, и монета ушла бы в сейф
//     навсегда.
// Заглавная запись bech32 по BIP-173 ДОПУСТИМА, и QR-коды пишут адреса именно
// так (в алфавитно-цифровом режиме QR заглавные дают код меньшего размера).
// Приводим её к строчной, потому что каноническая форма — строчная. Смешанный
// регистр остаётся запрещённым: его отвергает сам разбор, и это правильно —
// BIP-173 требует отвергать, иначе контрольная сумма не защищает.
// Base58 (адреса 1…/3…/M…) регистрозависим, его НЕ трогаем никогда: условие
// про префикс bech32 этой сети не даст.
function normalizeAddress(addr, card) {
  const s = String(addr == null ? '' : addr).trim();
  if (!s || !card || !card.bech32) return s;
  const hrp = String(card.bech32).toLowerCase();
  if (s === s.toUpperCase() && s.toLowerCase().startsWith(`${hrp}1`)) return s.toLowerCase();
  return s;
}

// УЗЕЛ ОБЯЗАН БЫТЬ В ТОЙ СЕТИ, КОТОРУЮ НАЗВАЛИ (R8-6).
// Имя сети приходит снаружи (из запроса страницы, из флага команды), а узел
// задан отдельно. Пока одно не сверено с другим, всё, что решается ПО ИМЕНИ —
// запрет боевой сети, лимит вклада, вид адресов на экране подтверждения, —
// решается по слову вызывающего: назови тестовую сеть, и боевой узел опубликует
// перевод мимо всех этих правил. Имени цепи (`chain`) для сверки мало: «main» у
// Bitcoin и Litecoin одно и то же. Сеть однозначно называет хэш нулевого блока.
// Хэши взяты не из памяти, а у самих узлов (bitcoind / litecoind, запуск без
// сети, getblockhash 0) — см. test/unit/network.test.js.
async function assertNodeNetwork(rpc, netKey) {
  const card = NETWORKS[netKey];
  if (!card) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (!card.genesis)
    throw new NetworkError('NO_GENESIS', `для сети ${netKey} не записан хэш нулевого блока: сверить узел не с чем`);
  let got;
  try { got = await rpc('getblockhash', [0]); }
  catch (e) { throw new NetworkError('NODE_FAILED', `узел не ответил, в какой он сети: ${e.message}`); }
  if (typeof got !== 'string' || got.toLowerCase() !== card.genesis)
    throw new NetworkError('NODE_NETWORK_MISMATCH',
      `узел работает НЕ в сети ${netKey} (${card.name}): нулевой блок у него ${String(got).slice(0, 16)}…, ` +
      `а у этой сети ${card.genesis.slice(0, 16)}… — операция остановлена`);
  return true;
}

// ── БОЕВАЯ СЕТЬ: ОДНО РЕШЕНИЕ В ОДНОМ МЕСТЕ ────────────────────────────────
// Выпуск в боевую сеть — не флаг запуска и не переменная окружения (их меняет
// кто угодно, в том числе по ошибке), а строка в этой замороженной таблице:
// открыть сеть можно только осознанной правкой файла, которая проходит тесты и
// остаётся в истории.
//
// ЛИМИТ ВКЛАДА. Сумма одного сейфа в боевой сети ограничена сверху и снизу.
//   * Сверху — потому что ни проверки этого проекта, ни зелёные тесты не
//     доказывают отсутствия ошибок. Потолок — это наибольшее, что один человек
//     может потерять в одном сейфе, если ошибка всё-таки есть.
//   * Снизу — потому что комиссии переходов и отмен заданы в сатоши и не
//     зависят от суммы: в слишком маленьком сейфе они съедают заметную долю, а
//     защищать его разгоном дороже, чем он стоит.
// Лимит действует ТОЛЬКО на создание сейфа. Вывод, отмена, восстановление и
// сторож им не ограничены никогда: правило, которое мешает ЗАБРАТЬ деньги,
// опаснее отсутствия правила.
// Потолок поднимается ступенями и только решением владельца проекта:
// 0.01 → 0.05 → 0.2 BTC; дальше — после живого внешнего аудита.
// 18.11.2026: основная сеть открыта решением Creator — сейфы (с лимитом вклада) и
// отправка из кошелька BTC/LTC настольного приложения (wallet). Лимит Litecoin —
// в литоши, по смыслу тот же: заметная сумма, но не всё состояние человека.
const MAINNET_RELEASE = deepFreeze({
  'btc-mainnet': { vault: true, wallet: true, vaultMinSats: 100000n, vaultCapSats: 1000000n },
  'ltc-mainnet': { vault: true, wallet: true, vaultMinSats: 10000000n, vaultCapSats: 1000000000n },
});

// Открыта ли возможность `feature` в этой сети. Тестовые сети открыты всегда.
function assertMainnetOpen(netKey, feature, release = MAINNET_RELEASE) {
  const card = NETWORKS[netKey];
  if (!card) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (card.chain !== 'main') return;
  const r = release[netKey];
  if (!r || r[feature] !== true)
    throw new NetworkError('MAINNET_BLOCKED', `сеть ${netKey} боевая: этот модуль в майнет не выпущен`);
}

// Сумма нового сейфа в боевой сети обязана лежать в пределах лимита. Сеть без
// записанного лимита сейф не получает вовсе: «лимит не задан» не значит «без лимита».
function assertVaultAmount(netKey, amountSats, release = MAINNET_RELEASE) {
  const card = NETWORKS[netKey];
  if (!card) throw new NetworkError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (card.chain !== 'main') return;
  const r = release[netKey];
  if (!r || typeof r.vaultMinSats !== 'bigint' || typeof r.vaultCapSats !== 'bigint')
    throw new NetworkError('NO_VAULT_LIMIT', `для боевой сети ${netKey} не задан лимит вклада: без лимита сейф не создаётся`);
  const a = BigInt(amountSats);
  const coin = (v) => { const t = v.toString().padStart(9, '0'); return `${t.slice(0, -8)}.${t.slice(-8)}`; };
  if (a < r.vaultMinSats)
    throw new NetworkError('VAULT_TOO_SMALL',
      `сумма сейфа ${coin(a)} ${card.ticker} меньше наименьшей ${coin(r.vaultMinSats)}: комиссии переходов съедят заметную часть`);
  if (a > r.vaultCapSats)
    throw new NetworkError('VAULT_CAP',
      `сумма сейфа ${coin(a)} ${card.ticker} больше лимита ${coin(r.vaultCapSats)} на один сейф. ` +
      'Лимит стоит потому, что проект новый: это наибольшее, чем стоит рисковать в одном сейфе');
}

module.exports = { NETWORKS, normalizeAddress, assertNodeNetwork, MAINNET_RELEASE, assertMainnetOpen, assertVaultAmount, LEVEL_DAYS, levelsFor, blocksForDays, requireFullSupport, capabilityOf, releasedMainnets, NetworkError };
