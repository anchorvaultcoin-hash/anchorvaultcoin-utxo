// КОШЕЛЁК BTC/LTC: обход адресов, сверка источников, подготовка и отправка.
//
// Связывает три части: хранилище (зашифрованный сид), кошелёк (ключи и сбор
// транзакции, utxo_wallet.js) и обозреватели (utxo_chain.js). Странице пульта
// отсюда уходят только адреса, суммы и txid — сид и ключи не покидают главный
// процесс.
//
// Отправка в два шага, как у Ethereum: «подготовить» собирает и проверяет
// транзакцию по байтам; «отправить» показывает НАТИВНОЕ окно приложения с тем,
// что разобрано из байтов, и только после «Отправить» публикует. Подготовка
// хранится одна: новая заменяет старую, страница не накопит стопку окон.

'use strict';
const fs = require('fs');
const crypto = require('crypto');
const W = require('./utxo_wallet.js');
const { NETWORKS, assertMainnetOpen, MAINNET_RELEASE } = require('./vendor/networks.js');

const WALLET_ID = 'utxo';
const SCAN_TTL_MS = 60_000;          // свежесть обхода для подготовки перевода
const PREPARED_TTL_MS = 10 * 60_000;
const MAX_COINS = 500;               // столько самых крупных монет держим под рукой; остальное — мелочь
const KEEP_COINS = 50;               // столько своих монет программа помнит между запусками
const PROBE = 10;                    // проба редких видов адресов (86, 49, 44)

