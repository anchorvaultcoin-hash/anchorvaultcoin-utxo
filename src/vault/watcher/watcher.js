// Сторож без ключей.
//
// Что он делает: смотрит на узел, находит уровни цепочки, где переход
// VAULT→UNVAULT опубликован, и если владелец НЕ разрешал этот переход —
// публикует предподписанную отмену из bundle. Больше ничего.
//
// Что у него есть: байты bundle (или ядро резерва), публичный ключ main для
// проверки разрешений, доступ к узлу. Приватных ключей — ноль. Компрометация
// сторожа даёт атакующему ровно то, что даёт любому владельцу bundle:
// возможность опубликовать переход или отмену (griefing, не кража).
//
// Разрешение владельца (audit-poc/d3_watcher.js): подпись ключом main над
// sha256("anchorvault:unvault:<txid>:<vout>") для outpoint'а ТОГО VAULT,
// который владелец собирается анволить. Без разрешения любой анвол считается
// навязанным. Разрешение привязано к outpoint'у: выданное на один уровень
// не годится для другого.
//
// Идемпотентность. Сторож не хранит состояния: каждый обход читает узел заново
// и заново решает. Два и более экземпляра на разных хостах не мешают друг
// другу — отмена одна и та же, узел второй раз её просто не примет
// («txn-already-in-mempool» / «already known»), и это считается успехом.
// Именно поэтому экземпляров должно быть несколько, а не один (см. docs/WATCHER.md).

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const { verifyBundle, anchorKindOf } = require('../covenant/lifecycle.js');
const { anchorFor, extractWithAnchor, HARD, dustThresholdFor } = require('../covenant/transitions.js');
const { NETWORKS } = require('../network_rules/networks.js');
const K = require('../covenant/kinds.js');

class WatcherError extends Error {
  constructor(code, msg) { super(msg); this.name = 'WatcherError'; this.code = code; }
}

// ── разрешение владельца ──
//
// НАХОДКА U-1 (REPORT_23, класс действие без подписи
// второй стороны). Раньше разрешение подписывал ОДИН ключ main. Но Leaf C
// (потеря ПУЛЬТа) тратится после P тоже одним main. Значит атакующий, укравший
// только main, публиковал переход, подписывал разрешение — сторож молчал, —
// и через P забирал средства по Leaf C. Сторож, который защищает ровно от этого
// случая, отключался тем же ключом, от кражи которого защищает.
//
// Теперь разрешение = main И ВТОРАЯ сторона: pult (обычный вывод и так требует
// обоих) ИЛИ revault (владелец, потерявший ПУЛЬТ, достаёт холодный ключ — это
// исключительный случай, и он должен быть неудобным). Одним main разрешение
// не собрать; атакующему с одним main сторож по-прежнему отменяет.
// U-6: в сообщение входит сеть — разрешение для BTC не годится для LTC.
const NOTE_DOMAIN = 'anchorvault:unvault:';
const noteMessage = (txid, vout, netKey) => sha256(new TextEncoder().encode(`${NOTE_DOMAIN}${netKey}:${txid}:${vout}`));
const noteKey = (txid, vout) => `${txid}:${vout}`;

// Подписывает владелец: main обязателен, плюс pult или revault.
function authorizeUnvault({ netKey, txid, vout, mainPriv, pultPriv = null, revaultPriv = null }) {
  if (!netKey) throw new WatcherError('NO_NETWORK', 'разрешение привязано к сети: укажите netKey');
  if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0)
    throw new WatcherError('BAD_OUTPOINT', 'разрешение выдаётся на конкретный outpoint');
  if (!mainPriv) throw new WatcherError('NO_MAIN', 'разрешение без ключа main невозможно');
  if (!pultPriv && !revaultPriv)
    throw new WatcherError('SECOND_KEY_REQUIRED',
      'одного ключа main мало: нужен pult (обычный вывод) или revault (потеря ПУЛЬТа) — см. U-1');
  const msg = noteMessage(txid, vout, netKey);
  const sign = priv => hex.encode(schnorr.sign(msg, priv, randomBytes(32)));
  const note = { netKey, outpoint: noteKey(txid, vout), sigMain: sign(mainPriv) };
  if (pultPriv) note.sigPult = sign(pultPriv);
  if (revaultPriv) note.sigRevault = sign(revaultPriv);
  return note;
}

// keys — {main, pult, revault} в hex: ключи ТОГО уровня, чей переход разрешают (kinds.levelKeys). Подпись разрешения —
// Шнорра в обоих видах сейфа, ей нужна только x-координата ключа.
function verifyUnvaultNote(note, txid, vout, keys, netKey) {
  try {
    if (!note || note.outpoint !== noteKey(txid, vout) || note.netKey !== netKey) return false;
    const msg = noteMessage(txid, vout, netKey);
    const ok = (sig, pub) => !!sig && !!pub && schnorr.verify(hex.decode(sig), msg, hex.decode(K.xOnly(pub)));
    if (!ok(note.sigMain, keys.main)) return false;
    return ok(note.sigPult, keys.pult) || ok(note.sigRevault, keys.revault);
  } catch { return false; }
}

// ── обход ──
// rpc(method, params) — любая функция, говорящая с узлом Bitcoin/Litecoin Core.
// notes — { "<txid>:<vout>": {outpoint, sig} }.
//
// Состояния уровня по данным узла (gettxout с мемпулом):
//   IDLE       VAULT-выход уровня не потрачен — переход не опубликован;
//   UNVAULTED  UNVAULT-выход перехода существует и не потрачен — окно открыто;
//   PASSED     ни того ни другого: уровень пройден (отменён или выведен) или
//              пополнение ещё не пришло — сторожу здесь делать нечего.
// A-3 (REPORT_24): ответ узла — внешний вход, как bundle с диска. gettxout
// обязан вернуть null или объект с целым confirmations и value; иначе это не
// «выход есть», а «узел сломан» — и на этом основании отмену публиковать нельзя
// (ложное срабатывание = griefing владельца и трата UTXO сторожа).
function txoutOrThrow(v, what) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v) || !Number.isInteger(v.confirmations) || v.confirmations < 0 || typeof v.value !== 'number')
    throw new WatcherError('BAD_NODE_REPLY', `${what}: узел вернул не gettxout-объект`);
  return v;
}
async function inspectLevel(rpc, L) {
  const unvaultOut = txoutOrThrow(await rpc('gettxout', [L.transition.txid, 0, true]), `UNVAULT ${L.transition.txid.slice(0, 12)}`);
  if (unvaultOut) return { state: 'UNVAULTED', confirmations: unvaultOut.confirmations };
  const vaultOut = txoutOrThrow(await rpc('gettxout', [L.from.txid, L.from.vout, true]), `VAULT ${L.from.txid.slice(0, 12)}`);
  if (vaultOut) return { state: 'IDLE', confirmations: vaultOut.confirmations };
  return { state: 'PASSED' };
}

