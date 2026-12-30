// Жизненный цикл сейфа как ОДНА операция (§8).
//
//   ключи → скрипты → предподписанный bundle → проверка каждой подписи →
//   проверка каждой транзакции против ФАКТИЧЕСКИХ скриптов → атомарная запись →
//   обратное чтение → повторная проверка → READY
//
// Депозит запрещён, пока не выставлен READY. Bundle повреждён, отсутствует или
// не сходится → VAULT = INVALID и пересоздание. Никакого автоматического
// восстановления из частично записанного состояния.

const fs = require('fs');
const path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { hash160 } = require('./covenant.js');
const K = require('./kinds.js');
const S = require('./spend.js');
const { prepareUnvaultTransition, finalizeUnvaultTransition, anchorFor, checkPresignFeeRate } = require('./transitions.js');
const { parseLeaf, parseUnvaultScript, parseTx } = require('../tx_parser/parse.js');
const { assertRevaultIsolated } = require('../keys/domains.js');
const { descriptorFor } = require('./descriptor.js');
const { buildPresignedChain, verifyChain } = require('./chain.js');
const { NETWORKS , assertVaultAmount } = require('../network_rules/networks.js');
const { checkBundleShape, useErrorClass, MAX: BUNDLE_MAX } = require('./bundle_schema.js');
const LEGACY_ANCHOR = require('../network_rules/legacy_anchor.js');

class VaultInvalid extends Error {
  constructor(code, msg) { super(msg); this.name = 'VaultInvalid'; this.code = code; }
}

useErrorClass(VaultInvalid);   // A-2: ошибки схемы — настоящие VaultInvalid

const BUNDLE = 'bundle.json';
const READY = 'READY';
const TMP = 'bundle.json.tmp';
const { acquire: acquireDirLock, release: releaseDirLock, DirLockError } = require('./dir_lock.js');

// Канонический JSON: порядок ключей не должен влиять на контрольную сумму.
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}
// Место подписи, которую приложение держит под паролем (см. lockTransitions), — нули той же длины.
const isBlankSig = (h) => (h.length === 128 || h.length === 2 * S.ECDSA_LEN) && /^0+$/.test(h);
const checksumOf = obj => hex.encode(sha256(new TextEncoder().encode(canonical(obj))));

// Атомарная запись: временный файл → fsync файла → rename → fsync каталога.
// Без fsync каталога переименование может не пережить падение питания.
function atomicWrite(dir, name, text, { crashDuringWrite = false } = {}) {
  const tmp = path.join(dir, TMP);
  const fd = fs.openSync(tmp, 'w');
  try {
    if (crashDuringWrite) {
      fs.writeSync(fd, text.slice(0, Math.floor(text.length / 2)));  // обрыв на середине
      fs.fsyncSync(fd);
      throw new VaultInvalid('CRASH_DURING_WRITE', 'смоделировано падение во время записи');
    }
    // ЗАПИСЬ ДО КОНЦА, А НЕ «сколько получилось».
    // fs.writeSync возвращает число записанных байт и по стандарту МОЖЕТ
    // записать меньше, чем просили: сигнал, заканчивающееся место (на ENOSPC
    // Linux отдаёт частичную запись БЕЗ ошибки). Возврат игнорировался — и тогда
    // обрезанный файл проходил fsync и rename, то есть ЗАМЕНЯЛ исправный
    // паспорт сейфа. Обратное чтение это ловит, но исправного файла уже нет, и
    // восстанавливаться пришлось бы из резервного ядра.
    const buf = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < buf.length) {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (!(n > 0))
        throw new VaultInvalid('WRITE_STALLED',
          `запись остановилась на ${off} байте из ${buf.length}: файл НЕ заменён`);
      off += n;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, path.join(dir, name));
  const dfd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
}


// ── ИСПРАВЛЕНИЕ B-4 (аудит REPORT_15) ──────────────────────────────────────
// Подпись перехода перепроверялась заново, а подписи ОТМЕН принимались на веру:
// структура, связи и суммы сверялись, а сама подпись — нет. Свидетель не входит
// в txid, поэтому испорченная подпись не рвала ни одну связь, и bundle с
// нерабочей цепочкой отмен грузился как READY. Владелец узнавал об этом в момент,
// когда отмена нужна. Теперь каждая отмена проверяется против ключа revault.
//
// AV-R2-03: свидетель сверяется ЦЕЛИКОМ с тем, что собрали бы мы сами: скрипт, доказательство листа, ключ, выбор пути
// и ни одного лишнего элемента. Ничто из этого не входит ни в подпись, ни в номер транзакции, но сеть отвергла бы трату.
function assertCancelSignature(level, U, revaultPubHex) {
  const i = level.index, signed = btc.Transaction.fromRaw(hex.decode(level.cancel.raw), { allowUnknownOutputs: true });
  if (S.pathInScript(U, 'cancel').keys[0] !== revaultPubHex)
    throw new VaultInvalid('KEY_MISMATCH', `уровень ${i}: отмена проверяется не тем ключом, что стоит в скрипте`);
  const bad = S.witnessProblem(U, 'cancel', signed.getInput(0).finalScriptWitness, signedHash(signed, U, 'cancel', BigInt(level.transition.carried)));
  if (bad === 'witness')
    throw new VaultInvalid('CANCEL_WITNESS', `уровень ${i}: свидетель отмены не сходится со скриптом сейфа`);
  if (bad)
    throw new VaultInvalid('CANCEL_BAD_SIGNATURE',
      `уровень ${i}: подпись отмены не проходит проверку — цепочка отмен нерабочая`);
}

// Хеш, под которым стоит подпись: вход — тот выход сейфа, который он тратит, всё остальное — из самих байт.
function signedHash(signed, state, path, amount) {
  const i0 = signed.getInput(0);
  const unsigned = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true,
                                         version: signed.version, lockTime: signed.lockTime });
  unsigned.addInput({ txid: i0.txid, index: i0.index, sequence: i0.sequence,
                      witnessUtxo: { script: state.p.script, amount } });
  for (let i = 0; i < signed.outputsLength; i++) {
    const o = signed.getOutput(i);
    unsigned.addOutput({ script: o.script, amount: o.amount });
  }
  return S.sighashOf(unsigned, 0, state, path, amount);
}

