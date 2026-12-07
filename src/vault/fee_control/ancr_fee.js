// ОПЛАТА БЫСТРОГО ВЫВОДА В ANCR (REPORT_32).
//
// Что это. Обычный вывод из сейфа (ключи main и пульт, через N блоков) — платный:
// человек переводит ANCR на адрес проекта. Медленный вывод (один main, через P
// блоков), отмена, сторож и восстановление — бесплатны всегда. Оплата покупает
// время, а не доступ к деньгам: если Ethereum недоступен или ANCR нет, деньги
// выводятся медленным путём.
//
// Чего это НЕ делает — честно. Биткоин-скрипт не умеет проверить оплату на
// Ethereum. Требует её только наша программа; человек со своей фразой может
// вывести деньги сторонней программой без оплаты. Это следствие
// некастодиальности, и архитектурная записка № 1 это признаёт.
//
// Безопасность сейфа от Ethereum не зависит: этот модуль не трогает ни скрипт,
// ни переходы, ни отмены, ни сторожа. Он отвечает на один вопрос: «оплачен ли
// быстрый вывод ЭТОГО сейфа».
//
// ПРИВЯЗКА К ОПЕРАЦИИ. Вывод из сейфа всегда полный, поэтому сейф выводится один
// раз за жизнь. Идентификатор операции — это сейф:
//   opId = sha256("anchorvault:fee:v1:" + нулевой блок сети + ":" + txid:vout пополнения)
// Оплата за один сейф не подходит другому; повтор для того же сейфа безвреден —
// второй раз его не вывести; сеть входит в opId. Отмена чужого вывода переносит
// деньги на следующий уровень цепочки, но сейф тот же — платить второй раз не нужно.
//
// ГДЕ ЛЕЖИТ ОПЛАТА. Обычный перевод ANCR (transfer) на адрес проекта, к данным
// которого дописаны 32 байта opId. Токен — стандартный ERC-20 OpenZeppelin, лишние
// байты после аргументов он не читает; мы их читаем. Нового контракта нет.

const { sha256 } = require('@noble/hashes/sha2.js');
const { keccak_256 } = require('@noble/hashes/sha3.js');
const { hex } = require('@scure/base');
const btc = require('@scure/btc-signer');
const { NETWORKS, normalizeAddress } = require('../network_rules/networks.js');
const { dustThresholdFor } = require('../covenant/transitions.js');

class FeeError extends Error {
  constructor(code, msg) { super(msg); this.name = 'FeeError'; this.code = code; }
}

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