// AV-03 (второе мнение): один узел — один источник правды, и он может врать
// СОГЛАСОВАННО (eclipse, подменённый RPC-прокси): «UNVAULT-выхода нет, VAULT
// на месте» — и сторож молчит, пока окно N истекает. A-3 ловит только мусор
// в ответе, не ложь по форме правильную.
//
// Кворум: узлов несколько, независимых (свой + чужой публичный, разные сети/
// провайдеры). Правило слияния — «самое опасное состояние побеждает»:
// UNVAULTED > IDLE > PASSED. Лживый узел этим правилом может добиться лишь
// безвредной попытки отмены (честные узлы отвергнут её за отсутствием входа),
// но не может СКРЫТЬ переход, который видит хоть один честный. Расхождение
// узлов — само по себе событие в отчёте. Узел недоступен — предупреждение,
// решение принимают оставшиеся; недоступны все — NODE_DOWN.
const RANK = { UNVAULTED: 3, IDLE: 2, PASSED: 1 };
async function inspectLevelQuorum(rpcs, L) {
  const results = await Promise.allSettled(rpcs.map(r => inspectLevel(r, L)));
  const good = results.filter(x => x.status === 'fulfilled').map(x => x.value);
  if (!good.length) throw results[0].reason;
  const best = good.reduce((a, b) => RANK[b.state] > RANK[a.state] ? b : a);
  const states = [...new Set(good.map(x => x.state))];
  // Подтверждения — верхняя медиана тех, кто видит это состояние: одно заниженное или
  // завышенное число ничего не решает.
  const conf = good.filter(x => x.state === best.state && Number.isInteger(x.confirmations)).map(x => x.confirmations).sort((a, b) => b - a);
  const votes = results.map(x => (x.status === 'fulfilled' ? x.value : null));      // по узлам, для выбора уровня
  return { ...best, ...(conf.length ? { confirmations: conf[Math.floor((conf.length - 1) / 2)] } : {}),
           nodes: rpcs.length, nodesDown: results.length - good.length, disagree: states.length > 1 ? states : null, votes };
}

// ГДЕ СЕЙЧАС ДЕНЬГИ — ГОЛОСАМИ УЗЛОВ, А НЕ ПЕРВЫМ «НЕ ПРОЙДЕН».
// Обход останавливался на первом уровне, который хоть один узел назвал непройденным.
// Узел, говорящий «выход VAULT₀ не потрачен» (лжёт или отстал), навсегда держал
// обход на уровне 0: вывод вора на уровне 1 никто не видел, а владелец не мог ни
// начать вывод, ни уйти на резерв. Уровни связаны: выход уровня k существует только
// после отмены на уровне k−1, поэтому слово узла о себе — самый ГЛУБОКИЙ уровень,
// который он видит непройденным. Дальше голоса складываются; при равенстве —
// глубже, затем «вывод открыт».
function locate(perLevel, nodeCount) {
  const tally = new Map();
  for (let n = 0; n < nodeCount; n++) {
    let pos = null;
    for (const { L, votes } of perLevel) { const v = votes[n]; if (v && v.state !== 'PASSED') pos = { level: L.index, state: v.state, conf: v.confirmations }; }
    if (!pos) continue;
    const k = `${pos.level}:${pos.state}`, e = tally.get(k) || { level: pos.level, state: pos.state, votes: 0, confs: [] };
    e.votes++; if (Number.isInteger(pos.conf)) e.confs.push(pos.conf); tally.set(k, e);
  }
  const all = [...tally.values()].sort((a, b) => (b.votes - a.votes) || (b.level - a.level) || (RANK[b.state] - RANK[a.state]));
  if (!all.length) return null;
  const { confs, ...best } = all[0];
  confs.sort((a, b) => b - a);
  return { ...best, confirmations: confs.length ? confs[Math.floor((confs.length - 1) / 2)] : null };
}
// Публикация — во ВСЕ узлы: eclipse скрывает не только правду, но и наши
// транзакции. Успех — если принял хоть один; чтение (getmempoolentry, help) —
// первый ответ, для help предпочтительно узел, знающий команду.
function fanoutRpc(rpcs) {
  if (rpcs.length === 1) return rpcs[0];
  return async (m, p = []) => {
    const rs = await Promise.allSettled(rpcs.map(r => r(m, p)));
    const ok = rs.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (m === 'help') return ok.find(h => typeof h === 'string' && !/unknown command/i.test(h)) ?? ok[0] ?? Promise.reject(rs[0].reason);
    if (m === 'submitpackage') {
      const fine = ok.find(r => r && r['tx-results'] && !Object.values(r['tx-results']).some(x => x.error));
      if (fine) return fine;
    }
    if (ok.length) return ok[0];
    const why = rs.map(x => x.reason);
    if (m !== 'sendrawtransaction') throw why[0];
    // ИЗ ОТКАЗОВ — САМЫЙ СОДЕРЖАТЕЛЬНЫЙ. Наружу шла ошибка первого узла списка, и обрыв связи с ним заслонял
    // остальных: ответ «уже в мемпуле» становился срочной тревогой «сеть отмену не приняла». Порядок: отказ
    // самой сети (его не прикрыть чужим «уже есть») → «уже известна» → что сказал первый.
    const said = (e) => !!e && (e.code === 'REFUSED' || Number.isInteger(e.code)), known = (e) => !!e && ALREADY.test(String(e.message));
    throw why.find(e => said(e) && !known(e)) || why.find(known) || why[0];
  };
}

const ALREADY = /already|txn-already-in-mempool|txn-already-known|already in block chain/i;