// AV-01 (второе мнение, REPORT_25): подпись ПЕРЕХОДА каждого уровня. До этого
// проверялся только уровень 0 (presigned.unvault); переходы уровней ≥1 в
// verifyChain сверялись по outpoint/выходам/скрипту, но не по подписи —
// а свидетель не входит в txid. Подмена подписи уровня 1 проходила
// verifyBundle, и после первой отмены средства оказывались в VAULT₁ без
// рабочего перехода — эфемерный ключ уровня 1 уничтожен, выхода нет.
//
// Здесь же — что VAULTᵢ действительно собирается из authPubᵢ: иначе подпись
// можно проверить чужим ключом под чужой leafU, а на цепи путь не сойдётся.
function assertTransitionSignature(level, netKey, locked = false, kind = 'tr') {
  const i = level.index, leaf = K.KINDS[kind].vaultScript;
  const Vi = K.vaultOf(kind, level.vault.authPub, netKey);
  if (hex.encode(Vi.p.script) !== level.vault.script || Vi.p.address !== level.vault.address)
    throw new VaultInvalid('VAULT_MISMATCH', `уровень ${i}: VAULT не восстанавливается из authPub уровня`);
  if (hex.encode(Vi.scripts[leaf]) !== level.vault[leaf])
    throw new VaultInvalid('SCRIPT_MISMATCH', `уровень ${i}: скрипт уровня не совпадает с пересобранным`);

  const signed = btc.Transaction.fromRaw(hex.decode(level.transition.raw), { allowUnknownOutputs: true });
  const w = signed.getInput(0).finalScriptWitness;
  if (locked && S.witnessProblem(Vi, 'unvault', w, null) === null) return;      // подпись под паролем: см. lockTransitions
  const bad = S.witnessProblem(Vi, 'unvault', w, signedHash(signed, Vi, 'unvault', BigInt(level.from.amount)));
  if (bad === 'witness')
    throw new VaultInvalid('WITNESS_SCRIPT', `уровень ${i}: свидетель перехода не сходится со скриптом сейфа`);
  if (bad)
    throw new VaultInvalid('BAD_SIGNATURE', `уровень ${i}: подпись перехода не проходит проверку`);
}

// Чьи ключи где стоят. Ключ перехода тратит выход сейфа ОДИН и без срока ожидания, поэтому он не может быть ключом
// человека; один такой ключ — одна подпись (U-7), поэтому у уровней они разные. А у нынешнего вида сейфа и ключи
// человека на каждом уровне свои: отмена раскрывает скрипт своего уровня, и повторённый ключ уже не был бы скрыт.
function assertKeysApart(kind, sets, anchor, auths) {
  const owner = new Map();
  const put = (who, k) => {
    const x = K.xOnly(k);
    if (owner.has(x)) throw new VaultInvalid('KEY_REUSED', `ключи «${owner.get(x)}» и «${who}» совпадают, а должны быть разными`);
    owner.set(x, who);
  };
  (kind === 'wsh' ? sets : sets.slice(0, 1)).forEach((k, i) => { for (const n of K.KINDS[kind].names) put(kind === 'wsh' ? `${n}, уровень ${i}` : n, k[n]); });
  if (anchor) put('anchor', anchor);
  const seen = new Map();
  for (const [where, k] of auths) {
    const x = K.xOnly(k);
    if (owner.has(x))
      throw new VaultInvalid('EPHEMERAL_IS_OWNER_KEY',
        `${where}: эфемерный ключ сейфа совпадает с ключом «${owner.get(x)}» владельца — ` +
        'этот ключ тратит выход сейфа один и без таймлока, защита сейфа обнуляется');
    if (seen.has(x))
      throw new VaultInvalid('EPHEMERAL_REUSED',
        `эфемерный ключ совпадает: ${seen.get(x)} и ${where} — один подписант подписал бы два перехода (U-7: один ключ — одна подпись)`);
    seen.set(x, where);
  }
}

// ─────────────────────── проверка bundle против артефактов ───────────────────────
// Здесь не сверяются параметры с параметрами. Пересобирается всё из ключей,
// и результат сравнивается с тем, что реально лежит в файле и в байтах транзакции.
// R-4 (REPORT_24): вид якоря bundle. Один источник истины для ВСЕХ, кто
// пересобирает якорь по готовому bundle: проверка (verifyBundle), сторож
// (разгон отмены), восстановление из ядра. Старые bundle поля anchorKind не
// имеют — вид выводится: есть keys.anchor → ключевой, нет → тот, что был у
// сети до U-8. Раунд 4 (R4-06): раньше это выражение жило только внутри
// verifyBundle, и сторож при разгоне брал вид якоря из СЕГОДНЯШНЕЙ карточки
// сети — для архивного bundle это другой якорь.
function anchorKindOf(b) {
  const card = NETWORKS[b.netKey];
  if (!card) throw new VaultInvalid('UNKNOWN_NETWORK', `неизвестная сеть: ${b.netKey}`);
  return b.anchorKind || (b.keys && b.keys.anchor ? 'p2wsh-key' : (LEGACY_ANCHOR[b.netKey] || card.anchor));
}