// ПОЛИТИКА ОПЛАТЫ — одно место, замороженное, правится только файлом.
//
// ТРИ РЕЖИМА (mode):
//   off   — быстрый вывод бесплатный;
//   coin  — комиссия в САМОЙ МОНЕТЕ сети (BTC, LTC): отдельный выход той же
//           транзакции быстрого вывода на адрес проекта. Нужен, пока ANCR не
//           торгуется: проект копит на листинг. Ethereum не участвует вовсе;
//   ancr  — комиссия переводом ANCR (ниже), после листинга.
// Ставка в обоих платных режимах одна — feeBps от суммы сейфа (0,5 %).
// Медленный вывод, отмена, сторож и восстановление бесплатны во ВСЕХ режимах.
//
// ТАРИФ — то же правило, что у вывода в ETH-контракте: 0,5 % от суммы
// (WITHDRAW_FEE_BPS = 50 в AnchorVaultCoin.sol), только платится в ANCR:
//   тариф = max(minFee, ⌈ сумма сейфа в сат × feeBps / 10 000 × ancrPerBtc / 10⁸ ⌉)
// где ancrPerBtc — сколько единиц ANCR (18 знаков) стоит 1 BTC. Сумма сейфа
// берётся из паспорта, поэтому тариф известен сразу при создании сейфа и не
// меняется. Фиксированный тариф задаётся так же: feeBps = 0, minFee = сумма.
//
// Курс ANCR к BTC и адрес проекта — решение владельца проекта: курс задаётся
// кнопкой (фиксированный) или берётся с рынка (FEE_SWITCH_AUTO, market.js). В
// таблице его нет (REPORT_32 §7). Пока они не заданы, требование
// выключено и включить его нельзя: проверка ниже откажет, а не «пропустит
// бесплатно молча».
// Адреса токена — из README anchor-vault-v45 (боевая сеть, исходник проверен на
// Etherscan) (Sepolia).
//
// БЕЗ СЕРВЕРА. Ставка, адрес проекта для комиссии в монете и потолок — здесь, в
// открытом коде, одинаковы для всех; сайт или сервер проекта программа не
// спрашивает. Единственное, что меняется без новой версии, — переключатель
// UTXO ⇄ ANCR (ниже, livePolicy): его держит Creator ETH-контракта, и живёт он в
// самом Ethereum, а не на сайте.
// Потолок ставки — FEE_BPS_CEILING (0,5 %, правило ETH-контракта): случайная
// правка таблицы выше него не пройдёт проверку политики.
// ethVault — контракт сейфов в Ethereum, чей creator() держит переключатель.
const FEE_BPS_CEILING = 50;
const FEE_POLICY = deepFreeze({
  // Адрес проекта для комиссии в BTC — кошелёк Creator (прислан 18.11.2026, фраза у
  // него на бумаге). Действует, только когда сейфы в основной сети открыты
  // (MAINNET_RELEASE['btc-mainnet'].vault).
  'btc-mainnet': { mode: 'coin', coinFeeAddress: 'bc1qjamr88znmhgpfgcnl9asa7krnauenhr90uv4zc', ethChainId: 1, ancrToken: '0x52fbd42e9c9cbd3e1ced969ee4245c0e6ed9219b',
                   ethVault: '0xac362d7bfce7a4475873c37a0a96f2ce5c00e929',
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 12,
                   // контракт сейфов (README anchor-vault-v45) — см. FEE_ADDRESS_FORBIDDEN ниже
                   forbiddenFeeAddresses: ['0xac362d7bfce7a4475873c37a0a96f2ce5c00e929'] },
  // Тестовая сеть: комиссия в монете на адрес кошелька репетиции (rehearsal) на
  // узле signet владельца — монеты signet ничего не стоят.
  'btc-signet':  { mode: 'coin', coinFeeAddress: 'tb1qvuj08zmnsve6hdpcgx6gm3elr9jg0rzjmzz6gz', ethChainId: 11155111,
                   ancrToken: '0x6a837125eeb63cc4d3d38e93e2adcd30a2603cf7', ethVault: '0x8e1f46fc913c4928303bbceb92ccb7c54cd95ba4',
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 3,
                   // контракт сейфов в Sepolia
                   forbiddenFeeAddresses: ['0x8e1f46fc913c4928303bbceb92ccb7c54cd95ba4'] },
  'btc-regtest': { mode: 'off', coinFeeAddress: null, ethChainId: 11155111, ancrToken: '0x6a837125eeb63cc4d3d38e93e2adcd30a2603cf7',
                   ethVault: null,
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 1,
                   forbiddenFeeAddresses: [] },
  // Litecoin — те же правила. Адрес проекта в LTC — кошелёк Creator (та же фраза,
  // что у BTC-адреса выше; прислан 18.11.2026). Действует, только когда сейфы
  // Litecoin в основной сети открыты.
  // ancrPerBtc для Litecoin — курс за 1 LTC (имя поля общее: «за 1 монету сети»).
  'ltc-mainnet': { mode: 'coin', coinFeeAddress: 'ltc1qudhplruxm7kcry77p2kfgn043kcup9nwp4ukvf', ethChainId: 1, ancrToken: '0x52fbd42e9c9cbd3e1ced969ee4245c0e6ed9219b',
                   ethVault: '0xac362d7bfce7a4475873c37a0a96f2ce5c00e929',
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 12,
                   forbiddenFeeAddresses: ['0xac362d7bfce7a4475873c37a0a96f2ce5c00e929'] },
  'ltc-testnet4': { mode: 'off', coinFeeAddress: null, ethChainId: 11155111, ancrToken: '0x6a837125eeb63cc4d3d38e93e2adcd30a2603cf7',
                   ethVault: '0x8e1f46fc913c4928303bbceb92ccb7c54cd95ba4',
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 3,
                   forbiddenFeeAddresses: ['0x8e1f46fc913c4928303bbceb92ccb7c54cd95ba4'] },
  'ltc-regtest': { mode: 'off', coinFeeAddress: null, ethChainId: 11155111, ancrToken: '0x6a837125eeb63cc4d3d38e93e2adcd30a2603cf7',
                   ethVault: null,
                   feeAddress: null, feeBps: 50, ancrPerBtc: null, minFee: 0n, minConfirmations: 1,
                   forbiddenFeeAddresses: [] },
});