// release — таблица выпуска основной сети; параметр нужен тестам, в приложении
// это всегда общая таблица проекта (networks.js).
function createUtxoService({ store, chainFor, confirm, now = Date.now, release = MAINNET_RELEASE, vaultAddresses = null, coinsFile = null } = {}) {
  if (!store || typeof chainFor !== 'function' || typeof confirm !== 'function')
    throw new Error('createUtxoService: нужны store, chainFor и confirm');

  const scans = new Map();           // `${fp}|${netKey}` → { at, result, coins }
  const raws = new Map();            // txid → hex (байты не меняются)
  let prepared = null;               // { id, fp, netKey, built, at }

  // ПАМЯТЬ О СВОИХ МОНЕТАХ (txid, сумма, номер адреса — секретов нет). Адрес, который засыпали мелочью, обозреватели
  // целиком не показывают, а об одной названной монете отвечают всегда: увиденную раньше так не спрятать.
  const isCoin = (c) => c && /^[0-9a-f]{64}$/.test(c.txid) && /^[1-9][0-9]{0,15}$/.test(c.value)
    && [c.vout, c.height, c.purpose, c.chain, c.index].every(n => Number.isInteger(n) && n >= 0);
  const known = new Map();           // `${fp}|${netKey}` → монеты, крупные вперёд
  try {
    for (const [k, list] of Object.entries(JSON.parse(fs.readFileSync(coinsFile, 'utf8'))))
      known.set(k, list.filter(isCoin).slice(0, KEEP_COINS).map(c => ({ ...c, value: BigInt(c.value) })));
  } catch (_) { /* памяти ещё нет или файл испорчен: наберётся при следующем обходе */ }
  let kept = null;
  function keep() {
    if (!coinsFile) return;
    const text = JSON.stringify(Object.fromEntries([...known].map(([k, l]) => [k, l.map(c => ({ ...c, value: String(c.value) }))])));
    if (text === kept) return;
    try { fs.writeFileSync(coinsFile + '.tmp', text, { mode: 0o600 }); fs.renameSync(coinsFile + '.tmp', coinsFile); kept = text; }
    catch (_) { /* не записалось — память живёт до закрытия программы */ }
  }

  const fingerprint = () => {
    const w = store.list().find(x => x.walletId === WALLET_ID);
    return w ? w.address : null;
  };
  // Сид — из хранилища на время операции; вызывающий затирает его в finally.
  function seed() {
    const k = store.getKey(WALLET_ID);
    const s = Uint8Array.from(Buffer.from(k.slice(2), 'hex'));
    if (s.length !== 64) throw new W.UtxoError('BAD_SEED', 'в хранилище повреждён сид кошелька');
    return s;
  }
  function need() {
    const fp = fingerprint();
    if (!fp) throw new W.UtxoError('NO_WALLET', 'кошелёк BTC/LTC не подключён — войдите по своей фразе');
    return fp;
  }
  const netOf = (a) => W.netKeyOf(a.coin, a.mainnet === true);
  // Номер адреса для приёма: 0 — основной (сам не меняется), 1..10 — дополнительные, их берёт сам
  // человек (например, если биржа не принимает основной). Все меньше окна обзора (GAP = 20), поэтому
  // монеты на любом из них обзор находит, даже если приложение забыло, какой выбран.
  const RECV_EXTRA_MAX = 10;
  if (RECV_EXTRA_MAX >= W.LIMITS.GAP) throw new Error('дополнительных адресов должно быть меньше окна обзора');
  function recvIndexOf(a) {
    const i = a && a.index !== undefined && a.index !== null ? a.index : 0;
    if (!Number.isInteger(i) || i < 0 || i > RECV_EXTRA_MAX) throw new W.UtxoError('BAD_INDEX', `номер адреса: от 0 до ${RECV_EXTRA_MAX}`);
    return i;
  }
  const mainnetSendOpen = (netKey) => { try { assertMainnetOpen(netKey, 'wallet', release); return true; } catch { return false; } };

  // Вход: сид в хранилище. Фраза сюда приходит только из окна фраз.
  // confirmed — замену уже подтвердили одним общим окном (единое восстановление
  // в handlers.js); со страницы этот признак не приходит.
  async function login(phrase, { confirmed = false } = {}) {
    await W.init();
    const s = W.seedFromMnemonic(phrase);
    try {
      const fp = W.fingerprintOf(s);
      const btc = W.makeWatch(s, 'btc-mainnet'), ltc = W.makeWatch(s, 'ltc-mainnet');
      const old = fingerprint();
      if (old && old !== fp && confirmed !== true) {
        const ok = await confirm('Замена кошелька BTC/LTC', 'В приложении уже есть другой кошелёк BTC/LTC',
          `Отпечаток текущего: ${old}\nОтпечаток нового: ${fp}\n\nТекущий будет стёрт из приложения. Деньги на его адресах ` +
          'останутся в сети, но войти в него снова можно будет только по его фразе. Фраза записана?', 'Заменить', { sign: false });
        if (!ok) throw new W.UtxoError('CANCELLED', 'Отменено пользователем');
      }
      store.put(WALLET_ID, fp, '0x' + Buffer.from(s).toString('hex'));
      for (const m of [scans, known]) for (const k of [...m.keys()]) if (!k.startsWith(fp + '|')) m.delete(k);
      keep();
      prepared = null;
      return { fingerprint: fp, btc: btc.at(84, 0, 0).address, ltc: ltc.at(84, 0, 0).address };
    } finally { s.fill(0); }
  }

  // Что показать при проверке фразы в окне: первые адреса всех видов.
  async function preview(phrase) {
    await W.init();
    const s = W.seedFromMnemonic(phrase);
    try {
      const out = { fingerprint: W.fingerprintOf(s), btc: [], ltc: [] };
      for (const coin of ['btc', 'ltc']) {
        const w = W.makeWatch(s, W.netKeyOf(coin, true));
        for (const p of w.purposes) out[coin].push(w.at(p, 0, 0).address);
      }
      return out;
    } finally { s.fill(0); }
  }

  async function logout() {
    const fp = fingerprint();
    if (!fp) return { removed: false };
    const ok = await confirm('Выход из кошелька BTC/LTC', 'Стереть кошелёк BTC/LTC из приложения?',
      `Отпечаток: ${fp}\n\nДеньги останутся в сети на ваших адресах. Войти снова можно только по вашей фразе — ` +
      'если она не записана, доступ пропадёт навсегда.', 'Стереть', { sign: false });
    if (!ok) throw new W.UtxoError('CANCELLED', 'Отменено пользователем');
    store.remove(WALLET_ID);
    scans.clear(); known.clear(); keep(); prepared = null;
    return { removed: true };
  }

  function status() {
    return { fingerprint: fingerprint(), coins: Object.fromEntries(Object.entries(W.COINS).map(([id, c]) => [id, {
      test: { netKey: c.test, name: NETWORKS[c.test].name, ticker: NETWORKS[c.test].ticker },
      main: { netKey: c.main, name: NETWORKS[c.main].name, ticker: NETWORKS[c.main].ticker, sendOpen: mainnetSendOpen(c.main) },
    }])) };
  }

  // ── обход ───────────────────────────────────────────────────────────────────
  async function scan(a) {
    const fp = need();
    const recvIdx = recvIndexOf(a);
    await W.init();
    const netKey = netOf(a);
    const chain = chainFor(netKey);
    const s = seed();
    let watch;
    try { watch = W.makeWatch(s, netKey); } finally { s.fill(0); }

    const tip = await chain.tip();
    const problems = new Set(), disagree = new Set();
    const used = [];                         // адреса с историей
    const lastUsed = {};                     // `${purpose}/${chain}` → индекс
    for (const purpose of watch.purposes) {
      for (const br of [0, 1]) {
        if (br === 1 && lastUsed[`${purpose}/0`] === undefined) break;   // сдачи без приёма не бывает
        let last = -1;
        // Вид 84 (bc1q/ltc1q) — основной почти у всех: сразу полное окно в 20.
        // Остальные виды сначала пробуются первыми PROBE адресами приёма —
        // кошельки выдают адреса по порядку с нулевого, и использованный вид
        // виден по ним; нашлось что-то — дальше полный обход по правилу 20.
        const firstWindow = (purpose !== 84 && br === 0) ? PROBE : W.LIMITS.GAP;
        for (let start = 0; start <= W.LIMITS.MAX_INDEX; ) {
          const size = start === 0 ? firstWindow : W.LIMITS.GAP;
          const batch = [];
          for (let i = start; i < start + size && i <= W.LIMITS.MAX_INDEX; i++) batch.push(watch.at(purpose, br, i));
          // Поиск адресов — у быстрого источника; монеты на найденных адресах
          // ниже сверяются у всех.
          const rs = await Promise.all(batch.map(x => chain.addressFast(x.address)));
          rs.forEach((r, k) => {
            (r.errors || []).forEach(e => problems.add(e));
            if (r.value.txCount > 0) { used.push(batch[k]); last = Math.max(last, batch[k].index); }
          });
          start += size;
          if (last < 0 && start === firstWindow && firstWindow < W.LIMITS.GAP) break;   // вид не использовался
          if ((start - 1) - last >= W.LIMITS.GAP) break;
        }
        if (last >= W.LIMITS.MAX_INDEX - W.LIMITS.GAP)
          throw new W.UtxoError('TOO_MANY', `у кошелька использовано больше ${W.LIMITS.MAX_INDEX - W.LIMITS.GAP} адресов одного вида — такой кошелёк приложение пока не обслуживает`);
        if (last >= 0) lastUsed[`${purpose}/${br}`] = last;
      }
    }

    // Занят ли адрес, сказал один быстрый источник, и промолчать он мог о любом. Основной адрес приёма (он же —
    // выбранный) и адреса уже известных монет спрашиваются у всех, что бы он ни сказал.
    const key = `${fp}|${netKey}`, seenUsed = new Set(used.map(x => x.address));
    const extra = [[84, 0, 0], [84, 0, recvIdx], ...(known.get(key) || []).map(c => [c.purpose, c.chain, c.index])]
      .filter(([p]) => watch.purposes.includes(p)).map(a3 => watch.at(...a3)).filter(x => !seenUsed.has(x.address) && seenUsed.add(x.address));
    const claimed = used.length;                       // дальше в списке — extra: без монет такой адрес занятым не считается
    used.push(...extra);

    // Монеты на использованных адресах — от каждого источника, со сверкой.
    const coins = [], pendingCoins = [], most = [];
    const byPurpose = {}, listed = new Set(), crowd = new Set();   // crowd — адреса, где видны не все монеты
    // По три адреса сразу: молчащий обозреватель задерживает обзор один раз, а не на каждом адресе.
    const asked = [];
    for (let i = 0; i < used.length; i += 3) asked.push(...await Promise.all(used.slice(i, i + 3).map((x) => chain.utxos(x.address))));
    for (const [i, x] of used.entries()) {
      const perSrc = asked[i];
      const good = perSrc.filter(r => r.ok);
      perSrc.filter(r => !r.ok).forEach(r => problems.add(r.error));
      // Все отказались называть монеты ОДНОГО адреса, но сами отвечают — это не обрыв связи: остальные деньги показываем.
      if (!good.length && !perSrc.some(r => r.code === 'REFUSED' || r.code === 'TOO_BIG'))
        throw new W.UtxoError('ALL_DOWN', 'обозреватели не отвечают: ' + perSrc.map(r => r.error).join('; '));
      if (!good.length || good.some(r => r.value.partial)) crowd.add(`${x.purpose}/${x.chain}/${x.index}`);
      const seen = new Map();
      for (const r of good) for (const u of r.value) {
        const k = `${u.txid}:${u.vout}`;
        const e = seen.get(k) || { u, n: 0, conf: 0, values: new Set() };
        e.n++; if (u.height !== null) e.conf++; e.values.add(u.value.toString());
        if (u.height !== null && (e.u.height === null || u.height < e.u.height)) e.u = u;
        seen.set(k, e);
      }
      for (const e of seen.values()) {
        const coin = { txid: e.u.txid, vout: e.u.vout, value: e.u.value, height: e.u.height, purpose: x.purpose, chain: x.chain, index: x.index };
        const agreed = e.n === good.length && e.values.size === 1;
        if (!agreed) disagree.add(x.address);
        if (agreed && e.conf === good.length) coins.push(coin); else pendingCoins.push(coin);
        if (e.values.size === 1 && 2 * e.conf > good.length) most.push(coin);
        listed.add(`${coin.txid}:${coin.vout}`);
        byPurpose[x.purpose] = (byPurpose[x.purpose] || 0n) + e.u.value;
      }
    }
    const big = (a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : 0);
    const unsure = [];
    for (const c of crowd.size ? known.get(key) || [] : []) {
      if (listed.has(`${c.txid}:${c.vout}`) || !crowd.has(`${c.purpose}/${c.chain}/${c.index}`)) continue;
      const said = (await chain.unspent(c.txid, c.vout)).filter(r => r.ok), yes = said.filter(r => r.value).length;
      if (!said.length) { unsure.push(c); continue; }                 // никто не ответил — не забываем, но и не считаем
      if (2 * yes > said.length) most.push(c);
      if (yes < said.length) continue;
      coins.push(c); byPurpose[c.purpose] = (byPurpose[c.purpose] || 0n) + c.value;
    }
    coins.sort(big); most.sort(big);
    const held = new Set([...coins, ...pendingCoins].map(c => watch.at(c.purpose, c.chain, c.index).address));
    const all = used.filter((x, i) => i < claimed || held.has(x.address));
    known.set(key, [...most, ...unsure].sort(big).slice(0, KEEP_COINS)); keep();

    // Основной вид адресов — где больше денег; у нового кошелька — 84 (bc1q/ltc1q).
    let main = 84;
    for (const [p, v] of Object.entries(byPurpose)) if (v > (byPurpose[main] || 0n)) main = Number(p);
    const next = Object.fromEntries(watch.purposes.map(p => [p, lastUsed[`${p}/1`] === undefined ? 0 : lastUsed[`${p}/1`] + 1]));
    const sum = (list) => list.reduce((t, c) => t + c.value, 0n);
    const result = {
      netKey, name: NETWORKS[netKey].name, ticker: NETWORKS[netKey].ticker, tip,
      sources: chain.sources, problems: [...problems].slice(0, 5), disagree: [...disagree].slice(0, 10),
      confirmed: W.fmt(sum(coins)), pending: W.fmt(sum(pendingCoins)), coins: coins.length, pendingCoins: pendingCoins.length,
      // Адрес для приёма сам не меняется: основной (№0) или выбранный человеком дополнительный (1..10).
      // Человек его запоминает и сразу видит подмену. Монеты на прежних адресах обзор всё равно находит.
      receive: watch.at(84, 0, recvIdx).address, receiveIndex: recvIdx, mainPurpose: main,
      used: all.length, mainnet: NETWORKS[netKey].chain === 'main', sendOpen: NETWORKS[netKey].chain !== 'main' || mainnetSendOpen(netKey),
      txPage: chain.txPage,
    };
    scans.set(key, { at: now(), result, coins: coins.slice(0, MAX_COINS), most: most.slice(0, MAX_COINS),
      change: { purpose: main, index: next[main], next }, used: all.map(x => x.address) });
    return result;
  }

  // Адрес сейфа — одноразовый: ключ от него уничтожен, а заранее подписанный вывод тратит только
  // первое пополнение. Монета, отправленная туда обычным переводом, пропадает навсегда.
  function assertNotVault(to) {
    if (typeof vaultAddresses !== 'function') return;
    if (vaultAddresses().has(String(to || '').trim().toLowerCase()))
      throw new W.UtxoError('VAULT_ADDRESS', 'это адрес вашего сейфа: доложить в него нельзя, монеты пропадут навсегда. Чтобы сохранить ещё одну сумму, создайте новый сейф');
  }
  // Байты транзакции монеты и проверка по ним.
  async function withBytes(chain, c, tip, watch) {
    let raw = raws.get(c.txid);
    if (!raw) raw = await chain.rawTx(c.txid);
    W.checkCoin({ ...c, prevRaw: raw }, watch, tip);
    raws.set(c.txid, raw);
    return { ...c, prevRaw: raw };
  }
  // Монеты к отправке — крупные вперёд, пока хватает на сумму (want; null — «всё») и комиссию. Присланная кем угодно
  // мелочь не мешает: до неё не доходит очередь, а «всё» не берёт того, что дороже потратить, чем оно стоит.
  // Несозревшая награда за блок и монета, байтов которой никто не отдаёт, пропускаются: одной такой, присланной на
  // адрес, кошелёк запирали целиком. Обман в байтах — по-прежнему отказ.
  async function toSpend(chain, list, tip, watch, { want, rate }) {
    const perVb = Number.isFinite(rate) && rate > 0 ? rate : 0;       // негодную ставку назовёт buildSend
    const cost = (c) => BigInt(Math.ceil(perVb * W.IN_VB[W.PURPOSE_TYPE[c.purpose]]));
    const worth = want === null ? list.filter(c => c.value > cost(c)) : list, out = [];
    if (want === null && worth.length > W.LIMITS.MAX_INPUTS)
      throw new W.UtxoError('TOO_MANY_INPUTS', `монет больше ${W.LIMITS.MAX_INPUTS} — «всё» одной транзакцией не отправить, отправьте частями`);
    let sum = 0n, need = (want || 0n) + BigInt(Math.ceil(perVb * 150)), lost = null;
    for (const c of worth) {
      if (out.length >= W.LIMITS.MAX_INPUTS || (want !== null && sum >= need)) break;
      try { out.push(await withBytes(chain, c, tip, watch)); sum += c.value; need += cost(c); }
      catch (e) { if (e.name === 'ChainError') lost = e; else if (e.code !== 'IMMATURE') throw e; }
    }
    if (lost && (want === null || sum < need)) throw lost;            // не хватило из-за связи, а не из-за денег
    return out;
  }
  // Денег хватает, но не одной транзакцией — так и говорим, а не «не хватает средств».
  function build(list, args) {
    try { return W.buildSend(args); }
    catch (e) {
      if (e.code === 'NO_FUNDS' && args.coins.length >= W.LIMITS.MAX_INPUTS && list.length > args.coins.length)
        throw new W.UtxoError('NO_FUNDS', `сумма требует больше ${W.LIMITS.MAX_INPUTS} монет — отправьте её частями`);
      throw e;
    }
  }
  // ── подготовка ──────────────────────────────────────────────────────────────
  async function prepare(a) {
    const fp = need();
    const netKey = netOf(a);
    if (NETWORKS[netKey].chain === 'main' && !mainnetSendOpen(netKey))
      throw new W.UtxoError('MAINNET_BLOCKED', `отправка в основной сети ${NETWORKS[netKey].name} пока закрыта — работает просмотр баланса; ` +
        'проверьте перевод в тестовой сети');
    assertNotVault(a.to);
    let sc = scans.get(`${fp}|${netKey}`);
    if (!sc || now() - sc.at > SCAN_TTL_MS) { await scan(a); sc = scans.get(`${fp}|${netKey}`); }
    const chain = chainFor(netKey);
    const feeRate = a.feeRate === undefined || a.feeRate === null || a.feeRate === '' ? await netRate(chain) : Number(a.feeRate);
    const amount = a.amount === 'max' ? 'max' : String(a.amount ?? '');
    const want = amount === 'max' ? null : W.parseAmount(amount, netKey);
    const s = seed();
    let built;
    try {
      const watch = W.makeWatch(s, netKey);
      const coins = await toSpend(chain, sc.coins, sc.result.tip, watch, { want, rate: feeRate });
      built = build(sc.coins, { seed: s, netKey, coins, tip: sc.result.tip, to: a.to, amount, feeRate, change: sc.change, watch });
    } finally { s.fill(0); }
    prepared = { id: crypto.randomBytes(12).toString('hex'), fp, netKey, built, at: now() };
    const { raw, ...shown } = built;
    return { id: prepared.id, ...shown, name: NETWORKS[netKey].name, ticker: NETWORKS[netKey].ticker };
  }

  // ── пополнение сейфа ────────────────────────────────────────────────────────
  // Собирает и подписывает перевод на адрес сейфа, НО НЕ ПУБЛИКУЕТ: движок
  // сначала строит и проверяет сейф, человек записывает фразы, и только потом
  // пополнение уходит в сеть (fundingPublish). Замена по RBF запрещена.
  // Оценка сети выше предела — не «неверная ставка», а скачок комиссий (или спам в тестовой сети).
  async function netRate(chain) {
    const r = (await chain.feeRates()).normal;
    // Тестовые сети: монеты ничего не стоят, а оценки там бывают сломаны — берётся скромная ставка.
    if (Number.isFinite(r) && r > W.LIMITS.MAX_RATE && NETWORKS[chain.netKey] && NETWORKS[chain.netKey].chain !== 'main')
      return Math.max(2, NETWORKS[chain.netKey].presignMinFeeRate || 0);
    if (Number.isFinite(r) && r > W.LIMITS.MAX_RATE)
      throw new W.UtxoError('FEE_SPIKE', `сеть сейчас просит ${r} сат/вБ — больше предела ${W.LIMITS.MAX_RATE}. Это защита от переплаты: подождите, пока комиссии снизятся`);
    return r;
  }
  async function fundingTx(a) {
    const fp = need();
    const netKey = a.netKey;
    W.coinOf(netKey);
    if (typeof a.to !== 'string' || typeof a.amountSats !== 'bigint' || a.amountSats <= 0n) throw new W.UtxoError('BAD_FUNDING', 'пополнение сейфа описано неверно');
    const mainnet = NETWORKS[netKey].chain === 'main';
    const coin = W.coinOf(netKey);
    const scanArgs = { coin, mainnet };
    if (W.netKeyOf(coin, mainnet) !== netKey) throw new W.UtxoError('BAD_NETWORK', `кошелёк приложения не работает в сети ${netKey}`);
    await scan(scanArgs);
    const sc = scans.get(`${fp}|${netKey}`);
    const chain = chainFor(netKey);
    // Монеты старых адресов (вид 44) в пополнение не идут: у такой транзакции номер могут изменить по
    // дороге, а заранее подписанный вывод сейфа привязан к номеру.
    const usable = sc.coins.filter(c => c.purpose !== 44);
    if (!usable.length && sc.coins.length)
      throw new W.UtxoError('FUNDING_LEGACY', 'все монеты лежат на старых адресах (начинаются с 1 или L), сейф из них не пополнить. Сначала переведите их на свой основной адрес');
    const feeRate = a.feeRate ? Number(a.feeRate) : Math.max(await netRate(chain), NETWORKS[netKey].presignMinFeeRate || 1);
    const s = seed();
    let built;
    try {
      const watch = W.makeWatch(s, netKey);
      const coins = await toSpend(chain, usable, sc.result.tip, watch, { want: a.amountSats, rate: feeRate });
      built = build(usable, { seed: s, netKey, coins, tip: sc.result.tip, to: a.to, amount: W.fmt(a.amountSats), feeRate, change: sc.change, rbf: false, watch });
    } finally { s.fill(0); }
    if (built.rbf !== false || !Number.isInteger(built.toVout)) throw new W.UtxoError('BAD_FUNDING', 'пополнение собрано неверно');
    return { txid: built.txid, vout: built.toVout, amount: BigInt(built.sentSats), raw: built.raw, preview: { ...built, raw: undefined } };
  }
  // ── доплата за скорость (vault_service.js bump) ─────────────────────────────
  // Одна подтверждённая монета основного вида (84): наименьшая из подходящих, а если таких нет —
  // самая большая. Проверяется по байтам своей транзакции, как любая тратимая монета. Доплата спасает деньги сейфа,
  // поэтому здесь хватает большинства обозревателей (одному несогласному её не остановить), а негодная монета
  // пропускается. С выдуманной монетой доплату просто не примет сеть.
  // exclude — монеты («txid:vout»), уже отданные другим доплатам.
  async function feeCoin({ netKey, minSats, exclude = [] }) {
    const fp = need(), coin = W.coinOf(netKey), mainnet = NETWORKS[netKey].chain === 'main';
    if (W.netKeyOf(coin, mainnet) !== netKey) throw new W.UtxoError('BAD_NETWORK', `кошелёк приложения не работает в сети ${netKey}`);
    await scan({ coin, mainnet });
    const sc = scans.get(`${fp}|${netKey}`), chain = chainFor(netKey);
    const taken = new Set(exclude);
    const id = (c) => `${c.txid}:${c.vout}`, sure = new Set(sc.coins.map(id));
    const kinds = [sc.coins, sc.most.filter(c => !sure.has(id(c)))].map(l => l.filter(c => c.purpose === 84 && !taken.has(id(c))));   // крупные вперёд
    const order = [...kinds.flatMap(l => l.filter(c => c.value > minSats).reverse()), ...kinds.flatMap(l => l.filter(c => c.value <= minSats))];
    const s = seed(); let watch, bad = null;
    try { watch = W.makeWatch(s, netKey); } finally { s.fill(0); }
    for (const c of order.slice(0, 20)) {
      try { await withBytes(chain, c, sc.result.tip, watch); return { txid: c.txid, vout: c.vout, amount: c.value, chain: c.chain, index: c.index }; }
      catch (e) { if (e.code !== 'IMMATURE') bad = e; }
    }
    if (bad) throw bad;
    return null;
  }
  function feeCoinKey(netKey, c) {
    const s = seed();
    try { return Uint8Array.from(W.keyAt(s, netKey, 84, c.chain, c.index)); } finally { s.fill(0); }
  }
  // Ставка для срочной доплаты. Берётся «быстрая», но не выше предела кошелька.
  async function rateFor(netKey) { return Math.min((await chainFor(netKey).feeRates()).fast, W.LIMITS.MAX_RATE); }
  async function publishRaw(netKey, raw, txid) {
    const r = await chainFor(netKey).broadcast(raw, txid);
    for (const k of [...scans.keys()]) if (k.endsWith('|' + netKey)) scans.delete(k);
    return r;
  }

  // Адрес этого же кошелька? Приём и сдача всех видов: первое окно обхода и всё, что нашёл обзор.
  async function ownsAddress(netKey, address) {
    const fp = fingerprint(), a = String(address || '').trim().toLowerCase();
    if (!fp || !a) return false;
    const sc = scans.get(`${fp}|${netKey}`);
    if (sc && sc.used.some((x) => x.toLowerCase() === a)) return true;
    await W.init();
    const s = seed(); let watch;
    try { watch = W.makeWatch(s, netKey); } finally { s.fill(0); }
    for (const p of watch.purposes) for (const br of [0, 1]) for (let i = 0; i < W.LIMITS.GAP; i++)
      if (watch.at(p, br, i).address.toLowerCase() === a) return true;
    return false;
  }

  // ── отправка ────────────────────────────────────────────────────────────────
  async function send(a) {
    const p = prepared;
    if (!p || typeof a.id !== 'string' || a.id !== p.id) throw new W.UtxoError('NOT_PREPARED', 'сначала подготовьте перевод заново');
    if (now() - p.at > PREPARED_TTL_MS) { prepared = null; throw new W.UtxoError('EXPIRED', 'подготовка устарела — подготовьте перевод заново'); }
    if (fingerprint() !== p.fp) { prepared = null; throw new W.UtxoError('WALLET_CHANGED', 'кошелёк сменился — подготовьте перевод заново'); }
    if (NETWORKS[p.netKey].chain === 'main' && !mainnetSendOpen(p.netKey)) throw new W.UtxoError('MAINNET_BLOCKED', 'отправка в основной сети пока закрыта');
    const b = p.built, net = NETWORKS[p.netKey];
    const lines = b.outputs.map(o => `  ${o.kind === 'to' ? 'получателю' : 'сдача себе'}: ${o.amount} ${net.ticker} → ${o.address}`);
    const ok = await confirm('Отправка ' + net.ticker, `Отправить ${b.sent} ${net.ticker}?`,
      `Сеть: ${net.name}\nПолучатель: ${b.to}\nСумма: ${b.sent} ${net.ticker}\nКомиссия сети: ${b.fee} ${net.ticker} ` +
      `(${b.feeRate} сат/вБ, ${b.vsize} вБ)\nВсего спишется: ${b.total} ${net.ticker}\n\nВыходы транзакции (из её байтов):\n${lines.join('\n')}\n\n` +
      'Перевод в сети необратим. Отправляйте только то, что запустили сами.', 'Отправить');
    if (!ok) throw new W.UtxoError('CANCELLED', 'Перевод отменён');
    if (prepared !== p) throw new W.UtxoError('NOT_PREPARED', 'подготовка сменилась, пока было открыто окно — подготовьте заново');
    prepared = null;
    const r = await chainFor(p.netKey).broadcast(b.raw, b.txid);
    scans.delete(`${p.fp}|${p.netKey}`);
    return { txid: b.txid, accepted: r.accepted, errors: r.errors, txPage: chainFor(p.netKey).txPage };
  }

  // Отпечаток фразы без входа — для общего окна замены при едином восстановлении.
  async function fingerprintOfPhrase(phrase) {
    await W.init();
    const s = W.seedFromMnemonic(phrase);
    try { return W.fingerprintOf(s); } finally { s.fill(0); }
  }

  // ── история (только чтение) ─────────────────────────────────────────────────
  // Операции кошелька по адресам, которые нашёл обход: дата, приход/расход, сумма,
  // комиссия, подтверждения. Ключей и подписей здесь нет: адреса берутся из
  // последнего обхода (или обход делается заново), транзакции — у обозревателей.
  // Сумма — по входам и выходам: что пришло на свои адреса минус что ушло с них.
  // В from/to — чужие адреса (страница помечает среди них адреса своих сейфов).
  const HISTORY_MAX = 500;
  async function history(a) {
    const fp = need();
    const netKey = netOf(a);
    let sc = scans.get(`${fp}|${netKey}`);
    if (!sc || !sc.used || now() - sc.at > 10 * 60_000) { await scan(a); sc = scans.get(`${fp}|${netKey}`); }
    const chain = chainFor(netKey);
    const own = new Set(sc.used);
    const tip = await chain.tip();
    const byId = new Map(), problems = new Set();
    let complete = true;
    for (const addr of sc.used) {
      const r = await chain.addressTxs(addr);
      (r.errors || []).forEach(e => problems.add(e));
      if (!r.complete) complete = false;
      for (const t of r.txs) if (!byId.has(t.txid)) byId.set(t.txid, t);
    }
    const txs = [...byId.values()].map(t => {
      let inOwn = 0n, outOwn = 0n, outAll = 0n;
      const from = new Set(), to = new Set();
      for (const v of t.vin) { if (v.addr && own.has(v.addr)) inOwn += v.value; else if (v.addr) from.add(v.addr); }
      for (const o of t.vout) { outAll += o.value; if (o.addr && own.has(o.addr)) outOwn += o.value; else if (o.addr) to.add(o.addr); }
      const net = outOwn - inOwn;
      const kind = inOwn === 0n ? 'in' : (to.size === 0 ? 'self' : 'out');
      const fee = t.fee !== null ? t.fee : (inOwn > 0n ? t.vin.reduce((s, v) => s + v.value, 0n) - outAll : null);
      return { txid: t.txid, height: t.height, time: t.time, conf: t.height === null ? 0 : Math.max(0, tip - t.height + 1),
        kind, amount: (net < 0n ? '-' : '') + W.fmt(net < 0n ? -net : net), fee: fee !== null && inOwn > 0n ? W.fmt(fee) : null,
        from: [...from].slice(0, 5), to: [...to].slice(0, 5) };
    });
    const hk = (x) => (x.height === null ? Infinity : x.height);   // неподтверждённые — сверху
    txs.sort((x, y) => (hk(x) === hk(y) ? 0 : (hk(y) > hk(x) ? 1 : -1)));
    return { netKey, name: NETWORKS[netKey].name, ticker: NETWORKS[netKey].ticker, tip, txPage: chain.txPage,
      txs: txs.slice(0, HISTORY_MAX), complete: complete && txs.length <= HISTORY_MAX, addresses: sc.used.length, problems: [...problems].slice(0, 5) };
  }

  // Адрес для приёма по номеру — без обозревателя (виден, даже если сеть не отвечает).
  async function receive(a) {
    need();
    await W.init();
    const netKey = netOf(a), idx = recvIndexOf(a);
    const s = seed();
    let watch;
    try { watch = W.makeWatch(s, netKey); } finally { s.fill(0); }
    return { receive: watch.at(84, 0, idx).address, index: idx };
  }

  // Связь с сетью монеты — для значка в углу пульта: отвечают ли обозреватели (номер последнего блока).
  // Без входа и без ключей: только чтение из сети.
  async function health(a) {
    await W.init();
    const tip = await chainFor(netOf(a)).tip();
    if (!Number.isFinite(tip) || tip <= 0) throw new Error('сеть не назвала номер последнего блока');
    return { ok: true, tip };
  }

  return { login, preview, logout, status, scan, history, receive, health, prepare, send, fingerprintOfPhrase, fundingTx, publishRaw, feeCoin, feeCoinKey, rateFor, ownsAddress, WALLET_ID };
}

module.exports = { createUtxoService, WALLET_ID };