function verifyBundle(b, { locked = false } = {}) {
  if (!b || typeof b !== 'object') throw new VaultInvalid('BUNDLE_SHAPE', 'bundle не является объектом');
  if (b.version !== 1 && b.version !== 2) throw new VaultInvalid('BUNDLE_VERSION', `неизвестная версия bundle: ${b.version}`);
  checkBundleShape(b);      // A-2: форма — до смысла; исключение всегда VaultInvalid/BUNDLE_SCHEMA

  const { checksum, ...rest } = b;
  if (checksumOf(rest) !== checksum)
    throw new VaultInvalid('CHECKSUM', 'контрольная сумма bundle не сходится — файл повреждён или изменён');

  const net = NETWORKS[b.netKey];
  if (!net) throw new VaultInvalid('UNKNOWN_NETWORK', `неизвестная сеть: ${b.netKey}`);
  const anchorKind = anchorKindOf(b);
  if (anchorKind === 'p2wsh-key' && !b.keys.anchor)
    throw new VaultInvalid('NO_ANCHOR_KEY', `bundle с ключевым якорем не содержит ключ якоря`);
  const anchorPub = b.keys.anchor ? hex.decode(b.keys.anchor) : null;

  // 1. Пересборка состояний из сохранённых публичных ключей.
  // У нынешнего вида ключи у каждого уровня свои, у прежнего — одни на все.
  const kind = K.kindOf(b), leaf = K.KINDS[kind].vaultScript, sets = K.allKeys(b);
  const U = K.unvaultOf(kind, sets[0], { netKey: b.netKey, level: b.level, anchorPub });
  const Us = sets.map((k, i) => (i === 0 || kind === 'tr' ? U : K.unvaultOf(kind, k, { netKey: b.netKey, level: b.level, anchorPub })));
  const V = K.vaultOf(kind, b.keys.unvaultAuth, b.netKey);

  if (V.p.address !== b.vault.address)
    throw new VaultInvalid('VAULT_MISMATCH', 'адрес VAULT не восстанавливается из сохранённых ключей');
  if (U.p.address !== b.unvault.address)
    throw new VaultInvalid('UNVAULT_MISMATCH', 'адрес UNVAULT не восстанавливается из сохранённых ключей');
  if (U.N !== b.N || U.P !== b.P)
    throw new VaultInvalid('TIMELOCK_MISMATCH',
      `таймлоки не совпадают: в файле N=${b.N},P=${b.P}, политика сети даёт N=${U.N},P=${U.P}`);

  // 2. Скрипты сверяются побайтово, а не по описанию.
  for (const [name, stored] of Object.entries(b.unvault.scripts)) {
    // Неизвестное имя давало СЫРОЙ TypeError (U.scripts[name] === undefined →
    // hex.encode(undefined)). Вызывающий ловит VaultInvalid, поэтому один
    // подложенный или испорченный паспорт валил обход сторожа целиком — вместе с
    // защитой всех остальных сейфов. Лишнее имя в файле — это отказ по существу:
    // пересобранный UNVAULT таких скриптов не содержит.
    if (!U.scripts[name])
      throw new VaultInvalid('SCRIPT_UNKNOWN',
        `в файле есть скрипт «${name}», которого у пересобранного UNVAULT нет: паспорт не наш`);
    if (hex.encode(U.scripts[name]) !== stored)
      throw new VaultInvalid('SCRIPT_MISMATCH', `скрипт «${name}» в файле не совпадает с пересобранным`);
  }
  if (hex.encode(V.scripts[leaf]) !== b.vault.scripts[leaf])
    throw new VaultInvalid('SCRIPT_MISMATCH', 'скрипт VAULT в файле не совпадает с пересобранным');

  // 3. Ключи в скриптах — те же, что в списке ключей. Проверяется РАЗБОРОМ байтов.
  if (kind === 'wsh') sets.forEach((k, i) => {
    const s = parseUnvaultScript(Us[i].scripts.ws);
    if (s.normal.keys[0] !== k.main || s.normal.keys[1] !== k.pult || s.cancel.hash !== hash160(k.revault) || s.deviceLoss.hash !== hash160(k.late))
      throw new VaultInvalid('KEY_MISMATCH', `уровень ${i}: в скрипте UNVAULT не те ключи`);
    if (i === 0 && K.KINDS.wsh.names.some((n) => b.keys[n] !== k[n]))
      throw new VaultInvalid('KEY_MISMATCH', 'ключи паспорта и ключи нулевого уровня расходятся');
    if (s.normal.csv !== b.N || s.deviceLoss.csv !== b.P)
      throw new VaultInvalid('CSV_MISMATCH', `CSV в байтах скрипта (${s.normal.csv}/${s.deviceLoss.csv}) != N/P (${b.N}/${b.P})`);
  });
  else {
    const a = parseLeaf(U.scripts.leafA), c = parseLeaf(U.scripts.leafC), bb = parseLeaf(U.scripts.leafB);
    if (a.keys[0] !== b.keys.main || a.keys[1] !== b.keys.pult)
      throw new VaultInvalid('KEY_MISMATCH', 'Leaf A содержит не те ключи');
    if (bb.keys[0] !== b.keys.revault) throw new VaultInvalid('KEY_MISMATCH', 'Leaf B содержит не тот ключ');
    if (c.keys[0] !== b.keys.main) throw new VaultInvalid('KEY_MISMATCH', 'Leaf C содержит не тот ключ');
    if (a.csv !== b.N || c.csv !== b.P)
      throw new VaultInvalid('CSV_MISMATCH', `CSV в байтах скриптов (${a.csv}/${c.csv}) != N/P (${b.N}/${b.P})`);
  }

  // 3b. Дескрипторы пересобираются из восстановленных состояний и сверяются.
  // Дескриптор — часть плана восстановления: разошёлся значит bundle не тот.
  const origins = b.keyOrigins || null;
  if (b.vault.descriptor && descriptorFor(V, origins) !== b.vault.descriptor)
    throw new VaultInvalid('DESCRIPTOR_MISMATCH', 'дескриптор VAULT не совпадает с пересобранным');
  if (b.unvault.descriptor && descriptorFor(U, origins) !== b.unvault.descriptor)
    throw new VaultInvalid('DESCRIPTOR_MISMATCH', 'дескриптор UNVAULT не совпадает с пересобранным');

  // 4. Предподписанный переход разбирается как транзакция и проверяется целиком.
  const total = BigInt(b.funding.amount);
  // P-13: если байты пополнения есть, сумма и outpoint обязаны сходиться с ними.
  if (b.funding.raw) {
    const f = parseTx(b.funding.raw, null, { unsigned: true });
    const out = f.outputs[b.funding.vout];
    if (!out) throw new VaultInvalid('FUNDING_MISMATCH', 'в байтах пополнения нет выхода с этим номером');
    if (out.amount !== total) throw new VaultInvalid('FUNDING_MISMATCH', `сумма пополнения ${total} не совпадает с байтами (${out.amount})`);
    // И СКРИПТ ВЫХОДА ТОЖЕ. Сверялась только СУММА: паспорт, у которого пополнение
    // ушло на ЧУЖОЙ адрес, проходил проверку и помечался READY. Проверено —
    // подмена скрипта в байтах пополнения давала «ПРИНЯТ».
    // Чем опасно: владелец считает сейф пополненным, а деньги на чужом адресе.
    // Подпись перехода это не ловит: sighash считается по скрипту, который
    // подставляет ПРОВЕРЯЮЩИЙ (пересобранный VAULT), а не по тому, что в байтах
    // пополнения. Значит единственное место, где расхождение видно, — здесь.
    if (out.script !== hex.encode(V.p.script))
      throw new VaultInvalid('FUNDING_MISMATCH',
        'выход пополнения ведёт НЕ на адрес сейфа: в байтах ' +
        `${String(out.script).slice(0, 20)}…, у сейфа ${hex.encode(V.p.script).slice(0, 20)}…`);
  }
  const p = parseTx(b.presigned.unvault.raw, [total]);
  if (p.version !== 2) throw new VaultInvalid('TX_VERSION', `версия предподписанной транзакции ${p.version}, нужна 2`);
  if (p.inputs.length !== 1) throw new VaultInvalid('TX_SHAPE', 'у перехода должен быть ровно один вход');
  if (p.inputs[0].txid !== b.funding.txid || p.inputs[0].vout !== b.funding.vout)
    throw new VaultInvalid('OUTPOINT_MISMATCH', 'переход подписан на другой outpoint');
  if (p.outputs[0].script !== hex.encode(U.p.script))
    throw new VaultInvalid('DEST_MISMATCH', 'первый выход перехода не является адресом UNVAULT');
  const w = p.inputs[0].witness;
  if (S.scriptInWitness(kind, w) !== hex.encode(V.scripts[leaf]))
    throw new VaultInvalid('WITNESS_SCRIPT', 'в свидетеле перехода не тот скрипт');
  if (p.fee !== BigInt(b.presigned.unvault.fee))
    throw new VaultInvalid('FEE_MISMATCH', `комиссия по байтам ${p.fee} != записанной ${b.presigned.unvault.fee}`);
  if (p.fee <= 0n) throw new VaultInvalid('FEE_MISMATCH', 'неположительная комиссия перехода');
  // НАХОДКА U-3 (REPORT_23, класс одно правило в двух путях с разной
  // строгостью). Пол ставки предподписей проверялся при создании, но не при
  // загрузке и не при восстановлении из ядра. Теперь — везде одинаково.
  try { checkPresignFeeRate(b.netKey, p.fee, p.vsize, 'переход'); }
  catch (e) { throw new VaultInvalid('PRESIGN_FEE_LOW', e.message); }
  // ПЕРЕНЕСЁННАЯ СУММА СВЕРЯЕТСЯ С БАЙТАМИ И БЕЗ ЦЕПОЧКИ.
  // У пути С цепочкой эта сверка есть (verifyChain: AMOUNT_MISMATCH), а у паспорта
  // БЕЗ цепочки её не было: проверено — заниженная `presigned.unvault.carried`
  // давала «ПРИНЯТ». Всё, что читает это поле (экспорт резервного ядра, отчёты
  // сторожа, показ на странице), видело бы сумму, которой в байтах нет. При
  // восстановлении из ядра расхождение всплывёт громко (подпись не сойдётся), но
  // одно правило обязано работать одинаково на обоих путях.
  if (b.presigned.unvault.carried !== undefined &&
      p.outputs[0].amount !== BigInt(b.presigned.unvault.carried))
    throw new VaultInvalid('AMOUNT_MISMATCH',
      `перенесённая сумма перехода в файле ${b.presigned.unvault.carried} != в байтах (${p.outputs[0].amount})`);

  // B-9: записанный якорь обязан совпадать с байтами (0 — только если якоря нет).
  {
    const anchorOut = p.outputs.length > 1 ? p.outputs[1].amount : 0n;
    if (BigInt(b.presigned.unvault.anchor) !== anchorOut)
      throw new VaultInvalid('ANCHOR_MISMATCH', `якорь перехода в файле ${b.presigned.unvault.anchor} != в байтах ${anchorOut}`);
    const spec = anchorFor(b.netKey, anchorPub, anchorKind);
    if (spec && (p.outputs.length < 2 || p.outputs[1].script !== hex.encode(spec.script) || anchorOut !== spec.value))
      throw new VaultInvalid('ANCHOR_MISMATCH', 'якорный выход перехода не совпадает с якорем сети (скрипт или номинал)');
  }

  // ЭФЕМЕРНЫЙ КЛЮЧ СЕЙФА ОБЯЗАН ОТЛИЧАТЬСЯ ОТ КЛЮЧЕЙ ВЛАДЕЛЬЦА.
  // leafU — это просто «<ключ> CHECKSIG»: он НЕ ограничивает выходы и НЕ имеет
  // таймлока (seq = SEQ_NO_TIMELOCK_RBF). Значит совпади эфемерный ключ с main —
  // и один этот ключ тратит выход сейфа куда угодно и немедленно: ни двух
  // подписей, ни срока ожидания, ни возможности сторожу вмешаться. Вся защита
  // сейфа схлопывается в один ключ.
  // validateKeySet сверяет между собой main/pult/recovery/burn, но эфемерный ключ
  // приходит ПОЗЖЕ, от подписанта (createVault: signerList[0].pub), и не
  // сверялся ни с чем. Подменённый или переписанный подписант — допущение,
  // которое проект уже принимает в других местах (AV-R2-01: «родитель подставит
  // чужие main/pult — владелец увидит это при загрузке»). Вот и увидит: здесь.
  // Ключи уровней обязаны различаться и МЕЖДУ СОБОЙ — один эфемерный ключ на два
  // уровня означает, что один подписант подписал два перехода (U-7: один ключ —
  // одна подпись).
  assertKeysApart(kind, sets, b.keys.anchor || null, b.presigned.chain
    ? b.presigned.chain.levels.map((L) => [`уровень ${L.index}`, L.vault.authPub]) : [['keys.unvaultAuth', b.keys.unvaultAuth]]);

  // ЗАПИСАННЫЙ txid ОБЯЗАН СОВПАДАТЬ С БАЙТАМИ — у КАЖДОЙ предподписанной
  // транзакции, включая последний уровень и паспорт БЕЗ цепочки.
  // Раньше эта сверка выходила только побочно: у связанных уровней несовпадение
  // ловилось как LINK_BROKEN (следующий уровень ссылается на выход предыдущей
  // отмены). У ПОСЛЕДНЕГО уровня следующего нет — и подменённый
  // `transition.txid` проходил verifyBundle насквозь. Проверено: подмена на
  // 'ff'*32 давала «ПРИНЯТ».
  // Чем это опасно: сторож ищет переход именно по этому номеру
  // (`gettxout [L.transition.txid, 0]`). Неверный номер — переход «не найден»,
  // состояние читается как IDLE, и ALERT о вскрытии сейфа НЕ поднимается.
  // Владельца не предупредят. Ключи при этом сходятся, поэтому ни expectedKeys,
  // ни ownerKeys такую подмену не видят — это как раз тот, кто может писать файл
  // и пересчитать контрольную сумму.
  {
    const txidOfRaw = (raw) => {
      try { return btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id; }
      catch (e) { throw new VaultInvalid('BAD_TX', `предподписанные байты не разбираются: ${e.message}`); }
    };
    const pairs = [['presigned.unvault', b.presigned.unvault]];
    for (const L of (b.presigned.chain ? b.presigned.chain.levels : [])) {
      if (L.transition) pairs.push([`уровень ${L.index}: переход`, L.transition]);
      if (L.cancel) pairs.push([`уровень ${L.index}: отмена`, L.cancel]);
    }
    for (const [where, t] of pairs) {
      if (typeof t.txid !== 'string' || typeof t.raw !== 'string') continue;   // форму проверила схема
      const real = txidOfRaw(t.raw);
      if (t.txid !== real)
        throw new VaultInvalid('TXID_MISMATCH',
          `${where}: записанный txid ${t.txid.slice(0, 16)}… не совпадает с байтами (${real.slice(0, 16)}…)`);
    }
  }

  // 4b. Цепочка отмен проверяется целиком: каждый уровень обязан ссылаться
  // на выход предыдущего, а каждая отмена — вести в сейф следующего уровня.
  if (b.presigned.chain) {
    verifyChain(b.presigned.chain, { kind, unvaultScriptHex: Us.map((u) => hex.encode(u.p.script)), netKey: b.netKey, anchorPub, anchorKind });
    if (kind === 'wsh') b.presigned.chain.levels.forEach((L, i) => {
      const want = K.placeOf(Us[i]);
      if (Object.keys(want).some((n) => L.unvault[n] !== want[n]))
        throw new VaultInvalid('UNVAULT_MISMATCH', `уровень ${i}: UNVAULT не восстанавливается из ключей уровня`);
    });
    const L0 = b.presigned.chain.levels[0];
    if (L0.from.txid !== b.funding.txid || L0.from.vout !== b.funding.vout)
      throw new VaultInvalid('LINK_BROKEN', 'нулевой уровень цепочки не привязан к пополнению');
    if (L0.transition.raw !== b.presigned.unvault.raw)
      throw new VaultInvalid('CHAIN_MISMATCH', 'переход нулевого уровня расходится с presigned.unvault');
    if (L0.vault.authPub !== b.keys.unvaultAuth)
      throw new VaultInvalid('KEY_MISMATCH', 'ключ авторизации уровня 0 расходится с keys.unvaultAuth');
    // Каждый переход и каждая отмена — заново, против ключей из этого же bundle (AV-01).
    for (const L of b.presigned.chain.levels) {
      assertTransitionSignature(L, b.netKey, locked, kind);
      if (!L.cancel) continue;
      assertCancelSignature(L, Us[L.index], sets[L.index].revault);
      const c = parseTx(L.cancel.raw, [BigInt(L.transition.carried)]);
      try { checkPresignFeeRate(b.netKey, c.fee, c.vsize, `отмена уровня ${L.index}`); }
      catch (e) { throw new VaultInvalid('PRESIGN_FEE_LOW', e.message); }
    }
  }

  // 5. Подпись перехода уровня 0 — заново, против пересчитанного sighash
  // (для bundle без цепочки это единственный переход; с цепочкой — уже
  // проверен в цикле выше, повтор дешёв и не даёт разойтись двум путям).
  assertTransitionSignature({ index: 0,
    vault: { address: b.vault.address, script: hex.encode(V.p.script), [leaf]: b.vault.scripts[leaf], authPub: b.keys.unvaultAuth },
    from: { txid: b.funding.txid, vout: b.funding.vout, amount: String(total) },
    transition: b.presigned.unvault }, b.netKey, locked, kind);

  return { V, U, Us, total };
}