const TRANSFER_SELECTOR = 'a9059cbb';                       // transfer(address,uint256)
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';  // Transfer(address,address,uint256)
const ADDR = /^0x[0-9a-f]{40}$/;
const TXHASH = /^0x[0-9a-f]{64}$/;

// Идентификатор операции «вывод из этого сейфа».
function feeOpId(bundle) {
  if (!bundle || !bundle.netKey || !bundle.funding) throw new FeeError('BAD_BUNDLE', 'нет паспорта сейфа: идентификатор оплаты не из чего считать');
  const card = NETWORKS[bundle.netKey];
  if (!card || !card.genesis) throw new FeeError('UNKNOWN_NETWORK', `для сети ${bundle.netKey} не записан нулевой блок`);
  const { txid, vout } = bundle.funding;
  if (!/^[0-9a-f]{64}$/.test(String(txid)) || !Number.isInteger(vout) || vout < 0)
    throw new FeeError('BAD_BUNDLE', 'в паспорте нет корректного выхода пополнения');
  return hex.encode(sha256(new TextEncoder().encode(`anchorvault:fee:v1:${card.genesis}:${txid}:${vout}`)));
}

// Политика сети: какой режим и с какими параметрами. null — комиссии нет.
// Включённая политика без адреса или тарифа — ошибка настройки, а не «бесплатно».
function policyFor(netKey, policy = FEE_POLICY) {
  const p = policy[netKey];
  if (!p || p.mode === 'off' || p.mode === undefined) return null;
  if (p.mode !== 'coin' && p.mode !== 'ancr')
    throw new FeeError('FEE_POLICY_INCOMPLETE', `неизвестный режим комиссии «${p.mode}»`);
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > FEE_BPS_CEILING)
    throw new FeeError('FEE_POLICY_INCOMPLETE', `ставка ${p.feeBps} б.п. вне допустимого`);
  if (p.mode === 'coin') return coinPolicy(netKey, p);
  const tariffSet = Number.isInteger(p.feeBps) && p.feeBps >= 0 && p.feeBps <= 10000
    && typeof p.minFee === 'bigint' && p.minFee >= 0n
    && (p.ancrPerBtc === null || (typeof p.ancrPerBtc === 'bigint' && p.ancrPerBtc >= 0n))
    && ((p.feeBps > 0 && typeof p.ancrPerBtc === 'bigint' && p.ancrPerBtc > 0n) || p.minFee > 0n);
  if (!tariffSet || !ADDR.test(String(p.feeAddress || '')) || !ADDR.test(String(p.ancrToken || ''))
      || !Number.isInteger(p.ethChainId) || !Number.isInteger(p.minConfirmations) || p.minConfirmations < 1)
    throw new FeeError('FEE_POLICY_INCOMPLETE',
      `оплата для ${netKey} включена, но не задан тариф (курс ANCR или минимум), адрес проекта, токен, сеть Ethereum или число подтверждений`);
  // АДРЕС ПРИЁМА НЕ МОЖЕТ БЫТЬ КОНТРАКТОМ. ANCR, отправленный прямо на контракт
  // сейфов, не попадает ни в один пул, а rescueERC20 для ANCR запрещён
  // (wasSupported) — монеты застревают навсегда. На сам токен — то же самое.
  const fee = String(p.feeAddress).toLowerCase();
  if (fee === String(p.ancrToken).toLowerCase() || (p.forbiddenFeeAddresses || []).map(a => String(a).toLowerCase()).includes(fee))
    throw new FeeError('FEE_ADDRESS_FORBIDDEN', 'адрес приёма — контракт сейфов или сам токен: ANCR там застрянет навсегда. Нужен кошелёк проекта');
  return p;
}

