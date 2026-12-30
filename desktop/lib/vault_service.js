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
//   хранилище ключей (safeStorage)         основная фраза сейфа (ключи main/pult — ими выводят),
//                                          ключ якоря сторожа и ОТКРЫТЫЙ ключ revault
// Запасная фраза (аварийный холодный ключ) приложением НЕ хранится: показывается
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
const VF = require('./vault_files.js');
const PL = require('./phone_link.js');
const CF = require('./core_file.js');

const ID_RE = /^[0-9a-f]{16}$/;
const LEVELS = Object.freeze(['SAFE', 'VAULT', 'FORTRESS']);
const DEPTH = 2;                                   // отмен в запасе — как у vault_new по умолчанию
const NOTES_FILE = 'unvault-notes.json';
const META_FILE = 'meta.json';
// Аварийный вывод: заранее подписанные ключом revault переводы на аварийный адрес человека
// (его другой кошелёк). Комиссия проекта 10 % — как «возврат в безопасное место» в контракте.
const RESERVE_FEE_BPS = 1000n;
const RESERVE_FILE = 'reserve.json';
// Пауза своего сторожа на время аварийного вывода. Держится ТОЛЬКО в памяти: файлом её мог подложить
// вредонос (с датой из будущего — навсегда), и сторож молчал бы при краже. После перезапуска паузы нет:
// ушедший аварийный перевод сторож и так видит в сети, а не ушедший — обязан отменить.
const RESERVE_HOLD_MS = 2 * 3600 * 1000;
// Вторая копия файлов сейфа — в подкаталоге: один испорченный байт не должен выключать защиту.
const COPY_DIR = 'copy';
const BUNDLE_FILE = 'bundle.json', READY_FILE = 'READY';
// Под паролем человека: основная фраза сейфа, подписи переходов и переводы на резерв. Сторожу остаётся паспорт без
// этих подписей: он видит сейф и отменяет чужой вывод, но начать вывод или закрыть сейф им нельзя.
const LOCK_FILE = 'locked.json';
// ВТОРОЕ УСТРОЙСТВО. Начало вывода и закрытие сейфа человек может доверить телефону: подписи переходов и переводы на резерв
// уходят на него, а на компьютере остаются запечатанными на бумажную запасную фразу (телефон потерян — они вернутся).
// Дальше для вывода нужны оба: компьютер подписывает разрешение, телефон его проверяет и публикует переход.
const PAPER_FILE = 'paper.json';
// Доплата за скорость: цель — «быстрая» ставка сети с запасом; не больше четверти спасаемой суммы.
const BUMP_CHILD_VB = 200, BUMP_CAP_DIV = 4n;
// После доплаты на выходе кошелька должно остаться больше порога пыли любой из сетей.
const BUMP_LEFT = 5000n;
// Последний рубеж: на последнем уровне отмены нет, поэтому чужой вывод, на который человек не ответил
// половину срока ожидания, сторож сам опережает аварийным переводом. Приложение могли открыть только
// что, когда половина срока уже прошла, — после первой тревоги у человека есть ещё и время ответить.
const LAST_RESORT_DIV = 2, LAST_RESORT_GRACE_MS = 30 * 60_000;
// Новый сейф обозреватели видят не сразу: первые минуты «монет не видно» — не повод для тревоги.
const FRESH_MS = 60 * 60_000;
const WHAT = Object.freeze({ start: 'переход VAULT → UNVAULT', cancel: 'отмена', reserve: 'аварийный вывод' });

class VaultError extends Error {
  constructor(code, msg) { super(msg); this.name = 'VaultError'; this.code = code; }
}