// ─────────────────────────── тело bundle ───────────────────────────
// Единственное место, где задаётся форма bundle. Им пользуется и создание,
// и восстановление из ядра резерва (recovery/core.js): восстановленный bundle
// обязан совпасть с исходным побайтово, а это возможно только при одном
// источнике формы.
// keys — ключи человека на нулевом уровне (hex), auth — ключ перехода нулевого уровня.
function bundleBody({ kind = 'tr', netKey, level, U, V, domainVerified, domainScanDepth, keyOrigins,
                      keys, auth, funding, transition, chain,
                      anchorPub = null, anchorKind = null, createdAt = new Date().toISOString() }) {
  const leaf = K.KINDS[kind].vaultScript;
  return {
    version: K.KINDS[kind].version, ...(kind === 'wsh' ? { kind } : {}), netKey, level, N: U.N, P: U.P,
    // R-4: вид якоря фиксируется в bundle на момент создания.
    anchorKind: anchorKind || (anchorFor(netKey, anchorPub) || {}).kind || null,
    // true — revault сверялся с деревом вывода переданных фраз;
    // false — проверена только метка домена (см. B-3).
    domainVerified,
    domainScanDepth,
    // Происхождение ключей: с ним восстановление из секретной фразы умеет не
    // только наблюдать за сейфом, но и вывести ключи для подписи.
    keyOrigins: keyOrigins || null,
    keys: {
      ...K.pick(kind, keys), unvaultAuth: auth,
      // Ключ якоря сторожа (только сети с ключевым якорем). Не ключ сейфа.
      anchor: anchorPub ? hex.encode(anchorPub) : null,
    },
    vault:   { address: V.p.address, script: hex.encode(V.p.script),
               descriptor: descriptorFor(V, keyOrigins),
               // Адрес ОДНОРАЗОВЫЙ: предподписанный переход привязан к одному
               // outpoint, у второго депозита пути наружу не будет вообще.
               oneShot: true,
               scripts: { [leaf]: hex.encode(V.scripts[leaf]) } },
    unvault: { address: U.p.address, script: hex.encode(U.p.script),
               descriptor: descriptorFor(U, keyOrigins),
               scripts: Object.fromEntries(Object.entries(U.scripts).map(([k, v]) => [k, hex.encode(v)])) },
    funding: { txid: funding.txid, vout: funding.vout, amount: String(funding.amount), raw: funding.raw || null },
    presigned: {
      unvault: { raw: transition.raw, txid: transition.txid,
                 carried: String(transition.carried), fee: String(transition.fee),
                 anchor: String(transition.anchor) },
      // Цепочка предподписанных отмен. Наблюдателю достаточно этих байтов —
      // ключ revault ему больше не нужен вообще.
      chain: chain,
    },
    createdAt,
  };
}