// РЕЖИМ «В МОНЕТЕ»: адрес проекта обязан разбираться В ЭТОЙ сети и собираться
// обратно в ту же строку — иначе комиссия уйдёт в пустоту или в другую сеть.
function coinPolicy(netKey, p) {
  const card = NETWORKS[netKey];
  if (!card) throw new FeeError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (!(p.feeBps > 0)) throw new FeeError('FEE_POLICY_INCOMPLETE', 'комиссия в монете включена со ставкой 0');
  const a = normalizeAddress(p.coinFeeAddress, card);
  let script;
  try { script = btc.OutScript.encode(btc.Address(card).decode(a)); }
  catch { throw new FeeError('BAD_COIN_FEE_ADDRESS', `адрес проекта «${p.coinFeeAddress}» не разбирается в сети ${netKey}`); }
  // Запасной рубеж: с нынешней библиотекой чужой адрес отвергается уже при разборе
  // (проверено перебором: v1 через bech32, v0 через bech32m, чужие префиксы base58),
  // и до этой строки не доходит. Стоит на случай, если разбор однажды станет мягче.
  if (btc.Address(card).encode(btc.OutScript.decode(script)) !== a)
    throw new FeeError('BAD_COIN_FEE_ADDRESS', 'адрес проекта не совпадает после обратной сборки');
  return { ...p, coinFeeAddress: a, coinFeeScript: hex.encode(script) };
}

// Комиссия в монете для ЭТОГО сейфа: ⌈ сумма сейфа × feeBps / 10 000 ⌉, но не
// меньше порога пыли для адреса проекта (пылевой выход сеть не примет, и вывод
// не ушёл бы вовсе). Сумма — из паспорта: комиссия известна заранее.
function coinFeeForVault(bundle, p) {
  const sats = BigInt(bundle && bundle.funding ? bundle.funding.amount : NaN);
  if (sats <= 0n) throw new FeeError('BAD_BUNDLE', 'в паспорте нет суммы пополнения: комиссию не из чего считать');
  const pct = (sats * BigInt(p.feeBps) + 9999n) / 10000n;
  const dust = dustThresholdFor(hex.decode(p.coinFeeScript), bundle.netKey);
  return { address: p.coinFeeAddress, script: p.coinFeeScript, amount: pct > dust ? pct : dust };
}

// Тариф быстрого вывода ЭТОГО сейфа, в единицах ANCR (18 знаков). Округление —
// вверх: недоплата на долю единицы не должна открывать вывод.
function feeForVault(bundle, p) {
  const sats = BigInt(bundle && bundle.funding ? bundle.funding.amount : NaN);
  if (sats <= 0n) throw new FeeError('BAD_BUNDLE', 'в паспорте нет суммы пополнения: тариф не из чего считать');
  const rate = typeof p.ancrPerBtc === 'bigint' ? p.ancrPerBtc : 0n;
  const num = sats * BigInt(p.feeBps) * rate, den = 10000n * 100000000n;
  const pct = (num + den - 1n) / den;
  return pct > p.minFee ? pct : p.minFee;
}

const word = (hex64) => hex64.toLowerCase();
const strip0x = (s) => String(s || '').toLowerCase().replace(/^0x/, '');