// ── разгон отмены (CPFP) ──
// Комиссия отмены зафиксирована на setup и переподписать её нечем. Если сеть
// дороже, чем предполагал setup, отмена ждёт, а окно N идёт. Единственный
// выход — ребёнок, тратящий якорь отмены и UTXO сторожа на комиссию.
//
// feeSource: { txid, vout, amount, priv } — P2WPKH-выход сторожа. Это НЕ ключ
// сейфа: потерять его = потерять комиссионные сатоши, не средства.
//
// Правило REPORT_18 (F2): ребёнок публикуется ВМЕСТЕ с родителем, а не после —
// кто занял якорь первым, тот и задаёт ставку. Где узел умеет submitpackage,
// пара уходит одним вызовом.
// anchorPub — ключ якоря из bundle (сети с ключевым якорем); anchorPriv —
// его приватная половина у сторожа (feeSource.anchorPriv, по умолчанию тот же
// ключ, что у UTXO на комиссию).
// anchorKind — вид якоря ИЗ BUNDLE (R4-06, раунд 4). Брать его из карточки
// сети нельзя: у архивного bundle (R-4) якорь другой, и собранный по карточке
// ребёнок тратит несуществующий выход — а для сетей, где карточка сегодня
// говорит «ключевой», anchorFor вообще откажет (NO_ANCHOR_KEY), и разгон
// отмены у старого сейфа становится невозможен ровно тогда, когда он нужен.
function buildBump({ netKey, L, feeSource, bumpFeeSats, anchorPub = null, anchorKind = null }) {
  const spec = anchorFor(netKey, anchorPub, anchorKind);
  if (!spec || L.cancel.anchorVout == null)
    throw new WatcherError('NO_ANCHOR', `уровень ${L.index}: у отмены нет якоря — разгон невозможен`);
  const net = NETWORKS[netKey];
  const fee = BigInt(bumpFeeSats);
  // ПОТОЛОК РАЗГОНА — ДОЛЯ ОТ СПАСАЕМОЙ СУММЫ, А НЕ ПЛОСКИЕ 100 000 САТ.
  // Здесь стоял HARD.MAX_FEE_SATS — жёсткий потолок обычных денежных путей. Он
  // защищает от опечатки, но здесь заодно ограничивал ЗАЩИТУ сейфа: посчитано на
  // архивном паспорте — отмена 158 вБ со ставкой 15.8 сат/вБ, ребёнок ~330 вБ,
  // значит максимум достижимой ставки ПАКЕТА ≈ 210 сат/вБ. На биткоине ставки
  // поднимались втрое-впятеро выше; в такой момент скупую отмену протолкнуть в
  // блок нечем, и по истечении таймлока выигрывает атакующий — то есть деньги
  // сейфа уходят из-за потолка, заведённого против опечатки.
  // Отличие от обычных путей: разгон платит СВОИМИ монетами сторожа, а спасает
  // сумму сейфа. Поэтому правило берётся то же, что у checkFee, но от спасаемой
  // суммы: не больше 5 % от того, что возвращает отмена, и не меньше прежних
  // 100 000 сат (чтобы маленьким сейфам не стало хуже).
  // Сумму берём из паспорта; её сверяет verifyChain с байтами отмены, а сам
  // paspоrt — verifyBundle до любого разгона. Нет суммы (вызов из теста с
  // минимальным уровнем) — работает прежний плоский потолок.
  const rescued = (L.cancel && L.cancel.amount != null) ? BigInt(L.cancel.amount) : 0n;
  const relative = (rescued * HARD.MAX_FEE_BPS) / 10000n;
  const bumpCap = relative > HARD.MAX_FEE_SATS ? relative : HARD.MAX_FEE_SATS;
  if (fee <= 0n || fee > bumpCap)
    throw new WatcherError('BAD_BUMP_FEE',
      `комиссия разгона ${fee} вне допустимого (потолок ${bumpCap}: ${Number(HARD.MAX_FEE_BPS) / 100}% от спасаемых ${rescued} сат, но не меньше ${HARD.MAX_FEE_SATS})`);
  const pub = secp256k1.getPublicKey(feeSource.priv, true);
  const pay = btc.p2wpkh(pub, net);
  const feeAmount = BigInt(feeSource.amount);
  const back = spec.value + feeAmount - fee;
  // ПОРОГ ПЫЛИ — ПО СЕТИ, А НЕ ВПИСАННЫМ ЧИСЛОМ.
  // Здесь стояло 294n — биткоиновый порог для P2WPKH. Litecoin держит
  // dustRelayFee вдесятеро выше, и настоящий порог там 2940: разгон с выходом,
  // скажем, в 500 сат собирался успешно, а узел отвергал его как пыль. Разгон —
  // это то, чем скупая предподписанная отмена вообще проходит в блок; если он не
  // уходит, отмена остаётся ниже порога мемпула, и по истечении таймлока
  // выигрывает атакующий. Тот же класс, что уже ломал Litecoin на якоре в 330
  // сат (см. DUST_BY_TYPE в transitions.js): вписанная биткоиновая константа
  // вместо общего правила.
  const dust = dustThresholdFor(pay.script, netKey);
  if (back < dust)
    throw new WatcherError('BUMP_DUST',
      `после разгона на выходе сторожа остаётся пыль: ${back} сат при пороге ${dust} для сети ${netKey}`);
  const child = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  child.addInput({ txid: hex.decode(L.cancel.txid), index: L.cancel.anchorVout,
                   witnessUtxo: { script: spec.script, amount: spec.value }, sequence: 0xfffffffd });
  child.addInput({ txid: hex.decode(feeSource.txid), index: feeSource.vout,
                   witnessUtxo: { script: pay.script, amount: feeAmount }, sequence: 0xfffffffd });
  child.addOutput({ script: pay.script, amount: back });
  child.signIdx(feeSource.priv, 1);
  child.finalizeIdx(1);
  const raw = extractWithAnchor(child, 0, netKey,
    spec.keyed ? { anchorPub, anchorPriv: feeSource.anchorPriv || feeSource.priv, anchorKind } : { anchorKind });
  return { raw, txid: child.id, back, changeVout: 0 };
}

async function nodeHasPackages(rpc) {
  try { const h = await rpc('help', ['submitpackage']); return typeof h === 'string' && !/unknown command/i.test(h); }
  catch { return false; }
}

// AV-R2-06 (второе мнение, раунд 2): fanoutRpc для sendrawtransaction/
// submitpackage считает успехом ответ ХОТЯ БЫ ОДНОГО узла — этого достаточно,
// чтобы честно РАЗОСЛАТЬ (eclipse не должен скрыть саму попытку публикации),
// но не достаточно, чтобы УТВЕРЖДАТЬ «сеть приняла». Скомпрометированный RPC
// может вернуть правдоподобный txid, ничего не ретранслируя, пока честный
// узел параллельно отклоняет ту же транзакцию по policy — тогда сторож
// репортует cancel-published, хотя отмены на честном узле нет. Опрашивает
// КАЖДЫЙ узел НАПРЯМУЮ (не через «первый успешный» fanout, который в этой
// же проверке даст соврать тому же узлу второй раз).
async function confirmInMempool(nodes, txid) {
  const check = async (r) => {
    try { await r('getmempoolentry', [txid]); return true; }
    catch {
      try { const raw = await r('getrawtransaction', [txid]); return !!raw; }
      catch { return false; }
    }
  };
  const results = await Promise.allSettled(nodes.map(check));
  const confirmed = results.filter(x => x.status === 'fulfilled' && x.value === true).length;
  const reachable = results.filter(x => x.status === 'fulfilled').length;
  return { confirmed, reachable, total: nodes.length };
}