// Байты пополнения БЕЗ подписей — для паспорта. Номер транзакции у входов segwit от подписей не
// зависит, а отправить такие байты нельзя: пока человек не согласился, готового перевода на диске нет
// ни для чужой программы, ни для случайного запуска. Вход старого вида (подпись внутри scriptSig)
// отвергается: его номер можно изменить по дороге, и заранее подписанный переход станет мёртвым.
function withoutSignatures(raw, txid) {
  const o = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };
  const tx = btc.Transaction.fromRaw(hex.decode(raw), o);
  for (let i = 0; i < tx.inputsLength; i++) {
    const w = tx.getInput(i).finalScriptWitness;
    if (!w || !w.length)
      throw new VaultInvalid('FUNDING_LEGACY', 'пополнение собрано из монет на старых адресах (начинаются с 1 или L): номер такой ' +
        'транзакции может измениться по дороге, и сейф окажется заперт. Сначала переведите эти монеты на свой основной адрес');
  }
  const bare = hex.encode(tx.toBytes(true, false));
  if (tx.id !== txid || btc.Transaction.fromRaw(hex.decode(bare), o).id !== txid)
    throw new VaultInvalid('FUNDING_MISMATCH', 'номер пополнения не совпал с его байтами');
  return bare;
}

// ───────────────────── паспорт без подписей переходов ─────────────────────
// Переход VAULT → UNVAULT подписан ключом, которого больше нет. У кого есть эта подпись, тот может
// начать вывод, без них — никто, даже с ключами main и pult. Поэтому приложение убирает подписи под
// пароль, а сторожу оставляет паспорт, где на их месте нули: номера, суммы, размеры и готовые отмены в
// нём настоящие, но отправить переход из него нельзя. Такой паспорт принимает только тот, кто прямо
// сказал locked: пополнять по нему сейф нельзя, и строгая проверка его отвергает.
const TX_ANY = { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true };
function signatureOf(raw) {
  const w = btc.Transaction.fromRaw(hex.decode(raw), TX_ANY).getInput(0).finalScriptWitness;
  return w && w.length ? hex.encode(w[0]) : '';
}
const isBlank = (raw) => { try { return isBlankSig(signatureOf(raw)); } catch { return false; } };
function blankSignature(raw) {
  const text = String(raw).toLowerCase(), sig = signatureOf(text);
  if (isBlankSig(sig)) return text;
  if (!isBlankSig('0'.repeat(sig.length)) || text.split(sig).length !== 2)
    throw new VaultInvalid('WITNESS_SCRIPT', 'подпись заранее подписанной транзакции не найдена');
  const out = text.replace(sig, '0'.repeat(sig.length)), id = (x) => btc.Transaction.fromRaw(hex.decode(x), TX_ANY).id;
  if (!isBlank(out) || id(out) !== id(text)) throw new VaultInvalid('WITNESS_SCRIPT', 'подпись не удалось убрать');
  return out;
}
const transitionsOf = (b) => (b.presigned.chain ? b.presigned.chain.levels.map((L) => L.transition.raw) : [b.presigned.unvault.raw]);
function withTransitions(bundle, raws) {
  const { checksum, ...body } = JSON.parse(JSON.stringify(bundle));
  if (!Array.isArray(raws) || raws.length !== transitionsOf(body).length)
    throw new VaultInvalid('CHAIN_MISMATCH', 'переходов не столько, сколько уровней в паспорте');
  body.presigned.unvault.raw = raws[0];
  if (body.presigned.chain) body.presigned.chain.levels.forEach((L, i) => { L.transition.raw = raws[i]; });
  return { ...body, checksum: checksumOf(body) };
}
// → паспорт для сторожа и отдельно готовые переходы (их место — под паролем).
function lockTransitions(bundle) {
  const raws = transitionsOf(bundle), out = withTransitions(bundle, raws.map(blankSignature));
  verifyBundle(out, { locked: true });
  return { bundle: out, raws };
}
// Обратно: паспорт с подписями проходит ту же строгую проверку, что и при создании.
function unlockTransitions(bundle, raws) {
  const out = withTransitions(bundle, raws);
  verifyBundle(out);
  return out;
}