// Проверка оплаты по хэшу транзакции Ethereum. ethRpc(method, params) — узел
// Ethereum владельца. Возвращает { amount, from, block, confirmations }.
async function verifyFeePayment({ ethRpc, txHash, opId, policy }) {
  if (typeof ethRpc !== 'function') throw new FeeError('NO_ETH_RPC', 'не задан узел Ethereum для проверки оплаты');
  const h = String(txHash || '').toLowerCase();
  if (!TXHASH.test(h)) throw new FeeError('BAD_FEE_TX', 'хэш транзакции оплаты: ожидались 0x и 64 шестнадцатеричных знака');
  if (!/^[0-9a-f]{64}$/.test(String(opId))) throw new FeeError('BAD_OP_ID', 'идентификатор операции не тот');
  const ask = async (m, p) => {
    try { return await ethRpc(m, p); }
    catch (e) { throw new FeeError('ETH_RPC_FAILED', `узел Ethereum не ответил на ${m}: ${e.message}`); }
  };

  const chainId = await ask('eth_chainId', []);
  if (Number(BigInt(chainId)) !== policy.ethChainId)
    throw new FeeError('WRONG_ETH_CHAIN', `узел Ethereum в сети ${BigInt(chainId)}, а оплата принимается в сети ${policy.ethChainId}`);

  const tx = await ask('eth_getTransactionByHash', [h]);
  if (!tx || typeof tx !== 'object') throw new FeeError('FEE_TX_NOT_FOUND', `транзакция оплаты ${h} узлу Ethereum неизвестна`);
  if (String(tx.hash || '').toLowerCase() !== h) throw new FeeError('BAD_ETH_REPLY', 'узел Ethereum вернул не ту транзакцию');
  // Оплата — прямой перевод ANCR, а не вызов чужого контракта: только так opId
  // однозначно лежит в данных транзакции.
  if (strip0x(tx.to) !== strip0x(policy.ancrToken))
    throw new FeeError('NOT_ANCR_TRANSFER', 'транзакция оплаты адресована не контракту ANCR (нужен прямой перевод из обычного кошелька)');
  const input = strip0x(tx.input);
  if (input.length !== 8 + 64 * 3 || input.slice(0, 8) !== TRANSFER_SELECTOR)
    throw new FeeError('NOT_ANCR_TRANSFER', 'данные транзакции — не перевод ANCR с идентификатором операции');
  const wTo = input.slice(8, 72), wAmount = input.slice(72, 136), wOp = input.slice(136, 200);
  if (wTo.slice(0, 24) !== '0'.repeat(24) || wTo.slice(24) !== strip0x(policy.feeAddress))
    throw new FeeError('WRONG_FEE_ADDRESS', 'ANCR переведён не на адрес проекта');
  const amount = BigInt('0x' + wAmount);
  if (amount < policy.amount)
    throw new FeeError('FEE_TOO_LOW', `переведено ${amount} единиц ANCR, нужно не меньше ${policy.amount}`);
  if (word(wOp) !== word(opId))
    throw new FeeError('WRONG_OP_ID', 'оплата сделана за ДРУГОЙ сейф: идентификатор операции в переводе не совпадает');

  const rc = await ask('eth_getTransactionReceipt', [h]);
  if (!rc || typeof rc !== 'object' || rc.blockNumber == null)
    throw new FeeError('FEE_TX_PENDING', 'транзакция оплаты ещё не в блоке');
  if (String(rc.transactionHash || '').toLowerCase() !== h) throw new FeeError('BAD_ETH_REPLY', 'узел Ethereum вернул чек другой транзакции');
  if (String(rc.status) !== '0x1') throw new FeeError('FEE_TX_FAILED', 'транзакция оплаты в блоке, но не выполнилась (status 0)');
  // Перевод подтверждается СОБЫТИЕМ токена, а не только данными вызова: данные
  // говорят, что просили, событие — что произошло.
  const pad = (a) => '0x' + '0'.repeat(24) + strip0x(a);
  const ok = (rc.logs || []).some(l => l && strip0x(l.address) === strip0x(policy.ancrToken)
    && Array.isArray(l.topics) && l.topics.length === 3
    && String(l.topics[0]).toLowerCase() === TRANSFER_TOPIC
    && String(l.topics[1]).toLowerCase() === pad(tx.from)
    && String(l.topics[2]).toLowerCase() === pad(policy.feeAddress)
    && /^0x[0-9a-fA-F]{1,64}$/.test(String(l.data)) && BigInt(l.data) >= policy.amount
    // Засчитывается сумма из данных вызова (доплаты складываются) — событие
    // обязано показать не меньше неё, а не только минимум политики.
    && BigInt(l.data) >= amount);
  if (!ok) throw new FeeError('NO_TRANSFER_EVENT', 'в чеке транзакции нет события перевода ANCR на адрес проекта');

  const tip = BigInt(await ask('eth_blockNumber', []));
  const block = BigInt(rc.blockNumber);
  const confirmations = tip >= block ? Number(tip - block + 1n) : 0;
  if (confirmations < policy.minConfirmations)
    throw new FeeError('FEE_TX_UNCONFIRMED', `у оплаты ${confirmations} подтверждений, нужно ${policy.minConfirmations}`);
  return { amount, from: String(tx.from).toLowerCase(), block: Number(block), confirmations };
}

// Хэши оплаты: один или несколько через запятую. Несколько — это доплата:
// курс по рынку мог уйти между оплатой и finish, и разницу человек доплачивает
// вторым переводом с тем же идентификатором, а не платит всё заново.
const MAX_FEE_TXS = 8;
function feeTxList(txHash) {
  const list = (Array.isArray(txHash) ? txHash : String(txHash).split(','))
    .map(x => String(x).trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.length > MAX_FEE_TXS)
    throw new FeeError('BAD_FEE_TX', `хэшей оплаты должно быть от 1 до ${MAX_FEE_TXS}`);
  // Один перевод, названный дважды, засчитался бы дважды.
  if (new Set(list).size !== list.length) throw new FeeError('BAD_FEE_TX', 'один и тот же перевод оплаты указан дважды');
  return list;
}