// Что каждый узел говорит о якорном выходе отмены. Три ответа, не два:
//   spent   — узел знает отмену, и её якорь уже потрачен (ребёнок есть);
//   free    — узел знает отмену, якорь свободен;
//   unknown — узел отмены не знает или не ответил: его слово о якоре не значит
//             ничего, потому что gettxout на неизвестную транзакцию тоже даёт null.
async function anchorVotes(nodes, txid, vout) {
  const ask = async (r) => {
    let knows = false;
    try { await r('getmempoolentry', [txid]); knows = true; }
    catch { try { knows = !!(await r('getrawtransaction', [txid])); } catch { knows = false; } }
    if (!knows) return 'unknown';
    let out;
    try { out = await r('gettxout', [txid, vout, true]); } catch { return 'unknown'; }
    if (out === null || out === undefined) return 'spent';
    return typeof out === 'object' ? 'free' : 'unknown';
  };
  const votes = await Promise.all(nodes.map(ask));
  return { spent: votes.filter(v => v === 'spent').length, free: votes.filter(v => v === 'free').length,
           unknown: votes.filter(v => v === 'unknown').length };
}

// НАХОДКА U-11 (REPORT_23, «истощение сторожа» из Revault). Правило: ОТМЕНА
// ПУБЛИКУЕТСЯ ВСЕГДА, разгон — если получится. Раньше сбой сборки ребёнка
// (UTXO на комиссию пуст, потрачен предыдущим разгоном, пыль) или отказ
// пакета валил всю функцию ДО отправки отмены — атакующий, запустивший много
// переходов, истощал UTXO сторожа и на очередном сейфе получал не «нет
// разгона», а «нет отмены». Теперь ошибка разгона — строка в отчёте, не
// исключение; feeSource может быть функцией, выдающей свежий UTXO на каждый
// разгон (см. walletFeeSource).
// nodes — те же независимые узлы, что и в inspectLevelQuorum (AV-03); если
// их больше одного, «опубликовано» подтверждается независимым опросом
// (AV-R2-06), а не ответом одного узла из fanoutRpc(rpc).
async function publishCancel(rpc, L, { netKey, feeSource = null, bumpFeeSats = 0n, anchorPub = null, anchorKind = null, nodes = null, rebump = false, what = 'отмена' } = {}) {
  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-11). Здесь стоял `rpc('getmempoolentry')` через
  // fanoutRpc — то есть «первый узел, который ответил успехом». Один лгущий или
  // скомпрометированный RPC, отвечающий «отмена уже в мемпуле», ПОДАВЛЯЛ
  // публикацию отмены: сторож пропускал sendrawtransaction и отчитывался
  // «cancel-already-published», хотя на честных узлах отмены нет. Это тот же
  // класс, что AV-03 (чтение состояния) и AV-R2-06 (подтверждение публикации),
  // только на третьем чтении, которое тогда не закрыли. Теперь «уже в мемпуле»
  // требует независимого подтверждения ДВУХ узлов; с одним узлом (режим
  // совместимости) поведение прежнее — подтверждать больше нечем.
  const seen = nodes && nodes.length ? await confirmInMempool(nodes, L.cancel.txid) : { confirmed: 0, reachable: 0, total: 0 };
  // ПОДАВИТЬ ПУБЛИКАЦИЮ МОЖЕТ ТОЛЬКО СОГЛАСИЕ ДВУХ РАЗНЫХ УЗЛОВ — И ТОЧКА.
  // Здесь стояло `seen.reachable <= 1 ? seen.confirmed === 1 : seen.confirmed >= 2`:
  // с одним узлом его собственного слова «отмена уже в мемпуле» хватало, чтобы
  // отмену НЕ публиковать. Это противоречит правилу самого модуля (U-11):
  // «ОТМЕНА ПУБЛИКУЕТСЯ ВСЕГДА, разгон — если получится», и оставляло P-11
  // открытым в режиме одного узла: один лгущий или затмённый RPC подавлял
  // единственную защиту сейфа, а проверить его слово было нечем.
  // Снять запрет ничего не стоит: если отмена ДЕЙСТВИТЕЛЬНО в мемпуле, узел
  // ответит «уже известна», и этот ответ обрабатывается ниже (ALREADY) — отчёт
  // выходит тот же самый `already: true`. Цена — одно лишнее обращение к узлу.
  // Плата за прежнее поведение — сейф. Поэтому: меньше двух подтверждений от
  // РАЗНЫХ узлов (повторы в списке склеены выше) — публикуем.
  const already = seen.confirmed >= 2;

  // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-05, класс U-11 «истощение сторожа»). Выход на
  // комиссию берётся из пула ДО публикации, а ротатор помечал его
  // израсходованным безусловно. Ложный UNVAULTED (лгущий или затмённый узел —
  // по правилу «самое опасное состояние побеждает» одного такого достаточно)
  // ничего не публикует на цепи, но съедал по выходу за обход: при обходе раз в
  // 30 с это ~2880 выходов в сутки, и к моменту НАСТОЯЩЕЙ атаки pick() вернёт
  // null — отмена уйдёт голой, а именно этого сценария U-11 и требовал избегать.
  // Теперь выход считается израсходованным ТОЛЬКО если ребёнок реально ушёл в
  // сеть; иначе возвращается в пул через src.release().
  // РАЗГОН НУЖЕН РОВНО ОДИН РАЗ.
  // Пока публикацию отмены подавляло слово одного узла, второй обход до разгона
  // просто не доходил. Теперь отмена публикуется всегда — и обнаружилось, что
  // второй обход СТРОИТ РЕБЁНКА ЗАНОВО: вход ребёнка помечен заменяемым
  // (sequence 0xfffffffd), пакет проходит и ЗАМЕНЯЕТ нашего же прошлого ребёнка,
  // сжигая ещё один UTXO на комиссию. При обходе раз в 30 секунд это истощение
  // сторожа (U-11) на ровном месте — тот самый сценарий, от которого модуль
  // защищается. Поэтому разгон строится только если якорный выход отмены ещё
  // СВОБОДЕН, и это решает ЦЕПЬ, а не слово узла о мемпуле:
  //   * отмены в сети ещё нет — якоря не существует, разгон идёт пакетом (норма);
  //   * отмена есть, якорь свободен — ребёнка не было (например, прошлый обход
  //     умер между отмены и разгоном): разгон нужен, и он делается;
  //   * отмена есть, якорь потрачен — ребёнок уже наш: второй не нужен.
  // «ЯКОРЬ ПОТРАЧЕН» — ЭТО ГОЛОСА УЗЛОВ, А НЕ ОТВЕТ ПЕРВОГО ИЗ НИХ (R8-2).
  // Здесь стоял один gettxout через общий rpc. А тот для чтения отдаёт ответ
  // ПЕРВОГО узла списка, и gettxout отвечает null в двух разных случаях: «выход
  // потрачен» и «такой транзакции я не видел». Первый узел, не знающий отмены
  // (отстал, отверг её по ставке, затмён или лжёт), одним своим null отключал
  // разгон НАВСЕГДА — с отчётом «разгон уже был». Ровно в тот момент, когда
  // разгон нужнее всего: отмена прошла не во все мемпулы. Это мой же дефект
  // прошлого захода и тот же класс, что P-11: решение, подавляющее защиту,
  // принималось по слову одного узла.
  // Теперь узлы спрашиваются напрямую, голос «потрачен» засчитывается только от
  // узла, который САМ знает отмену, и подавить разгон могут лишь два таких
  // голоса (при одном узле в списке — его слово: сверять не с кем).
  let anchorFree = true;
  // rebump — вызывающий сам ведёт СВОЕГО ребёнка: тот же выход на комиссию, но ставка сети
  // выросла. Замена тогда нужна и чужих монет не тратит; решает это вызывающий, а не узел.
  if (!rebump && seen.confirmed >= 1 && L.cancel && L.cancel.anchorVout != null) {
    const a = await anchorVotes(nodes, L.cancel.txid, L.cancel.anchorVout);
    anchorFree = a.spent < (nodes.length >= 2 ? 2 : 1);
  }
  let src = null, bump = null, bumpError = null, childPublished = false;
  if (feeSource && !anchorFree) bumpError = 'якорь отмены уже потрачен: разгон уже был, второй лишь заменил бы своего же ребёнка';
  if (feeSource && anchorFree) {
    try {
      src = typeof feeSource === 'function' ? await feeSource() : feeSource;
      if (src) bump = buildBump({ netKey, L, feeSource: src, bumpFeeSats, anchorPub, anchorKind });
      else bumpError = 'нет UTXO на комиссию';
    } catch (e) { bumpError = e.message; }
  }
  const releaseFee = () => { if (src && !childPublished && typeof src.release === 'function') src.release(); };

  const tryBump = async () => {
    if (!bump) return { bumped: null, bumpError };
    try { await rpc('sendrawtransaction', [bump.raw]); childPublished = true; return { bumped: bump.txid }; }
    catch (e) {
      if (/conflict|already|spent|replacement/i.test(e.message)) return { bumped: null, anchorTaken: true, takenError: e.message };
      return { bumped: null, bumpError: e.message };
    }
  };

  try {
  if (already) return { txid: L.cancel.txid, already: true, ...(await tryBump()) };

  // AV-R2-06: «published: true» из fanoutRpc значит «хотя бы один узел
  // ответил успехом» — этого мало. Требуем независимого подтверждения хотя
  // бы ДВУХ узлов, когда их несколько; иначе один скомпрометированный RPC
  // может в одиночку убедить сторожа, что отмена в сети, когда её там нет.
  // С одним узлом (nodes.length <= 1) дополнительно перепроверять нечем —
  // поведение то же, что было.
  const finalize = async (result) => {
    if (!result.published || !nodes || nodes.length <= 1) return result;
    const c = await confirmInMempool(nodes, result.txid);
    if (c.confirmed < 2) return { ...result, published: false, unconfirmed: true, confirm: c };
    return result;
  };

  // Пакетом, если узел умеет и ребёнок собран; сбой пакета — голая отмена,
  // но причина сбоя остаётся в отчёте (AV-05, второе мнение: раньше глоталась).
  let packageError = null;
  if (bump) {
    try {
      if (await nodeHasPackages(rpc)) {
        const r = await rpc('submitpackage', [[L.cancel.raw, bump.raw]]);
        // В ОТВЕТЕ ПАКЕТА ЧИТАЮТСЯ ОБЕ ТРАНЗАКЦИИ (R8-3).
        // Смотрели только на родителя, и то вполглаза: «записи о родителе нет»
        // считалось успехом, а ребёнка не проверяли вовсе. Узел, принявший отмену
        // и отвергший разгон, давал отчёт «разгон отправлен» и навсегда помеченный
        // израсходованным UTXO на комиссию — отмена при этом висела голой.
        const results = r && r['tx-results'] && typeof r['tx-results'] === 'object' ? Object.values(r['tx-results']) : [];
        const parent = results.find(x => x && x.txid === L.cancel.txid);
        const child = results.find(x => x && x.txid === bump.txid);
        if (parent && !parent.error) {
          if (child && !child.error) { childPublished = true; return finalize({ published: true, txid: L.cancel.txid, bumped: bump.txid, package: true }); }
          return finalize({ published: true, txid: L.cancel.txid, bumped: null, package: true,
                            bumpError: `узел принял отмену, но не разгон: ${child ? child.error : 'в ответе пакета нет записи о ребёнке'}` });
        }
        packageError = parent ? parent.error : 'в ответе submitpackage нет записи об отмене';
      } else packageError = 'узел без submitpackage';
    } catch (e) { packageError = e.message; }
  }
  try {
    const txid = await rpc('sendrawtransaction', [L.cancel.raw]);
    return finalize({ published: true, txid, package: false, packageError, ...(await tryBump()) });
  } catch (e) {
    if (ALREADY.test(e.message)) {
      const base = { txid: L.cancel.txid, already: true, packageError, ...(await tryBump()) };
      // «УЖЕ ЕСТЬ» ОТ ОДНОГО УЗЛА — НЕ «ОТМЕНА В СЕТИ» (R8-4).
      // Сюда попадают, когда отмену не принял НИ ОДИН узел, а общий rpc отдал
      // ошибку первого из них. Слово «already» в ней превращало полный отказ
      // публикации в спокойное «отмена уже опубликована» — без кворума, который
      // у успешной публикации требуется (finalize). Теперь правило одно.
      if (nodes && nodes.length > 1) {
        const c = await confirmInMempool(nodes, L.cancel.txid);
        if (c.confirmed < 2) return { ...base, unconfirmed: true, confirm: c };
      }
      return base;
    }
    // Голая отмена отвергнута (обычно: ставка предподписи ниже текущего порога
    // мемпула — тогда пронести её может ТОЛЬКО пакет с ребёнком).
    throw new WatcherError('PUBLISH_FAILED',
      `уровень ${L.index}: ${what} — узел отверг: ${e.message}` + (packageError ? `; пакет: ${packageError}` : ''));
  }
  } finally { releaseFee(); }
}