// ─────────────────────────────── создание ───────────────────────────────
// fund(address) должен построить и ПОДПИСАТЬ пополнение, но НЕ публиковать его.
// signer — изолированный setup-signer (см. signer/setup_signer.js).
// io = { wrap(name, text), unwrap(name, text) } — вызывающий может хранить паспорт под шифром
// (desktop/lib/vault_files.js): в паспорте готовые подписанные транзакции. Без io — открытый текст.
async function createVault({ dir, netKey, level, mainPub, pultPub, revault, mnemonics = [],
                             signer, signers = null, fund, feeSats = 1000n, cancelFee = 1200n,
                             chainDepth = 0, crashAt = null, force = false, domainScan = {},
                             keyOrigins = null, anchorPub = null, io = null, keys = null }) {
  // U-14 (REPORT_23) + R-1/R-5 (REPORT_24): замок каталога — см. dir_lock.js.
  // DirLockError → VaultInvalid('DIR_BUSY'): для вызывающего кода это один и тот же отказ.
  let fd;
  try { fd = acquireDirLock(dir); }
  catch (e) { if (e instanceof DirLockError) throw new VaultInvalid(e.code, e.message); throw e; }
  try {
    return await createVaultLocked(arguments[0], fd);
  } finally {
    releaseDirLock(dir, fd);
  }
}

async function createVaultLocked({ dir, netKey, level, mainPub, pultPub, revault, mnemonics = [],
                                   signer, signers = null, fund, feeSats = 1000n, cancelFee = 1200n,
                                   chainDepth = 0, crashAt = null, force = false, domainScan = {},
                                   keyOrigins = null, anchorPub = null, io = null, keys = null }) {
  // keys — нынешний вид сейфа: набор { main, pult, late, revault } на КАЖДЫЙ уровень цепочки отмен. Без него собирается
  // прежний вид (Taproot): mainPub, pultPub и revault — одни на все уровни.
  const kind = keys ? 'wsh' : 'tr', names = K.KINDS[kind].names;
  const own = keys || Array.from({ length: chainDepth + 1 }, () => ({ main: { pub: mainPub }, pult: { pub: pultPub }, revault }));
  if (!Array.isArray(own) || own.length !== chainDepth + 1)
    throw new VaultInvalid('BAD_KEYS', `для глубины цепочки ${chainDepth} нужно ${chainDepth + 1} наборов ключей`);
  const revaults = [...new Set(own.map((k) => k.revault))];
  assertRevaultIsolated(revaults, mnemonics, domainScan);
  for (const k of own) for (const n of names)
    if (!k[n] || !k[n].pub) throw new VaultInvalid('MISSING_KEY', `не передан ключ «${n}»`);
  const sets = own.map((k) => Object.fromEntries(names.map((n) => [n, hex.encode(k[n].pub)])));
  const domainVerified = Array.isArray(mnemonics) && mnemonics.length > 0 && revaults.every((r) => !!r.seedFingerprint);
  const signerList = signers || (signer ? [signer] : []);
  if (!signerList.length) throw new VaultInvalid('NO_SIGNER', 'не передан setup-signer');
  if (chainDepth > 0) {
    if (signerList.length !== chainDepth + 1)
      throw new VaultInvalid('BAD_SIGNERS',
        `для глубины цепочки ${chainDepth} нужно ${chainDepth + 1} setup-signer'ов, передано ${signerList.length}`);
    if (own.slice(0, chainDepth).some((k) => !k.revault.priv))
      throw new VaultInvalid('NO_REVAULT_KEY',
        'предподписание отмен требует приватный ключ revault на этапе setup');
  }
  const bundleExists = fs.existsSync(path.join(dir, BUNDLE));
  if (bundleExists && !force)
    throw new VaultInvalid('BUNDLE_EXISTS',
      `в каталоге ${dir} уже есть bundle. Пересоздание уничтожит единственный способ ` +
      `потратить средства прежнего сейфа. Если это осознанное действие — force: true.`);

  // ИСПРАВЛЕНИЕ B-2 (аудит REPORT_15). Прежде здесь удалялись READY, BUNDLE и TMP —
  // ДО вызова fund() и до построения нового bundle. Любой сбой после этой строки
  // (узел недоступен, оператор прервал операцию) оставлял пополненный сейф вообще
  // без предподписанного перехода, то есть без единственного способа достать
  // средства. Теперь до успешной записи нового bundle старый не трогаем: чистим
  // только временный файл, а READY снимаем непосредственно перед заменой bundle.
  try { fs.unlinkSync(path.join(dir, TMP)); } catch {}

  // Та же сверка, что при загрузке, но ДО подписей: эфемерные ключи подписантов
  // обязаны отличаться от ключей владельца и друг от друга. Подписант ключ
  // генерирует сам, но `signers` — открытый параметр, и подменённый подписант
  // мог вернуть ключ владельца.
  const anchorHex = anchorPub ? hex.encode(anchorPub) : null;
  assertKeysApart(kind, sets, anchorHex, signerList.map((sg, i) => [`подписант ${i}`, sg && K.authOf(kind, sg)]).filter(([, k]) => k));
  const auth = K.authOf(kind, signerList[0]);
  const Us = (kind === 'wsh' ? sets : sets.slice(0, 1)).map((k) => K.unvaultOf(kind, k, { netKey, level, anchorPub })), U = Us[0];
  const V = K.vaultOf(kind, auth, netKey);

  // Описание перехода для подписанта (AV-R2-01): ключи UNVAULT, не sighash.
  const keysHex = sets.map((k) => ({ ...(kind === 'wsh' ? { kind, latePub: k.late } : {}),
    mainPub: k.main, pultPub: k.pult, revaultPub: k.revault, anchorPub: anchorHex }));

  const funding = await fund(V.p.address);          // построено, НЕ отправлено
  // ЛИМИТ ВКЛАДА БОЕВОЙ СЕТИ — ЗДЕСЬ, А НЕ ТОЛЬКО В КОМАНДЕ.
  // Команда создания сейфа проверяет сумму сама, но она не единственный, кто
  // может позвать createVault. Правило, стоящее только у одного вызывающего,
  // держится до первого второго. Пополнение к этой секунде построено, но НЕ
  // отправлено: отказ ничего не стоит.
  try { assertVaultAmount(netKey, BigInt(funding.amount)); }
  catch (e) { throw new VaultInvalid(e.code || 'VAULT_CAP', e.message); }
  // НАХОДКА U-5 (REPORT_23): пополнение, которое кошелёк может заменить по RBF
  // (bumpfee), меняет txid — и весь предподписанный материал становится
  // мёртвым, а средства ложатся на адрес без пути наружу (N-04). На signet это
  // случилось в репетиции. Если байты пополнения переданы — все входы обязаны
  // НЕ сигналить RBF (nSequence ≥ 0xfffffffe): штатный bumpfee такое не трогает.
  if (funding.raw) {
    // P-06: суммы входов здесь не нужны (смотрим только nSequence), и передавать
    // пустой массив нельзя — это «0 сумм на N входов», то есть заведомо неверная
    // комиссия. Без второго аргумента комиссия просто не считается.
    const ftx = parseTx(funding.raw, null, { unsigned: true });
    if (ftx.inputs.some(i => i.sequence < 0xfffffffe))
      throw new VaultInvalid('FUNDING_REPLACEABLE',
        'пополнение сигналит RBF: замена комиссии сменит txid и обесточит предподписанный материал. ' +
        'Соберите пополнение с replaceable=false (nSequence ≥ 0xfffffffe).');
  }

  let transition, chain = null;
  if (chainDepth > 0) {
    chain = await buildPresignedChain({
      kind, vaultState0: V, unvaultState: kind === 'wsh' ? Us : U, funding, signers: signerList,
      revaultKey: own.map((k) => k.revault), netKey, level, keysHex,
      transitionFee: feeSats, cancelFee, depth: chainDepth });
    const L0 = chain.levels[0].transition;
    // B-9: якорь берётся из фактической транзакции, а не «0» как раньше.
    transition = { raw: L0.raw, txid: L0.txid, carried: BigInt(L0.carried),
                   fee: BigInt(L0.fee), anchor: BigInt(L0.anchor) };
  } else {
    const prepared = prepareUnvaultTransition({ vaultState: V, unvaultState: U, utxo: funding, feeSats });
    const answer = await signerList[0].signTransition({ netKey, level, ...keysHex[0],
      utxo: { txid: funding.txid, vout: funding.vout, amount: String(funding.amount) }, feeSats: String(feeSats) });
    if (answer.sighash !== hex.encode(prepared.sighash))
      throw new VaultInvalid('SIGNER_MISMATCH', `подписант построил другой переход (${answer.vault} → ${answer.unvault})`);
    const signature = hex.decode(answer.sig);
    // finalize сам проверяет подпись и откажется записать невалидную.
    transition = finalizeUnvaultTransition({ prepared, vaultState: V, signature });
    checkPresignFeeRate(netKey, transition.fee, parseTx(transition.raw, [BigInt(funding.amount)]).vsize, 'переход');
  }

  const body = bundleBody({
    kind, netKey, level, U, V, domainVerified,
    domainScanDepth: domainVerified ? (domainScan.scanDepth || 5) : null,
    keyOrigins, keys: sets[0], auth, funding, transition, chain, anchorPub,
  });
  const bundle = { ...body, checksum: checksumOf(body) };

  // Проверка ДО записи: в файл не должно попасть то, что не сходится.
  verifyBundle(bundle);

  if (crashAt === 'before_write')
    throw new VaultInvalid('CRASH_BEFORE_WRITE', 'смоделировано падение до записи bundle');

  // READY снимается непосредственно перед заменой bundle: отметка не должна
  // пережить бандл, к которому она относится. Сбой в этой точке оставляет
  // сейф в состоянии NOT_READY — депозит запрещён, средства прежнего сейфа
  // по-прежнему достижимы своим предподписанным переходом.
  try { fs.unlinkSync(path.join(dir, READY)); } catch {}

  const text = JSON.stringify(bundle, null, 2);
  atomicWrite(dir, BUNDLE, io ? io.wrap(BUNDLE, text) : text,
              { crashDuringWrite: crashAt === 'during_write' });

  // Обратное чтение и ПОВТОРНАЯ проверка: доверяем диску, а не памяти.
  const back = fs.readFileSync(path.join(dir, BUNDLE), 'utf8');
  const readBack = JSON.parse(io ? io.unwrap(BUNDLE, back) : back);
  const { V: V2, U: U2 } = verifyBundle(readBack);
  if (V2.p.address !== V.p.address || U2.p.address !== U.p.address)
    throw new VaultInvalid('READBACK_MISMATCH', 'после обратного чтения адреса не совпали');

  if (crashAt === 'after_write_before_ready')
    throw new VaultInvalid('CRASH_BEFORE_READY', 'смоделировано падение после записи, до отметки READY');

  atomicWrite(dir, READY, JSON.stringify({ readyAt: new Date().toISOString(), checksum: bundle.checksum }));

  // НАХОДКА U-17 (REPORT_23) + R-2 (REPORT_24, перепроверка). revault нужен только
  // чтобы подписать отмены; дальше он обязан быть в холоде, а не в памяти ПУЛЬТа.
  // Стирать его можно ТОЛЬКО ПОСЛЕ того, как bundle и READY легли на диск: первая
  // версия стирала сразу после подписания, и любой сбой ниже (полный диск,
  // отказ схемы, обратное чтение) оставлял вызывающий код без ключа и без сейфа —
  // повторить было нечем. Теперь это последнее действие успешного пути.
  if (chainDepth > 0) for (const r of revaults) if (r.priv && !r.keepPriv) { r.priv.fill(0); r.priv = null; r.spent = true; }

  return { dir, vault: V, unvault: U, unvaults: own.map((_, i) => Us[i] || U), bundle, transition, funding };
}