// Решение для команды вывода. Платный — только обычный путь; медленный путь
// бесплатен всегда, и это не настройка, а правило.
// acceptedBefore — сумма, которую эта же команда уже приняла раньше для этого
// сейфа (записка рядом с сейфом): повторный finish после сдвига курса не
// требует доплаты за то, что уже было засчитано.
async function assertFastWithdrawPaid({ bundle, path, txHash, ethRpc, policy = FEE_POLICY, acceptedBefore = null }) {
  if (path !== 'normal') return { required: false, reason: 'медленный путь бесплатен' };
  const p = policyFor(bundle.netKey, policy);
  if (!p) return { required: false, reason: 'оплата в этой сети не требуется' };
  const T = String(bundle.netKey).split('-')[0].toUpperCase();
  // В монете оплата — часть самой транзакции вывода: вызывающий обязан добавить
  // этот выход, и команда вывода сверяет его по байтам перед отправкой.
  if (p.mode === 'coin') {
    // Человек уже заплатил в ANCR, а комиссия сейчас берётся в монете (курс по
    // рынку не получен или Creator переключил обратно). Молча добавить ещё и
    // выход в монете — значит взять комиссию дважды. Останавливаемся и говорим.
    if (txHash)
      throw new FeeError('FEE_TX_NOT_APPLICABLE',
        `передана оплата в ANCR (--fee-tx), но сейчас комиссия быстрого вывода берётся в ${T}, и оплата в ANCR не засчитывается. ` +
        'Вывод остановлен, чтобы комиссия не была взята дважды. Варианты: повторить finish позже — когда комиссия снова будет в ANCR, ' +
        `оплата засчитается; убрать --fee-tx — тогда 0,5 % возьмётся в ${T}, а ANCR не вернётся; --path deviceLoss — бесплатно, но дольше`);
    return { required: true, mode: 'coin', output: coinFeeForVault(bundle, p) };
  }
  const amount = feeForVault(bundle, p);
  // КУРС ПО РЫНКУ. Человек платит по курсу, который увидел (fee-id), а finish
  // считает курс заново — рынок за это время мог сдвинуться. Поэтому в режиме
  // auto принимается оплата не меньше (100 − AUTO_TOLERANCE_PCT) % тарифа,
  // с округлением вверх. Фиксированный курс не движется — там строго тариф.
  const accept = p.auto === true ? (amount * BigInt(100 - AUTO_TOLERANCE_PCT) + 99n) / 100n : amount;
  const rateNote = p.auto === true && p.market ? ` (курс по рынку: 1 ${T} = $${p.market.coinUsd}, 1 ANCR = $${p.market.ancrUsd})` : '';
  if (!txHash)
    throw new FeeError('FEE_REQUIRED',
      `быстрый вывод платный: переведите ${formatAncr(amount)} ANCR${rateNote} на ${p.feeAddress} с идентификатором ${feeOpId(bundle)} ` +
      'и передайте хэш перевода (--fee-tx); проще всего — кнопкой «Оплатить быстрый вывод в ANCR» в пульте. ' +
      'Бесплатно — медленный путь: --path deviceLoss');
  const before = acceptedBefore === null || acceptedBefore === undefined ? null : BigInt(acceptedBefore);
  const need = before !== null && before > 0n && before < accept ? before : accept;
  const txs = feeTxList(txHash);
  // Каждый перевод проверяется целиком (токен, получатель, идентификатор сейфа,
  // событие, подтверждения); суммы складываются.
  let total = 0n, confirmations = Infinity;
  const payments = [];
  for (const h of txs) {
    const r = await verifyFeePayment({ ethRpc, txHash: h, opId: feeOpId(bundle), policy: { ...p, amount: 1n } });
    total += r.amount;
    confirmations = Math.min(confirmations, r.confirmations);
    payments.push({ txHash: h, ...r });
  }
  if (total < need)
    throw new FeeError('FEE_TOO_LOW',
      `переведено ${formatAncr(total)} ANCR${txs.length > 1 ? ` (переводов: ${txs.length})` : ''}, нужно не меньше ${formatAncr(need)}. ` +
      `Доплатите ${formatAncr(need - total)} ANCR ещё одним переводом с тем же идентификатором и передайте все хэши через запятую: ` +
      `--fee-tx ${txs.join(',')},<хэш доплаты>`);
  return { required: true, mode: 'ancr', tariff: amount, accepted: need, auto: p.auto === true,
           amount: total, txs, payments, confirmations, from: payments[0].from, block: payments[0].block };
}