function createVaultService({ dir, keyStore, wallet, rpcsFor, confirm, showPhrases,
                              addressUtxos = null, askRevault = null, askOwner = null, askPassword = null, linkPhone = null, persist = null, sealFiles = VF.available(),
                              outdated = () => null, ownerSaid = null, onPermit = null, newKind: askedKind = 'wsh',
                              engine: engineArg = null, now = Date.now, fs: fsx = fs } = {}) {
  if (!dir || !keyStore || !wallet || typeof rpcsFor !== 'function' || typeof confirm !== 'function' || typeof showPhrases !== 'function')
    throw new Error('createVaultService: нужны dir, keyStore, wallet, rpcsFor, confirm, showPhrases');
  // Новые сейфы — только нынешнего вида (P2WSH). Прежний (Taproot) приложение по-прежнему обслуживает, но больше не
  // открывает: newKind меняют только проверки, которым нужен такой сейф.
  const newKind = askedKind === 'tr' ? 'tr' : 'wsh';
  // Прежние версии приложения на телефоне позволяли не записывать основную фразу: о ней напоминаем вместе со строкой
  // восстановления. На компьютере запись обеих фраз проверялась всегда.
  const ownerSkipped = askPassword === null && linkPhone === null;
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
    const has = (...names) => !!s && names.every((x) => typeof s[x] === 'string');
    if (!has('r', 'n') || !(s.l === 1 ? has('a', 'k', 'm', 'u') : has('p')) || !(s.v === undefined || (s.v === 2 && has('x')))) throw new VaultError('SECRETS_CORRUPT', 'ключи сейфа в хранилище повреждены');
    return s;
  }
  // Ключи человека — по уровням сейфа (src/vault/keys/owner.js). s — секреты сейфа: вид (v) и сеть (n).
  const isWsh = (s) => s.v === 2, kindOf = (s) => (isWsh(s) ? 'wsh' : 'tr');
  const ownerKeys = (s, phrase) => engine().owner.ownerKeys(kindOf(s), phrase, s.n, DEPTH + 1);
  const revaultKeys = (s, phrase) => engine().owner.revaultKeys(kindOf(s), phrase, s.n, DEPTH + 1);
  const ofLevel = (list, i) => engine().owner.ofLevel(list, i);
  const wipe = (list) => engine().owner.wipe(list);

  // Сейф приложения: паспорт загружается ТОЛЬКО с проверкой, что он под ключами
  // владельца (main/pult из фразы + revault из хранилища), — подложенный в
  // каталог чужой паспорт не загрузится.
  const ioOf = (phrase, netKey, id) => (sealFiles ? VF.ioFor(phrase, netKey, id) : null);
  const wrap = (v, name, text) => (v.io ? v.io.wrap(name, text) : text);
  const unwrap = (v, name, text) => (v.io ? v.io.unwrap(name, text) : text);
  const checkedFiles = new Set();                    // у каких сейфов файлы в этом запуске уже приведены в порядок
  const lastGood = new Map();                        // id → последний исправный паспорт (без ключей) — для сторожа
  // Исправные тексты файлов сейфа. Они не меняются после создания, поэтому испорченное или стёртое на диске
  // приложение восстанавливает отсюда, пока оно открыто: иначе после перезапуска сейф остался бы без охраны.
  const goodTexts = new Map();                       // id → { имя файла: открытый текст }
  const isOpenFile = (name) => name === READY_FILE || name === LOCK_FILE || name === PAPER_FILE;      // последние два зашифрованы сами по себе
  const healed = new Set();                          // чьи файлы восстановлены — сказать человеку
  function load(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new VaultError('BAD_ID', 'неверный номер сейфа');
    // companion — сейф компьютера на телефоне. needPhrase — сейф из копии телефона: основной фразы в копии нет, поэтому до её
    // ввода он только под охраной.
    const s = secretsOf(id), companion = s.c === 1, needPhrase = companion && s.w === 1, locked = s.l === 1 && !companion, phone = s.h === 1;
    const vdir = vdirOf(s.n, id);
    const keys = s.l === 1 ? null : ownerKeys(s, s.p);
    const H = engine().hex;
    // all — отпечаток ключей всех уровней: паспорт, где дальше нулевого стоят чужие, своим не считается.
    const expectedKeys = { main: s.l === 1 ? s.m : H.encode(keys[0].main.pub), pult: s.l === 1 ? s.u : H.encode(keys[0].pult.pub), revault: s.r, ...(isWsh(s) ? { all: s.x } : {}) };
    const io = companion ? null : locked ? VF.ioForKey(Buffer.from(s.k, 'hex'), s.n, id) : ioOf(s.p, s.n, id);
    let v, fromCopy = false;
    const open = (d) => engine().lifecycle.loadVault(d, { expectedKeys, io, locked });
    try { v = open(vdir); }
    catch (e) {
      try { v = open(path.join(vdir, COPY_DIR)); fromCopy = true; }
      catch (_) {
        if (!goodTexts.has(id)) throw e;
        try { restoreFiles({ id, vdir, io }); v = open(vdir); } catch (_2) { throw e; }
        healed.add(id);
      }
    }
    if (!v.bound) throw new VaultError('NOT_BOUND', 'паспорт сейфа не сходится с ключами приложения — сейф не обслуживается');
    const LC = engine().lifecycle, bundle = locked && !LC.transitionsOf(v.bundle).every(LC.isBlank) ? LC.lockTransitions(v.bundle).bundle : v.bundle;
    const out = { id, netKey: s.n, vdir, io, locked, companion, needPhrase, phone, bundle, Us: v.unvaults, V: v.vault, s, keys, expectedKeys };
    lastGood.set(id, { id, netKey: s.n, vdir, io, locked, companion, needPhrase, phone, bundle, expectedKeys });
    if (fromCopy || !checkedFiles.has(id)) { try { settleFiles(out, fromCopy); checkedFiles.add(id); } catch (_) { /* не вышло — повторится при следующей загрузке */ } }
    return out;
  }
  // Отмене и аварийному выводу ключи не нужны: они подписаны заранее. Хранилище ключей или файлы вдруг
  // не читаются — берётся последний исправный паспорт из памяти, иначе человек не смог бы спасти деньги.
  function loadKnown(id) {
    try { return load(id); }
    catch (e) { const v = lastGood.get(id); if (v) return v; throw e; }
  }
  function putFile(dirTo, name, text) {
    const f = path.join(dirTo, name), tmp = `${f}.${process.pid}.tmp`, buf = Buffer.from(text, 'utf8');
    const fd = fsx.openSync(tmp, 'w', 0o600);
    try {
      for (let off = 0; off < buf.length;) {         // запись до конца: writeSync вправе записать меньше
        const n = fsx.writeSync(fd, buf, off, buf.length - off);
        if (!(n > 0)) throw new VaultError('WRITE_FAILED', `файл ${name} не записан до конца`);
        off += n;
      }
      fsx.fsyncSync(fd);
    } finally { fsx.closeSync(fd); }
    fsx.renameSync(tmp, f);
    // без fsync каталога переименование может не пережить обрыв питания
    try { const d = fsx.openSync(dirTo, 'r'); try { fsx.fsyncSync(d); } finally { fsx.closeSync(d); } } catch (_) { /* не на всех ФС */ }
  }
  const putSealed = (v, d, name, text) => putFile(d, name, isOpenFile(name) ? text : wrap(v, name, text));
  function restoreFiles(v) {
    const texts = goodTexts.get(v.id);
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) {
      fsx.mkdirSync(d, { recursive: true, mode: 0o700 });
      for (const name of Object.keys(texts)) putSealed(v, d, name, texts[name]);
    }
  }
  // Файлы сейфа — под шифром и в двух экземплярах. Открытый файл прежней версии заменяется
  // зашифрованным, только когда копия уже записана и прочитана обратно.
  function settleFiles(v, fromCopy) {
    const cdir = path.join(v.vdir, COPY_DIR), src = fromCopy ? cdir : v.vdir, dst = fromCopy ? v.vdir : cdir;
    const read = (d, n) => { try { return fsx.readFileSync(path.join(d, n), 'utf8'); } catch { return null; } };
    const plain = (name, raw) => { try { return raw === null ? null : unwrap(v, name, raw); } catch { return null; } };
    const names = [BUNDLE_FILE, RESERVE_FILE, READY_FILE], texts = {}, raws = {};
    for (const name of names) {
      const own = read(src, name), other = read(dst, name);
      // Зашифровать файл могли только мы, открытый мог подложить кто угодно: зашифрованный экземпляр главнее.
      const pick = [own, other].filter((x) => plain(name, x) !== null).sort((x, y) => Number(VF.isSealed(y)) - Number(VF.isSealed(x)))[0];
      raws[name] = { own, other };
      if (pick !== undefined) texts[name] = plain(name, pick);
    }
    if (v.locked) { closeTexts(texts); const box = boxesOf(v)[0]; if (box) texts[LOCK_FILE] = box; const paper = papersOf(v)[0]; if (paper) texts[PAPER_FILE] = paper; }
    goodTexts.set(v.id, texts);                      // раньше записи: диск может отказать
    fsx.mkdirSync(dst, { recursive: true, mode: 0o700 });
    const all = Object.keys(texts);
    const good = (name, raw) => raw !== null && (name === PAPER_FILE ? VF.isPaper(raw) : name === LOCK_FILE ? raw === texts[name] || (VF.isBox(raw) && boxAt(raw) === boxAt(texts[name]))
      : plain(name, raw) === texts[name] && (isOpenFile(name) || !v.io || VF.isSealed(raw)));
    // Каталог пишется целиком и только потом второй: паспорт и отметка READY сверяются между собой, и обрыв
    // питания посреди записи не должен оставить обе копии наполовину новыми.
    for (const name of all) if (!good(name, read(dst, name))) putSealed(v, dst, name, texts[name]);
    if (all.every((name) => good(name, read(dst, name)))) for (const name of all) if (!good(name, read(src, name))) putSealed(v, src, name, texts[name]);
  }
  // Паспорт и аварийные переводы БЕЗ того, что лежит под паролем. Перевод последнего уровня остаётся сторожу,
  // если человек согласился на последний рубеж: без начатого вывода его не отправить, а начать вывод отсюда нечем.
  const leftToWatcher = (R, x, last) => R.auto === true && x.i === last;
  function closeTexts(texts) {
    const LC = engine().lifecycle, b = JSON.parse(texts[BUNDLE_FILE]), last = levelsOf(b).length - 1;
    if (!LC.transitionsOf(b).every(LC.isBlank)) {
      const { bundle } = LC.lockTransitions(b);
      texts[BUNDLE_FILE] = JSON.stringify(bundle, null, 2) + '\n';
      texts[READY_FILE] = JSON.stringify({ ...JSON.parse(texts[READY_FILE]), checksum: bundle.checksum });
    }
    if (!texts[RESERVE_FILE]) return;
    const R = JSON.parse(texts[RESERVE_FILE]), open = (x) => x && x.raw && !leftToWatcher(R, x, last) && !LC.isBlank(x.raw);
    if ((R.levels || []).some(open))
      texts[RESERVE_FILE] = JSON.stringify({ ...R, levels: R.levels.map((x) => (open(x) ? { ...x, raw: LC.blankSignature(x.raw) } : x)) }, null, 2) + '\n';
  }
  const papersOf = (v) => {
    const t = goodTexts.get(v.id), found = [v.vdir, path.join(v.vdir, COPY_DIR)].map((d) => { try { return fsx.readFileSync(path.join(d, PAPER_FILE), 'utf8'); } catch { return null; } });
    return [...new Set([...found, (t && t[PAPER_FILE]) || null])].filter((x) => VF.isPaper(x));
  };
  // Закрытая часть: оба экземпляра с диска и тот, что в памяти; новый — первым.
  const boxAt = (text) => { try { return Number(JSON.parse(text).at) || 0; } catch { return 0; } };
  function boxesOf(v) {
    const t = goodTexts.get(v.id), found = [v.vdir, path.join(v.vdir, COPY_DIR)].map((d) => { try { return fsx.readFileSync(path.join(d, LOCK_FILE), 'utf8'); } catch { return null; } });
    return [...new Set([...found, (t && t[LOCK_FILE]) || null])].filter((x) => VF.isBox(x)).sort((x, y) => boxAt(y) - boxAt(x));
  }
  async function writeBox(v, password, secret) {
    const text = JSON.stringify(secret), box = await VF.lockBox(password, secret.p, v.netKey, v.id, text, now());
    for (const by of [{ password }, { phrase: secret.p }])
      if (await VF.openBox(box, by, v.netKey, v.id) !== text) throw new VaultError('NOT_LOCKED', 'закрытая паролем часть не прошла проверку — сейф оставлен как был');
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) {
      fsx.mkdirSync(d, { recursive: true, mode: 0o700 });
      putFile(d, LOCK_FILE, box);
      if (fsx.readFileSync(path.join(d, LOCK_FILE), 'utf8') !== box) throw new VaultError('WRITE_FAILED', `файл ${LOCK_FILE} не записан до конца`);
    }
    const t = goodTexts.get(v.id); if (t) t[LOCK_FILE] = box;
  }
  // Убрать под пароль. Порядок важен для обрыва питания: закрытая часть, проверенная чтением; вторая копия файлов —
  // без подписей и под новым ключом; хранилище ключей без фразы; первая копия. На любом шаге сейф открывается:
  // до записи в хранилище — прежним ключом из первой копии, после неё — новым из второй.
  async function lockUp(v, password) {
    if (VF.passwordProblem(password)) throw new VaultError('WEAK_PASSWORD', 'пароль сейфов слишком простой');
    const LC = engine().lifecycle, R = readReserve(v), last = levelsOf(v.bundle).length - 1;
    await writeBox(v, password, { p: v.s.p, t: LC.transitionsOf(v.bundle),
      r: (R ? R.levels || [] : []).filter((x) => x && x.raw && !leftToWatcher(R, x, last)).map((x) => ({ i: x.i, raw: x.raw })) });
    const key = VF.keyFor(v.s.p, v.netKey, v.id, true), next = { ...v, io: VF.ioForKey(key, v.netKey, v.id) }, cdir = path.join(v.vdir, COPY_DIR), texts = {};
    for (const name of [BUNDLE_FILE, READY_FILE]) texts[name] = unwrap(v, name, fsx.readFileSync(path.join(v.vdir, name), 'utf8'));
    if (R) texts[RESERVE_FILE] = JSON.stringify(R, null, 2) + '\n';
    closeTexts(texts);
    for (const name of Object.keys(texts)) {
      putSealed(next, cdir, name, texts[name]);
      if (unwrap(next, name, fsx.readFileSync(path.join(cdir, name), 'utf8')) !== texts[name]) throw new VaultError('WRITE_FAILED', `файл ${name} не записан до конца`);
    }
    keyStore.put('v' + v.id, v.bundle.vault.address, encode({ l: 1, ...(isWsh(v.s) ? { v: 2, x: v.expectedKeys.all } : {}), a: v.s.a, r: v.s.r, n: v.netKey,
      k: key.toString('hex'), m: v.expectedKeys.main, u: v.expectedKeys.pult }));
    checkedFiles.delete(v.id); goodTexts.delete(v.id);
    const w = load(v.id);
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) {
      const b = JSON.parse(unwrap(w, BUNDLE_FILE, fsx.readFileSync(path.join(d, BUNDLE_FILE), 'utf8')));
      if (!LC.transitionsOf(b).every(LC.isBlank)) throw new VaultError('NOT_LOCKED', 'подписи переходов остались на диске — повторите');
    }
    return w;
  }
  // Полный паспорт с ключами — только в памяти и только на одно действие.
  function opened(v, secret) {
    const LC = engine().lifecycle, H = engine().hex, keys = ownerKeys(v.s, secret.p);
    if (H.encode(keys[0].main.pub) !== v.expectedKeys.main || H.encode(keys[0].pult.pub) !== v.expectedKeys.pult)
      throw new VaultError('SECRETS_CORRUPT', 'ключи сейфа в хранилище повреждены');
    const R = readReserve(v), by = new Map((secret.r || []).map((x) => [x.i, x.raw]));
    if (secret.away === 1) return { ...v, locked: false, away: true, keys, s: { ...(v.s || {}), p: secret.p } };   // подписи переходов — на телефоне
    return { ...v, locked: false, keys, s: { ...(v.s || {}), p: secret.p }, bundle: LC.unlockTransitions(v.bundle, secret.t),
      reserve: R && { ...R, levels: (R.levels || []).map((x) => (x && by.has(x.i) ? { ...x, raw: by.get(x.i) } : x)) } };
  }
  const cancelledPassword = () => new VaultError('CANCELLED', 'Отменено: пароль сейфов не введён');
  async function openLocked(v, lang, about) {
    if (typeof askPassword !== 'function') throw new VaultError('NO_PASSWORD_INPUT', 'этот сейф закрыт паролем, а окно ввода недоступно');
    const boxes = boxesOf(v);
    if (!boxes.length) throw new VaultError('LOCK_LOST', 'закрытая паролем часть сейфа пропала с диска. Нажмите «Восстановить сейф»: нужны строка восстановления и основная фраза с бумаги');
    let secret = null, got = null;
    const attempt = async (by) => { for (const box of boxes) { try { secret = JSON.parse(await VF.openBox(box, by, v.netKey, v.id)); return true; } catch { /* другой экземпляр */ } } return false; };
    try { got = await askPassword({ lang, mode: 'enter', about, check: (password) => attempt({ password }), checkPhrase: (phrase) => attempt({ phrase }) }); }
    catch (e) { throw cancelledPassword(); }
    if (!secret || !got) throw cancelledPassword();
    const full = opened(v, secret);
    // Пароль был забыт, сейф открыт фразой с бумаги: дальше он под новым паролем.
    if (got.phrase === true) { try { await writeBox(v, got.password, secret); } catch (_) { /* прежний пароль и фраза остаются в силе */ } }
    if ((secret.away === 1) !== (v.phone === true)) markPhone(v, secret.away === 1);       // передачу оборвало питание — главнее закрытая часть
    return { full, secret, password: got.password };
  }
  const unlock = async (v, lang, about) => (v.locked ? (await openLocked(v, lang, about)).full : v);
  function markPhone(v, on) {
    const s = secretsOf(v.id); if (on) s.h = 1; else delete s.h;
    keyStore.put('v' + v.id, v.bundle.vault.address, encode(s));
  }
  const lockedIds = () => ids().filter((id) => { try { return secretsOf(id).l === 1; } catch { return false; } });
  const canLock = () => typeof askPassword === 'function' && sealFiles;
  // Пароль один на все сейфы: первый раз его придумывают, дальше вводят тот же.
  async function commonPassword(lang, about) {
    // Сверить пароль можно только с целым сейфом: у кого закрытая часть пропала, тот восстановлению не помеха.
    const all = lockedIds().filter((id) => { try { return boxesOf(load(id)).length > 0; } catch { return false; } });
    const check = async (password) => {
      for (const id of all) { const v = load(id); for (const box of boxesOf(v)) { try { await VF.openBox(box, { password }, v.netKey, id); return true; } catch { /* не этот */ } } }
      return false;
    };
    let got = null;
    try { got = await askPassword(all.length ? { lang, mode: 'enter', about, check } : { lang, mode: 'new', about }); } catch (e) { throw cancelledPassword(); }
    if (!got || typeof got.password !== 'string') throw cancelledPassword();
    return got.password;
  }
  const keepAll = async () => { if (typeof persist === 'function') await persist(); };
  // Закрыть паролем все сейфы, у которых его ещё нет (открыты в прежней версии).
  async function protect({ lang = 'ru' } = {}) {
    if (!canLock()) throw new VaultError('NO_PASSWORD_INPUT', 'пароль сейфов здесь недоступен');
    const todo = ids().filter((id) => { try { return secretsOf(id).l !== 1; } catch { return false; } });
    if (!todo.length) return { done: 0, left: 0 };
    const password = await commonPassword(lang, { do: 'protect', n: todo.length });
    let done = 0, why = null;
    for (const id of todo) { try { await lockUp(load(id), password); done++; } catch (e) { why = e; } }
    if (!done && why) throw why;
    await keepAll();
    return { done, left: todo.length - done };
  }
  // Сменить пароль. Подходит прежний пароль или, если он забыт, фраза любого сейфа с бумаги — тогда меняется пароль этого сейфа.
  async function changePassword({ lang = 'ru' } = {}) {
    const all = canLock() ? lockedIds() : [];
    if (!all.length) throw new VaultError('NO_LOCKED', 'сейфов под паролем пока нет');
    const found = new Map();
    const attempt = async (by) => {
      for (const id of all) { const v = load(id); for (const box of boxesOf(v)) { try { found.set(id, JSON.parse(await VF.openBox(box, by, v.netKey, id))); break; } catch { /* не этот */ } } }
      return found.size > 0;
    };
    let got = null;
    try { got = await askPassword({ lang, mode: 'change', check: (password) => attempt({ password }), checkPhrase: (phrase) => attempt({ phrase }) }); } catch (e) { throw cancelledPassword(); }
    if (!got || !found.size) throw cancelledPassword();
    if (VF.passwordProblem(got.password)) throw new VaultError('WEAK_PASSWORD', 'пароль сейфов слишком простой');
    for (const [id, secret] of found) await writeBox(load(id), got.password, secret);
    await keepAll();
    return { done: found.size, left: all.length - found.size };
  }
  // Все адреса своих сейфов: на них нельзя ни отправлять, ни выводить — такие монеты не вернуть.
  function ownAddresses() {
    const out = new Set();
    let recs = []; try { recs = keyStore.list(); } catch { recs = []; }
    for (const w of recs) if (/^v[0-9a-f]{16}$/.test(w.walletId)) {
      out.add(String(w.address).toLowerCase());
      let v = lastGood.get(w.walletId.slice(1));
      if (!v) { try { v = load(w.walletId.slice(1)); } catch { continue; } }
      out.add(String(v.bundle.unvault.address).toLowerCase());
      for (const L of levelsOf(v.bundle)) { for (const x of [L.vault, L.unvault]) if (x && x.address) out.add(String(x.address).toLowerCase()); if (L.cancel && L.cancel.to) out.add(String(L.cancel.to).toLowerCase()); }
    }
    return out;
  }
  function assertNotOwnVault(address) {
    if (ownAddresses().has(String(address).toLowerCase())) throw new VaultError('BAD_RESERVE', 'аварийный адрес — адрес вашего сейфа: деньги оттуда не выйдут. Нужен обычный кошелёк');
  }
  // N-2 (REPORT_36, U-16): сейф FORTRESS — разрешение сторожу засчитывается только
  // с подписью холодного ключа revault. Признак берётся из паспорта (уровень
  // зашит в скрипты и проверяется при загрузке), а не из файла настроек:
  // вредонос с доступом к файлам не выключит его правкой meta.json.
  const needsRevault = (b) => b.level === 'FORTRESS';
  const levelsOf = (b) => b.presigned.chain ? b.presigned.chain.levels
    : [{ index: 0, from: b.funding, transition: b.presigned.unvault, cancel: null }];
  // Файл разрешений испорчен — разрешений НЕТ: сторож отменит и свой вывод (его можно начать
  // заново), зато чужой не пройдёт. Раньше ошибка здесь выключала сторожа целиком.
  function readNotes(vdir) {
    for (const d of [vdir, path.join(vdir, COPY_DIR)]) {
      try {
        const j = JSON.parse(fsx.readFileSync(path.join(d, NOTES_FILE), 'utf8'));
        if (j && typeof j === 'object' && !Array.isArray(j)) return j;
      } catch { /* нет или испорчен — смотрим копию */ }
    }
    return {};
  }
  function writeJson(vdir, name, obj) { putFile(vdir, name, JSON.stringify(obj, null, 2) + '\n'); }
  // Аварийные переводы для каждого уровня цепочки: трата начатого вывода (лист revault, без
  // ожидания) на аварийный адрес + комиссия проекта 10 % + якорь для разгона. Уровень, где сумма
  // мала для правил комиссии сети (≤ 5 %, пол ставки), остаётся без аварийного перевода.
  function buildReserve({ netKey, b, Us, revault, to, feeSats }) {
    const card = net(netKey), T = engine().transitions, btc = engine().btc;
    const pol = (engine().fee.codePolicy(netKey) || {})[netKey] || {};
    const feeAddress = pol.coinFeeAddress || null;
    const feeScript = feeAddress ? btc.OutScript.encode(btc.Address(card).decode(feeAddress)) : null;
    const withAnchor = T.anchorFor(netKey, Us[0].anchorPub || null, Us[0].anchorKind || null) !== null;
    const levels = levelsOf(b).map((L) => {
      const carried = BigInt(L.transition.carried);
      let projectFee = null;
      if (feeScript) {
        const dust = T.dustThresholdFor(feeScript, netKey);
        let amt = (carried * RESERVE_FEE_BPS) / 10000n; if (amt < dust) amt = dust;
        projectFee = { script: feeScript, amount: amt };
      }
      try {
        const sp = T.buildUnvaultSpend({ unvaultState: Us[L.index], path: 'cancel', utxo: { txid: L.transition.txid, vout: 0, amount: carried, confirmations: 0 },
          toAddress: to, sendAmount: 'all', feeSats, keys: { revault: ofLevel(revault, L.index) }, network: card, withAnchor, projectFee });
        T.checkPresignFeeRate(netKey, sp.fee, sp.vsize, `аварийный перевод уровня ${L.index}`);
        return { i: L.index, from: L.transition.txid, raw: sp.raw, txid: sp.txid, send: String(sp.send), fee: String(sp.fee),
          projectFee: projectFee ? String(projectFee.amount) : '0' };
      } catch (e) { return { i: L.index, error: e.code || String(e.message).slice(0, 120) }; }
    });
    // auto — человек согласился на последний рубеж в окне пополнения. У сейфов прежних версий признака нет:
    // о нём они не предупреждены, и сторож там только бьёт тревогу.
    return { v: 1, to, feeBps: Number(RESERVE_FEE_BPS), feeAddress, auto: true, levels };
  }
  function readReserve(v) {
    if (v.reserve) return v.reserve;                 // сейф открыт паролем: переводы с подписями — в памяти
    let open = null;
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) {
      try {
        const raw = fsx.readFileSync(path.join(d, RESERVE_FILE), 'utf8'), o = JSON.parse(unwrap(v, RESERVE_FILE, raw));
        if (!v.io || VF.isSealed(raw)) return o;
        if (!open) open = o;
      } catch { /* нет или испорчен */ }
    }
    const t = goodTexts.get(v.id);
    if (!t || !t[RESERVE_FILE]) return open;         // открытый файл прежней версии
    try { restoreFiles(v); healed.add(v.id); } catch (_) { /* диск отказал — в памяти перевод есть */ }
    return JSON.parse(t[RESERVE_FILE]);
  }
  const holds = new Map();                           // id сейфа → когда начат аварийный вывод
  const holdActive = (id) => { const at = holds.get(id); if (at === undefined) return false; const d = now() - at; return d >= 0 && d < RESERVE_HOLD_MS; };
  // Сейф закрыт самим человеком: отсутствие выходов в сети — не повод для тревоги. Отметка ничего не решает
  // о деньгах, она только убирает лишнее сообщение.
  const markClosed = (v, txid, more = {}) => { try { writeJson(v.vdir, META_FILE, { ...readMeta(v.vdir), closedTo: undefined, ...more, closedTxid: txid, closedAt: new Date(now()).toISOString() }); } catch (_) { /* без отметки будет одно лишнее сообщение */ } };
  const readMeta = (vdir) => { try { return JSON.parse(fsx.readFileSync(path.join(vdir, META_FILE), 'utf8')); } catch { return {}; } };

  // «Это я» в уведомлении телефона: переходы, которые человек признал своими. Сейфу FORTRESS этого мало —
  // там разрешение даёт только подпись запасной фразой.
  async function trustedOf(v) {
    if (typeof ownerSaid !== 'function' || needsRevault(v.bundle)) return null;
    try { return new Set(await ownerSaid(v.id)); } catch { return null; }
  }
  // РАЗРЕШЕНИЕ ВЛАДЕЛЬЦА на один вывод: подпись ключами сейфа, а у FORTRESS ещё и запасной фразой с бумаги.
  // Пишется до публикации, иначе свой же сторож примет вывод за кражу. Не записалось на диск — вывод не
  // запрещаем: в худшем случае сторож после перезапуска его отменит, и деньги вернутся в сейф.
  async function permit(v, L, lang) {
    const b = v.bundle, W2 = engine().watcher, H = engine().hex;
    let paper = [], note;
    if (needsRevault(b)) {
      if (typeof askRevault !== 'function') throw new VaultError('NO_REVAULT_INPUT', 'для сейфа FORTRESS нужен ввод запасной фразы — он недоступен');
      const isMine = (list) => H.encode(list[0].pub) === v.s.r;
      const check = (ph) => { let r = []; try { r = revaultKeys(v.s, ph); return isMine(r); } catch { return false; } finally { wipe(r); } };
      let got;
      try { got = await askRevault({ lang, check }); }
      catch (e) { throw new VaultError('CANCELLED', 'Вывод не начат: запасная фраза не введена'); }
      paper = revaultKeys(v.s, got && got.phrase);
      if (!isMine(paper)) { wipe(paper); throw new VaultError('WRONG_REVAULT', 'это не запасная фраза этого сейфа — вывод не начат'); }
    }
    try {
      const mine = ofLevel(v.keys, L.index), r = paper.length ? ofLevel(paper, L.index) : null;
      note = W2.authorizeUnvault({ netKey: v.netKey, txid: L.from.txid, vout: L.from.vout, mainPriv: mine.main.priv, pultPriv: mine.pult.priv, revaultPriv: r && r.priv });
    } finally { wipe(paper); }
    if (!permitted(v, L, note)) throw new VaultError('NOTE_INVALID', 'разрешение не прошло собственную проверку — вывод не начат');
    await saveNote(v, L, note);
    return note;
  }
  async function saveNote(v, L, note) {
    const notes = readNotes(v.vdir);
    notes[engine().watcher.noteKey(L.from.txid, L.from.vout)] = note;
    writeJson(v.vdir, NOTES_FILE, notes);
    try { writeJson(path.join(v.vdir, COPY_DIR), NOTES_FILE, notes); } catch (_) { /* копия — не обязательна */ }
    if (typeof persist === 'function') { try { await persist(); } catch (_) { /* см. выше */ } }
    if (typeof onPermit === 'function') { try { await onPermit({ id: v.id, trans: L.transition.txid }); } catch (_) { /* фоновый сторож узнает при следующем запуске приложения */ } }
  }
  // Вывод до сети не дошёл — разрешение убирается: иначе, если этот же переход позже опубликует чужой, сторож принял бы его
  // вывод за вывод хозяина. Молчание — не отказ: пока хоть один обозреватель не ответил, что такой транзакции нет, оно остаётся.
  async function dropNote(v, L) {
    const said = await Promise.all(rpcsFor(v.netKey).map((r) => hasTx(r, L.transition.txid)));
    if (!said.length || !said.every((x) => x === false)) return;
    const notes = readNotes(v.vdir);
    delete notes[engine().watcher.noteKey(L.from.txid, L.from.vout)];
    writeJson(v.vdir, NOTES_FILE, notes);
    try { writeJson(path.join(v.vdir, COPY_DIR), NOTES_FILE, notes); } catch (_) { /* главный экземпляр уже без него */ }
    await keepAll();
    if (typeof onPermit === 'function') await onPermit({ id: v.id, trans: L.transition.txid, mine: false });
  }
  const permitted = (v, L, note) => !!note && engine().watcher.verifyUnvaultNote(note, L.from.txid, L.from.vout, engine().kinds.levelKeys(v.bundle, L.index), v.netKey) && (!needsRevault(v.bundle) || !!note.sigRevault);

  // Состояние — по ВСЕМ обозревателям сети (сторож без публикации: dryRun).
  // row — где деньги по голосам обозревателей (watcher.js locate); danger — уровень, на котором
  // хоть один видит открытый вывод. Один возражающий обозреватель не решает за остальных, но его
  // слово показывается человеку, а отмену по нему сторож пробует всегда (это безвредно).
  async function where(v) {
    const r = await engine().watcher.watchOnce({ rpcs: rpcsFor(v.netKey), bundle: v.bundle, locked: v.locked === true, notes: readNotes(v.vdir), dryRun: true, ownerKeys: v.expectedKeys, requireRevault: needsRevault(v.bundle), trusted: await trustedOf(v) });
    const at = (i, state) => r.report.find(x => x.level === i && x.state === state) || null;
    const p = r.position;
    let row = p ? { ...(at(p.level, p.state) || { level: p.level, action: 'none' }), state: p.state, confirmations: p.confirmations } : null;
    const open = r.report.filter(x => x.state === 'UNVAULTED').sort((a, b) => ((b.votes || 0) - (a.votes || 0)) || (b.level - a.level));
    const danger = open[0] || null;
    if (danger && row && row.state !== 'UNVAULTED' && danger.level >= row.level && danger.votes >= 2) row = danger;
    const L = row && Number.isInteger(row.level) ? levelsOf(v.bundle)[row.level] : null;
    return { row, L, danger, report: r, verdict: r.verdict };
  }

  // Публикация во все обозреватели; «принято» — хотя бы одним.
  async function publish(netKey, raw, what) {
    if (engine().lifecycle.isBlank(raw)) throw new VaultError('LOCKED', `${what}: сначала нужен пароль сейфов`);
    const H = engine().hex;
    const txid = engine().btc.Transaction.fromRaw(H.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
    // Кошелёк отдаёт транзакцию своим обозревателям. У Litecoin он один, поэтому её получают и остальные источники
    // сети: молчание или ложь одного сайта не должны остановить ни отмену, ни аварийный перевод.
    const also = rpcsFor(netKey).filter((r) => r.witness === true)
      .map((r) => r('sendrawtransaction', [raw]).then((t) => t === txid, (e) => /already/i.test(String(e && e.message))));
    try { return (await wallet.publishRaw(netKey, raw, txid)).txid; }
    catch (e) {
      if ((await Promise.all(also)).some(Boolean)) return txid;
      throw new VaultError('PUBLISH_FAILED', `${what}: сеть не приняла транзакцию — ${e.message}`);
    }
  }

  // ── создание ───────────────────────────────────────────────────────────────
  // Сейф читается с диска целиком: ключи — из хранилища, файлы — в обоих экземплярах, закрытая часть — тем же паролем,
  // а на телефоне всё ещё и сохранено нативно.
  async function proveSaved(id, checksum, password, withReserve) {
    const v = load(id);
    if (!v.locked !== (password === null)) throw new Error('сейф не закрыт паролем');
    const full = v.locked ? opened(v, JSON.parse(await VF.openBox(boxesOf(v)[0], { password }, v.netKey, id))) : v;
    if (full.bundle.checksum !== checksum || (withReserve && !readReserve(full))) throw new Error('файлы сейфа не читаются');
    const copy = engine().lifecycle.loadVault(path.join(v.vdir, COPY_DIR), { expectedKeys: v.expectedKeys, io: v.io, locked: v.locked });
    if (copy.bundle.checksum !== v.bundle.checksum) throw new Error('копия файлов сейфа не совпала');
    await keepAll();
  }
  let creating = false;
  // netKeyOverride — только для тестов на regtest (страница сеть не выбирает:
  // каналы приложения передают монету и признак основной сети).
  // ── аварийный адрес монеты — как аварийный адрес контракта ──────────────────
  // Один на сеть: у BTC и LTC адреса разные. Задать — сразу; поменять — только через 7 дней
  // ожидания, смену можно отменить. Без него сейф не открыть. Уже открытые сейфы выводят на
  // адрес, заданный при их открытии: их аварийный перевод подписан заранее.
  const RADDR_FILE = 'reserve-address.json', RADDR_WAIT_MS = 7 * 24 * 3600 * 1000;
  const netKeyFor = (coin, mainnet, over) => (over && W.COINS[coin] && W.COINS[coin].reg === over ? over : W.netKeyOf(coin, mainnet === true));
  const raddrFile = (netKey) => path.join(dir, netKey, RADDR_FILE);
  // Печать. Файл лежит открыто, и чужая программа могла бы вписать в него свой адрес: аварийный перевод
  // нового сейфа подписывается заранее и без ожидания, поэтому подмена — это готовая кража. Адрес
  // записывается с печатью на ключе из хранилища ключей. Печати нет или она не сходится (файл прежней
  // версии, восстановление из копии, чужая правка) — адрес не используется, пока человек не сверит его
  // целиком в окне приложения. Последний рубеж тот же для всех: адрес показан в окне пополнения.
  const SEAL_ID = 'reserve-seal', SEAL_ADDR = 'reserveaddresssealkey';
  function sealKey(make) {
    let k = null;
    if (keyStore.list().some((w) => w.walletId === SEAL_ID)) k = keyStore.getKey(SEAL_ID);
    else if (make) { k = '0x' + crypto.randomBytes(32).toString('hex'); keyStore.put(SEAL_ID, SEAL_ADDR, k); }
    return typeof k === 'string' && /^0x[0-9a-f]{64}$/.test(k) ? Buffer.from(k.slice(2), 'hex') : null;
  }
  const raddrBody = (netKey, o) => JSON.stringify(['anchorvault:reserve:v1', netKey, o.address, Number(o.setAt) || 0,
    o.pending ? [o.pending.address, Number(o.pending.at) || 0, Number(o.pending.unlocksAt)] : null]);
  function sealOf(key, netKey, o) {                  // H(k ‖ H(k ‖ текст)) — ключ фиксированной длины
    const h = (b) => crypto.createHash('sha256').update(key).update(b).digest();
    return h(h(Buffer.from(raddrBody(netKey, o), 'utf8'))).toString('hex');
  }
  function raddrSave(netKey, o) {
    const key = sealKey(true);
    if (!key) throw new VaultError('SEAL_KEY', 'хранилище ключей не дало ключ — аварийный адрес не сохранён');
    fsx.mkdirSync(path.join(dir, netKey), { recursive: true, mode: 0o700 });
    writeJson(path.join(dir, netKey), RADDR_FILE, { ...o, seal: sealOf(key, netKey, o) });
  }
  function raddrSealed(netKey, o) {
    if (typeof o.seal !== 'string' || !/^[0-9a-f]{64}$/.test(o.seal)) return false;
    let key = null; try { key = sealKey(false); } catch (_) { key = null; }
    return !!key && sealOf(key, netKey, o) === o.seal;
  }
  function raddrLoad(netKey) {
    let o = null;
    try { o = JSON.parse(fsx.readFileSync(raddrFile(netKey), 'utf8')); } catch { o = null; }
    if (!o || typeof o.address !== 'string' || !o.address) return { address: null, setAt: 0, pending: null, verified: false };
    const verified = raddrSealed(netKey, o);
    const q = o.pending;
    let p = q && typeof q.address === 'string' && Number.isFinite(Number(q.unlocksAt)) ? { address: q.address, at: Number(q.at) || 0, unlocksAt: Number(q.unlocksAt) } : null;
    if (p && p.unlocksAt <= now()) { o = { address: p.address, setAt: p.unlocksAt }; p = null; if (verified) raddrSave(netKey, o); }   // 7 дней прошли
    if (!verified) p = null;                         // смену из непроверенного файла не ждём: человек её не подтверждал
    return { address: o.address, setAt: Number(o.setAt) || 0, pending: p, verified };
  }
  function raddrCheck(netKey, address) {
    const card = net(netKey);
    try {
      const a = engine().networks.normalizeAddress(String(address || '').trim(), card);
      engine().btc.OutScript.encode(engine().btc.Address(card).decode(a));
      return a;
    } catch { throw new VaultError('BAD_RESERVE', `аварийный адрес не из сети ${card.name}: проверьте монету и сеть`); }
  }
  const raddrView = (coin, netKey) => { const r = raddrLoad(netKey); return { coin, net: netKey, ticker: net(netKey).ticker, address: r.address, setAt: r.setAt, pending: r.pending, verified: r.verified }; };
  async function reserveAddress({ coin, mainnet, netKeyOverride = null } = {}) {
    return raddrView(coin, netKeyFor(coin, mainnet, netKeyOverride));
  }
  async function setReserveAddress({ coin, mainnet, address, netKeyOverride = null } = {}) {
    const netKey = netKeyFor(coin, mainnet, netKeyOverride), card = net(netKey);
    const to = raddrCheck(netKey, address);
    const cur = raddrLoad(netKey);
    if (cur.verified && (cur.address === to || (cur.pending && cur.pending.address === to))) throw new VaultError('SAME_RESERVE', 'этот аварийный адрес уже задан');
    assertNotOwnVault(to);
    // Кошелёк приложения не запрещён, но смысл резерва теряется: крадут обычно именно его.
    const same = typeof wallet.ownsAddress === 'function' ? await wallet.ownsAddress(netKey, to).catch(() => false) : false;
    // Адрес без верной печати человек не подтверждал: ждать 7 дней ради него незачем, задаётся заново.
    const first = !cur.address || !cur.verified;
    const ok = await confirm(first ? 'Аварийный адрес' : 'Смена аварийного адреса',
      first ? `Задать аварийный адрес ${card.name}?` : `Поменять аварийный адрес ${card.name}?`,
      `Адрес: ${to}\n\n` + (first
        ? 'Сюда одной кнопкой уйдут деньги сейфов этой сети при опасности (комиссия проекта 10 %). Это должен быть ваш другой кошелёк — не этот и не биржа.\nПоменять потом можно только через 7 дней ожидания.'
        : `Сейчас: ${cur.address}\nНовый адрес вступит в силу через 7 дней — для новых сейфов. Уже открытые сейфы выводят на адрес, заданный при их открытии.`) +
      (same ? '\n\nВНИМАНИЕ: это адрес кошелька этого же приложения. Если его фразу украдут, аварийный адрес не спасёт. Лучше задайте адрес другого кошелька.' : ''),
      first ? 'Задать' : 'Запросить смену');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    if (first) raddrSave(netKey, { address: to, setAt: now() });
    else raddrSave(netKey, { address: cur.address, setAt: cur.setAt, pending: { address: to, at: now(), unlocksAt: now() + RADDR_WAIT_MS } });
    return raddrView(coin, netKey);
  }
  async function cancelReserveAddress({ coin, mainnet, netKeyOverride = null } = {}) {
    const netKey = netKeyFor(coin, mainnet, netKeyOverride), cur = raddrLoad(netKey);
    if (cur.pending && cur.verified) raddrSave(netKey, { address: cur.address, setAt: cur.setAt });
    return raddrView(coin, netKey);
  }

  async function create({ coin, mainnet, level, amount, lang = 'ru', words = 24, netKeyOverride = null, reserve = null }) {
    if (creating) throw new VaultError('BUSY', 'сейф уже создаётся — дождитесь конца');
    // Неактуальная версия новых сейфов не открывает. Всё, что нужно деньгам уже открытых сейфов — вывод, отмена,
    // аварийный вывод, сторож, — от версии не зависит.
    const old = outdated();
    if (old) throw new VaultError('OUTDATED', `ваша версия ${old} неактуальна и больше не работает: новые сейфы в ней не открываются. Обновите приложение`);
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
      // У Litecoin пол ставки 50 на байт. Аварийный перевод нынешнего вида весит 230 вБ, а с самым длинным адресом
      // сбора — 242: прежних 12000 хватило бы только на первое, поэтому 13000 — с запасом на оба.
      const wsh = newKind === 'wsh';
      const FEE = isLtc ? 9000n : (signet ? 350n : 2000n), CFEE = isLtc ? (wsh ? 13000n : 12000n) : (signet ? 350n : 2500n);
      // Аварийный адрес обязателен — как аварийный адрес контракта: без него сейф не открыть.
      // Он один на сеть и задаётся во вкладке «Аварийный адрес»; явный адрес в вызове — для проверок.
      const explicitReserve = reserve !== null && reserve !== undefined && String(reserve).trim() !== '';
      const saved = explicitReserve ? null : raddrLoad(netKey);
      const reserveTo = explicitReserve ? raddrCheck(netKey, reserve) : saved.address && raddrCheck(netKey, saved.address);
      if (!reserveTo) throw new VaultError('NEED_RESERVE', `сначала задайте аварийный адрес ${card.name} во вкладке «Аварийный адрес»`);
      if (saved && !saved.verified) {
        const mine = await confirm('Проверьте аварийный адрес', `Это ваш аварийный адрес ${card.name}?`,
          `Адрес: ${reserveTo}\n\nПриложение не может подтвердить, что этот адрес задали вы. Так бывает после обновления или восстановления из копии, но адрес могла подменить и чужая программа.\n` +
          'Сверьте его целиком со своим кошельком. Если адрес не ваш, нажмите «Отмена» и задайте свой.', 'Адрес мой', { sign: false });
        if (!mine) throw new VaultError('RESERVE_UNVERIFIED', 'аварийный адрес не подтверждён — задайте свой во вкладке «Аварийный адрес»');
        raddrSave(netKey, { address: reserveTo, setAt: saved.setAt });
      }

      const password = canLock() ? await commonPassword(lang, { do: 'create', amount: `${sats(amountSats)} ${card.ticker}` }) : null;
      const ownerPhrase = engine().keys.newMnemonic(words);
      const H = engine().hex, who = wsh ? { v: 2, n: netKey } : { n: netKey }, keys = ownerKeys(who, ownerPhrase);
      const revaultPhrase = engine().domains.generateRevaultMnemonic(words);
      const revault = revaultKeys(who, revaultPhrase).map((k) => Object.assign(k, { keepPriv: true }));
      const expectedKeys = engine().owner.expectedKeys(newKind, keys, revault);
      const anchorPriv = Uint8Array.from(engine().entropy.secureRandom(32));
      const anchorPub = engine().secp256k1.getPublicKey(anchorPriv, true);

      const id = crypto.randomBytes(8).toString('hex');
      vdir = vdirOf(netKey, id);
      fsx.mkdirSync(vdir, { recursive: true, mode: 0o700 });
      const io = ioOf(ownerPhrase, netKey, id);
      // ПОДПИСАННОЕ ПОПОЛНЕНИЕ НЕ ПОКИДАЕТ ПАМЯТИ ДО СОГЛАСИЯ ЧЕЛОВЕКА.
      // Раньше оно ложилось в паспорт сразу. Чужая программа, читающая файлы, могла отправить его в
      // сеть, пока человек записывает фразы; он нажимал «Отмена», ключи и паспорт стирались — и деньги
      // оставались на адресе без единого способа их достать. Теперь в паспорте те же байты БЕЗ
      // подписей: номер транзакции от них не меняется, а отправить их нельзя.
      let funding = null;
      const V = await engine().setupSigner.withSetupSigners(DEPTH + 1, (ss) => engine().lifecycle.createVault({
        dir: vdir, netKey, level, mnemonics: [ownerPhrase],
        ...engine().owner.forCreate(newKind, keys, revault),
        domainScan: { netKeys: [netKey], scanDepth: 3 }, anchorPub: keyed ? anchorPub : null, signers: ss, chainDepth: DEPTH,
        fund: async (address) => { funding = await wallet.fundingTx({ netKey, to: address, amountSats }); return { txid: funding.txid, vout: funding.vout, amount: funding.amount, raw: engine().lifecycle.withoutSignatures(funding.raw, funding.txid) }; },
        feeSats: FEE, cancelFee: CFEE, io,
      }));
      const loaded = engine().lifecycle.loadVault(vdir, { expectedKeys, io });
      if (!loaded.bound) throw new VaultError('NOT_BOUND', 'сейф создан, но не сверяется с ключами — пополнение не отправлено');
      // Аварийные переводы подписываются сейчас, пока ключ revault ещё в памяти (после фраз он стирается).
      if (reserveTo) {
        if (reserveTo === V.bundle.vault.address) throw new VaultError('BAD_RESERVE', 'аварийный адрес совпал с адресом сейфа');
        assertNotOwnVault(reserveTo);
        const text = JSON.stringify(buildReserve({ netKey, b: V.bundle, Us: loaded.unvaults, revault, to: reserveTo, feeSats: CFEE }), null, 2) + '\n';
        putFile(vdir, RESERVE_FILE, io ? io.wrap(RESERVE_FILE, text) : text);
      }
      const paper = coreOf(V.bundle, lang), core = paper.core;
      // Строка запечатана. ДО денег проверяется, что её открывает каждая из двух фраз, теми же словами, что увидит человек.
      const whole = engine().core.encodeCore(engine().core.exportCore(V.bundle)), opens = (by) => { try { return engine().core.encodeCore(engine().owner.openString(engine().core.readSealed(core), by)) === whole; } catch { return false; } };
      if (!opens({ owner: ownerPhrase }) || !opens({ backup: revaultPhrase })) throw new VaultError('NOT_SAVED', 'строка восстановления не открывается фразами — пополнение не отправлено, деньги на месте');

      // Обе фразы и строка восстановления — человеку ДО денег: без строки пропавшее устройство забрало бы с собой и сейф.
      // Закрыл окно — сейф пуст и удаляется.
      const shown = (await showPhrases({ owner: ownerPhrase, revault: revaultPhrase, ...paper, lang, address: V.bundle.vault.address })) || {};
      wipe(revault);
      const mark = () => ({ id, netKey, level, createdAt: new Date(now()).toISOString(), ownerSaved: shown.owner === true, coreSaved: shown.core === true });

      const secrets = { p: ownerPhrase, a: H.encode(anchorPriv), r: expectedKeys.revault, ...who, ...(wsh ? { x: expectedKeys.all } : {}) };
      // Отметка о создании — раньше ключей: с этой минуты сейф видит сторож, и пока человек читает окно
      // пополнения, «денег не видно» — не тревога.
      writeJson(vdir, META_FILE, mark());
      keyPut = 'v' + id;
      if (password === null) keyStore.put('v' + id, V.bundle.vault.address, encode(secrets));
      else await lockUp({ id, netKey, vdir, io, bundle: V.bundle, s: secrets, expectedKeys }, password);
      anchorPriv.fill(0);

      const b = V.bundle, f = funding.preview;
      const ok = await confirm('Пополнение сейфа', `Положить ${sats(b.funding.amount)} ${card.ticker} в сейф?`,
        `Сеть: ${card.name}\nУровень: ${level} — обычный вывод через ${b.N} блоков (~${hoursOf(netKey, b.N)} ч)\n` +
        `Адрес сейфа: ${b.vault.address}\nАварийный адрес: ${reserveTo}\nСверьте аварийный адрес целиком: при опасности деньги уйдут на него без ожидания.\nЕсли вор исчерпает все отмены, а вы не ответите половину срока, сторож сам отправит деньги на аварийный адрес (комиссия проекта ${Number(RESERVE_FEE_BPS) / 100} %).\n\nПополнение (из байтов транзакции):\n` +
        f.outputs.map(o => `  ${o.amount} ${card.ticker} → ${o.address}${o.kind === 'change' ? ' (сдача себе)' : ' (сейф)'}`).join('\n') +
        `\n  комиссия сети: ${f.fee} ${card.ticker}\n\n` + (shown.core === true ? 'Обе фразы записаны, строка восстановления сохранена?'
          : 'Обе фразы записаны? Строка восстановления не сохранена: если устройство пропадёт, сейф без неё не вернуть.') +
        ' После отправки деньги выводятся только через сейф.', 'Положить в сейф');
      if (!ok) throw new VaultError('CANCELLED', 'Пополнение отменено — сейф не создан');
      // Последняя проверка ДО денег: паспорт и ключи этого сейфа читаются с диска — из хранилища и в обоих
      // экземплярах, а на телефоне ещё и сохранены нативно. Сбой здесь ничего не стоит: сейф пуст.
      try { await proveSaved(id, b.checksum, password, true); }
      catch (e) { throw new VaultError('NOT_SAVED', `сейф не удалось надёжно сохранить (${e.message}) — пополнение не отправлено, деньги на месте`); }
      // С этой минуты деньги могли уйти в сеть, даже если ответ обозревателя не дошёл (обрыв связи):
      // паспорт и ключи сейфа больше не удаляются — без них пополненный сейф не вывести.
      publishing = true;
      let txid;
      try { txid = await publish(netKey, funding.raw, 'пополнение сейфа'); }
      catch (e) {
        // Ответа нет: неизвестно, дошло ли пополнение до сети. Отметку пишем, если получится;
        // сейф и ключи не трогаем в любом случае (сейф виден в списке по ключу и паспорту и без отметки).
        try {
          const sent = b.funding.txid;
          writeJson(vdir, META_FILE, { ...mark(), fundingTxid: sent, fundingUnconfirmed: true });
        } catch (_) { /* отметка не записалась — сейф и ключи всё равно сохранены */ }
        throw new VaultError('FUNDING_UNCERTAIN', `не удалось подтвердить, дошло ли пополнение до сети (${e.message}) — сейф и его ключи сохранены: не удаляйте сейф и через несколько минут проверьте его в списке`);
      }
      funded = true;
      writeJson(vdir, META_FILE, { ...mark(), fundingTxid: txid });
      return { id, netKey, address: b.vault.address, amount: sats(b.funding.amount), ticker: card.ticker, fundingTxid: txid, core, N: b.N };
    } catch (e) {
      // Денег в сейфе нет — убираем следы, чтобы пустой сейф не висел в списке. После попытки
      // отправить пополнение не удаляем ничего: деньги могли дойти до сети.
      if (!funded && !publishing) {
        if (keyPut) { try { keyStore.remove(keyPut); } catch (_) { /* нечего убирать */ } }
        if (vdir) forget(path.basename(vdir));
        if (vdir) { try { fsx.rmSync(vdir, { recursive: true, force: true }); } catch (_) { /* уже нет */ } }
      }
      throw e;
    } finally { creating = false; }
  }

  // ── список и состояние ─────────────────────────────────────────────────────
  function forget(id) { lastGood.delete(id); checkedFiles.delete(id); goodTexts.delete(id); healed.delete(id); }
  function ids() {
    return keyStore.list().filter(w => /^v[0-9a-f]{16}$/.test(w.walletId)).map(w => w.walletId.slice(1));
  }
  // Сейфы, чьи файлы есть, а ключей в приложении нет (стёрто хранилище, сменилась связка ключей системы).
  // Молчать о них нельзя: список был бы пуст, а сторож их не охраняет. Отметка meta.json появляется только
  // вместе с пополнением, поэтому пустой каталог неудачного создания сюда не попадает.
  function orphanVaults(have) {
    const out = [];
    for (const netKey of Object.keys(engine().networks.NETWORKS)) {
      let names = []; try { names = fsx.readdirSync(path.join(dir, netKey)); } catch { continue; }
      for (const id of names) if (ID_RE.test(id) && !have.includes(id)) {
        const m = readMeta(vdirOf(netKey, id));
        if (typeof m.fundingTxid === 'string' && !m.closedTxid && !m.replacedBy) out.push({ id, netKey, level: LEVELS.includes(m.level) ? m.level : null });
      }
    }
    return out;
  }
  // Сейфы, у которых файлы не читаются ни в одном виде (основной, второй, из памяти): без сети, по одним файлам.
  const damaged = () => ids().filter((id) => { try { load(id); return false; } catch { return true; } });

  async function list({ coin = null, mainnet = null } = {}) {
    const out = [];
    for (const o of orphanVaults(ids())) {
      const c = W.coinOf(o.netKey), card = net(o.netKey);
      if ((coin && c !== coin) || (mainnet !== null && (card.chain === 'main') !== (mainnet === true))) continue;
      out.push({ ...o, coin: c, name: card.name, ticker: card.ticker, errorCode: 'NO_KEYS',
        error: `сейф ${card.ticker}${o.level ? ` (${o.level})` : ''}: файлы на месте, а ключей к нему в приложении нет — сторож его не охраняет. Нажмите «Восстановить сейф»: нужны строка восстановления и основная фраза с бумаги` });
    }
    for (const id of ids()) {
      let v;
      try { v = load(id); }
      catch (e) { out.push({ id, error: e.message, errorCode: e.code || null }); continue; }
      const c = W.coinOf(v.netKey), isMain = net(v.netKey).chain === 'main';
      if (coin && c !== coin) continue;
      if (mainnet !== null && isMain !== (mainnet === true)) continue;
      const b = v.bundle, card = net(v.netKey);
      const item = { id, netKey: v.netKey, name: card.name, ticker: card.ticker, coin: c, level: b.level, N: b.N, P: b.P,
        address: b.vault.address, amount: sats(b.funding.amount), hoursN: hoursOf(v.netKey, b.N), meta: readMeta(v.vdir) };
      const R = readReserve(v);
      item.locked = v.locked === true; item.canLock = !v.locked && !v.companion && canLock();
      item.phone = v.phone === true; item.companion = v.companion === true && !v.needPhrase; item.canPhone = v.locked === true && !v.phone && typeof linkPhone === 'function';
      item.needPhrase = v.needPhrase === true; item.toSave = v.phone || v.companion ? [] : unsaved(item.meta);
      item.reserve = R ? { to: R.to, feeBps: R.feeBps, levels: (R.levels || []).filter((x) => x && x.raw).length } : null;
      try {
        const w = await where(v);
        item.verdict = w.verdict;
        item.warnings = (w.report.warnings || []).map(x => x.message).slice(0, 3);
        if (w.danger && (!w.row || w.row.state !== 'UNVAULTED')) item.warnings.unshift(`один из обозревателей сообщает, что из сейфа начат вывод (уровень ${w.danger.level}); сторож пробует его отменить`);
        if (!w.row) { item.state = 'EMPTY'; item.waiting = await inQueue(v); }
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
      } catch (e) { item.state = 'UNKNOWN'; item.error = e.message; item.errorCode = e.code || null; }
      // N-1 (REPORT_36): посторонние монеты на адресе сейфа. Для них нет заранее
      // подписанного перехода, ключ адреса уничтожен при создании — потратить их
      // нельзя ничем. Человек должен об этом узнать, а не обнаружить потом.
      // Сбой обозревателя не ломает список: предупреждение просто не появится.
      if (addressUtxos) {
        try {
          const us = await addressUtxos(v.netKey, b.vault.address);
          const orphans = (us || []).filter((u) => !(u.txid === b.funding.txid && u.vout === b.funding.vout));
          if (orphans.length) {
            item.orphans = orphans.length;
            item.orphansAmount = sats(orphans.reduce((s, u) => s + BigInt(u.amount), 0n));
          }
        } catch (_) { /* без проверки сирот — список всё равно нужен */ }
      }
      out.push(item);
    }
    return out;
  }

  // ── вывод: начать ──────────────────────────────────────────────────────────
  async function start({ id, lang = 'ru', byPc = null }) {
    const v = load(id), card = net(v.netKey);
    engine().networks.assertMainnetOpen(v.netKey, 'vault');
    if (v.needPhrase) throw needPhrase();
    if (v.companion && !byPc) throw new VaultError('NEED_PC', 'этот вывод начинают на компьютере: он покажет код для телефона');
    const w = await where(v);
    if (!w.row || !w.L) throw new VaultError('NO_EVIDENCE', 'обозреватели не видят выходов этого сейфа: выводить нечего (или пополнение ещё не дошло)');
    const L = w.L, b = v.bundle;
    // Вывод с последнего уровня идёт, а разрешения на него нет (файл разрешений пропал). Человек может
    // признать его своим — иначе сторож примет его за кражу и сам отправит деньги на аварийный адрес.
    const claim = w.row.state === 'UNVAULTED' && w.row.authorized !== true && !L.cancel;
    if (byPc && !permitted(v, L, byPc)) throw new VaultError('NOTE_INVALID', 'разрешение с компьютера не подходит к этому сейфу — деньги на месте');
    if (w.row.state !== 'IDLE' && !claim) throw new VaultError('ALREADY_STARTED', 'вывод уже начат — дождитесь окончания ожидания и завершите его');
    const ok = claim ? await confirm('Это ваш вывод?', `Вывод ${sats(L.transition.carried)} ${card.ticker} начали вы?`,
      `Сеть: ${card.name}\nСейф: ${b.vault.address}\n\nВывод с последнего уровня уже идёт, но разрешения на него в приложении нет.\n` +
      'Если его начали вы, подтвердите — сторож не станет мешать.\nЕсли не вы, нажмите «Отмена» и сделайте аварийный вывод: деньги уйдут на ваш аварийный адрес.' +
      (needsRevault(b) ? '\n\nСейф FORTRESS: дальше понадобится запасная фраза с бумаги.' : ''), 'Да, это я')
      : await confirm('Начать вывод из сейфа', `Начать вывод ${sats(L.from.amount)} ${card.ticker}?`,
      `Сеть: ${card.name}\nСейф: ${b.vault.address}\n\nСейчас публикуется заранее подписанный переход. Завершить вывод можно будет через ${b.N} блоков (~${hoursOf(v.netKey, b.N)} ч).\n` +
      (L.cancel ? 'До этого вывод можно отменить — деньги вернутся в сейф.' : 'ВНИМАНИЕ: это последний уровень цепочки — заранее подписанной отмены у него нет.') +
      (w.danger ? '\n\nВНИМАНИЕ: один из обозревателей сообщает, что вывод из этого сейфа уже начат. Если это были не вы, нажмите «Отмена».' : '') +
      (needsRevault(b) && !byPc ? '\n\nСейф FORTRESS: дальше понадобится запасная фраза с бумаги.' : '') +
      surcharge(v, L, 'start') +
      '\n\nЕсли вы видите это окно, а вывод не начинали, — нажмите «Отмена».', 'Начать вывод');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const F = await unlock(v, lang, { do: 'start', amount: `${sats(L.from.amount)} ${card.ticker}` }), LF = levelsOf(F.bundle)[L.index];
    if (byPc) await saveNote(v, L, byPc);
    const note = byPc || await permit(F, LF, lang);
    if (F.away && !claim) {
      // Переход публикует телефон: он проверит подпись ключами сейфа. Окно закрыли раньше времени — код можно показать снова.
      const shown = await linkPhone({ lang, mode: 'start', frames: PL.frames({ v: 1, q: 'start', id, net: v.netKey, note }), about: { do: 'start', amount: `${sats(L.from.amount)} ${card.ticker}` } }).then(() => true, () => false);
      return { phone: true, shown, ticker: card.ticker, N: b.N, hours: hoursOf(v.netKey, b.N) };
    }
    if (claim) return { txid: L.transition.txid, claimed: true, ticker: card.ticker, N: b.N, hours: hoursOf(v.netKey, b.N) };
    let r;
    try { r = await push(F, LF, 'start', { hurry: false }); }
    catch (e) { await dropNote(v, L).catch(() => {}); throw e; }        // не вышло убрать — вывод признается своим, как раньше
    return { txid: r.txid, bumped: r.bumped, ticker: card.ticker, N: b.N, hours: hoursOf(v.netKey, b.N) };
  }

  // Ставка сети — по всем обозревателям: середина ответов, а из двух — меньший. Один завышенный ответ не должен стоить
  // человеку денег. Кто не ответил за отведённое время, того не ждём. null — оценки нет ни у кого.
  const RATE_WAIT_MS = 8000;
  const inTime = (ask) => { let t; return Promise.race([Promise.resolve().then(ask).catch(() => null), new Promise((res) => { t = setTimeout(res, RATE_WAIT_MS, null); })]).finally(() => clearTimeout(t)); };
  async function rateNow(netKey) {
    const ask = async (r) => { const e = await inTime(() => r('estimatesmartfee', [6])); return e && e.feerate > 0 ? e.feerate * 1e5 : null; };
    const got = (await Promise.all(rpcsFor(netKey).map(ask))).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
    return got.length ? Math.ceil(got[Math.floor((got.length - 1) / 2)]) : null;
  }

  // ── вывод: завершить ───────────────────────────────────────────────────────
  // Завершённый вывод ждёт блока с маленькой комиссией. Его повторяют дороже: вход отмечен как заменяемый, получатель —
  // прежний, из самой транзакции. Litecoin замены не знает, а его блоки не заполнены.
  const inBlock = new Set();       // эти переводы уже видели в блоке: больше о них не спрашиваем
  async function inQueue(v) {
    const m = readMeta(v.vdir);
    if (!v.netKey.startsWith('btc-') || typeof m.closedTxid !== 'string' || typeof m.closedTo !== 'string' || inBlock.has(m.closedTxid)
      || !(now() - Date.parse(m.closedAt) < 14 * 864e5)) return false;      // через две недели сеть сама забывает застрявший перевод
    const seen = (await Promise.all(rpcsFor(v.netKey).map((r) => inTime(() => r('gettxout', [m.closedTxid, 0]))))).filter(Boolean);
    if (seen.some((x) => x.confirmations > 0)) { inBlock.add(m.closedTxid); return false; }
    return seen.some((x) => x.confirmations === 0);
  }
  async function waiting(v) {
    const m = readMeta(v.vdir), none = () => new VaultError('NOTHING_TO_SPEED', 'ускорять нечего: этот перевод уже в блоке или его не видно в очереди сети');
    if (!(await inQueue(v))) throw none();
    const raw = await seenRaw(v.netKey, m.closedTxid), H = engine().hex, btc = engine().btc;
    if (!raw) throw none();
    const tx = btc.Transaction.fromRaw(H.decode(raw), { allowUnknownInputs: true, allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, disableScriptCheck: true });
    const L = levelsOf(v.bundle).find((x) => x.transition.txid === H.encode(tx.getInput(0).txid));
    if (!L || tx.inputsLength !== 1 || btc.Address(net(v.netKey)).encode(btc.OutScript.decode(tx.getOutput(0).script)) !== m.closedTo) throw none();
    let fee = BigInt(L.transition.carried); for (let i = 0; i < tx.outputsLength; i++) fee -= tx.getOutput(i).amount;
    return { L, to: m.closedTo, fee, rate: Number(fee) / tx.vsize };
  }
  async function finish({ id, to, feeRate = null, lang = 'ru', again = false }) {
    const v = load(id), card = net(v.netKey), E2 = engine();
    if (v.needPhrase) throw needPhrase();
    if (v.companion) throw new VaultError('NEED_PC', 'завершить вывод можно на компьютере, где открыт этот сейф');
    E2.networks.assertMainnetOpen(v.netKey, 'vault');
    const old = again === true ? await waiting(v) : null;
    const w = old ? { row: { state: 'UNVAULTED', confirmations: v.bundle.N, authorized: true }, L: old.L } : openAt(v, await where(v));
    if (old) to = old.to;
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
    const own = new Set([H.encode(v.V.p.script), ...v.Us.map((u) => H.encode(u.p.script)),
      ...levelsOf(b).map(x => x.vault && x.vault.script).filter(Boolean).map(s2 => String(s2).toLowerCase())]);
    if (ownAddresses().has(toAddr.toLowerCase()) || own.has(toScript)) throw new VaultError('VAULT_ADDRESS', 'получатель — адрес этого же сейфа: деньги оттуда не выйдут');

    // Комиссия проекта берётся в монете вывода, по таблице из кода. Оплату в ANCR приложение не принимает,
    // поэтому переключатель Creator в Ethereum здесь и не читается: вывод BTC и LTC не должен зависеть ни от
    // ответа, ни от молчания узла другой сети.
    const paid = await E2.fee.assertFastWithdrawPaid({ bundle: b, path: 'normal', txHash: null, ethRpc: null, policy: E2.fee.codePolicy(v.netKey) })
      .catch((e) => { throw new VaultError(e.code || 'FEE_REQUIRED', e.message); });
    const projectFee = paid.mode === 'coin' ? { script: paid.output.script, amount: paid.output.amount } : null;
    if (projectFee && own.has(String(projectFee.script).toLowerCase())) throw new VaultError('VAULT_ADDRESS', 'адрес комиссии совпал с адресом сейфа — вывод остановлен');

    let rate = feeRate !== null && feeRate !== undefined && feeRate !== '' ? Number(feeRate) : null;
    if (rate === null) {
      rate = await rateNow(v.netKey);
      if (rate === null) rate = card.presignMinFeeRate || 2;
    }
    if (!(rate >= 1) || rate > 5000) throw new VaultError('BAD_FEERATE', 'ставка комиссии: от 1 до 5000 сат/вБ');
    if (old && rate < old.rate + 1) throw new VaultError('RATE_FINE', 'перевод уже платит не меньше, чем сейчас просит сеть: ускорять нечего, дождитесь блока');
    const utxo = { txid: L.transition.txid, vout: 0, amount: BigInt(L.transition.carried), confirmations: conf };
    const F = await unlock(v, lang, { do: 'finish', amount: `${sats(utxo.amount)} ${card.ticker}`, to: toAddr }), mine = ofLevel(F.keys, L.index), keys = { main: mine.main, pult: mine.pult };
    const build = (feeSats) => E2.transitions.buildUnvaultSpend({ unvaultState: v.Us[L.index], path: 'normal', utxo, toAddress: toAddr, projectFee,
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
    // FORTRESS: чужой вывод приложение своими ключами не завершит. Переход может опубликовать любой, у кого есть
    // строка восстановления сейфа; что вывод затеял хозяин, доказывает только запасная фраза с бумаги.
    if (needsRevault(b) && w.row.authorized !== true) await permit(F, L, lang);
    const ok = await confirm('Завершить вывод из сейфа', `Вывести ${sats(p.outputs[0].amount)} ${card.ticker}?`,
      `Сеть: ${card.name}\nПолучатель: ${toAddr}\n\nВыходы транзакции (из её байтов):\n${lines.join('\n')}\n  комиссия сети: ${sats(p.fee)} ${card.ticker} (${rate} сат/вБ)\n\n${old ? `Прежний перевод с комиссией ${sats(old.fee)} ${card.ticker} он заменит: деньги уйдут один раз.\n` : ''}Перевод необратим.`, 'Вывести');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const txid = await publish(v.netKey, spend.raw, 'вывод');
    markClosed(v, txid, { closedTo: toAddr });
    return { txid, amount: sats(p.outputs[0].amount), ticker: card.ticker };
  }

  // ── аварийный вывод ────────────────────────────────────────────────────────
  // Перевод текущего уровня, проверенный по БАЙТАМ: тратит именно этот переход, выходы —
  // аварийный адрес, комиссия проекта и (не больше одного) якорь.
  // Аварийный перевод уровня — тот самый: тратит свой вывод, деньги на аварийный адрес, комиссия проекта ровно 10 %, больше ничего.
  function reserveSums(netKey, R, L, lv) {
    const card = net(netKey);
    const H = engine().hex, btc = engine().btc;
    const scr = (a) => H.encode(btc.OutScript.encode(btc.Address(card).decode(a)));
    const tx = btc.Transaction.fromRaw(H.decode(lv.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    const carried = BigInt(L.transition.carried);
    const p = engine().parse.parseTx(lv.raw, [carried]);
    const toScript = scr(R.to), feeScript = R.feeAddress ? scr(R.feeAddress) : null;
    const toOut = p.outputs.find((o) => o.script === toScript);
    const feeOut = feeScript ? p.outputs.find((o) => o.script === feeScript) : null;
    const rest = p.outputs.filter((o) => o !== toOut && o !== feeOut);
    const inOk = tx.inputsLength === 1 && H.encode(tx.getInput(0).txid) === L.transition.txid && tx.getInput(0).index === 0 && (!lv.txid || tx.id === lv.txid);
    // Комиссия проекта — ровно 10 % (не меньше: доход проекта; не больше: деньги человека; минимум — порог пыли).
    const want = (carried * BigInt(R.feeBps)) / 10000n;
    const dust = feeScript ? engine().transitions.dustThresholdFor(H.decode(feeScript), netKey) : 0n;
    const feeOk = !feeScript || (feeOut && feeOut.amount >= want && feeOut.amount <= (want > dust ? want : dust) + 1n);
    if (!inOk || !toOut || !feeOk || rest.length > 1 || rest.some((o) => o.amount > 100000n))
      throw new VaultError('TX_DRIFT', 'аварийный перевод не совпал с ожидаемым — вывод остановлен');
    return { toAmount: toOut.amount, feeAmount: feeOut ? feeOut.amount : 0n, netFee: p.fee, carried };
  }
  async function reservePlan(id) {
    const v = loadKnown(id), card = net(v.netKey);
    const R = readReserve(v);
    if (!R) throw new VaultError('NO_RESERVE', 'у этого сейфа нет аварийного адреса — аварийный вывод недоступен');
    const w = await where(v);
    if (!w.row || !w.L) throw new VaultError('NO_EVIDENCE', 'обозреватели не видят выходов этого сейфа: выводить нечего (или пополнение ещё не дошло)');
    const L = w.L, lv = (R.levels || []).find((x) => x && x.raw && x.i === L.index);
    if (!lv) throw new VaultError('NO_RESERVE_LEVEL', 'на этом уровне сейфа аварийного перевода нет: сумма мала для комиссии сети');
    return { v, card, R, w, L, lv, ...reserveSums(v.netKey, R, L, lv) };
  }
  async function reservePreview({ id }) {
    const P = await reservePlan(id);
    return { to: P.R.to, tail: P.R.to.slice(-4), amount: sats(P.toAmount), fee: sats(P.feeAmount), feeBps: P.R.feeBps,
      netFee: sats(P.netFee), total: sats(P.w.row.state === 'IDLE' ? BigInt(P.L.from.amount) : P.carried),
      ticker: P.card.ticker, level: P.L.index, state: P.w.row.state };
  }
  const phoneOnly = (v) => { if (v.phone) throw new VaultError('PHONE_ONLY', 'этот сейф доверен телефону: закрыть его можно только с телефона'); };
  async function reserve({ id, tail = null, lang = 'ru' }) {
    const P = await reservePlan(id);
    phoneOnly(P.v);
    const { v, card, R, w, L } = P;
    engine().networks.assertMainnetOpen(v.netKey, 'vault');
    if (tail === null || String(tail).trim().toLowerCase() !== R.to.slice(-4).toLowerCase())
      throw new VaultError('BAD_TAIL', 'последние 4 символа аварийного адреса не совпали — вывод не начат');
    const idle = w.row.state === 'IDLE';
    const ok = await confirm('Аварийный вывод', `Отправить ${sats(P.toAmount)} ${card.ticker} на аварийный адрес?`,
      `Сеть: ${card.name}\nАварийный адрес: ${R.to}\n\nВыходы транзакции (из её байтов):\n  ${sats(P.toAmount)} ${card.ticker} → ${R.to}\n` +
      (P.feeAmount ? `  ${sats(P.feeAmount)} ${card.ticker} → ${R.feeAddress}  ← комиссия проекта ${Number(R.feeBps) / 100} %\n` : '') +
      `  комиссия сети: ${sats(P.netFee)} ${card.ticker}\n\n` +
      (idle ? 'Сначала публикуется заранее подписанный переход, сразу за ним — аварийный перевод.\n' : '') +
      'Сейф после этого закрывается. Перевод необратим.' + surcharge(v, L, 'reserve'), 'Отправить на аварийный адрес');
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const F = await unlock(v, lang, { do: 'reserve', amount: `${sats(P.toAmount)} ${card.ticker}`, to: R.to }), LF = levelsOf(F.bundle)[L.index];
    holds.set(id, now()); settled.delete(id);
    let r;
    try {
      if (idle) await push(F, LF, 'start', { hurry: false });
      r = await push(F, LF, 'reserve');
    } catch (e) {
      // Аварийный перевод не ушёл — свой сторож снова защищает как обычно (отменит переход, если он висит).
      holds.delete(id);
      throw e;
    }
    markClosed(v, r.txid);
    // ownTrans: переход опубликовали мы сами (из покоя). Чужой переход своим НЕ помечается:
    // если аварийный перевод застрянет, сторож обязан отменить вывод вора.
    return { txid: r.txid, transTxid: L.transition.txid, ownTrans: idle, to: R.to, amount: sats(P.toAmount), ticker: card.ticker,
      bumped: r.bumped, needCoin: r.needCoin };
  }

  // Отмена и завершение: достаточно, чтобы открытый вывод видел хоть один обозреватель, —
  // неверную транзакцию сеть просто не примет.
  function openAt(v, w) {
    if (w.row && w.row.state === 'UNVAULTED') return w;
    return w.danger ? { ...w, row: w.danger, L: levelsOf(v.bundle)[w.danger.level] } : w;
  }

  // ── отмена ─────────────────────────────────────────────────────────────────
  async function cancel({ id }) {
    const v = loadKnown(id), card = net(v.netKey);
    const w = openAt(v, await where(v));
    if (!w.row || w.row.state !== 'UNVAULTED') throw new VaultError('NOTHING_TO_CANCEL', 'отменять нечего: вывод не начат');
    if (!w.L.cancel) throw new VaultError('TERMINAL_LEVEL', 'это последний уровень: отмены здесь нет. Если вывод начали не вы, нажмите «Аварийный вывод» — деньги уйдут на ваш аварийный адрес');
    const ok = await confirm('Отменить вывод', `Отменить вывод из сейфа?`,
      `Сеть: ${card.name}\nДеньги вернутся в сейф следующего уровня: ${w.L.cancel.to}\nКлючи для этого не нужны — отмена подписана заранее.` + surcharge(v, w.L, 'cancel'), 'Отменить вывод', { sign: false });
    if (!ok) throw new VaultError('CANCELLED', 'Отменено пользователем');
    const r = await push(v, w.L, 'cancel');
    return { txid: r.txid, bumped: r.bumped, needCoin: r.needCoin, ticker: card.ticker };
  }

  // ── строка восстановления ───────────────────────────────────────────────────────
  // ── строка для сторожа на телефоне ────────────────────────────────────────
  // Только то, что нужно наблюдателю: txid переходов и ГОТОВЫЕ заранее
  // подписанные отмены. Ключей нет: по этой строке нельзя ни вывести деньги,
  // ни начать вывод — только опубликовать отмену, а это всегда безвредно.
  // own — для сторожа ЭТОГО телефона (не строка для чужого устройства): на последнем уровне, где отмены нет, ему
  // отдаётся и готовый перевод на аварийный адрес — если при открытии сейфа человек согласился на него (auto).
  function watchPlan({ id, own = false }) {
    const v = load(id), b = v.bundle, H = engine().hex, btc = engine().btc;
    const txidOf = (raw) => btc.Transaction.fromRaw(H.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
    const R = readReserve(v);
    const levels = levelsOf(b).map((L, i) => {
      const rv = R && (R.levels || []).find((x) => x && x.raw && x.i === L.index);
      return {
        i, fromTxid: L.from.txid, fromVout: L.from.vout,
        transTxid: L.transition.txid || txidOf(L.transition.raw),
        cancelRaw: L.cancel ? L.cancel.raw : null,
        cancelTxid: L.cancel ? txidOf(L.cancel.raw) : null,
        // Аварийный перевод этого уровня: сторож телефона видит, что деньги ушли на резерв, и молчит.
        ...(rv ? { reserveTxid: rv.txid } : {}),
        ...(rv && own === true && R.auto === true && !L.cancel ? { reserveRaw: rv.raw } : {}),
      };
    });
    const plan = { v: 1, id, net: v.netKey, level: b.level, N: b.N, address: b.vault.address, levels };
    const json = JSON.stringify(plan);
    const sum = crypto.createHash('sha256').update(json).digest('hex').slice(0, 16);
    return { text: `AVWATCH1.${Buffer.from(json, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${sum}`, levels: levels.length, address: b.vault.address };
  }

  // Переходы, на которые есть подписанное разрешение владельца: фоновый сторож телефона не должен спорить с ними.
  function ownStarts({ id }) {
    const v = load(id), notes = readNotes(v.vdir);
    return levelsOf(v.bundle).filter((L) => permitted(v, L, notes[engine().watcher.noteKey(L.from.txid, L.from.vout)])).map((L) => L.transition.txid);
  }

  const aboutOf = (b, what) => ({ do: what, amount: `${sats(b.funding.amount)} ${net(b.netKey).ticker}` });
  function coreOf(b, lang) {
    const core = engine().core.sealCore(b), card = net(b.netKey);
    return { core, file: CF.coreFile({ core, address: b.vault.address, coin: card.name, ticker: card.ticker, level: b.level, lang }) };
  }
  async function core({ id, lang = 'ru' }) {
    const w = load(id); phoneOnly(w);
    const v = await unlock(w, lang, aboutOf(w.bundle, 'core'));
    return { core: coreOf(v.bundle, lang).core, address: v.bundle.vault.address };
  }
  // Чего у человека вне приложения ещё нет: сейф прежней версии или шаг, пропущенный в тренировке.
  const unsaved = (meta) => [meta.coreSaved !== true && 'core', ownerSkipped && meta.ownerSaved !== true && 'owner'].filter(Boolean);
  async function saveCore({ id, lang = 'ru' }) {
    const w = load(id); phoneOnly(w);
    const v = await unlock(w, lang, aboutOf(w.bundle, 'core')), owner = unsaved(readMeta(w.vdir)).includes('owner') && typeof v.s.p === 'string' ? v.s.p : null;
    const shown = (await showPhrases({ ...(owner ? { owner } : {}), ...coreOf(v.bundle, lang), lang, address: v.bundle.vault.address })) || {};
    if (shown.core !== true) throw new VaultError('CANCELLED', 'Отменено: строка восстановления не сохранена');
    writeJson(w.vdir, META_FILE, { ...readMeta(w.vdir), coreSaved: true, ...(owner && shown.owner === true ? { ownerSaved: true } : {}) });
    await keepAll();
    return { saved: true };
  }

  // ── восстановление ─────────────────────────────────────────────────────────
  // Устройство пропало: сейф возвращают строка восстановления и основная фраза с бумаги. Обеих фраз разом приложение не
  // просит никогда: вместе с этой строкой они открывают все деньги, и вводить их на одном устройстве нельзя.
  const needPhrase = () => new VaultError('NEED_PHRASE', 'сначала введите основную фразу этого сейфа: в копии её нет');
  async function askPhrase(lang, about, mine) {
    if (typeof askOwner !== 'function') throw new VaultError('NO_PHRASE_INPUT', 'нужен ввод основной фразы — он недоступен');
    let got = null;
    try { got = await askOwner({ lang, about, check: mine }); } catch (e) { got = null; }
    if (!got) throw new VaultError('CANCELLED', 'Отменено: основная фраза не введена');
    const phrase = String(got.phrase).trim().toLowerCase().replace(/\s+/g, ' ');
    if (!mine(phrase)) throw new VaultError('WRONG_OWNER', 'это не основная фраза этого сейфа');
    return phrase;
  }
  // known — фраза, которую человек только что ввёл, открывая строку: второй раз её не спрашивают, но сверяют так же.
  async function ownerPhraseOf(b, lang, known = null) {
    const K = engine().kinds, H = engine().hex, sets = K.allKeys(b), who = K.kindOf(b) === 'wsh' ? { v: 2, n: b.netKey } : { n: b.netKey };
    // Ключи всех уровней, а не одного нулевого: у подложенной строки дальше могли бы стоять чужие.
    const mine = (phrase) => {
      let list = [];
      try { list = ownerKeys(who, phrase); return sets.every((set, i) => Object.entries(ofLevel(list, i)).every(([n, k]) => H.encode(k.pub) === set[n])); }
      catch { return false; } finally { list.forEach((x) => wipe(Object.values(x))); }
    };
    if (known !== null) { if (!mine(known)) throw new VaultError('WRONG_OWNER', 'это не основная фраза этого сейфа'); return known; }
    return askPhrase(lang, { ...aboutOf(b, 'restore'), address: b.vault.address, level: b.level }, mine);
  }
  // Сейф под охраной получает ключи обычного вывода: запись меняется целиком, а при сбое возвращается прежняя.
  async function takePhrase(v, lang, known = null) {
    const p = await ownerPhraseOf(v.bundle, lang, known), key = 'v' + v.id, addr = v.bundle.vault.address, before = keyStore.getKey(key), s = secretsOf(v.id);
    try {
      keyStore.put(key, addr, encode({ p, a: s.a, r: s.r, n: s.n, ...(isWsh(s) ? { v: 2, x: s.x } : {}) }));
      const w = load(v.id);
      if (w.companion || w.bundle.checksum !== v.bundle.checksum) throw new Error('файлы сейфа не читаются');
      writeJson(v.vdir, META_FILE, { ...readMeta(v.vdir), ownerSaved: true });
      await keepAll();
    } catch (e) { keyStore.put(key, addr, before); throw notRestored(e); }
  }
  const notRestored = (e) => new VaultError('NOT_SAVED', `сейф не удалось надёжно сохранить (${e.message}) — деньги на месте, повторите`);
  async function addPhrase({ id, lang = 'ru' }) {
    const v = load(id);
    if (v.needPhrase) await takePhrase(v, lang);
    return { id };
  }
  // Сейфы, которые ждут основную фразу. Без сети: спрашивают сразу после восстановления.
  const guarded = () => ids().filter((id) => { try { return load(id).needPhrase; } catch { return false; } });
  // Запись сейфа для копии телефона. Основную фразу, которая есть у человека на бумаге, копия не несёт: иначе один файл и
  // фраза кошелька открывали бы обычный вывод. null — запись идёт в копию как есть.
  function guardKey(id) {
    const s = secretsOf(id), H = engine().hex;
    if (s.l === 1 || readMeta(vdirOf(s.n, id)).ownerSaved !== true) return null;
    const list = ownerKeys(s, s.p), m = H.encode(list[0].main.pub), u = H.encode(list[0].pult.pub);
    list.forEach((x) => wipe(Object.values(x)));
    return encode({ l: 1, c: 1, w: 1, ...(isWsh(s) ? { v: 2, x: s.x } : {}), a: s.a, r: s.r, n: s.n, k: '', m, u });
  }
  async function restore({ text, mainnet, lang = 'ru', netKeyOverride = null }) {
    if (creating) throw new VaultError('BUSY', 'сейф уже создаётся — дождитесь конца');
    creating = true;
    let id = null, vdir = null, ready = false;
    try {
      const E2 = engine(), K = E2.kinds, found = CF.coreFrom(text, (s) => E2.core.readSealed(s) || E2.core.decodeCore(s)), head = found.core;
      if (!head) throw found.seen ? new VaultError('BAD_CORE', 'строка восстановления повреждена или не полная: возьмите сохранённый файл целиком')
        : new VaultError('BAD_CORE', 'здесь нет строки восстановления: она начинается с AVCORE1');
      const coin = Object.keys(W.COINS).find((x) => [W.COINS[x].main, W.COINS[x].test, W.COINS[x].reg].includes(head.net)), card = net(head.net), real = card.chain === 'main';
      const known = coin && (head.net !== W.COINS[coin].reg || head.net === netKeyOverride), foreign = () => new VaultError('NOT_APP_VAULT', 'этот сейф открывали не в приложении: его возвращает команда scripts/vault_restore.js');
      // Другая сеть или другое число отмен — сейф открывали командой, а не приложением.
      if (!known) throw foreign();
      if (real !== (mainnet === true)) throw real ? new VaultError('OTHER_MODE', 'этот сейф из основной сети: переключите приложение на неё и повторите')
        : new VaultError('OTHER_MODE', 'это тренировочный сейф: включите тренировку и повторите');
      E2.networks.assertMainnetOpen(head.net, 'vault');
      const hereMsg = 'этот сейф уже есть в приложении: восстанавливать его не нужно', intact = (v) => !v.companion && !v.phone && (!v.locked || boxesOf(v).length > 0);
      // Что внутри запечатанной строки, видно только с фразой; до неё известны сеть и конец адреса. Прежние строки открыты.
      let c = head, given = null;
      if (typeof head.open === 'function') {
        for (const x of ids()) { let v = null; try { v = load(x); } catch { continue; } if (v.netKey === head.net && v.bundle.vault.address.endsWith(head.tail) && intact(v)) throw new VaultError('ALREADY_HERE', hereMsg); }
        const mine = (p) => { try { c = E2.owner.openString(head, { owner: p }); return !!c; } catch { return false; } };
        given = await askPhrase(lang, { do: 'restore', amount: card.ticker, level: '', address: '…' + head.tail }, mine);
      }
      if (c.depth !== DEPTH || !c.csigs) throw foreign();
      let b;                                              // каждая подпись внутри проверяется
      try { b = await E2.core.restoreBundle(c); } catch (e) { throw new VaultError('BAD_CORE', 'строка восстановления не прошла проверку: подписи в ней не подходят к сейфу'); }

      const done = (at) => ({ id: at, coin, netKey: c.net, address: b.vault.address, amount: sats(b.funding.amount), ticker: card.ticker, level: b.level });
      // Этот же сейф уже здесь? Исправный второй раз не нужен. Сейфу под охраной не хватает только фразы. Сейф без файлов,
      // без закрытой части или без ушедших на телефон подписей заменяется — но только когда новый готов.
      const spent = [];
      for (const other of ids()) {
        let v = null; try { v = load(other); } catch { /* не читается */ }
        const f = v && v.bundle.funding, same = v ? f.txid === b.funding.txid && f.vout === b.funding.vout
          : Object.keys(E2.networks.NETWORKS).some((k) => readMeta(vdirOf(k, other)).fundingTxid === b.funding.txid);
        if (!same) continue;
        if (v && v.companion) { await takePhrase(v, lang, given); return done(v.id); }
        if (v && !v.phone && (!v.locked || boxesOf(v).length)) throw new VaultError('ALREADY_HERE', hereMsg);
        spent.push(other);
      }
      const phrase = await ownerPhraseOf(b, lang, given), password = canLock() ? await commonPassword(lang, aboutOf(b, 'restore')) : null;
      id = crypto.randomBytes(8).toString('hex'); vdir = vdirOf(c.net, id);
      fsx.mkdirSync(vdir, { recursive: true, mode: 0o700 });
      const wsh = K.kindOf(b) === 'wsh', io = ioOf(phrase, c.net, id), mark = wsh ? K.keysMark(K.allKeys(b)) : null, file = JSON.stringify(b, null, 2) + '\n';
      const expectedKeys = { main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault, ...(wsh ? { all: mark } : {}) };
      putFile(vdir, BUNDLE_FILE, io ? io.wrap(BUNDLE_FILE, file) : file);
      putFile(vdir, READY_FILE, JSON.stringify({ readyAt: new Date(now()).toISOString(), checksum: b.checksum }));
      // Без fundingTxid: пока ключи не записаны, это ещё не сейф, и тревога «ключей нет» была бы ложной.
      const meta = { id, netKey: c.net, level: b.level, createdAt: b.createdAt, restoredAt: new Date(now()).toISOString(), ownerSaved: true, coreSaved: true };
      writeJson(vdir, META_FILE, meta);
      // Ключа доплаты в строке нет (a пусто): он не открывает денег, но с ним вор мог бы мешать отменам.
      const secrets = { p: phrase, a: '', r: b.keys.revault, n: c.net, ...(wsh ? { v: 2, x: mark } : {}) };
      try {
        if (password === null) keyStore.put('v' + id, b.vault.address, encode(secrets));
        else await lockUp({ id, netKey: c.net, vdir, io, bundle: b, s: secrets, expectedKeys }, password);
        await proveSaved(id, b.checksum, password, false);
        writeJson(vdir, META_FILE, { ...meta, fundingTxid: b.funding.txid });
      } catch (e) { throw e.code === 'WEAK_PASSWORD' ? e : notRestored(e); }
      ready = true;
      for (const old of spent) { try { keyStore.remove('v' + old); forget(old); } catch (_) { /* останется в списке со своей ошибкой */ } }
      for (const k of Object.keys(E2.networks.NETWORKS)) {
        let names = []; try { names = fsx.readdirSync(path.join(dir, k)); } catch { continue; }
        for (const other of names) if (ID_RE.test(other) && other !== id && !ids().includes(other)) {
          const d = vdirOf(k, other), m = readMeta(d);
          if (m.fundingTxid === b.funding.txid) { try { writeJson(d, META_FILE, { ...m, replacedBy: id }); } catch (_) { /* будет напоминание */ } }
        }
      }
      await keepAll().catch(() => {});
      return done(id);
    } catch (e) {
      if (vdir && !ready) {                               // только своё: чужие папки и ключи не трогаются
        try { keyStore.remove('v' + id); } catch (_) { /* не записан */ }
        forget(id);
        try { fsx.rmSync(vdir, { recursive: true, force: true }); } catch (_) { /* уже нет */ }
      }
      throw e;
    } finally { creating = false; }
  }

  // ── сторож ─────────────────────────────────────────────────────────────────
  // Обходит все сейфы приложения. Чужой вывод (без разрешения) отменяется сам,
  // заранее подписанной отменой. Любой переход — событие для человека (U-16).
  // ── доплата за заранее подписанные транзакции ─────────────────────────────
  // Комиссия перехода, отмены и аварийного перевода записана при создании сейфа, переподписать их нечем.
  // Подорожала сеть — отмена (или аварийный перевод) ждёт, а срок N идёт, и по его окончании деньги
  // забирает вор. Поэтому вторая транзакция тратит якорь и одну монету кошелька приложения и платит за
  // обе. Платится это только за то, что сеть уже видит или принимает вместе с доплатой; больше четверти
  // спасаемой суммы не тратится.
  const bumps = new Map();                           // `${id}|${вид}|${уровень}` → { coin, fee, txid } последней доплаты
  const bumpKey = (v, kind, i) => `${v.id}|${kind}|${i}`;
  // Уже отправленное — не тайна: оно видно всей сети. Доплата идёт вместе с самой транзакцией, поэтому её байты
  // нужны и после того, как сейф снова закрыт паролем: из этого запуска или, после перезапуска, от обозревателя.
  const sentRaw = new Map();
  async function seenRaw(netKey, txid) {
    for (const r of rpcsFor(netKey)) {
      try {
        const raw = String(await r('getrawtransaction', [txid]));
        if (!engine().lifecycle.isBlank(raw) && engine().btc.Transaction.fromRaw(engine().hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id === txid) return raw;
      } catch { /* спросим следующего */ }
    }
    return null;
  }
  // Предел движка (watcher.js buildBump): 5 % спасаемой суммы, но не меньше 100 000 сат.
  const bumpCap = (rescued) => { const hard = rescued / 20n > 100000n ? rescued / 20n : 100000n, part = rescued / BUMP_CAP_DIV; return part < hard ? part : hard; };
  const canBump = () => typeof wallet.feeCoin === 'function' && typeof wallet.rateFor === 'function';

  // Заранее подписанная транзакция уровня — по её БАЙТАМ: размер, комиссия, сумма, место якоря.
  // null — такой транзакции на этом уровне нет.
  function presigned(v, L, kind) {
    const b = v.bundle, E2 = engine(), H = E2.hex;
    let raw = null;
    if (kind === 'start') raw = L.transition.raw;
    else if (kind === 'cancel') raw = L.cancel ? L.cancel.raw : null;
    else { const R = readReserve(v), lv = R && (R.levels || []).find((x) => x && x.raw && x.i === L.index); raw = lv ? lv.raw : null; }
    if (!raw) return null;
    raw = sentRaw.get(bumpKey(v, kind, L.index)) || raw;
    const p = E2.parse.parseTx(raw, [BigInt(kind === 'start' ? L.from.amount : L.transition.carried)]);
    const spec = E2.transitions.anchorFor(v.netKey, b.keys.anchor ? H.decode(b.keys.anchor) : null, E2.lifecycle.anchorKindOf(b));
    const at = spec ? p.outputs.findIndex((o) => o.script === H.encode(spec.script) && o.amount === spec.value) : -1;
    const txid = E2.btc.Transaction.fromRaw(H.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
    return { index: L.index, txid, raw, vsize: p.vsize, fee: p.fee, amount: p.outputs[0].amount, anchorVout: at < 0 ? null : at };
  }
  // Звенья цепочки, от которых транзакция зависит, — от ближнего к дальнему.
  function* ahead(v, L, kind) {
    const all = levelsOf(v.bundle);
    for (let i = L.index, k = kind; ;) {
      if (k === 'start') { i--; k = 'cancel'; } else k = 'start';
      const tx = i < 0 ? null : presigned(v, all[i], k);
      if (!tx) return;
      yield { key: bumpKey(v, k, i), tx };
    }
  }
  // Ждёт ли транзакция блока — голосами обозревателей: слово одного против большинства не засчитывается.
  // null — не ответил никто.
  async function inMempool(netKey, txid) {
    const votes = await Promise.all(rpcsFor(netKey).map((r) => r('getmempoolentry', [txid]).then(() => 1, (e) => (/not in mempool/i.test(String(e && e.message)) ? -1 : 0))));
    const yes = votes.filter((x) => x > 0).length, no = votes.filter((x) => x < 0).length;
    return yes + no === 0 ? null : yes > 0 && yes >= no;
  }

  // Восстановленный по строке сейф ключа доплаты не имеет: его транзакции уходят как есть.
  const canPay = (v) => { try { return secretsOf(v.id).a !== ''; } catch { return true; } };
  async function bump(v, L, kind) {
    if (!canBump() || !canPay(v)) return null;
    const tx = presigned(v, L, kind);
    if (!tx || tx.anchorVout === null) return null;
    if (engine().lifecycle.isBlank(tx.raw)) { tx.raw = await seenRaw(v.netKey, tx.txid); if (!tx.raw) return null; }
    const s = secretsOf(v.id), H = engine().hex, k = bumpKey(v, kind, L.index), last = bumps.get(k) || null, ticker = net(v.netKey).ticker;
    const rate = await wallet.rateFor(v.netKey);
    // Пока предыдущие звенья не в блоке, майнер считает ставку всей цепочки: доплата покрывает и их.
    // Звено, за которое уже доплачено отдельно, платит за себя и за всё до него.
    let vb = tx.vsize, paid = tx.fee;
    for (const a of ahead(v, L, kind)) {
      if (bumps.has(a.key) || !(await inMempool(v.netKey, a.tx.txid))) break;
      vb += a.tx.vsize; paid += a.tx.fee;
    }
    // Узлы Litecoin не заменяют транзакцию более дорогой: доплатить там можно один раз, поэтому запас больше.
    const once = v.netKey.startsWith('ltc');
    const want = BigInt(Math.ceil(rate * (once ? 3 : 1.25) * (vb + BUMP_CHILD_VB))) - paid;
    if (want <= 0n) return { fee: 0n };              // ставка и так не ниже нужной
    const cap = bumpCap(tx.amount);
    let fee = want < cap ? want : cap;
    if (last && fee < (last.fee * 3n) / 2n) return { fee: last.fee, txid: last.txid };   // та же доплата ещё годится
    // Монета другой доплаты не берётся: вторая заменила бы первую, и одна из двух отмен осталась бы голой.
    const taken = [...bumps].filter(([key]) => key !== k).map(([, x]) => `${x.coin.txid}:${x.coin.vout}`);
    const coin = last && last.coin.amount > fee + BUMP_LEFT ? last.coin : await wallet.feeCoin({ netKey: v.netKey, minSats: fee + BUMP_LEFT, exclude: taken });
    if (!coin) return { needCoin: sats(fee + BUMP_LEFT), ticker };
    if (coin.amount <= fee + BUMP_LEFT) fee = coin.amount - BUMP_LEFT;
    if (fee <= 0n) return { needCoin: sats(want + BUMP_LEFT), ticker };
    const anchorPriv = H.decode(s.a), priv = wallet.feeCoinKey(v.netKey, coin);
    try {
      const r = await engine().watcher.bumpPresigned({ rpcs: rpcsFor(v.netKey), bundle: v.bundle, locked: v.locked === true, tx, feeSource: { ...coin, priv, anchorPriv }, bumpFeeSats: fee, what: WHAT[kind] });
      if (r.bumped) { bumps.set(k, { coin, fee, txid: r.bumped }); return { fee, txid: r.bumped, published: true }; }
      // Прошлая доплата не меньше этой (например, приложение перезапускали) — всё уже сделано.
      if (r.anchorTaken && !/missingorspent/i.test(r.takenError || '')) {
        bumps.set(k, { coin, fee, txid: null });
        return once && last ? { error: 'сеть подорожала сильнее запаса, а повторно доплатить в Litecoin нельзя: транзакция ждёт блока с прежней доплатой' } : { fee };
      }
      return { error: r.bumpError || r.takenError || r.packageError || 'доплата не ушла' };
    } finally { priv.fill(0); anchorPriv.fill(0); }
  }
  // Сколько приложение может доплатить само — человек видит это в окне до согласия.
  function surcharge(v, L, kind) {
    if (!canBump() || !canPay(v)) return '';
    let tx = null; try { tx = presigned(v, L, kind); } catch { tx = null; }
    if (!tx || tx.anchorVout === null) return '';
    return `\n\nЕсли сеть подорожала, приложение доплатит за скорость из своего кошелька: не больше ${sats(bumpCap(tx.amount))} ${net(v.netKey).ticker}.`;
  }
  // Публикация заранее подписанной транзакции. Подорожавшая сеть голую может не принять вовсе — тогда она
  // уходит вместе с доплатой. hurry — транзакция спешит (отмена, резерв): доплата идёт и за принятую.
  async function push(v, L, kind, { hurry = true } = {}) {
    const tx = presigned(v, L, kind);
    if (!tx) throw new VaultError('NO_PRESIGNED', `${WHAT[kind]}: на этом уровне сейфа такой транзакции нет`);
    let txid = null, failed = null, b = null;
    try { txid = await publish(v.netKey, tx.raw, WHAT[kind]); } catch (e) { failed = e; }
    if (txid) sentRaw.set(bumpKey(v, kind, L.index), tx.raw);
    if (!txid || hurry) b = await bump(v, L, kind).catch((e) => ({ error: e.message }));
    if (b && b.published) sentRaw.set(bumpKey(v, kind, L.index), tx.raw);
    if (!txid && !(b && b.published)) {
      if (b && b.needCoin) throw new VaultError('NEED_FEE_COIN', `сеть подорожала и без доплаты транзакцию не принимает: в кошельке приложения нужна подтверждённая монета от ${b.needCoin} ${b.ticker}. Пополните его и повторите`);
      throw failed;
    }
    return { txid: txid || tx.txid, bumped: b && b.published ? sats(b.fee) : null, needCoin: (b && b.needCoin) || null };
  }
  // Доплата на обходе сторожа → событие для человека (null — доплачивать нечего или уже доплачено).
  async function hurryUp(v, L, kind) {
    const ev = { id: v.id, netKey: v.netKey, address: v.bundle.vault.address, level: L.index, cancelTxid: kind === 'cancel' && L.cancel ? L.cancel.txid : null };
    try {
      const b = await bump(v, L, kind);
      if (b && b.published) return { ...ev, kind: `${kind}-bumped`, cancelTxid: b.txid, error: null, fee: sats(b.fee) };
      if (b && b.needCoin) return { ...ev, kind: 'ALERT_BUMP_NO_COIN', what: kind, need: b.needCoin, error: `сеть подорожала, для ускорения нужно ${b.needCoin} ${b.ticker} в кошельке приложения` };
      if (b && b.error) return { ...ev, kind: 'ALERT_BUMP', what: kind, error: b.error };
    } catch (e) { return { ...ev, kind: 'ALERT_BUMP', what: kind, error: `ускорить не удалось: ${e.message}` }; }
    return null;
  }
  // ПОСЛЕДНИЙ РУБЕЖ. Отмены кончились: вор прошёл все уровни, а человек не ответил половину срока. Дальше
  // деньги забирает вор. Аварийный перевод подписан при создании сейфа и ведёт на адрес самого человека —
  // сторож отправляет его сам; ключи для этого не нужны.
  const alarms = new Map();                          // id → когда тревогу последнего уровня увидели впервые (в этом запуске)
  // Через сколько миллисекунд пора (≤ 0 — сейчас); null — сам не отправит никогда.
  function lastResortIn(v, L, confirmations) {
    const R = readReserve(v);
    if (!R || R.auto !== true || !presigned(v, L, 'reserve')) return null;
    const blockMs = net(v.netKey).blockSeconds * 1000, N = v.bundle.N, at = alarms.get(v.id);
    if (at === undefined || at > now()) alarms.set(v.id, now());         // часы перевели назад — отсчёт заново
    const half = (Math.ceil(N / LAST_RESORT_DIV) - confirmations) * blockMs;
    const grace = Math.min(LAST_RESORT_GRACE_MS, Math.max(0, N - confirmations) * blockMs / 4);
    return Math.max(half, grace - (now() - alarms.get(v.id)));
  }
  async function lastResort(v, L) {
    const ev = { id: v.id, netKey: v.netKey, address: v.bundle.vault.address, level: L.index, cancelTxid: null };
    try {
      const r = await push(v, L, 'reserve'), R = readReserve(v);
      settled.delete(v.id); markClosed(v, r.txid);
      return { ...ev, kind: 'reserve-auto', cancelTxid: r.txid, error: null, to: R && R.to, fee: r.bumped };
    } catch (e) { return { ...ev, kind: 'ALERT_RESERVE', error: `деньги не удалось отправить на аварийный адрес: ${e.message}` }; }
  }
  // Деньги ушли из цепочки сейфа — может быть, аварийным переводом, который ещё ждёт блока. Пока он ждёт,
  // вор по истечении срока вправе его вытеснить, поэтому он доплачивается так же, как отмена.
  const settled = new Set();                         // сейфы, у которых ждать больше нечего (в этом запуске)
  async function followReserve(v) {
    if (settled.has(v.id)) return null;
    for (const L of [...levelsOf(v.bundle)].reverse()) {
      const tx = presigned(v, L, 'reserve');
      const waits = tx ? await inMempool(v.netKey, tx.txid) : false;
      if (waits === null) return null;               // обозреватели молчат — спросим на следующем обходе
      if (waits) return hurryUp(v, L, 'reserve');
    }
    settled.add(v.id);
    return null;
  }

  // Сейф на двух устройствах закрывают или завершают на другом: без этого здесь была бы тревога «денег не видно».
  // Закрытие — аварийный перевод этого сейфа в сети; завершённый вывод — переход с разрешением хозяина уже потрачен.
  // Адрес, на который ушёл завершённый вывод: второе устройство называет его человеку. Подменил адрес вирус —
  // это видно сразу. Источники разошлись — не называем никакого.
  async function paidTo(v, L) {
    const said = (await Promise.all(rpcsFor(v.netKey).map((r) => Promise.resolve().then(() => r('getspender', [L.transition.txid, 0])).catch(() => null)))).filter((x) => x && typeof x.to === 'string');
    return said.length && said.every((x) => x.to === said[0].to) ? said[0].to : null;
  }
  // «Не могу ответить» (null) — не «нет»: иначе у Litecoin, где не каждый источник отдаёт транзакции, концовка не узнаётся
  // и поднимается ложная тревога.
  async function hasTx(r, txid) {
    try { return (await r('hastx', [txid])) === true; } catch (_) { /* настоящий узел этого вопроса не знает */ }
    try { return !!(await r('getrawtransaction', [txid])); } catch (e) { return /No such mempool/.test(String(e && e.message)) ? false : null; }
  }
  // restored — сейф вернули по строке: разрешений прежнего устройства здесь нет, поэтому человеку просто говорят, куда ушли деньги.
  async function goneBy(v, notes, restored = false) {
    // Ответил только один источник — человеку скажем, но сейф закрытым не пометим.
    const known = async (txid) => { const a = await Promise.all(rpcsFor(v.netKey).map((r) => hasTx(r, txid))), yes = a.filter((x) => x === true).length; return yes > a.filter((x) => x === false).length ? { sure: yes >= Math.min(2, a.length) } : null; };
    const R = readReserve(v);
    for (const L of [...levelsOf(v.bundle)].reverse()) {
      const moved = await known(L.transition.txid); if (!moved) continue;
      const lv = R && (R.levels || []).find((x) => x && x.txid && x.i === L.index);
      const paid = lv && await known(lv.txid); if (paid) return { kind: 'reserve-elsewhere', txid: lv.txid, sure: paid.sure };
      const mine = permitted(v, L, notes[engine().watcher.noteKey(L.from.txid, L.from.vout)]);
      if (!mine && !restored) return null;
      const to = await paidTo(v, L);
      return mine || to ? { kind: 'finished-elsewhere', txid: L.transition.txid, to, sure: moved.sure } : null;
    }
    return null;
  }

  // ── доверить закрытие и начало вывода телефону ────────────────────────────
  async function phoneGive({ id, lang = 'ru' }) {
    const v = load(id);
    if (typeof linkPhone !== 'function') throw new VaultError('NO_PHONE_INPUT', 'передача сейфа на телефон здесь недоступна');
    if (!v.locked) throw new VaultError('NOT_LOCKED', 'сейф не закрыт паролем');
    if (v.phone) throw new VaultError('PHONE_ALREADY', 'этот сейф уже доверен телефону');
    if (readMeta(v.vdir).coreSaved !== true) throw new VaultError('SAVE_CORE_FIRST', 'сначала сохраните строку восстановления этого сейфа: когда он будет доверен телефону, компьютер её уже не покажет');
    const { full, secret, password } = await openLocked(v, lang, { do: 'phone' });
    const k = crypto.randomBytes(16).toString('hex'), code = PL.codeOf(k, full.bundle.checksum), body = JSON.stringify({ t: secret.t, r: secret.r });
    const paper = VF.sealToPaper(engine().secp256k1, v.expectedKeys.revault, v.netKey, id, body);
    const frames = PL.frames({ v: 1, q: 'give', id, net: v.netKey, at: readMeta(v.vdir).createdAt || null, a: v.s.a, b: full.bundle, r: full.reserve, k });
    let ok = false;
    try { await linkPhone({ lang, mode: 'give', frames, about: { do: 'phone' }, check: (x) => (ok = String(x || '').replace(/\s/g, '') === code) }); } catch (_) { ok = false; }
    if (!ok) throw new VaultError('CANCELLED', 'Отменено: телефон не подтвердил, что принял сейф. Ничего не изменилось');
    // Телефон принял всё. Сначала запечатанная копия на обоих экземплярах, потом закрытая часть без подписей.
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) {
      putFile(d, PAPER_FILE, paper);
      if (fsx.readFileSync(path.join(d, PAPER_FILE), 'utf8') !== paper) throw new VaultError('WRITE_FAILED', `файл ${PAPER_FILE} не записан до конца`);
    }
    const t = goodTexts.get(id); if (t) t[PAPER_FILE] = paper;
    await writeBox(v, password, { p: secret.p, away: 1 });
    markPhone(v, true);
    await keepAll();
    return { phone: true };
  }
  // Телефон потерян: запечатанные подписи возвращаются на компьютер бумажной запасной фразой.
  async function phoneLost({ id, lang = 'ru' }) {
    const v = load(id), papers = papersOf(v), H = engine().hex;
    if (!v.phone) throw new VaultError('NOT_PHONE', 'этот сейф не доверен телефону');
    if (!papers.length) throw new VaultError('PAPER_LOST', 'запечатанная копия пропала с диска. Деньги можно вывести с телефона или нажать «Восстановить сейф»: нужны строка восстановления и основная фраза с бумаги');
    if (typeof askRevault !== 'function') throw new VaultError('NO_REVAULT_INPUT', 'нужен ввод запасной фразы — он недоступен');
    let back = null;
    const check = (ph) => {
      let r = [];
      try {
        r = revaultKeys(v.s, ph);
        if (H.encode(r[0].pub) !== v.s.r) return false;
        for (const x of papers) { try { back = JSON.parse(VF.openPaper(engine().secp256k1, r[0].priv, x, v.netKey, id)); return true; } catch { /* другой экземпляр */ } }
        return false;
      } catch { return false; } finally { wipe(r); }
    };
    try { await askRevault({ lang, check, back: true }); } catch (e) { back = null; }
    if (!back) throw new VaultError('CANCELLED', 'Отменено: запасная фраза не введена');
    const { secret, password } = await openLocked(v, lang, { do: 'back' });
    engine().lifecycle.unlockTransitions(v.bundle, back.t);          // подписи подходят к этому сейфу
    await writeBox(v, password, { p: secret.p, t: back.t, r: back.r });
    markPhone(v, false);
    const t = goodTexts.get(id); if (t) delete t[PAPER_FILE];
    for (const d of [v.vdir, path.join(v.vdir, COPY_DIR)]) { try { fsx.rmSync(path.join(d, PAPER_FILE), { force: true }); } catch (_) { /* запечатана — не опасна */ } }
    await keepAll();
    return { phone: false };
  }

  // ── сторона телефона ──────────────────────────────────────────────────────
  const inbox = PL.collector();
  async function scan({ text, lang = 'ru' }) {
    if (canLock()) throw new VaultError('NOT_HERE', 'коды с компьютера читает телефон');
    let g;
    try { g = inbox.add(text); } catch (e) { throw new VaultError('BAD_CODE', e.message); }
    const o = g.obj;
    if (!o) return { have: g.have, total: g.total };
    if (o.v !== 1 || !['give', 'start'].includes(o.q)) throw new VaultError('NEW_CODE', 'код создан более новой версией приложения — обновите приложение на телефоне');
    if (typeof o.id !== 'string' || !ID_RE.test(o.id) || !net(o.net)) throw new VaultError('BAD_CODE', 'это не код с компьютера AnchorVaultCoin');
    if (o.q === 'give') return adopt(o);
    if (!ids().includes(o.id)) throw new VaultError('NO_COMPANION', 'этот сейф ещё не передан на телефон: сначала нажмите на компьютере «Доверить телефону»');
    const r = await start({ id: o.id, lang, byPc: o.note && typeof o.note === 'object' ? o.note : {} });
    return { kind: 'start', id: o.id, ...r };
  }
  // Принять сейф. Каждая подпись проверяется ДО ответа компьютеру: после кода он свои подписи уберёт.
  async function adopt(o) {
    const LC = engine().lifecycle, H = engine().hex, K = engine().kinds, b = o.b, R = o.r || null, card = net(o.net);
    const bad = (m) => new VaultError('BAD_PARCEL', `сейф с компьютера не прошёл проверку (${m}) — на компьютере всё осталось как было`);
    const must = (x, what) => { if (!x) throw bad(what); };
    let Us;
    try {
      must(b && typeof b === 'object' && b.netKey === o.net && b.keys, 'паспорт');
      Us = LC.verifyBundle(b).Us;
      must(o.a === '' || (typeof o.a === 'string' && /^[0-9a-f]{64}$/.test(o.a) && (!b.keys.anchor || H.encode(engine().secp256k1.getPublicKey(H.decode(o.a), true)) === b.keys.anchor)), 'ключ доплаты');
      must(typeof o.k === 'string' && /^[0-9a-f]{32}$/.test(o.k), 'код');
      if (R) {
        for (const L of levelsOf(b)) {
          const x = (R.levels || []).find((y) => y && y.raw && y.i === L.index);
          if (!x) continue;
          LC.assertCancelSignature({ index: L.index, transition: { carried: L.transition.carried }, cancel: { raw: x.raw } }, Us[L.index], K.levelKeys(b, L.index).revault);
          reserveSums(o.net, R, L, x);                          // и адрес, который увидит человек, — тот, куда уйдут деньги
        }
      }
    } catch (e) { throw e.code === 'BAD_PARCEL' ? e : bad(e.message); }
    const done = { kind: 'give', id: o.id, address: b.vault.address, level: b.level, amount: sats(b.funding.amount), ticker: card.ticker, coin: W.coinOf(o.net),
      reserve: R ? R.to : null, code: PL.codeOf(o.k, b.checksum) };
    if (ids().includes(o.id)) {
      const v = load(o.id);
      if (!v.companion || v.bundle.checksum !== b.checksum) throw new VaultError('ALREADY_HERE', 'этот сейф уже открыт на этом телефоне');
      return done;
    }
    // Папка с этим номером уже есть, а ключей к ней нет: в ней может лежать единственная копия чужого для посылки сейфа —
    // её не перезаписываем и при сбое не стираем. Тот же самый сейф (приложение потеряло ключи) принимается заново.
    const vdir = vdirOf(o.net, o.id), was = [vdir, path.join(vdir, COPY_DIR)].map((d) => path.join(d, BUNDLE_FILE)).filter((f) => fsx.existsSync(f));
    const same = (f) => { try { return JSON.parse(fsx.readFileSync(f, 'utf8')).checksum === b.checksum; } catch { return false; } };
    if (was.length && !was.some(same)) throw new VaultError('ALREADY_HERE', 'этот сейф уже открыт на этом телефоне');
    try {
      fsx.mkdirSync(vdir, { recursive: true, mode: 0o700 });
      putFile(vdir, BUNDLE_FILE, JSON.stringify(b, null, 2) + '\n');
      putFile(vdir, READY_FILE, JSON.stringify({ readyAt: new Date(now()).toISOString(), checksum: b.checksum }));
      if (R) putFile(vdir, RESERVE_FILE, JSON.stringify(R, null, 2) + '\n');
      writeJson(vdir, META_FILE, { id: o.id, netKey: o.net, level: b.level, createdAt: new Date(Number.isFinite(Date.parse(o.at)) ? Date.parse(o.at) : now()).toISOString(), fundingTxid: b.funding.txid });
      keyStore.put('v' + o.id, b.vault.address, encode({ l: 1, c: 1, ...(K.kindOf(b) === 'wsh' ? { v: 2, x: K.keysMark(K.allKeys(b)) } : {}), a: o.a, r: b.keys.revault, n: o.net, k: '', m: b.keys.main, u: b.keys.pult }));
      const v = load(o.id);
      if (!v.companion || !LC.transitionsOf(v.bundle).every((x) => !LC.isBlank(x)) || (R && !readReserve(v))) throw new Error('файлы сейфа не читаются');
      await keepAll();
    } catch (e) {
      try { keyStore.remove('v' + o.id); } catch (_) { /* не записан */ }
      forget(o.id);
      if (!was.length) try { fsx.rmSync(vdir, { recursive: true, force: true }); } catch (_) { /* уже нет */ }
      throw new VaultError('NOT_SAVED', `телефон не смог сохранить сейф (${e.message}) — на компьютере всё осталось как было`);
    }
    return done;
  }

  let watching = false;
  const lastWatch = new Map();
  async function watchAll() {
    if (watching) return { busy: true };
    watching = true;
    const events = [];
    try {
      // Хранилище ключей не читается — это потеря защиты ВСЕХ сейфов. Известные с начала запуска
      // сейфы сторож продолжает охранять: для отмены ключи не нужны.
      let all, lost = [];
      try { all = ids(); lost = orphanVaults(all); for (const k of [...lastGood.keys()]) if (!all.includes(k)) forget(k); }
      catch (e) { all = [...lastGood.keys()]; events.push({ id: '*', kind: 'ALERT_UNPROTECTED', error: `хранилище ключей сейфов не читается: ${e.message}` }); }
      if (typeof keyStore.takeMended === 'function' && keyStore.takeMended()) events.push({ id: '*', kind: 'ALERT_HEALED', error: null });
      for (const o of lost) events.push({ id: o.id, netKey: o.netKey, kind: 'ALERT_NO_KEYS', address: null, error: null });
      for (const id of all) {
        let v;
        try { v = load(id); }
        catch (e) {
          v = lastGood.get(id);
          events.push({ id, kind: v ? 'ALERT_FILES' : 'ALERT_UNPROTECTED', address: v ? v.bundle.vault.address : null,
            error: v ? `файлы сейфа не читаются (${e.message}); сторож охраняет его по копии в памяти, пока приложение открыто` : `сейф НЕ охраняется: ${e.message}` });
          if (!v) continue;
        }
        if (v.locked && !boxesOf(v).length) events.push({ id, netKey: v.netKey, kind: 'ALERT_LOCK_LOST', address: v.bundle.vault.address, error: null });
        if (healed.delete(id)) events.push({ id, netKey: v.netKey, kind: 'ALERT_HEALED', address: v.bundle.vault.address, error: null });
        try {
          const notes = readNotes(v.vdir), hold = holdActive(id);
          const r = await engine().watcher.watchOnce({ rpcs: rpcsFor(v.netKey), bundle: v.bundle, locked: v.locked === true, notes, ownerKeys: v.expectedKeys, requireRevault: needsRevault(v.bundle), dryRun: hold, trusted: await trustedOf(v) });
          lastWatch.set(id, { at: now(), verdict: r.verdict });
          const meta = readMeta(v.vdir), gone = r.verdict === 'NO_EVIDENCE' && !meta.closedTxid && (v.phone || v.companion || meta.restoredAt) ? await goneBy(v, notes, !!meta.restoredAt) : null;
          if (gone) { if (gone.sure) markClosed(v, gone.txid); events.push({ id, netKey: v.netKey, address: v.bundle.vault.address, kind: gone.kind, to: gone.to || null, error: null }); continue; }
          for (const row of r.report) {
            if (!row.action || row.action === 'none') continue;
            // Свой аварийный вывод в пути: переход опубликовали мы, это не чужой вывод.
            if (hold && (row.action === 'would-cancel' || row.action === 'ALERT_TERMINAL')) continue;
            // Сейф закрыт самим человеком или только что создан — «монет не видно» не тревога.
            if (row.action === 'ALERT_NO_EVIDENCE' && (meta.closedTxid || Math.abs(now() - Date.parse(meta.createdAt)) < FRESH_MS)) continue;
            const ev = { id, netKey: v.netKey, address: v.bundle.vault.address, kind: row.action, level: row.level,
              cancelTxid: row.cancelTxid || null, error: row.error || null };
            if (row.asked > 1 && row.votes === 1) ev.lone = true;        // остальные обозреватели этого не видят
            if (row.action === 'owner-unvault' && !levelsOf(v.bundle)[row.level].cancel) ev.last = true;
            if (row.action === 'ALERT_TERMINAL') {
              const L = levelsOf(v.bundle)[row.level], wait = lastResortIn(v, L, row.confirmations || 0);
              if (!presigned(v, L, 'reserve')) ev.noReserve = true;
              // Слову одного обозревателя против остальных деньги не доверяются: только тревога.
              if (wait !== null && !ev.lone) {
                if (wait <= 0) { events.push(await lastResort(v, L)); continue; }
                ev.autoHours = Math.max(0.1, Math.round(wait / 360_000) / 10);
              }
            }
            events.push(ev);
          }
          if (!r.report.some((x) => x.action === 'ALERT_TERMINAL')) alarms.delete(id);
          if (r.verdict === 'NO_EVIDENCE') { const ev = await followReserve(v); if (ev) events.push(ev); }
          else settled.delete(id);
          if (hold) continue;
          // Отмена ушла раньше доплаты: сбой доплаты её не задержит. Доплата нужна и отмене, которую
          // только что отправили, и той, что ждёт блока с прошлых обходов: деньги тогда уже видны на
          // следующем уровне, но без подтверждений.
          const due = new Set(r.report.filter((x) => /^(cancel|ALERT_PUBLISH)/.test(x.action || '')).map((x) => x.level));
          const pos = r.position;
          if (pos && pos.state === 'IDLE' && pos.level > 0 && pos.confirmations === 0) due.add(pos.level - 1);
          for (const level of due) { const ev = await hurryUp(v, levelsOf(v.bundle)[level], 'cancel'); if (ev) events.push(ev); }
        } catch (e) { events.push({ id, kind: 'ALERT_UNPROTECTED', address: v.bundle.vault.address, error: `проверка сейфа не удалась: ${e.message}` }); }
      }
    } finally { watching = false; }
    return { events };
  }

  return { create, list, start, finish, cancel, reserve, reservePreview, reserveAddress, setReserveAddress, cancelReserveAddress,
    core, saveCore, restore, addPhrase, guarded, guardKey, protect, changePassword, phoneGive, phoneLost, scan, watchPlan, ownStarts, damaged, watchAll, ownAddresses, LEVELS, DEPTH };
}

module.exports = { createVaultService, VaultError, LEVELS };