// ─────────────────────────────── загрузка ───────────────────────────────
// НАХОДКА U-15 (REPORT_23, подмена bundle). verifyBundle доказывает, что bundle
// внутренне согласован, но не ЧЕЙ он. Атакующий с доступом к каталогу (общая
// папка, бэкап, чужой ПУЛЬТ) подкладывает свой валидный bundle с READY —
// интерфейс покажет адрес ЕГО сейфа, и пополнение уйдёт атакующему.
// expectedKeys = { main, pult, revault } владельца: bundle обязан быть под
// ними. Без expectedKeys загрузка помечается unbound — интерфейс не имеет
// права показывать адрес для пополнения.
// AV-R2-02 (второе мнение, раунд 2): main/pult — ПУБЛИЧНЫЕ ключи, из них
// нельзя доказать происхождение bundle. Атакующий с доступом на запись может
// собрать НОВЫЙ полностью валидный bundle с теми же публичными main/pult
// владельца, но своим revault, своими setup-signer'ами и своим funding —
// приватные main/pult ему для этого не нужны (переход подписывает ephemeral
// setup-signer, а не main/pult). Раньше revault в expectedKeys был опционален
// и сверялся, только если передан — поэтому такая подмена проходила bound=true
// везде, где вызывающий код передавал только {main, pult}. revault хранится
// владельцем НЕЗАВИСИМО от bundle (холодный носитель, см. recovery/core.js) и
// не выводится из публичных main/pult, поэтому делаем его обязательной частью
// expectedKeys, а не опциональной.
// P-12 (предфинальный проход): `domainVerified` в bundle — это ЗАЯВЛЕНИЕ setup-а,
// а не проверяемое свойство: при загрузке фраз владельца у библиотеки нет, и
// пересчитать изоляцию revault нечем. Пока флаг просто возвращался наружу, ПУЛЬТ
// мог показать «изоляция проверена» на основании поля, которое переписывается
// вместе с контрольной суммой. Теперь: если вызывающий ПЕРЕДАЛ фразы (у ПУЛЬТа
// они есть в момент разблокировки), выполняется тот же перебор путей, что в
// createVault, и ложное заявление ловится — `DOMAIN_CLAIM_FALSE`. Без фраз
// возвращается честное `domainClaim` (что написано в bundle) и
// `domainVerified: false` (что проверено здесь).
function loadVault(dir, { expectedKeys = null, mnemonics = [], domainScan = {}, io = null, locked = false } = {}) {
  const readyPath = path.join(dir, READY), bundlePath = path.join(dir, BUNDLE);
  if (!fs.existsSync(bundlePath))
    throw new VaultInvalid('NO_BUNDLE', 'bundle отсутствует: сейф считается INVALID, депозит запрещён');
  if (!fs.existsSync(readyPath))
    throw new VaultInvalid('NOT_READY', 'отметки READY нет: запись не была завершена, депозит запрещён');

  // AV-06: размер файла — до чтения. Наши bundle — единицы килобайт.
  const size = fs.statSync(bundlePath).size;
  if (size > BUNDLE_MAX.file)
    throw new VaultInvalid('BUNDLE_SCHEMA', `bundle ${size} байт — больше предела ${BUNDLE_MAX.file}; файл не наш`);
  let bundle;
  try { const text = fs.readFileSync(bundlePath, 'utf8'); bundle = JSON.parse(io ? io.unwrap(BUNDLE, text) : text); }
  catch (e) { throw new VaultInvalid('BUNDLE_CORRUPT', `bundle не разбирается: ${e.message}`); }

  // READY читается ПОД ЗАЩИТОЙ — как и bundle строкой выше (BUNDLE_CORRUPT).
  // Здесь стоял голый JSON.parse: испорченная отметка (недописанная, затёртая,
  // обрезанная) давала сырой SyntaxError без кода. Вызывающий ловит VaultInvalid
  // по instanceof/code, поэтому один такой сейф валил обход сторожа или загрузку
  // ПУЛЬТа целиком — вместе с защитой всех остальных сейфов. И это ровно то
  // состояние, которое требует внимания: незавершённая запись.
  let ready;
  {
    const rsize = fs.statSync(readyPath).size;
    if (rsize > 4096)
      throw new VaultInvalid('READY_CORRUPT', `отметка READY ${rsize} байт — это не наша отметка`);
    try { ready = JSON.parse(fs.readFileSync(readyPath, 'utf8')); }
    catch (e) { throw new VaultInvalid('READY_CORRUPT', `отметка READY не разбирается: ${e.message}`); }
    if (!ready || typeof ready !== 'object' || typeof ready.checksum !== 'string')
      throw new VaultInvalid('READY_CORRUPT', 'в отметке READY нет контрольной суммы');
  }
  if (ready.checksum !== bundle.checksum)
    throw new VaultInvalid('READY_MISMATCH', 'отметка READY относится к другой версии bundle');

  const { V, U, Us, total } = verifyBundle(bundle, { locked });
  let bound = false;
  if (expectedKeys) {
    if (!expectedKeys.revault)
      throw new VaultInvalid('NOT_OWNER',
        'expectedKeys.revault обязателен: одних публичных main/pult недостаточно, чтобы доказать происхождение bundle (AV-R2-02)');
    // У нынешнего вида сейфа сверяются ключи ВСЕХ уровней (expectedKeys.all), а не только нулевого.
    if (!K.sameOwner(expectedKeys, bundle))
      throw new VaultInvalid('NOT_OWNER',
        'bundle подписан не вашими ключами: это чужой сейф (подмена файла или чужой каталог)');
    bound = true;
  }
  let domainVerified = false;
  if (Array.isArray(mnemonics) && mnemonics.length) {
    const { derivedCandidates } = require('../keys/domains.js');
    for (const mn of mnemonics) {
      const own = derivedCandidates(mn, domainScan);
      if (K.allKeys(bundle).some((k) => own.has(K.xOnly(k.revault))))
        throw new VaultInvalid('DOMAIN_CLAIM_FALSE',
          'revault этого bundle выводится из секретной основной фразы: домен доверия не отделён (U-13), ' +
          'каким бы ни было поле domainVerified');
    }
    domainVerified = true;
  }
  return { state: 'READY', bundle, vault: V, unvault: U, unvaults: Us, total, bound,
           domainClaim: !!bundle.domainVerified, domainVerified };
}