// 18 знаков ANCR → человеческая запись без потери точности.
function formatAncr(units) {
  const s = BigInt(units).toString().padStart(19, '0');
  const frac = s.slice(-18).replace(/0+$/, '');
  return s.slice(0, -18) + (frac ? '.' + frac : '');
}

// ── ПЕРЕКЛЮЧАТЕЛЬ UTXO ⇄ ANCR (кнопка в панели «Владелец» пульта) ──
//
// До листинга комиссия берётся в самой монете (BTC, LTC), после — в ANCR.
// Переключает её Creator ETH-контракта сейфов — тот же, кто добавляет токены и
// задаёт приветственный бонус, — кнопкой в пульте, без новой версии программы.
//
// Где живёт положение. В самом токене ANCR, в Ethereum: это разрешение
// (allowance), которое Creator выдал адресу-метке монеты (FEE_SWITCH_MARKS):
//   0         — комиссия в монете;
//   1         — комиссия в ANCR по рынку (FEE_SWITCH_AUTO): курс считается в
//               момент команды из цен монеты и ANCR (market.js);
//   больше 1  — комиссия в ANCR по фиксированному курсу: единиц ANCR (18 знаков)
//               за 1 монету. 1 единица (10⁻¹⁸ ANCR) за монету курсом быть не
//               может, поэтому значение 1 свободно под «по рынку».
// У BTC и LTC метки разные: курс у каждой монеты свой. Метка — хеш строки, ключа
// от неё нет ни у кого, поэтому разрешение ничего не позволяет списать. Ни
// сервера, ни нового контракта, ни новых ключей; кто и когда переключал — видно
// всем в Ethereum (событие Approval). Creator берётся из самого контракта
// (creator()): передал роль — передал и кнопку.
//
// Что кнопка может: выбрать монету или ANCR и курс. Чего НЕ может: поднять ставку
// выше 0,5 %, сменить адрес комиссии в монете (он в коде), сделать платным
// медленный вывод, тронуть деньги в сейфах. Оплата в ANCR идёт на адрес Creator.
//
// Нет связи с Ethereum, ответ странный, курс неверный, рынок недоступен или
// подозрителен — комиссия в монете, как до листинга. Отказ в эту сторону меняет
// только валюту оплаты, денег не стоит.
const markOf = (coin) => '0x' + hex.encode(keccak_256(new TextEncoder().encode(`anchorvaultcoin:utxo-fee-switch:v1:${coin}`))).slice(-40);
const FEE_SWITCH_MARKS = Object.freeze({ btc: markOf('btc'), ltc: markOf('ltc') });
// Курс выше этого — не курс, а ошибка (например, «безлимитное» разрешение из
// кошелька): триллион ANCR за 1 монету при выпуске в 2 миллиона.
const FEE_SWITCH_MAX_RATE = 10n ** 30n;
// 1 на переключателе — «по рынку»: курс не хранится, а считается в момент команды.
const FEE_SWITCH_AUTO = 1n;
// Допуск оплаты в режиме «по рынку», в процентах тарифа (см. assertFastWithdrawPaid).
const AUTO_TOLERANCE_PCT = 10;
const CREATOR_SELECTOR = '02d05d3f';                        // creator()
const ALLOWANCE_SELECTOR = 'dd62ed3e';                      // allowance(address,address)

