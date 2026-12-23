// UTXO-СЕЙФ В НАСТОЛЬНОМ ПРИЛОЖЕНИИ: создание, вывод, отмена, сторож.
//
// Логика сейфа — НЕ здесь. Всё, что касается денег (дерево скриптов, заранее
// подписанные переходы и отмены, проверка паспорта, разрешение сторожу, трата из
// UNVAULT, решения сторожа), делает тот же движок src/vault, что и команды
// vault_new / vault_withdraw / watcher: он собран в lib/vendor/vault_engine.js.
// Этот файл повторяет ШАГИ тех команд, но вместо терминала — окна приложения, а
// вместо своего узла — обозреватели (utxo_rpc.js, каждый — отдельный «узел»).
//
// Что где лежит:
//   <userData>/utxo-vaults/<сеть>/<id>/   bundle.json, READY, unvault-notes.json, meta.json
//   хранилище ключей (safeStorage)         фраза сейфа (ключи main/pult — ими выводят),
//                                          ключ якоря сторожа и ОТКРЫТЫЙ ключ revault
// Фраза revault (аварийный холодный ключ) приложением НЕ хранится: показывается
// один раз для записи на бумагу. Открытый revault хранится отдельно от паспорта:
// по нему сторож и загрузка узнают, что паспорт — именно этого сейфа (AV-R2-02).
//
// Порядок создания — как у vault_new, и он важен:
//   1) сейф строится и проверяется, пополнение собрано и подписано, НО не отправлено;
//   2) человек записывает обе фразы (окно фраз, проверка по словам);
//   3) нативное окно «положить X в сейф?» — и только после «да» пополнение уходит.
// Сбой или отказ на шагах 1–2 ничего не стоит: денег в сейфе ещё нет.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const W = require('./utxo_wallet.js');

const ID_RE = /^[0-9a-f]{16}$/;
const LEVELS = Object.freeze(['SAFE', 'VAULT', 'FORTRESS']);
const DEPTH = 2;                                   // отмен в запасе — как у vault_new по умолчанию
const NOTES_FILE = 'unvault-notes.json';
const META_FILE = 'meta.json';
// Резервный вывод: заранее подписанные ключом revault переводы на резервный адрес человека
// (его другой кошелёк). Комиссия проекта 10 % — как «возврат в безопасное место» в контракте.
const RESERVE_FEE_BPS = 1000n;
const RESERVE_FILE = 'reserve.json';
const RESERVE_HOLD = 'reserve-hold.json';          // свой сторож не отменяет переход резервного вывода
const RESERVE_HOLD_MS = 2 * 3600 * 1000;

class VaultError extends Error {
  constructor(code, msg) { super(msg); this.name = 'VaultError'; this.code = code; }
}