// Единственная разрешённая точка «можно ли принимать депозит».
function assertDepositAllowed(dir, opts = {}) {
  const v = loadVault(dir, opts);    // бросит VaultInvalid при любой проблеме
  if (!v.bound) throw new VaultInvalid('UNBOUND', 'депозит разрешён только в bundle, сверенный с ключами владельца (expectedKeys)');
  return v;
}

// ───────────────────── N-04: одноразовость адреса VAULT ─────────────────────
// Предподписанный переход привязан к конкретному outpoint. Любой ДРУГОЙ UTXO
// на том же адресе потратить нельзя ничем: key path непотратим, а подписать
// лист нечем — эфемерный ключ уничтожен. Такие средства теряются навсегда.
// Поэтому адрес обязан быть одноразовым, а лишние поступления — обнаруживаемыми.

function depositAddress(dir, opts = {}) {
  const v = loadVault(dir, opts);
  // U-15: адрес для пополнения — только из bundle, привязанного к владельцу.
  if (!v.bound) throw new VaultInvalid('UNBOUND', 'адрес пополнения выдаётся только после сверки bundle с ключами владельца (expectedKeys)');
  throw new VaultInvalid('ADDRESS_CONSUMED',
    `адрес ${v.bundle.vault.address} уже использован для депозита ` +
    `${v.bundle.funding.txid}:${v.bundle.funding.vout}. Повторное пополнение сделает ` +
    `средства невозвратными. Для нового депозита нужен новый сейф.`);
}

// utxos — список {txid, vout, amount}, полученный от узла для адреса VAULT.
// Возвращает разбор: ожидаемый выход и «сироты», у которых нет пути наружу.
function auditVaultUtxos(dir, utxos) {
  const v = loadVault(dir);
  const f = v.bundle.funding;
  const expected = [], orphans = [];
  for (const u of utxos || []) {
    if (u.txid === f.txid && u.vout === f.vout) expected.push(u);
    else orphans.push(u);
  }
  return {
    address: v.bundle.vault.address,
    expected,
    orphans,
    safe: orphans.length === 0,
    warning: orphans.length
      ? `НА АДРЕСЕ ${v.bundle.vault.address} НАЙДЕНО ${orphans.length} ПОСТОРОННИХ ВЫХОДОВ. ` +
        `Для них не существует предподписанного перехода, и потратить их невозможно ` +
        `никаким ключом. Средства невозвратны.`
      : null,
  };
}

module.exports = { createVault, assertCancelSignature, withoutSignatures, lockTransitions, unlockTransitions, transitionsOf, blankSignature, isBlank, loadVault, assertDepositAllowed, verifyBundle, checksumOf, bundleBody, anchorKindOf,
                   atomicWrite, depositAddress, auditVaultUtxos, VaultInvalid, BUNDLE, READY };