// Источник UTXO на комиссию «по одному на разгон». spentSet — чтобы один и тот
// же выход не предлагался дважды внутри процесса (узел о трате узнает позже
// нас). pick() — функция вызывающего кода: вернуть { txid, vout, amount, priv }
// или null. Сторож не знает, откуда берутся выходы — кошелёк Core, свой список,
// что угодно.
// P-05: `release()` возвращает выход в пул, если ребёнок так и не ушёл в сеть.
// Без этого ложная тревога расходовала пул вхолостую (см. publishCancel).
function rotatingFeeSource(pick, { anchorPriv = null } = {}) {
  const spent = new Set();
  const src = async () => {
    const u = await pick(spent);
    if (!u) return null;
    const key = `${u.txid}:${u.vout}`;
    spent.add(key);
    return { ...u, anchorPriv: anchorPriv || u.priv, release: () => spent.delete(key) };
  };
  src.spentSet = spent;             // для отчёта и тестов: сколько выходов реально израсходовано
  src.anchorPriv = anchorPriv;      // R8-5: чтобы сторож сверил ключ якоря ДО атаки, а не в её момент
  return src;
}

// Один обход одного сейфа. Возвращает отчёт по уровням и список действий.
// dryRun — только решить, ничего не публиковать.
// feeSource/bumpFeeSats — см. buildBump: с ними отмена уходит вместе с разгоном.
// НАХОДКА U-16 (REPORT_23, граница модели «украли телефон»). main и pult
// выводятся из одной фразы: украденный ПУЛЬТ = оба ключа = валидное разрешение.
// Сторож видел «законный вывод» и молчал; единственный, кто мог отменить, —
// владелец с холодным revault, но он об анволе не знал. Два изменения:
//   * КАЖДЫЙ переход — в отчёте как событие ('owner-unvault' тоже), и вызывающий
//     код ОБЯЗАН уведомить владельца по независимому каналу (не через ПУЛЬТ);
//   * режим requireRevault: разрешение засчитывается только с подписью revault.
//     Обычный вывод тогда требует достать холодный ключ — неудобно, но именно
//     это «FORTRESS» и обещает.
// ownerKeys — { main, pult, revault } (hex) владельца, которого этот сторож защищает; у нынешнего вида сейфа ещё all —
// отпечаток ключей всех уровней (kinds.expectedOf).
// R-3 (REPORT_24, перепроверка U-15): без привязки подложенный чужой bundle
// заставлял сторожа жечь UTXO владельца на разгон отмен ЧУЖОГО сейфа.
// AV-R2-02 / раунд 4 (собственная проверка того же класса в новом месте):
// main/pult — ПУБЛИЧНЫЕ ключи, из них нельзя доказать происхождение bundle.
// Атакующий с доступом на запись может собрать НОВЫЙ валидный bundle с теми
// же публичными main/pult владельца, но своим revault и своими setup-signer'ами
// (переход подписывает ephemeral setup-signer, приватные main/pult ему не
// нужны). Без revault в ownerKeys такой подложенный bundle снова проходил бы
// как «свой» — ровно то, от чего R-3 должен защищать. revault хранится
// владельцем независимо от bundle (см. lifecycle.js/core.js), поэтому здесь
// он тоже обязателен, а не опционален.
async function watchOnce({ rpc = null, rpcs = null, bundle, locked = false, notes = {}, dryRun = false, feeSource = null, bumpFeeSats = 0n, requireRevault: requireRevaultArg = false, ownerKeys = null,
                           requirePackageRelay = false, trusted = null }) {
  // N-2 (REPORT_36): для сейфа FORTRESS подпись revault обязательна ВСЕГДА — у
  // любого сторожа (приложение, scripts/watcher.js, второе устройство) и без
  // возможности выключить параметром. Уровень зашит в скрипты паспорта.
  const requireRevault = requireRevaultArg === true || (bundle && bundle.level === 'FORTRESS');
  verifyBundle(bundle, { locked });            // сторож не работает с bundle, которому нельзя верить
  // AV-03: rpcs — кворум независимых узлов; rpc — один узел (как раньше).
  const given = Array.isArray(rpcs) && rpcs.length ? rpcs : (rpc ? [rpc] : []);
  if (!given.length || given.some(r => typeof r !== 'function')) throw new WatcherError('NO_RPC', 'нужен rpc или непустой список rpcs');
  // ОДИН УЗЕЛ, ПОСЧИТАННЫЙ ДВАЖДЫ, — НЕ ДВА УЗЛА.
  // Кворум считал СТРОКИ СПИСКА: и `confirmInMempool` (AV-R2-06, P-11), и отчёт
  // с полем `nodes`. А `http://127.0.0.1:8332` и `http://localhost:8332` — это
  // ОДИН узел под двумя именами, и владелец, честно вписавший «два узла», получал
  // правило «подтверждено двумя независимыми», выполнимое ОДНИМ лгущим узлом:
  // подавление публикации отмены, то есть ровно возвращённый P-11. В отчёте при
  // этом стояло `nodes: 2` — выглядело защищённым. Независимость доказать нельзя
  // (за двумя именами может стоять один прокси), но ОДИНАКОВЫЕ адреса обязаны
  // склеиваться, и о склейке надо говорить вслух, а не молча считать их за два.
  // makeRpc помечает свои функции полем nodeId (нормализованный адрес узла);
  // функции без метки (макеты в тестах) различаются по себе самим.
  const nodes = [];
  const seenNodes = new Set();
  for (const r of given) {
    const key = r.nodeId || r;
    if (seenNodes.has(key)) continue;
    seenNodes.add(key);
    nodes.push(r);
  }
  const nodesCollapsed = given.length - nodes.length;
  rpc = fanoutRpc(nodes);
  if (ownerKeys) {
    if (!ownerKeys.revault)
      throw new WatcherError('OWNER_REQUIRED',
        'ownerKeys.revault обязателен: одних публичных main/pult недостаточно, чтобы доказать происхождение bundle (AV-R2-02)');
    if (!K.sameOwner(ownerKeys, bundle))
      throw new WatcherError('NOT_OWNER', `bundle ${bundle.vault.address.slice(0, 16)}… не принадлежит владельцу этого сторожа — не обслуживается`);
  } else if (feeSource) {
    throw new WatcherError('OWNER_REQUIRED', 'разгон за счёт UTXO сторожа только для bundle, привязанного к владельцу (ownerKeys)');
  }
  const levels = bundle.presigned.chain
    ? bundle.presigned.chain.levels
    : [{ index: 0, from: bundle.funding, transition: bundle.presigned.unvault, cancel: null }];

  // AV-05 (второе мнение): в сети, где отмена рассчитана на пакетную
  // ретрансляцию, узел без submitpackage — это узел, который в час X не сможет
  // пронести отмену ниже порога мемпула. Узнавать об этом надо при настройке,
  // а не при атаке: предупреждение в каждом отчёте; requirePackageRelay — отказ.
  const warnings = [];
  if (nodesCollapsed)
    warnings.push({ code: 'NODES_NOT_INDEPENDENT',
      message: `в списке ${given.length} адресов узлов, но разных узлов ${nodes.length}: ` +
        `${nodesCollapsed} повтор(ов) склеено. Правило «подтверждено двумя независимыми узлами» ` +
        'НЕ выполняется списком, в котором один узел указан дважды — укажите РАЗНЫЕ узлы' });
  // РАУНД 4 (R4-08): требование пакетной ретрансляции в сети, которая её не
  // умеет ВООБЩЕ (Litecoin Core 0.21 — docs/RELAY_RBF_DECISION.md), раньше
  // молча игнорировалось: проверка стояла ЗА гейтом по сети. Оператор просил
  // гарантию, не получал её и не узнавал об этом. Отказ при настройке честнее.
  if (requirePackageRelay && !NETWORKS[bundle.netKey].supports.packageRelay)
    throw new WatcherError('NETWORK_NO_PACKAGE_RELAY',
      `сеть ${bundle.netKey} не ретранслирует пакеты вовсе: requirePackageRelay в ней невыполним — ` +
      `разгон только ребёнком следом за родителем, и ставка отмены обязана быть выше пола при создании сейфа`);
  if (NETWORKS[bundle.netKey].supports.packageRelay && feeSource) {
    const packages = await nodeHasPackages(rpc);
    if (!packages) {
      const msg = `узел не знает submitpackage — отмена ниже порога мемпула не пройдёт; нужен Bitcoin Core ≥ 28`;
      if (requirePackageRelay) throw new WatcherError('NODE_NO_PACKAGE_RELAY', msg);
      warnings.push({ code: 'NODE_NO_PACKAGE_RELAY', message: msg });
    }
  }

  // КЛЮЧ ЯКОРЯ У СТОРОЖА СВЕРЯЕТСЯ НА КАЖДОМ ОБХОДЕ, А НЕ В МОМЕНТ КРАЖИ (R8-5).
  // Подходит ли приватный ключ к ключевому якорю сейфа, выяснялось только при
  // сборке разгона — то есть когда вывод уже затеян и окно идёт. Сторож мог
  // месяцами отчитываться «всё в порядке» с ключом, которым разогнать отмену
  // нельзя. Тот же принцип, что у NODE_NO_PACKAGE_RELAY: узнавать при настройке.
  if (feeSource && bundle.keys.anchor && anchorKindOf(bundle) === 'p2wsh-key') {
    const k = typeof feeSource === 'function' ? (feeSource.anchorPriv || null)
                                              : (feeSource.anchorPriv || feeSource.priv || null);
    let match = null;
    if (k) { try { match = hex.encode(secp256k1.getPublicKey(k, true)) === bundle.keys.anchor; } catch { match = false; } }
    if (match === false)
      warnings.push({ code: 'ANCHOR_KEY_WRONG',
        message: 'ключ якоря у сторожа НЕ подходит к якорю этого сейфа: разогнать отмену он не сможет. ' +
                 'Нужен ключ из файла watcher-anchor.key каталога сейфа' });
    else if (match === null)
      warnings.push({ code: 'ANCHOR_KEY_UNCHECKED',
        message: 'сторожу не передан ключ якоря (anchorPriv): проверить заранее, сможет ли он разогнать отмену, нечем' });
  }

  const report = [];
  const perLevel = [];
  let trouble = null;                      // первая неудача обхода: остальные уровни всё равно проверяются
  let open = false;                        // уже встретился непройденный уровень
  for (const L of levels) {
    // A-3: узел недоступен или врёт — это статус обхода, не падение демона.
    let st;
    try { st = await inspectLevelQuorum(nodes, L); }
    catch (e) {
      const code = e instanceof WatcherError ? e.code : 'NODE_DOWN';
      report.push({ level: L.index, state: 'UNKNOWN', confirmations: null, action: 'ALERT_' + code, error: e.message });
      trouble = trouble || code;
      // Молчание об одном уровне не повод не смотреть следующие: вывод может идти там.
      continue;
    }
    perLevel.push({ L, votes: st.votes });
    if (st.disagree) warnings.push({ code: 'NODES_DISAGREE', level: L.index, message: `узлы разошлись: ${st.disagree.join(' / ')} — возможен eclipse одного из них` });
    if (st.nodesDown) warnings.push({ code: 'NODE_PARTIAL', level: L.index, message: `${st.nodesDown} из ${st.nodes} узлов недоступны` });
    if (st.state === 'PASSED' && open) continue;       // глубже ничего нет — строка в отчёте не нужна
    const row = { level: L.index, state: st.state, confirmations: st.confirmations ?? null, action: 'none' };
    if (st.disagree) row.disagree = st.disagree;
    row.votes = st.votes.filter(v => v && v.state === st.state).length;
    row.asked = st.votes.filter(Boolean).length;         // сколько узлов вообще ответило
    if (st.state === 'UNVAULTED') {
      const note = notes[noteKey(L.from.txid, L.from.vout)], noteKeys = K.levelKeys(bundle, L.index);
      let authorized = verifyUnvaultNote(note, L.from.txid, L.from.vout, noteKeys, bundle.netKey);
      if (authorized && requireRevault) {
        // U-16: без подписи холодного ключа разрешение не засчитывается.
        const msg = noteMessage(L.from.txid, L.from.vout, bundle.netKey);
        let byRevault = false;
        try { byRevault = !!note.sigRevault && schnorr.verify(hex.decode(note.sigRevault), msg, hex.decode(K.xOnly(noteKeys.revault))); } catch {}
        if (!byRevault) { authorized = false; row.note = 'разрешение без подписи revault отклонено (requireRevault)'; }
      }
      // trusted — переходы (txid), которые человек признал своими кнопкой «Это я» на разблокированном телефоне.
      // Там, где нужна подпись revault, кнопки мало.
      if (!authorized && !requireRevault && trusted && trusted.has(L.transition.txid)) { authorized = true; row.byHand = true; }
      row.authorized = authorized;
      row.notify = true;                       // U-16: любой переход — событие для владельца
      if (authorized) row.action = 'owner-unvault';
      else if (!L.cancel) row.action = 'ALERT_TERMINAL';         // последний уровень: отмены нет, нужен revault
      else if (dryRun) row.action = 'would-cancel';
      else {
        // AV-05: отказ узла принять отмену — строка отчёта с вердиктом, не
        // исключение (иначе демон падает на одном сейфе и бросает остальные;
        // повтор — следующий обход, он увидит тот же UNVAULTED).
        let r = null;
        try {
          r = await publishCancel(rpc, L, { netKey: bundle.netKey, feeSource, bumpFeeSats, nodes,
                                            anchorPub: bundle.keys.anchor ? hex.decode(bundle.keys.anchor) : null,
                                            anchorKind: anchorKindOf(bundle) });
        } catch (e) {
          const code = e instanceof WatcherError ? e.code : 'NODE_DOWN';
          row.action = 'ALERT_' + code; row.error = e.message;
          trouble = trouble || code;
        }
        // AV-R2-06: fanoutRpc сообщил об успехе, но независимого кворумного
        // подтверждения не набралось — считать отмену опубликованной нельзя,
        // это отдельный статус, а не cancel-published.
        if (r && r.unconfirmed) {
          row.action = 'ALERT_PUBLISH_UNCONFIRMED';
          row.cancelTxid = r.txid;
          row.confirm = r.confirm;
          trouble = trouble || 'PUBLISH_UNCONFIRMED';
        } else if (r) {
          row.action = r.already ? 'cancel-already-published' : 'cancel-published';
          row.cancelTxid = r.txid;
        }
        if (r && feeSource) {
          row.bumpTxid = r.bumped || null; row.package = !!r.package;
          if (r.bumpError) row.bumpError = r.bumpError;
          if (r.packageError) row.packageError = r.packageError;
        }
      }
    }
    report.push(row);
    if (st.state !== 'PASSED') {
      open = true;
      // Дальше можно не смотреть, только если непройденным этот уровень назвали хотя бы ДВА
      // узла и никто не возразил. Слово одного узла (лжёт, отстал, затмён) обход не
      // останавливает: на следующем уровне может идти настоящий вывод.
      if (!st.disagree && st.votes.filter(Boolean).length >= 2) break;
    }
  }
  const position = locate(perLevel, nodes.length);
  // НАХОДКА U-2 (REPORT_23, класс состояние, которое выглядит
  // завершённым, но не является таковым). «PASSED» на всех уровнях означает
  // «ни одного выхода цепочки на узле нет» — это и «сейф давно выведен», и
  // «сейф так и не был пополнен» (bundle T2′ до публикации траты, потерянное
  // пополнение). Сторож обязан не молчать, а сказать, что свидетельств нет.
  const verdict = trouble || (report.every(r => r.state === 'PASSED') ? 'NO_EVIDENCE' : 'OK');
  if (verdict === 'NO_EVIDENCE' && report.length) report[report.length - 1].action = 'ALERT_NO_EVIDENCE';
  return { vault: bundle.vault.address, verdict, report, warnings, position };
}