// Положение переключателя для сети: { creator, rate }. Бросает при любой
// странности — решение «тогда в монете» принимает livePolicy.
async function readFeeSwitch({ ethRpc, netKey, base }) {
  const mark = FEE_SWITCH_MARKS[String(netKey).split('-')[0]];
  if (!mark) throw new FeeError('NO_FEE_SWITCH', `для сети ${netKey} переключателя нет`);
  const chainId = await ethRpc('eth_chainId', []);
  if (!/^0x[0-9a-fA-F]{1,16}$/.test(String(chainId)) || BigInt(chainId) !== BigInt(base.ethChainId))
    throw new FeeError('WRONG_ETH_CHAIN', `узел Ethereum в сети ${chainId}, а переключатель — в сети ${base.ethChainId}`);
  const call = async (to, data) => {
    const r = await ethRpc('eth_call', [{ to, data: '0x' + data }, 'latest']);
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(r))) throw new FeeError('BAD_ETH_REPLY', 'узел Ethereum вернул не 32 байта');
    return strip0x(r);
  };
  const w = await call(base.ethVault, CREATOR_SELECTOR);
  if (w.slice(0, 24) !== '0'.repeat(24) || /^0+$/.test(w)) throw new FeeError('BAD_ETH_REPLY', 'creator() вернул не адрес');
  const rate = BigInt('0x' + await call(base.ancrToken, ALLOWANCE_SELECTOR + w + '0'.repeat(24) + mark.slice(2)));
  return { creator: '0x' + w.slice(24), rate };
}

// Политика для команды вывода С УЧЁТОМ переключателя. Возвращает
// { policy, note, switch }: policy — для assertFastWithdrawPaid, note — что
// сказать человеку (или null), switch — прочитанное положение.
// fetchJson — запрос к рыночным сервисам (по умолчанию — настоящий; в тестах — подделка).
async function livePolicy(netKey, { ethRpc, policy = codePolicy(netKey), fetchJson } = {}) {
  const base = policy[netKey];
  if (!base || base.mode !== 'coin' || !base.ethVault) return { policy, note: null, switch: null };
  const inCoin = (why) => ({ policy, note: `комиссия в ${NETWORKS[netKey].ticker}: ${why}`, switch: null });
  if (typeof ethRpc !== 'function') return inCoin('узел Ethereum не задан, переключатель UTXO ⇄ ANCR не прочитан');
  let s;
  try { s = await readFeeSwitch({ ethRpc, netKey, base }); }
  catch (e) { return inCoin(`переключатель UTXO ⇄ ANCR не прочитан (${e.message})`); }
  if (s.rate === 0n) return { policy, note: null, switch: s };
  if (s.rate > FEE_SWITCH_MAX_RATE) return inCoin('курс на переключателе задан неверно');
  let rate = s.rate, auto = {};
  if (s.rate === FEE_SWITCH_AUTO) {
    // Здесь, а не в начале файла: market.js сам берёт отсюда FeeError и потолок.
    const { marketRate } = require('./market.js');
    let m;
    try { m = await marketRate({ coin: String(netKey).split('-')[0], ethChainId: base.ethChainId, ancrToken: base.ancrToken, ethRpc, fetchJson }); }
    catch (e) { return inCoin(`курс по рынку не получен (${e.code ? e.code + ': ' : ''}${e.message})`); }
    rate = m.rate;
    auto = { auto: true, market: { coinUsd: m.coinUsd, ancrUsd: m.ancrUsd, sources: m.sources } };
  }
  const live = { ...policy, [netKey]: { ...base, mode: 'ancr', ancrPerBtc: rate, feeAddress: s.creator, ...auto } };
  try { policyFor(netKey, live); }
  catch (e) { return inCoin(`оплата в ANCR не принята: ${e.message}`); }
  return { policy: live, note: null, switch: s };
}

// Политика для команды вывода. Таблица выше — и только для regtest адрес
// комиссии в монете можно задать переменной AV_REGTEST_COIN_FEE_ADDRESS: так вся
// цепочка проверяется на живом узле. Публичные сети её не читают — условие на
// сеть стоит здесь, а не у вызывающего, и закреплено тестом.
function codePolicy(netKey) {
  const base = FEE_POLICY[netKey], addr = process.env.AV_REGTEST_COIN_FEE_ADDRESS;
  if (base && addr && NETWORKS[netKey] && NETWORKS[netKey].chain === 'regtest')
    return { ...FEE_POLICY, [netKey]: { ...base, mode: 'coin', coinFeeAddress: addr } };
  return FEE_POLICY;
}

module.exports = { MAX_FEE_TXS, feeTxList, FEE_POLICY, FEE_BPS_CEILING, FEE_SWITCH_MARKS, FEE_SWITCH_MAX_RATE, FEE_SWITCH_AUTO, AUTO_TOLERANCE_PCT, codePolicy, livePolicy, readFeeSwitch, feeOpId, policyFor, coinFeeForVault, feeForVault, formatAncr, verifyFeePayment, assertFastWithdrawPaid, FeeError, TRANSFER_TOPIC, TRANSFER_SELECTOR };