function createVaultService({ dir, keyStore, wallet, rpcsFor, ethRpcFor = () => null, confirm, showPhrases,
                              addressUtxos = null, askRevault = null,
                              engine: engineArg = null, now = Date.now, fs: fsx = fs } = {}) {
  if (!dir || !keyStore || !wallet || typeof rpcsFor !== 'function' || typeof confirm !== 'function' || typeof showPhrases !== 'function')
    throw new Error('createVaultService: нужны dir, keyStore, wallet, rpcsFor, confirm, showPhrases');
  let E = engineArg;
  const engine = () => (E || (E = require('./vendor/vault_engine.js')));

  const net = (k) => engine().networks.NETWORKS[k];
  const sats = (v) => { const t = BigInt(v).toString().padStart(9, '0'); return `${t.slice(0, -8)}.${t.slice(-8)}`.replace(/\.?0+$/, '') || '0'; };
  const hoursOf = (k, blocks) => Math.round(blocks * net(k).blockSeconds / 360) / 10;
  const vdirOf = (netKey, id) => path.join(dir, netKey, id);

  // ── секреты сейфа ──────────────────────────────────────────────────────────
  const encode = (o) => '0x' + Buffer.from(JSON.stringify(o), 'utf8').toString('hex');
  const decode = (k) => JSON.parse(Buffer.from(k.slice(2), 'hex').toString('utf8'));
  function secretsOf(id) {
    const s = decode(keyStore.getKey('v' + id));
    if (!s || typeof s.p !== 'string' || typeof s.r !== 'string' || typeof s.n !== 'string') throw new VaultError('SECRETS_CORRUPT', 'ключи сейфа в хранилище повреждены');
    return s;
  }
  function ownerKeys(netKey, phrase) {
    const k = engine().keys;
    return { main: k.deriveAuthKey(phrase, netKey, { index: 0 }), pult: k.deriveAuthKey(phrase, netKey, { index: 1 }) };
  }

  // Сейф приложения: паспорт загружается ТОЛЬКО с проверкой, что он под ключами
  // владельца (main/pult из фразы + revault из хранилища), — подложенный в
  // каталог чужой паспорт не загрузится.
  function load(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new VaultError('BAD_ID', 'неверный номер сейфа');
    const s = secretsOf(id);
    const vdir = vdirOf(s.n, id);
    const keys = ownerKeys(s.n, s.p);
    const H = engine().hex;
    const expectedKeys = { main: H.encode(keys.main.pub), pult: H.encode(keys.pult.pub), revault: s.r };
    const v = engine().lifecycle.loadVault(vdir, { expectedKeys });
    if (!v.bound) throw new VaultError('NOT_BOUND', 'паспорт сейфа не сходится с ключами приложения — сейф не обслуживается');
    return { id, netKey: s.n, vdir, bundle: v.bundle, U: v.unvault, V: v.vault, s, keys, expectedKeys };
  }
  // N-2 (REPORT_36, U-16): сейф FORTRESS — разрешение сторожу засчитывается только
  // с подписью холодного ключа revault. Признак берётся из паспорта (уровень
  // зашит в скрипты и проверяется при загрузке), а не из файла настроек:
  // вредонос с доступом к файлам не выключит его правкой meta.json.
  const needsRevault = (b) => b.level === 'FORTRESS';
  const levelsOf = (b) => b.presigned.chain ? b.presigned.chain.levels
    : [{ index: 0, from: b.funding, transition: b.presigned.unvault, cancel: null }];
  function readNotes(vdir) {
    const f = path.join(vdir, NOTES_FILE);
    if (!fsx.existsSync(f)) return {};
    const j = JSON.parse(fsx.readFileSync(f, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new VaultError('NOTES_CORRUPT', 'файл разрешений сторожу испорчен');
    return j;
  }
  function writeJson(vdir, name, obj) {
    const f = path.join(vdir, name), tmp = `${f}.${process.pid}.tmp`;
    const fd = fsx.openSync(tmp, 'w', 0o600);
    try { fsx.writeSync(fd, JSON.stringify(obj, null, 2) + '\n'); fsx.fsyncSync(fd); } finally { fsx.closeSync(fd); }
    fsx.renameSync(tmp, f);
  }
  // Резервные переводы для каждого уровня цепочки: трата начатого вывода (лист revault, без
  // ожидания) на резервный адрес + комиссия проекта 10 % + якорь для разгона. Уровень, где сумма
  // мала для правил комиссии сети (≤ 5 %, пол ставки), остаётся без резервного перевода.
  function buildReserve({ netKey, b, U, revault, to, feeSats }) {
    const card = net(netKey), T = engine().transitions, btc = engine().btc;
    const pol = (engine().fee.codePolicy(netKey) || {})[netKey] || {};
    const feeAddress = pol.coinFeeAddress || null;
    const feeScript = feeAddress ? btc.OutScript.encode(btc.Address(card).decode(feeAddress)) : null;
    const withAnchor = T.anchorFor(netKey, U.anchorPub || null, U.anchorKind || null) !== null;
    const levels = levelsOf(b).map((L) => {
      const carried = BigInt(L.transition.carried);
      let projectFee = null;
      if (feeScript) {
        const dust = T.dustThresholdFor(feeScript, netKey);
        let amt = (carried * RESERVE_FEE_BPS) / 10000n; if (amt < dust) amt = dust;
        projectFee = { script: feeScript, amount: amt };
      }
      try {
        const sp = T.buildUnvaultSpend({ unvaultState: U, path: 'cancel', utxo: { txid: L.transition.txid, vout: 0, amount: carried, confirmations: 0 },
          toAddress: to, sendAmount: 'all', feeSats, keys: { revault }, network: card, withAnchor, projectFee });
        T.checkPresignFeeRate(netKey, sp.fee, sp.vsize, `резервный перевод уровня ${L.index}`);
        return { i: L.index, from: L.transition.txid, raw: sp.raw, txid: sp.txid, send: String(sp.send), fee: String(sp.fee),
          projectFee: projectFee ? String(projectFee.amount) : '0' };
      } catch (e) { return { i: L.index, error: e.code || String(e.message).slice(0, 120) }; }
    });
    return { v: 1, to, feeBps: Number(RESERVE_FEE_BPS), feeAddress, levels };
  }
  const readReserve = (vdir) => { try { return JSON.parse(fsx.readFileSync(path.join(vdir, RESERVE_FILE), 'utf8')); } catch { return null; } };
  const holdActive = (vdir) => { try { const h = JSON.parse(fsx.readFileSync(path.join(vdir, RESERVE_HOLD), 'utf8')); return now() - Number(h.at) < RESERVE_HOLD_MS; } catch { return false; } };
  const readMeta = (vdir) => { try { return JSON.parse(fsx.readFileSync(path.join(vdir, META_FILE), 'utf8')); } catch { return {}; } };

  // Состояние — по ВСЕМ обозревателям сети (сторож без публикации: dryRun).
  async function where(v) {
    const r = await engine().watcher.watchOnce({ rpcs: rpcsFor(v.netKey), bundle: v.bundle, notes: readNotes(v.vdir), dryRun: true, ownerKeys: v.expectedKeys, requireRevault: needsRevault(v.bundle) });
    const row = r.report.find(x => x.state !== 'PASSED') || null;
    const L = row && Number.isInteger(row.level) ? levelsOf(v.bundle)[row.level] : null;
    return { row, L, report: r, verdict: r.verdict };
  }

  // Публикация во все обозреватели; «принято» — хотя бы одним.
  async function publish(netKey, raw, what) {
    const H = engine().hex;
    const txid = engine().btc.Transaction.fromRaw(H.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
    try { return (await wallet.publishRaw(netKey, raw, txid)).txid; }
    catch (e) { throw new VaultError('PUBLISH_FAILED', `${what}: сеть не приняла транзакцию — ${e.message}`); }
  }

  // ── создание ───────────────────────────────────────────────────────────────
  let creating = false;
  // netKeyOverride — только для тестов на regtest (страница сеть не выбирает:
  // каналы приложения передают монету и признак основной сети).
  // ── резервный адрес монеты — как аварийный адрес контракта ──────────────────
  // Один на сеть: у BTC и LTC адреса разные. Задать — сразу; поменять — только через 7 дней
  // ожидания, смену можно отменить. Без него сейф не открыть. Уже открытые сейфы выводят на
  // адрес, заданный при их открытии: их резервный перевод подписан заранее.
  const RADDR_FILE = 'reserve-address.json', RADDR_WAIT_MS = 7 * 24 * 3600 * 1000;
  const netKeyFor = (coin, mainnet, over) => (over && W.COINS[coin] && W.COINS[coin].reg === over ? over : W.netKeyOf(coin, mainnet === true));
  const raddrFile = (netKey) => path.join(dir, netKey, RADDR_FILE);
  function raddrSave(netKey, o) {
    fsx.mkdirSync(path.join(dir, netKey), { recursive: true, mode: 0o700 });
    fsx.writeFileSync(raddrFile(netKey), JSON.stringify(o), { mode: 0o600 });
  }
  function raddrLoad(netKey) {
    let o = null;
    try { o = JSON.parse(fsx.readFileSync(raddrFile(netKey), 'utf8')); } catch { o = null; }
    if (!o || typeof o.address !== 'string' || !o.address) return { address: null, setAt: 0, pending: null };
    const q = o.pending;
    let p = q && typeof q.address === 'string' && Number.isFinite(Number(q.unlocksAt)) ? { address: q.address, at: Number(q.at) || 0, unlocksAt: Number(q.unlocksAt) } : null;
    if (p && p.unlocksAt <= now()) { o = { address: p.address, setAt: p.unlocksAt }; p = null; raddrSave(netKey, o); }   // 7 дней прошли
    return { address: o.address, setAt: Number(o.setAt) || 0, pending: p };
  }
  function raddrCheck(netKey, address) {
    const card = net(netKey);
    try {
      const a = engine().networks.normalizeAddress(String(address || '').trim(), card);
      engine().btc.OutScript.encode(engine().btc.Address(card).decode(a));
      return a;
    } catch { throw new VaultError('BAD_RESERVE', `резервный адрес не из сети ${card.name}: проверьте монету и сеть`); }
  }
  const raddrView = (coin, netKey) => { const r = raddrLoad(netKey); return { coin, net: netKey, ticker: net(netKey).ticker, address: r.address, setAt: r.setAt, pending: r.pending }; };
  async function reserveAddress({ coin, mainnet, netKeyOverride = null } = {}) {
    return raddrView(coin, netKeyFor(coin, mainnet, netKeyOverride));
  }
  async function setReserveAddress({ coin, mainnet, address, netKeyOverride = null } = {}) {
    const netKey = netKeyFor(coin, mainnet, netKeyOverride), card = net(netKey);
    const to = raddrCheck(netKey, address);
    const cur = raddrLoad(netKey);
    if (cur.address === to || (cur.pending && cur.pending.address === to)) throw new VaultError('SAME_RESERVE', 'этот резервный адрес уже задан');
    const first = !cur.address;
    const ok = await confirm(first ? 'Резервный адрес' : 'Смена резервного адреса',
      first ? `Задать резервный адрес ${card.name}?` : `Поменять резервный адрес ${card.name}?`,
      `Адрес: ${to}\n\n` + (first
        ? 'Сюда одной кнопкой уйдут деньги сейфов этой сети при опасности (комиссия проекта 10 %). Это должен быть ваш другой кошелёк — не этот и не биржа.\nПоменять потом можно только через 7 дней ожидания.'
        : `Сейчас: ${cur.address}\nНовый адрес вступит в силу через 7 дней — для новых сейфов. Уже открытые сейфы выводят на адрес, заданный при их открытии.`),
      first ? 'Задать' : 'Запросить смену');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    if (first) raddrSave(netKey, { address: to, setAt: now() });
    else raddrSave(netKey, { address: cur.address, setAt: cur.setAt, pending: { address: to, at: now(), unlocksAt: now() + RADDR_WAIT_MS } });
    return raddrView(coin, netKey);
  }
  async function cancelReserveAddress({ coin, mainnet, netKeyOverride = null } = {}) {
    const netKey = netKeyFor(coin, mainnet, netKeyOverride), cur = raddrLoad(netKey);
    if (cur.pending) raddrSave(netKey, { address: cur.address, setAt: cur.setAt });
    return raddrView(coin, netKey);
  }

  async function create({ coin, mainnet, level, amount, lang = 'ru', words = 24, netKeyOverride = null, reserve = null }) {
    if (creating) throw new VaultError('BUSY', 'сейф уже создаётся — дождитесь конца');
    creating = true;
    let vdir = null, funded = false, keyPut = null, publishing = false;
    try {
      const netKey = netKeyOverride && W.COINS[coin] && W.COINS[coin].reg === netKeyOverride ? netKeyOverride : W.netKeyOf(coin, mainnet === true);
      const N = engine().networks;
      N.assertMainnetOpen(netKey, 'vault');
      if (!LEVELS.includes(level)) throw new VaultError('BAD_LEVEL', 'уровень: SAFE, VAULT или FORTRESS');
      if (words !== 12 && words !== 24) throw new VaultError('BAD_WORDS', 'фразы сейфа — 12 или 24 слова');
      const amountSats = W.parseAmount(String(amount), netKey);
      N.assertVaultAmount(netKey, amountSats);
      const card = net(netKey), keyed = card.anchor === 'p2wsh-key', isLtc = netKey.startsWith('ltc');
      // как у vault_new; в тестовом signet блоки почти пустые — комиссии меньше, чтобы сейф
      // открывался с монет крана (там дают 1 000–10 000 сат за раз, до 5 раз в сутки). Переход
      // 172 вБ → 350 сат, отмена 188 вБ → 350 сат (≈2 сат/вБ при минимуме сети 1): наименьший
      // сейф ~0.00011 (меньше — комиссия перехода больше 5 % суммы). Основная сеть — без изменений.
      const signet = card.chain === 'signet';
      const FEE = isLtc ? 9000n : (signet ? 350n : 2000n), CFEE = isLtc ? 12000n : (signet ? 350n : 2500n);
      // Резервный адрес обязателен — как аварийный адрес контракта: без него сейф не открыть.
      // Он один на сеть и задаётся во вкладке «Аварийный адрес»; явный адрес в вызове — для проверок.
      const explicitReserve = reserve !== null && reserve !== undefined && String(reserve).trim() !== '';
      const reserveTo = explicitReserve ? raddrCheck(netKey, reserve) : raddrLoad(netKey).address;
      if (!reserveTo) throw new VaultError('NEED_RESERVE', `сначала задайте резервный адрес ${card.name} во вкладке «Аварийный адрес»`);

      const ownerPhrase = engine().keys.newMnemonic(words);
      const { main, pult } = ownerKeys(netKey, ownerPhrase);
      const revaultPhrase = engine().domains.generateRevaultMnemonic(words);
      const revault = Object.assign(engine().domains.revaultFromMnemonic(revaultPhrase), { keepPriv: true });
      const anchorPriv = Uint8Array.from(engine().entropy.secureRandom(32));
      const anchorPub = engine().secp256k1.getPublicKey(anchorPriv, true);

      const id = crypto.randomBytes(8).toString('hex');
      vdir = vdirOf(netKey, id);
      fsx.mkdirSync(vdir, { recursive: true, mode: 0o700 });
      let funding = null;
      const V = await engine().setupSigner.withSetupSigners(DEPTH + 1, (ss) => engine().lifecycle.createVault({
        dir: vdir, netKey, level, mainPub: main.pub, pultPub: pult.pub, revault, mnemonics: [ownerPhrase],
        domainScan: { netKeys: [netKey], scanDepth: 3 }, anchorPub: keyed ? anchorPub : null, signers: ss, chainDepth: DEPTH,
        fund: async (address) => { funding = await wallet.fundingTx({ netKey, to: address, amountSats }); return { txid: funding.txid, vout: funding.vout, amount: funding.amount, raw: funding.raw }; },
        feeSats: FEE, cancelFee: CFEE,
      }));
      const H = engine().hex;
      const loaded = engine().lifecycle.loadVault(vdir, { expectedKeys: { main: H.encode(main.pub), pult: H.encode(pult.pub), revault: H.encode(revault.pub) } });
      if (!loaded.bound) throw new VaultError('NOT_BOUND', 'сейф создан, но не сверяется с ключами — пополнение не отправлено');
      // Резервные переводы подписываются сейчас, пока ключ revault ещё в памяти (после фраз он стирается).
      if (reserveTo) {
        if (reserveTo === V.bundle.vault.address) throw new VaultError('BAD_RESERVE', 'резервный адрес совпал с адресом сейфа');
        writeJson(vdir, RESERVE_FILE, buildReserve({ netKey, b: V.bundle, U: loaded.unvault, revault, to: reserveTo, feeSats: CFEE }));
      }
      const core = engine().core.encodeCore(engine().core.exportCore(V.bundle));

      // Фразы — человеку ДО денег. Закрыл окно — сейф пуст и удаляется.
      await showPhrases({ owner: ownerPhrase, revault: revaultPhrase, lang, address: V.bundle.vault.address });
      if (revault.priv) { revault.priv.fill(0); revault.priv = null; }

      keyStore.put('v' + id, V.bundle.vault.address, encode({ p: ownerPhrase, a: H.encode(anchorPriv), r: H.encode(revault.pub), n: netKey }));
      keyPut = 'v' + id;
      anchorPriv.fill(0);

      const b = V.bundle, f = funding.preview;
      const ok = await confirm('Пополнение сейфа', `Положить ${sats(b.funding.amount)} ${card.ticker} в сейф?`,
        `Сеть: ${card.name}\nУровень: ${level} — обычный вывод через ${b.N} блоков (~${hoursOf(netKey, b.N)} ч)\n` +
        `Адрес сейфа: ${b.vault.address}\n\nПополнение (из байтов транзакции):\n` +
        f.outputs.map(o => `  ${o.amount} ${card.ticker} → ${o.address}${o.kind === 'change' ? ' (сдача себе)' : ' (сейф)'}`).join('\n') +
        `\n  комиссия сети: ${f.fee} ${card.ticker}\n\nОбе фразы записаны? После отправки деньги выводятся только через сейф.`, 'Положить в сейф');
      if (!ok) throw new VaultError('CANCELLED', 'Пополнение отменено — сейф не создан');
      // С этой минуты деньги могли уйти в сеть, даже если ответ обозревателя не дошёл (обрыв связи):
      // паспорт и ключи сейфа больше не удаляются — без них пополненный сейф не вывести.
      publishing = true;
      let txid;
      try { txid = await publish(netKey, b.funding.raw, 'пополнение сейфа'); }
      catch (e) {
        // Ответа нет: неизвестно, дошло ли пополнение до сети. Отметку пишем, если получится;
        // сейф и ключи не трогаем в любом случае (сейф виден в списке по ключу и паспорту и без отметки).
        try {
          const sent = engine().btc.Transaction.fromRaw(engine().hex.decode(b.funding.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
          writeJson(vdir, META_FILE, { id, netKey, level, createdAt: new Date(now()).toISOString(), fundingTxid: sent, fundingUnconfirmed: true });
        } catch (_) { /* отметка не записалась — сейф и ключи всё равно сохранены */ }
        throw new VaultError('FUNDING_UNCERTAIN', `не удалось подтвердить, дошло ли пополнение до сети (${e.message}) — сейф и его ключи сохранены: не удаляйте сейф и через несколько минут проверьте его в списке`);
      }
      funded = true;
      writeJson(vdir, META_FILE, { id, netKey, level, createdAt: new Date(now()).toISOString(), fundingTxid: txid });
      return { id, netKey, address: b.vault.address, amount: sats(b.funding.amount), ticker: card.ticker, fundingTxid: txid, core, N: b.N };
    } catch (e) {
      // Денег в сейфе нет — убираем следы, чтобы пустой сейф не висел в списке. После попытки
      // отправить пополнение не удаляем ничего: деньги могли дойти до сети.
      if (!funded && !publishing) {
        if (keyPut) { try { keyStore.remove(keyPut); } catch (_) { /* нечего убирать */ } }
        if (vdir) { try { fsx.rmSync(vdir, { recursive: true, force: true }); } catch (_) { /* уже нет */ } }
      }
      throw e;
    } finally { creating = false; }
  }

  // ── список и состояние ─────────────────────────────────────────────────────
  function ids() {
    return keyStore.list().filter(w => /^v[0-9a-f]{16}$/.test(w.walletId)).map(w => w.walletId.slice(1));
  }
  async function list({ coin = null, mainnet = null } = {}) {
    const out = [];
    for (const id of ids()) {
      let v;
      try { v = load(id); }
      catch (e) { out.push({ id, error: e.message }); continue; }
      const c = W.coinOf(v.netKey), isMain = net(v.netKey).chain === 'main';
      if (coin && c !== coin) continue;
      if (mainnet !== null && isMain !== (mainnet === true)) continue;
      const b = v.bundle, card = net(v.netKey);
      const item = { id, netKey: v.netKey, name: card.name, ticker: card.ticker, coin: c, level: b.level, N: b.N, P: b.P,
        address: b.vault.address, amount: sats(b.funding.amount), hoursN: hoursOf(v.netKey, b.N), meta: readMeta(v.vdir) };
      const R = readReserve(v.vdir);
      item.reserve = R ? { to: R.to, feeBps: R.feeBps, levels: (R.levels || []).filter((x) => x && x.raw).length } : null;
      try {
        const w = await where(v);
        item.verdict = w.verdict;
        item.warnings = (w.report.warnings || []).map(x => x.message).slice(0, 3);
        if (!w.row) item.state = 'EMPTY';
        else {
          item.state = w.row.state; item.level = b.level; item.levelIndex = w.row.level; item.confirmations = w.row.confirmations;
          item.amountNow = sats(w.row.state === 'IDLE' ? w.L.from.amount : w.L.transition.carried);
          item.canCancel = !!(w.L && w.L.cancel);
          item.reserveReady = !!(R && w.L && (R.levels || []).some((x) => x && x.raw && x.i === w.L.index));
          if (w.row.state === 'UNVAULTED') {
            item.authorized = w.row.authorized === true;
            item.blocksLeft = Math.max(0, b.N - (w.row.confirmations || 0));
          }
        }
      } catch (e) { item.state = 'UNKNOWN'; item.error = e.message; }
      // N-1 (REPORT_36): посторонние монеты на адресе сейфа. Для них нет заранее
      // подписанного перехода, ключ адреса уничтожен при создании — потратить их
      // нельзя ничем. Человек должен об этом узнать, а не обнаружить потом.
      // Сбой обозревателя не ломает список: предупреждение просто не появится.
      if (addressUtxos) {
        try {
          const us = await addressUtxos(v.netKey, b.vault.address);
          const a = engine().lifecycle.auditVaultUtxos(v.vdir, us);
          if (a.orphans.length) {
            item.orphans = a.orphans.length;
            item.orphansAmount = sats(a.orphans.reduce((s, u) => s + BigInt(u.amount), 0n));
          }
        } catch (_) { /* без проверки сирот — список всё равно нужен */ }
      }
      out.push(item);
    }
    return out;
  }

  // ── вывод: начать ──────────────────────────────────────────────────────────
  async function start({ id, lang = 'ru' }) {
    const v = load(id), card = net(v.netKey);
    engine().networks.assertMainnetOpen(v.netKey, 'vault');
    const w = await where(v);
    if (!w.row || !w.L) throw new VaultError('NO_EVIDENCE', 'обозреватели не видят выходов этого сейфа: выводить нечего (или пополнение ещё не дошло)');
    if (w.row.state !== 'IDLE') throw new VaultError('ALREADY_STARTED', 'вывод уже начат — дождитесь окончания ожидания и завершите его');
    const L = w.L, b = v.bundle;
    const ok = await confirm('Начать вывод из сейфа', `Начать вывод ${sats(L.from.amount)} ${card.ticker}?`,
      `Сеть: ${card.name}\nСейф: ${b.vault.address}\n\nСейчас публикуется заранее подписанный переход. Завершить вывод можно будет через ${b.N} блоков (~${hoursOf(v.netKey, b.N)} ч).\n` +
      (L.cancel ? 'До этого вывод можно отменить — деньги вернутся в сейф.' : 'ВНИМАНИЕ: это последний уровень цепочки — заранее подписанной отмены у него нет.') +
      (needsRevault(b) ? '\n\nСейф FORTRESS: дальше понадобится аварийная фраза revault с бумаги.' : '') +
      '\n\nЕсли вы видите это окно, а вывод не начинали, — нажмите «Отмена».', 'Начать вывод');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    // Разрешение сторожу — ДО публикации: иначе свой же сторож примет вывод за кражу.
    const notes = readNotes(v.vdir);
    let revaultPriv = null;
    if (needsRevault(b)) {
      if (typeof askRevault !== 'function') throw new VaultError('NO_REVAULT_INPUT', 'для сейфа FORTRESS нужен ввод фразы revault — он недоступен');
      const H = engine().hex;
      const fromPhrase = (ph) => engine().domains.revaultFromMnemonic(ph);
      const check = (ph) => { try { const r = fromPhrase(ph); const okPub = H.encode(r.pub) === v.s.r; r.priv.fill(0); return okPub; } catch { return false; } };
      let got;
      try { got = await askRevault({ lang, check }); }
      catch (e) { throw new VaultError('CANCELLED', 'Вывод не начат: фраза revault не введена'); }
      const r = fromPhrase(got && got.phrase);
      if (H.encode(r.pub) !== v.s.r) { r.priv.fill(0); throw new VaultError('WRONG_REVAULT', 'это не фраза revault этого сейфа — вывод не начат'); }
      revaultPriv = r.priv;
    }
    let note;
    try {
      note = engine().watcher.authorizeUnvault({ netKey: v.netKey, txid: L.from.txid, vout: L.from.vout, mainPriv: v.keys.main.priv, pultPriv: v.keys.pult.priv, revaultPriv });
    } finally { if (revaultPriv) revaultPriv.fill(0); }
    if (!engine().watcher.verifyUnvaultNote(note, L.from.txid, L.from.vout, b.keys, v.netKey) || (needsRevault(b) && !note.sigRevault))
      throw new VaultError('NOTE_INVALID', 'разрешение не прошло собственную проверку — вывод не начат');
    notes[engine().watcher.noteKey(L.from.txid, L.from.vout)] = note;
    writeJson(v.vdir, NOTES_FILE, notes);
    const txid = await publish(v.netKey, L.transition.raw, 'переход VAULT → UNVAULT');
    return { txid, N: b.N, hours: hoursOf(v.netKey, b.N) };
  }

  // ── вывод: завершить ───────────────────────────────────────────────────────
  async function finish({ id, to, feeRate = null }) {
    const v = load(id), card = net(v.netKey), E2 = engine();
    E2.networks.assertMainnetOpen(v.netKey, 'vault');
    const w = await where(v);
    if (!w.row || w.row.state !== 'UNVAULTED') throw new VaultError('NOT_STARTED', 'вывод не начат: сначала «Начать вывод»');
    const b = v.bundle, L = w.L;
    const conf = w.row.confirmations || 0;
    if (conf < b.N) throw new VaultError('TOO_EARLY', `ожидание ещё идёт: осталось ${b.N - conf} блоков (~${hoursOf(v.netKey, b.N - conf)} ч)`);
    const H = E2.hex, btc = E2.btc;
    if (typeof to !== 'string' || !to.trim()) throw new VaultError('NO_DESTINATION', 'укажите адрес, на который вывести');
    const toAddr = E2.networks.normalizeAddress(to.trim(), card);
    let toScript;
    try { toScript = H.encode(btc.OutScript.encode(btc.Address(card).decode(toAddr))); }
    catch { throw new VaultError('WRONG_NETWORK', `адрес получателя не из сети ${card.name}`); }
    const own = new Set([H.encode(v.V.p.script), H.encode(v.U.p.script),
      ...levelsOf(b).map(x => x.vault && x.vault.script).filter(Boolean).map(s2 => String(s2).toLowerCase())]);
    if (own.has(toScript)) throw new VaultError('VAULT_ADDRESS', 'получатель — адрес этого же сейфа: деньги оттуда не выйдут');

    // Комиссия проекта: монета или ANCR — по переключателю Creator в Ethereum.
    const ethRpc = ethRpcFor(v.netKey);
    const live = await E2.fee.livePolicy(v.netKey, { ethRpc });
    const paid = await E2.fee.assertFastWithdrawPaid({ bundle: b, path: 'normal', txHash: null, ethRpc, policy: live.policy })
      .catch((e) => { throw new VaultError(e.code || 'FEE_REQUIRED', e.code === 'FEE_REQUIRED' || /ANCR/.test(e.message)
        ? 'быстрый вывод сейчас оплачивается в ANCR — в приложении это пока не поддерживается; используйте vault_withdraw или медленный путь' : e.message); });
    const projectFee = paid.mode === 'coin' ? { script: paid.output.script, amount: paid.output.amount } : null;
    if (projectFee && own.has(String(projectFee.script).toLowerCase())) throw new VaultError('VAULT_ADDRESS', 'адрес комиссии совпал с адресом сейфа — вывод остановлен');

    let rate = feeRate !== null && feeRate !== undefined && feeRate !== '' ? Number(feeRate) : null;
    if (rate === null) {
      try { const est = await rpcsFor(v.netKey)[0]('estimatesmartfee', [6]); if (est && est.feerate > 0) rate = Math.ceil(est.feerate * 1e5); } catch { /* без оценки */ }
      if (rate === null) rate = card.presignMinFeeRate || 2;
    }
    if (!(rate >= 1) || rate > 5000) throw new VaultError('BAD_FEERATE', 'ставка комиссии: от 1 до 5000 сат/вБ');
    const utxo = { txid: L.transition.txid, vout: 0, amount: BigInt(L.transition.carried), confirmations: conf };
    const keys = { main: v.keys.main, pult: v.keys.pult };
    const build = (feeSats) => E2.transitions.buildUnvaultSpend({ unvaultState: v.U, path: 'normal', utxo, toAddress: toAddr, projectFee,
      sendAmount: 'all', feeSats, keys, network: card });
    // Пробная сборка нужна только ради размера; её комиссия обязана укладываться в 5 % суммы,
    // иначе вывод из небольшого сейфа (< 0.0002) отказывал бы ещё до расчёта настоящей комиссии.
    const probeFee = utxo.amount / 20n < 1000n ? utxo.amount / 20n : 1000n;
    const probe = build(probeFee);
    const spend = build(BigInt(Math.ceil(rate * probe.vsize)));
    // Окно — из БАЙТОВ готовой транзакции.
    const p = E2.parse.parseTx(spend.raw, [utxo.amount]);
    const expected = projectFee ? 2 : 1;
    const feeOk = !projectFee || (p.outputs[1] && p.outputs[1].script === projectFee.script && p.outputs[1].amount === projectFee.amount);
    if (p.outputs.length !== expected || p.outputs[0].script !== toScript || !feeOk)
      throw new VaultError('TX_DRIFT', 'собранная транзакция платит не только получателю и комиссии проекта — вывод остановлен');
    const lines = p.outputs.map((o) => {
      let a = null; try { a = btc.Address(card).encode(btc.OutScript.decode(H.decode(o.script))); } catch { /* нестандартный */ }
      return `  ${sats(o.amount)} ${card.ticker} → ${a || '(нестандартный выход)'}${o.script === toScript ? '' : '  ← комиссия проекта'}`;
    });
    const ok = await confirm('Завершить вывод из сейфа', `Вывести ${sats(p.outputs[0].amount)} ${card.ticker}?`,
      `Сеть: ${card.name}\nПолучатель: ${toAddr}\n\nВыходы транзакции (из её байтов):\n${lines.join('\n')}\n  комиссия сети: ${sats(p.fee)} ${card.ticker} (${rate} сат/вБ)\n\nПеревод необратим.`, 'Вывести');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const txid = await publish(v.netKey, spend.raw, 'вывод');
    return { txid, amount: sats(p.outputs[0].amount), ticker: card.ticker };
  }

  // ── резервный вывод ────────────────────────────────────────────────────────
  // Перевод текущего уровня, проверенный по БАЙТАМ: тратит именно этот переход, выходы —
  // резервный адрес, комиссия проекта и (не больше одного) якорь.
  async function reservePlan(id) {
    const v = load(id), card = net(v.netKey);
    const R = readReserve(v.vdir);
    if (!R) throw new VaultError('NO_RESERVE', 'у этого сейфа нет резервного адреса — резервный вывод недоступен');
    const w = await where(v);
    if (!w.row || !w.L) throw new VaultError('NO_EVIDENCE', 'обозреватели не видят выходов этого сейфа: выводить нечего (или пополнение ещё не дошло)');
    const L = w.L, lv = (R.levels || []).find((x) => x && x.raw && x.i === L.index);
    if (!lv) throw new VaultError('NO_RESERVE_LEVEL', 'на этом уровне сейфа резервного перевода нет: сумма мала для комиссии сети');
    const H = engine().hex, btc = engine().btc;
    const scr = (a) => H.encode(btc.OutScript.encode(btc.Address(card).decode(a)));
    const tx = btc.Transaction.fromRaw(H.decode(lv.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    const carried = BigInt(L.transition.carried);
    const p = engine().parse.parseTx(lv.raw, [carried]);
    const toScript = scr(R.to), feeScript = R.feeAddress ? scr(R.feeAddress) : null;
    const toOut = p.outputs.find((o) => o.script === toScript);
    const feeOut = feeScript ? p.outputs.find((o) => o.script === feeScript) : null;
    const rest = p.outputs.filter((o) => o !== toOut && o !== feeOut);
    const inOk = tx.inputsLength === 1 && H.encode(tx.getInput(0).txid) === L.transition.txid && tx.getInput(0).index === 0;
    // Комиссия проекта — ровно 10 % (не меньше: доход проекта; не больше: деньги человека; минимум — порог пыли).
    const want = (carried * BigInt(R.feeBps)) / 10000n;
    const dust = feeScript ? engine().transitions.dustThresholdFor(H.decode(feeScript), v.netKey) : 0n;
    const feeOk = !feeScript || (feeOut && feeOut.amount >= want && feeOut.amount <= (want > dust ? want : dust) + 1n);
    if (!inOk || !toOut || !feeOk || rest.length > 1 || rest.some((o) => o.amount > 100000n))
      throw new VaultError('TX_DRIFT', 'резервный перевод не совпал с ожидаемым — вывод остановлен');
    return { v, card, R, w, L, lv, toAmount: toOut.amount, feeAmount: feeOut ? feeOut.amount : 0n, netFee: p.fee, carried };
  }
  async function reservePreview({ id }) {
    const P = await reservePlan(id);
    return { to: P.R.to, tail: P.R.to.slice(-4), amount: sats(P.toAmount), fee: sats(P.feeAmount), feeBps: P.R.feeBps,
      netFee: sats(P.netFee), total: sats(P.w.row.state === 'IDLE' ? BigInt(P.L.from.amount) : P.carried),
      ticker: P.card.ticker, level: P.L.index, state: P.w.row.state };
  }
  async function reserve({ id, tail = null }) {
    const P = await reservePlan(id);
    const { v, card, R, w, L, lv } = P;
    engine().networks.assertMainnetOpen(v.netKey, 'vault');
    if (tail === null || String(tail).trim().toLowerCase() !== R.to.slice(-4).toLowerCase())
      throw new VaultError('BAD_TAIL', 'последние 4 символа резервного адреса не совпали — вывод не начат');
    const idle = w.row.state === 'IDLE';
    const ok = await confirm('Резервный вывод', `Отправить ${sats(P.toAmount)} ${card.ticker} на резервный адрес?`,
      `Сеть: ${card.name}\nРезервный адрес: ${R.to}\n\nВыходы транзакции (из её байтов):\n  ${sats(P.toAmount)} ${card.ticker} → ${R.to}\n` +
      (P.feeAmount ? `  ${sats(P.feeAmount)} ${card.ticker} → ${R.feeAddress}  ← комиссия проекта ${Number(R.feeBps) / 100} %\n` : '') +
      `  комиссия сети: ${sats(P.netFee)} ${card.ticker}\n\n` +
      (idle ? 'Сначала публикуется заранее подписанный переход, сразу за ним — резервный перевод.\n' : '') +
      'Сейф после этого закрывается. Перевод необратим.', 'Отправить на резерв');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    writeJson(v.vdir, RESERVE_HOLD, { at: now(), level: L.index, txid: lv.txid });
    let transTxid = L.transition.txid, txid;
    try {
      if (idle) transTxid = await publish(v.netKey, L.transition.raw, 'резервный вывод: переход');
      txid = await publish(v.netKey, lv.raw, 'резервный вывод');
    } catch (e) {
      // Резервный перевод не ушёл — свой сторож снова защищает как обычно (отменит переход, если он висит).
      try { fsx.rmSync(path.join(v.vdir, RESERVE_HOLD), { force: true }); } catch (_) { /* нечего убирать */ }
      throw e;
    }
    // ownTrans: переход опубликовали мы сами (из покоя). Чужой переход своим НЕ помечается:
    // если резервный перевод застрянет, сторож обязан отменить вывод вора.
    return { txid, transTxid, ownTrans: idle, to: R.to, amount: sats(P.toAmount), ticker: card.ticker };
  }

  // ── отмена ─────────────────────────────────────────────────────────────────
  async function cancel({ id }) {
    const v = load(id), card = net(v.netKey);
    const w = await where(v);
    if (!w.row || w.row.state !== 'UNVAULTED') throw new VaultError('NOTHING_TO_CANCEL', 'отменять нечего: вывод не начат');
    if (!w.L.cancel) throw new VaultError('TERMINAL_LEVEL', 'это последний уровень цепочки: заранее подписанной отмены нет. Вернуть деньги в сейф можно только ключом revault');
    const ok = await confirm('Отменить вывод', `Отменить вывод из сейфа?`,
      `Сеть: ${card.name}\nДеньги вернутся в сейф следующего уровня: ${w.L.cancel.to}\nКлючи для этого не нужны — отмена подписана заранее.`, 'Отменить вывод');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const txid = await publish(v.netKey, w.L.cancel.raw, 'отмена');
    return { txid };
  }

  // ── резервная строка ───────────────────────────────────────────────────────
  // ── строка для сторожа на телефоне ────────────────────────────────────────
  // Только то, что нужно наблюдателю: txid переходов и ГОТОВЫЕ заранее
  // подписанные отмены. Ключей нет: по этой строке нельзя ни вывести деньги,
  // ни начать вывод — только опубликовать отмену, а это всегда безвредно.
  function watchPlan({ id }) {
    const v = load(id), b = v.bundle, H = engine().hex, btc = engine().btc;
    const txidOf = (raw) => btc.Transaction.fromRaw(H.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
    const R = readReserve(v.vdir);
    const levels = levelsOf(b).map((L, i) => {
      const rv = R && (R.levels || []).find((x) => x && x.raw && x.i === L.index);
      return {
        i, fromTxid: L.from.txid, fromVout: L.from.vout,
        transTxid: L.transition.txid || txidOf(L.transition.raw),
        cancelRaw: L.cancel ? L.cancel.raw : null,
        cancelTxid: L.cancel ? txidOf(L.cancel.raw) : null,
        // Резервный перевод этого уровня: сторож телефона видит, что деньги ушли на резерв, и молчит.
        ...(rv ? { reserveTxid: rv.txid } : {}),
      };
    });
    const plan = { v: 1, id, net: v.netKey, level: b.level, N: b.N, address: b.vault.address, levels };
    const json = JSON.stringify(plan);
    const sum = crypto.createHash('sha256').update(json).digest('hex').slice(0, 16);
    return { text: `AVWATCH1.${Buffer.from(json, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${sum}`, levels: levels.length, address: b.vault.address };
  }

  function core({ id }) {
    const v = load(id);
    return { core: engine().core.encodeCore(engine().core.exportCore(v.bundle)), address: v.bundle.vault.address };
  }

  // ── сторож ─────────────────────────────────────────────────────────────────
  // Обходит все сейфы приложения. Чужой вывод (без разрешения) отменяется сам,
  // заранее подписанной отменой. Любой переход — событие для человека (U-16).
  let watching = false;
  const lastWatch = new Map();
  async function watchAll() {
    if (watching) return { busy: true };
    watching = true;
    const events = [];
    try {
      for (const id of ids()) {
        let v;
        try { v = load(id); } catch (e) { events.push({ id, kind: 'error', message: e.message }); continue; }
        try {
          const r = await engine().watcher.watchOnce({ rpcs: rpcsFor(v.netKey), bundle: v.bundle, notes: readNotes(v.vdir), ownerKeys: v.expectedKeys, requireRevault: needsRevault(v.bundle), dryRun: holdActive(v.vdir) });
          lastWatch.set(id, { at: now(), verdict: r.verdict });
          for (const row of r.report) {
            if (row.action && row.action !== 'none')
              events.push({ id, netKey: v.netKey, address: v.bundle.vault.address, kind: row.action, level: row.level,
                cancelTxid: row.cancelTxid || null, error: row.error || null });
          }
        } catch (e) { events.push({ id, kind: 'error', message: e.message }); }
      }
    } finally { watching = false; }
    return { events };
  }

  return { create, list, start, finish, cancel, reserve, reservePreview, reserveAddress, setReserveAddress, cancelReserveAddress,
    core, watchPlan, watchAll, LEVELS, DEPTH };
}

module.exports = { createVaultService, VaultError, LEVELS };