// ДОПЛАТА ЗА ЗАРАНЕЕ ПОДПИСАННУЮ ТРАНЗАКЦИЮ СЕЙФА, КОТОРАЯ УЖЕ ЖДЁТ В СЕТИ ИЛИ НЕ ПРИНЯТА ПО СТАВКЕ.
// Комиссия записана в ней при создании сейфа, переподписать нечем. Опубликованная отмена для watchOnce —
// «уровень пройден» (выход UNVAULT потрачен в мемпуле), и к ней он больше не возвращается: подорожала сеть —
// отмена висит неподтверждённой до конца окна N, а потом её заменяет вор. То же с аварийным переводом:
// на последнем уровне он — единственная защита. Повтор заменяет прошлого ребёнка (сеть требует от замены
// большей комиссии, поэтому повтор с той же ставкой просто отвергается и монет не тратит).
// tx — { index, txid, raw, anchorVout, amount }: переход, отмена или аварийный перевод ЭТОГО сейфа.
async function bumpPresigned({ rpcs, bundle, tx, feeSource, bumpFeeSats, what = 'отмена', locked = false }) {
  const nodes = [...new Set((rpcs || []).filter(Boolean))];
  if (!nodes.length) throw new WatcherError('NO_NODES', 'не передано ни одного узла');
  verifyBundle(bundle, { locked });
  const anchorPub = bundle.keys.anchor ? hex.decode(bundle.keys.anchor) : null, anchorKind = anchorKindOf(bundle);
  assertOwnPresigned(bundle, tx, anchorFor(bundle.netKey, anchorPub, anchorKind));
  return publishCancel(fanoutRpc(nodes), { index: tx.index, cancel: tx }, { netKey: bundle.netKey, feeSource, bumpFeeSats, nodes, rebump: true, anchorPub, anchorKind, what });
}
// Доплата тратит монеты человека, поэтому платится только за свою транзакцию — это видно по её байтам:
// единственный вход тратит выход этого сейфа, а якорь — якорь этого сейфа.
function assertOwnPresigned(bundle, tx, spec) {
  let t = null;
  try { t = btc.Transaction.fromRaw(hex.decode(tx.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }); } catch { t = null; }
  if (!t || t.id !== tx.txid) throw new WatcherError('BAD_PRESIGNED', 'транзакция для доплаты не разбирается или её номер не сходится');
  const levels = bundle.presigned.chain ? bundle.presigned.chain.levels : [{ from: bundle.funding, transition: bundle.presigned.unvault }];
  const inp = t.inputsLength === 1 ? t.getInput(0) : null, spent = inp ? `${hex.encode(inp.txid)}:${inp.index}` : null;
  if (!levels.some((L) => spent === `${L.from.txid}:${L.from.vout}` || spent === `${L.transition.txid}:0`))
    throw new WatcherError('NOT_OURS', 'транзакция не тратит выход этого сейфа — доплачивать за неё нельзя');
  const out = Number.isInteger(tx.anchorVout) && tx.anchorVout >= 0 && tx.anchorVout < t.outputsLength ? t.getOutput(tx.anchorVout) : null;
  if (!spec || !out || hex.encode(out.script) !== hex.encode(spec.script) || out.amount !== spec.value)
    throw new WatcherError('NO_ANCHOR', 'у транзакции нет якоря этого сейфа — доплатить за неё нечем');
}

module.exports = { watchOnce, bumpPresigned, inspectLevel, authorizeUnvault, verifyUnvaultNote, noteKey, buildBump, rotatingFeeSource, WatcherError };
