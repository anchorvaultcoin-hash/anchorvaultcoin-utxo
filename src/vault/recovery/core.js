// Ядро резерва: несводимая часть bundle и восстановление bundle из неё.
//
// Замер (REPORT_21 §1.8, audit-poc/e3, e4) показал: из всего bundle
// невосстановимы только ПОДПИСИ — ключи setup-подписантов уничтожены в момент
// создания. Всё остальное (скрипты, дерево taproot, адреса, дескрипторы, суммы,
// сами транзакции) выводится из открытых ключей, имени уровня и outpoint'а
// пополнения. Значит резервировать надо не файл на 8–30 КБ, а ядро на ~1 КБ.
//
// Два варианта ядра:
//   ПОЛНОЕ  — все подписи (переходов и отмен). Восстановление не требует ни
//             одного приватного ключа: его может выполнить сторонний наблюдатель.
//   МИНИМУМ — только подписи переходов. Отмены переподписываются ключом
//             revault; у переподписанных отмен ТОТ ЖЕ txid, связь уровней
//             не рвётся.
//
// Текстовая форма — bech32m с HRP «avcore», верхний регистр: это алфавит
// alphanumeric-режима QR, а контрольная сумма bech32m ловит опечатки при
// ручном вводе. Внутри — deflate от канонического JSON с 4-байтовым хвостом
// sha256: вторая, независимая проверка целостности после распаковки.
//
// Формат версионирован (поле v и первый байт полезной нагрузки). Незнакомая
// версия — отказ, а не попытка угадать.

const zlib = require('zlib');
const btc = require('@scure/btc-signer');
const { hex, bech32m } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const K = require('../covenant/kinds.js');
const S = require('../covenant/spend.js');
const { prepareUnvaultTransition, finalizeUnvaultTransition, toSats, anchorFor } =
  require('../covenant/transitions.js');
const { buildPresignedChain } = require('../covenant/chain.js');
const { verifyBundle, bundleBody, checksumOf, atomicWrite, VaultInvalid, BUNDLE, READY } =
  require('../covenant/lifecycle.js');
const { NETWORKS } = require('../network_rules/networks.js');
const Z = require('./sealed.js');

class CoreError extends Error {
  constructor(code, msg) { super(msg); this.name = 'CoreError'; this.code = code; }
}

// Версия ядра — версия паспорта: 1 — прежний вид сейфа (Taproot), 2 — нынешний (P2WSH, у каждого уровня свои ключи).
const CORE_VERSIONS = [1, 2];
const SEALED = 3;                    // первый байт запечатанной строки: внутри неё ядро версии 1 или 2 (sealed.js)
const kindOfCore = (c) => K.kindOf({ version: c.v });
const LEGACY_ANCHOR = require('../network_rules/legacy_anchor.js');
const HRP = 'avcore';
// bech32m по BIP-173 ограничен 90 символами; здесь ограничение снимается
// намеренно — код исправления ошибок остаётся тем же, теряется лишь гарантия
// «до 4 ошибок наверняка» (для длинных строк — вероятностная, 2^-30).
const NO_LIMIT = false;
// AV-R2-04 (второе мнение, раунд 2): до этой правки размер РАСПАКОВАННОЙ
// полезной нагрузки ничем не ограничивался — deflate-бомба (маленькая строка,
// разворачивающаяся в огромный буфер) съедала CPU/RAM ДО checkCoreShape().
// MAX_CORE_TEXT — грубый фильтр на входе (реальное ядро ~1 КБ, см. шапку
// файла); MAX_CORE_PAYLOAD — жёсткий потолок для zlib.inflateRawSync, кидает
// ERR_BUFFER_TOO_LARGE, не аллоцируя лишнего. depth=100 (MAX_CORE_DEPTH) —
// тот же потолок, что уже стоит у bundle_schema.js для presigned.chain.depth.
const MAX_CORE_TEXT = 20_000;
const MAX_CORE_PAYLOAD = 65_536;
const MAX_CORE_DEPTH = 100;

// Канонический JSON — тот же порядок ключей, что и в контрольной сумме bundle.
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object')
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

const sigOf = (raw, kind) => {
  const t = btc.RawTx.decode(hex.decode(raw));
  const w = t.witnesses[0];
  if (!w || w.length < (kind === 'wsh' ? 2 : 3)) throw new CoreError('NO_WITNESS', 'у транзакции нет свидетеля script path');
  return hex.encode(w[0]);
};

// ─────────────────────────────── экспорт ───────────────────────────────
// Ядро берётся только из ПРОВЕРЕННОГО bundle: экспортировать битый файл нельзя.
function exportCore(bundle, { minimal = false } = {}) {
  verifyBundle(bundle);
  const chain = bundle.presigned.chain;
  const levels = chain ? chain.levels : null, kind = K.kindOf(bundle), names = K.KINDS[kind].names;

  const core = {
    v: bundle.version,
    net: bundle.netKey,
    level: bundle.level,
    depth: chain ? chain.depth : 0,
    // Ключи человека: у нынешнего вида — по набору на уровень, в порядке main, pult, late, revault.
    keys: { ...(kind === 'wsh' ? { sets: K.allKeys(bundle).map((k) => names.map((n) => k[n])) } : K.pick(kind, bundle.keys)),
            anchor: bundle.keys.anchor || null },
    ak: bundle.anchorKind || (bundle.keys.anchor ? 'p2wsh-key' : (LEGACY_ANCHOR[bundle.netKey] || null)),   // R-4: вид якоря — часть ядра
    // Открытые ключи setup-подписантов, по одному на уровень цепочки.
    auth: levels ? levels.map(L => L.vault.authPub) : [bundle.keys.unvaultAuth],
    funding: { txid: bundle.funding.txid, vout: bundle.funding.vout, amount: bundle.funding.amount },
    fees: {
      t: bundle.presigned.unvault.fee,
      c: levels && levels[0].cancel ? levels[0].cancel.fee : null,
    },
    // Подписи — то единственное, что нельзя вычислить заново.
    tsigs: levels ? levels.map(L => sigOf(L.transition.raw, kind)) : [sigOf(bundle.presigned.unvault.raw, kind)],
    csigs: minimal || !levels ? null : levels.map(L => (L.cancel ? sigOf(L.cancel.raw, kind) : null)),
    // Метаданные, без которых восстановленный bundle не совпадёт с исходным.
    origins: bundle.keyOrigins || null,
    dv: !!bundle.domainVerified,
    dsd: bundle.domainScanDepth === undefined ? null : bundle.domainScanDepth,
    created: bundle.createdAt,
  };
  if (levels && levels.some((L, i) => (i < chain.depth) !== !!L.cancel))
    throw new CoreError('CHAIN_SHAPE', 'отмены есть не у тех уровней, у которых должны быть');
  return core;
}

// ─────────────────────────── текстовая форма ───────────────────────────
const jsonOf = (core) => { checkCoreShape(core); return new TextEncoder().encode(canonical(core)); };
const encodeCore = (core) => frame(core, core.v, jsonOf(core));
// Строка, которая выходит из приложения наружу: её открывает основная или запасная фраза (sealed.js).
function sealCore(bundle, opts = {}) {
  const core = exportCore(bundle, opts), first = K.allKeys(bundle)[0];
  return frame(core, SEALED, Z.seal(Uint8Array.from(zlib.deflateRawSync(jsonOf(core), { level: 9 })),
    { v: core.v, net: core.net, tail: bundle.vault.address.slice(-Z.TAIL), to: [first.main, first.revault] }));
}
function frame(core, version, json) {
  const payload = new Uint8Array(1 + json.length + 4);
  payload[0] = version;
  payload.set(json, 1);
  payload.set(sha256(json).subarray(0, 4), 1 + json.length);
  const packed = zlib.deflateRawSync(payload, { level: 9 });
  const text = bech32m.encode(HRP, bech32m.toWords(packed), NO_LIMIT).toUpperCase();
  // У ЗАПИСИ И ЧТЕНИЯ ОДИН ПРЕДЕЛ.
  // decodeCore отказывается читать строку длиннее MAX_CORE_TEXT, а encodeCore
  // потолка не имел вовсе. Измерено на случайных подписях: с глубины 64 текст
  // переваливает за 20 000 символов, и владелец записывает на бумагу «резерв»,
  // который потом НЕ ЧИТАЕТСЯ (TOO_LONG). Это хуже отсутствия резерва: человек
  // считает себя защищённым. Библиотека допускает глубину до MAX_CORE_DEPTH,
  // поэтому отказ обязан быть здесь, при записи, а не при чтении через годы.
  if (text.length > MAX_CORE_TEXT)
    throw new CoreError('TOO_LONG',
      `ядро для глубины ${core.depth} вышло ${text.length} символов, а прочитать можно не больше ${MAX_CORE_TEXT}: ` +
      `такой резерв не восстановится. Уменьшите глубину цепочки отмен (проверено: до ${core.v === 2 ? 35 : 50} уровней помещается)`);
  return text;
}

function unframe(text) {
  if (typeof text !== 'string') throw new CoreError('BAD_INPUT', 'ожидалась строка');
  const s = text.trim();
  if (s.length > MAX_CORE_TEXT)
    throw new CoreError('TOO_LONG', `строка ядра длиннее ${MAX_CORE_TEXT} символов`);
  // bech32 требует единого регистра; смешанный — признак порчи, а не опечатки.
  if (s !== s.toUpperCase() && s !== s.toLowerCase())
    throw new CoreError('MIXED_CASE', 'строка ядра в смешанном регистре');
  let decoded;
  try { decoded = bech32m.decode(s.toLowerCase(), NO_LIMIT); }
  catch (e) { throw new CoreError('CHECKSUM', `строка ядра повреждена: ${e.message}`); }
  if (decoded.prefix !== HRP)
    throw new CoreError('BAD_PREFIX', `это не ядро резерва AnchorVaultCoin (префикс «${decoded.prefix}»)`);

  let payload;
  try {
    payload = new Uint8Array(zlib.inflateRawSync(Buffer.from(bech32m.fromWords(decoded.words)),
                                                  { maxOutputLength: MAX_CORE_PAYLOAD }));
  } catch (e) { throw new CoreError('INFLATE', `ядро не распаковывается: ${e.message}`); }
  if (payload.length < 6) throw new CoreError('TOO_SHORT', 'полезная нагрузка слишком коротка');
  if (payload[0] !== SEALED && !CORE_VERSIONS.includes(payload[0]))
    throw new CoreError('VERSION', `неизвестная версия ядра: ${payload[0]}`);

  const json = payload.subarray(1, payload.length - 4);
  const tail = payload.subarray(payload.length - 4);
  if (hex.encode(sha256(json).subarray(0, 4)) !== hex.encode(tail))
    throw new CoreError('INNER_CHECKSUM', 'внутренняя контрольная сумма ядра не сходится');
  return { version: payload[0], data: json };
}
function decodeCore(text) {
  const { version, data } = unframe(text);
  if (version === SEALED) throw new CoreError('SEALED', 'строка запечатана: её открывает основная или запасная фраза сейфа');
  return parseCore(version, data);
}
// Запечатанная строка: { net, kind, tail, open(ключ, место) → ядро или null }. Не запечатана — null.
function readSealed(text) {
  const { version, data } = unframe(text);
  if (version !== SEALED) return null;
  let z;
  try { z = Z.parse(data); } catch (e) { throw new CoreError('SHAPE', `запечатанная строка неполная: ${e.message}`); }
  if (!CORE_VERSIONS.includes(z.v)) throw new CoreError('VERSION', `неизвестная версия ядра: ${z.v}`);
  if (!NETWORKS[z.net]) throw new CoreError('UNKNOWN_NETWORK', `неизвестная сеть: ${z.net}`);
  return { net: z.net, kind: kindOfCore(z), tail: z.tail, open(priv, place) {
    const inner = z.open(priv, place);
    if (!inner) return null;
    const core = parseCore(z.v, new Uint8Array(zlib.inflateRawSync(Buffer.from(inner), { maxOutputLength: MAX_CORE_PAYLOAD })));
    if (core.net !== z.net) throw new CoreError('SHAPE', 'сеть снаружи и внутри запечатанной строки разная');
    return core;
  } };
}
function parseCore(version, json) {
  let core;
  try { core = JSON.parse(new TextDecoder().decode(json)); }
  catch (e) { throw new CoreError('BAD_JSON', `ядро не разбирается: ${e.message}`); }
  checkCoreShape(core);
  if (core.v !== version) throw new CoreError('VERSION', `версия ядра снаружи (${version}) и внутри (${core.v}) разная`);
  return core;
}

const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const isPub33 = (s) => isHex(s, 66) && /^0[23]/.test(s);
// Ключи человека по уровням: [{ main, pult, [late,] revault }, …].
const setsOf = (c) => (c.v === 2 ? c.keys.sets.map((a) => Object.fromEntries(K.KINDS.wsh.names.map((n, j) => [n, a[j]])))
  : Array.from({ length: c.depth + 1 }, () => K.pick('tr', c.keys)));
function checkCoreShape(c) {
  if (!c || typeof c !== 'object') throw new CoreError('SHAPE', 'ядро не является объектом');
  if (!CORE_VERSIONS.includes(c.v)) throw new CoreError('VERSION', `неизвестная версия ядра: ${c.v}`);
  const wsh = c.v === 2, sigLen = 2 * (wsh ? S.ECDSA_LEN : 64);
  // A-2: только собственный ключ словаря — '__proto__'/'constructor' не сеть.
  if (typeof c.net !== 'string' || !Object.prototype.hasOwnProperty.call(NETWORKS, c.net))
    throw new CoreError('UNKNOWN_NETWORK', `неизвестная сеть: ${String(c.net).slice(0, 40)}`);
  if (typeof c.level !== 'string') throw new CoreError('SHAPE', 'нет имени уровня');
  if (!Number.isInteger(c.depth) || c.depth < 0 || c.depth > MAX_CORE_DEPTH)
    throw new CoreError('SHAPE', `глубина цепочки не целое либо превышает потолок ${MAX_CORE_DEPTH}`);
  if (!c.keys || typeof c.keys !== 'object') throw new CoreError('SHAPE', 'нет ключей');
  if (wsh) {
    if (!Array.isArray(c.keys.sets) || c.keys.sets.length !== c.depth + 1 ||
        !c.keys.sets.every((a) => Array.isArray(a) && a.length === K.KINDS.wsh.names.length && a.every(isPub33)))
      throw new CoreError('SHAPE', `ожидалось ${c.depth + 1} наборов сжатых ключей`);
  } else for (const k of ['main', 'pult', 'revault'])
    if (!isHex(c.keys[k], 64)) throw new CoreError('SHAPE', `ключ «${k}» не x-only hex`);
  if (c.keys.anchor !== null && c.keys.anchor !== undefined && !isHex(c.keys.anchor, 66))
    throw new CoreError('SHAPE', 'ключ якоря не сжатый secp256k1 hex');
  if (c.ak !== undefined && c.ak !== null && !['p2a', 'p2wsh-true', 'p2wsh-key'].includes(c.ak))
    throw new CoreError('SHAPE', 'неизвестный вид якоря');
  if ((c.ak || LEGACY_ANCHOR[c.net] || NETWORKS[c.net].anchor) === 'p2wsh-key' && !c.keys.anchor)
    throw new CoreError('NO_ANCHOR_KEY', `ядро с ключевым якорем не содержит ключ якоря`);
  if (!Array.isArray(c.auth) || c.auth.length !== c.depth + 1 || !c.auth.every(p => (wsh ? isPub33(p) : isHex(p, 64))))
    throw new CoreError('SHAPE', `ожидалось ${c.depth + 1} ключей setup-подписантов`);
  if (!c.funding || !isHex(c.funding.txid, 64) || !Number.isInteger(c.funding.vout) || c.funding.vout < 0)
    throw new CoreError('SHAPE', 'outpoint пополнения повреждён');
  const sats = (v, w) => { try { return toSats(v, w); } catch (e) { throw new CoreError('SHAPE', e.message); } };
  sats(c.funding.amount, 'сумма пополнения');
  if (!c.fees || typeof c.fees !== 'object') throw new CoreError('SHAPE', 'нет комиссий');
  sats(c.fees.t, 'комиссия перехода');
  if (c.depth > 0) sats(c.fees.c, 'комиссия отмены');
  if (!Array.isArray(c.tsigs) || c.tsigs.length !== c.depth + 1 || !c.tsigs.every(s => isHex(s, sigLen)))
    throw new CoreError('SHAPE', `ожидалось ${c.depth + 1} подписей переходов`);
  if (c.csigs !== null) {
    if (!Array.isArray(c.csigs) || c.csigs.length !== c.depth + 1)
      throw new CoreError('SHAPE', 'подписей отмен не столько, сколько уровней');
    c.csigs.forEach((s, i) => {
      if (i < c.depth ? !isHex(s, sigLen) : s !== null)
        throw new CoreError('SHAPE', `подпись отмены уровня ${i} неверной формы`);
    });
  }
  if (typeof c.created !== 'string') throw new CoreError('SHAPE', 'нет даты создания');
}

// ───────────────────────────── восстановление ─────────────────────────────
// Отмена собирается НАПРЯМУЮ, не штатным сборщиком: тот требует приватный ключ
// листа, а здесь его нет и быть не должно. Форма транзакции — та же, что у
// buildUnvaultSpend(path: 'cancel', sendAmount: 'all'): один вход из UNVAULT,
// один выход в сейф следующего уровня, nSequence из байтов скрипта.
function rebuildCancel({ U, net, fromTxid, inAmount, toAddress, feeSats, sigHex }) {
  const outScript = btc.OutScript.encode(btc.Address(net).decode(toAddress));
  const spec = anchorFor(U.netKey, U.anchorPub || null, U.anchorKind || null);   // якорь — как в chain.js
  const anchor = spec ? spec.value : 0n;
  const send = inAmount - feeSats - anchor;
  if (send <= 0n) throw new CoreError('BAD_AMOUNT', 'комиссия отмены съедает всю сумму');
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(fromTxid), index: 0,
               witnessUtxo: { script: U.p.script, amount: inAmount },
               sequence: S.sequenceOf(U, 'cancel') });
  t.addOutput({ script: outScript, amount: send });
  if (spec) t.addOutput({ script: spec.script, amount: spec.value });
  t.updateInput(0, { finalScriptWitness: S.witnessOf(U, 'cancel', [hex.decode(sigHex)]) });
  return { raw: hex.encode(t.extract()), txid: t.id, send, fee: feeSats, anchor, anchorVout: spec ? 1 : null };
}

// Цепочка из ПОЛНОГО ядра: подписи подставляются, ключи не нужны.
function rebuildChainFromSigs(core, Us) {
  const net = NETWORKS[core.net], kind = kindOfCore(core), leaf = K.KINDS[kind].vaultScript;
  const tFee = BigInt(core.fees.t), cFee = BigInt(core.fees.c);
  const levels = [];
  let vault = K.vaultOf(kind, core.auth[0], core.net);
  let utxo = { txid: core.funding.txid, vout: core.funding.vout, amount: BigInt(core.funding.amount) };

  for (let i = 0; i <= core.depth; i++) {
    const U = Us[i], prepared = prepareUnvaultTransition({ vaultState: vault, unvaultState: U, utxo, feeSats: tFee });
    // finalize сам проверяет подпись против ключа из скрипта: чужая или битая
    // подпись из ядра отвергается здесь, а не на узле.
    let transition;
    try { transition = finalizeUnvaultTransition({ prepared, vaultState: vault, signature: hex.decode(core.tsigs[i]) }); }
    catch (e) { throw new CoreError('BAD_TRANSITION_SIG', `уровень ${i}: ${e.message}`); }

    const level = {
      index: i,
      vault: { address: vault.p.address, script: hex.encode(vault.p.script),
               [leaf]: hex.encode(vault.scripts[leaf]), authPub: core.auth[i] },
      ...(kind === 'wsh' ? { unvault: K.placeOf(U), keys: K.pick(kind, U.pubs) } : {}),
      from: { txid: utxo.txid, vout: utxo.vout, amount: String(utxo.amount) },
      transition: { raw: transition.raw, txid: transition.txid,
                    carried: String(transition.carried), fee: String(transition.fee),
                    anchor: String(transition.anchor), anchorVout: transition.anchorVout },
      cancel: null,
    };
    if (i < core.depth) {
      const nextVault = K.vaultOf(kind, core.auth[i + 1], core.net);
      const cancel = rebuildCancel({ U, net, fromTxid: transition.txid, inAmount: transition.carried,
                                     toAddress: nextVault.p.address, feeSats: cFee, sigHex: core.csigs[i] });
      level.cancel = { raw: cancel.raw, txid: cancel.txid, to: nextVault.p.address,
                       amount: String(cancel.send), fee: String(cancel.fee),
                       anchor: String(cancel.anchor), anchorVout: cancel.anchorVout };
      vault = nextVault;
      utxo = { txid: cancel.txid, vout: 0, amount: cancel.send };
    }
    levels.push(level);
  }
  return { depth: core.depth, levels };
}

// Цепочка из ядра МИНИМУМ: переходы — из сохранённых подписей, отмены —
// заново ключом revault. Штатный сборщик, подписанты заменены «повторителями».
// revaultKey — ключ, а у нынешнего вида сейфа список ключей по уровням (domains.revaultKeysFromMnemonic).
async function rebuildChainWithRevault(core, Us, revaultKey) {
  const kind = kindOfCore(core), sets = setsOf(core), at = (i) => (Array.isArray(revaultKey) ? revaultKey[i] : revaultKey);
  for (let i = 0; i < core.depth; i++) {
    if (!at(i) || !at(i).priv)
      throw new CoreError('NO_REVAULT', 'ядро МИНИМУМ: для переподписания отмен нужен приватный ключ revault');
    if (hex.encode(at(i).pub) !== sets[i].revault)
      throw new CoreError('WRONG_REVAULT', 'переданный ключ revault не тот, что в ядре');
  }
  // AV-R2-01 (второе мнение, раунд 2): buildPresignedChain теперь зовёт
  // signers[i].signTransition(template) и сверяет вернувшийся sighash со
  // своим — «повторитель» обязан вести себя как настоящий setup-signer:
  // строить тот же переход из шаблона и отдавать sighash, который сойдётся.
  // Саму подпись он не вычисляет — она уже есть в ядре (core.tsigs[i]);
  // finalizeUnvaultTransition ниже по цепочке всё равно проверит её против
  // ключа из скрипта, так что заведомо неверная подпись из ядра отвергается
  // там же, где отвергалась бы и раньше.
  const replay = core.auth.map((pub, i) => ({
    pub, pub33: pub,
    async signTransition(t) {
      const V = K.vaultOf(kind, pub, t.netKey);
      const Un = K.unvaultOf(kind, { main: t.mainPub, pult: t.pultPub, late: t.latePub, revault: t.revaultPub },
        { netKey: t.netKey, level: t.level, anchorPub: t.anchorPub ? hex.decode(t.anchorPub) : null });
      const prepared = prepareUnvaultTransition({ vaultState: V, unvaultState: Un,
        utxo: { txid: t.utxo.txid, vout: t.utxo.vout, amount: BigInt(t.utxo.amount) }, feeSats: BigInt(t.feeSats) });
      return { sig: core.tsigs[i], sighash: hex.encode(prepared.sighash), vault: V.p.address, unvault: Un.p.address };
    },
  }));
  const V0 = K.vaultOf(kind, core.auth[0], core.net);
  const keysHex = sets.map((k) => ({ latePub: k.late, mainPub: k.main, pultPub: k.pult, revaultPub: k.revault, anchorPub: core.keys.anchor || null }));
  return buildPresignedChain({
    kind, vaultState0: V0, unvaultState: Us,
    funding: { ...core.funding, amount: BigInt(core.funding.amount) },
    signers: replay, revaultKey, netKey: core.net, level: core.level, keysHex,
    transitionFee: BigInt(core.fees.t), cancelFee: BigInt(core.fees.c), depth: core.depth });
}

// Возвращает ГОТОВЫЙ bundle (с контрольной суммой), уже прошедший verifyBundle.
async function restoreBundle(core, { revaultKey = null } = {}) {
  checkCoreShape(core);
  const anchorPub = core.keys.anchor ? hex.decode(core.keys.anchor) : null;
  const kind = kindOfCore(core), sets = setsOf(core);
  const anchorKind = core.ak || LEGACY_ANCHOR[core.net] || null;    // R-4: восстанавливаем тот якорь, что был при создании
  const Us = sets.map((k) => K.unvaultOf(kind, k, { netKey: core.net, level: core.level, anchorPub, anchorKind })), U = Us[0];
  const V = K.vaultOf(kind, core.auth[0], core.net);
  const funding = { txid: core.funding.txid, vout: core.funding.vout, amount: BigInt(core.funding.amount), raw: null };

  let chain = null, transition;
  if (core.depth > 0) {
    chain = core.csigs ? rebuildChainFromSigs(core, Us) : await rebuildChainWithRevault(core, Us, revaultKey);
    const L0 = chain.levels[0].transition;
    transition = { raw: L0.raw, txid: L0.txid, carried: BigInt(L0.carried), fee: BigInt(L0.fee), anchor: BigInt(L0.anchor) };
  } else {
    const prepared = prepareUnvaultTransition({ vaultState: V, unvaultState: U, utxo: funding, feeSats: BigInt(core.fees.t) });
    try { transition = finalizeUnvaultTransition({ prepared, vaultState: V, signature: hex.decode(core.tsigs[0]) }); }
    catch (e) { throw new CoreError('BAD_TRANSITION_SIG', e.message); }
  }

  const body = bundleBody({
    kind, netKey: core.net, level: core.level, U, V,
    domainVerified: core.dv, domainScanDepth: core.dsd, keyOrigins: core.origins,
    keys: sets[0], auth: core.auth[0],
    funding, transition, chain, anchorPub, anchorKind, createdAt: core.created,
  });
  const bundle = { ...body, checksum: checksumOf(body) };
  verifyBundle(bundle);        // та же проверка, что при создании: ничего на веру
  return bundle;
}

// Запись восстановленного bundle в каталог сейфа. Существующий bundle не
// затирается: восстановление — не повод уничтожить то, что уже есть.
// AV-07 (второе мнение): ядро несёт контрольную сумму, но не принадлежность.
// Подменённый при печати QR — это ДРУГОЙ криптографически безупречный сейф,
// и без привязки restoreVault записывал его как READY. expectedKeys — ключи,
// которыми владелец располагает независимо от бумаги (main/pult из своей
// фразы, revault с холодного носителя): ядро с другими ключами — NOT_OWNER.
// Без expectedKeys восстановление возможно, но каталог остаётся непривязанным:
// loadVault без ключей владельца не даёт bound, депозит запрещён (U-15), сторож
// с ownerKeys такой bundle не обслуживает (R-3).
// ВОССТАНОВЛЕНИЕ ИДЁТ ПОД ЗАМКОМ КАТАЛОГА — как и создание.
// createVault берёт замок (lifecycle.js: acquireDirLock) именно потому, что два
// писателя в одном каталоге затирают друг другу bundle.json (U-14/N-04).
// restoreVault писал тот же файл в тот же каталог БЕЗ замка: два восстановления
// подряд или восстановление на фоне создания (а создание ПУБЛИКУЕТ пополнение)
// затирали паспорт друг друга — и предподписанный материал для денег, которые уже
// на цепи, исчезал. Одно правило, два пути, разная строгость.
async function restoreVault(args) {
  const { dir } = args;
  const dl = require('../covenant/dir_lock.js');
  let fd;
  try { fd = dl.acquire(dir); }
  catch (e) { if (e instanceof dl.DirLockError) throw new VaultInvalid(e.code, e.message); throw e; }
  try { return await restoreVaultLocked(args); }
  finally { dl.release(dir, fd); }
}

async function restoreVaultLocked({ dir, core, revaultKey = null, force = false, expectedKeys = null }) {
  const fs = require('fs');
  const path = require('path');
  if (fs.existsSync(path.join(dir, BUNDLE)) && !force)
    throw new VaultInvalid('BUNDLE_EXISTS', `в каталоге ${dir} уже есть bundle; восстановление поверх запрещено без force`);
  const bundle = await restoreBundle(core, { revaultKey });
  if (expectedKeys) {
    // AV-R2-02: revault обязателен той же причине, что и в loadVault —
    // публичные main/pult не доказывают происхождение bundle/ядра.
    if (!expectedKeys.revault)
      throw new VaultInvalid('NOT_OWNER',
        'expectedKeys.revault обязателен: одних публичных main/pult недостаточно, чтобы доказать происхождение ядра (AV-R2-02)');
    const mismatch = ['main', 'pult', 'revault'].filter(k => expectedKeys[k] !== bundle.keys[k]);
    if (!mismatch.length && !K.sameOwner(expectedKeys, bundle)) mismatch.push('ключи следующих уровней');
    if (mismatch.length)
      throw new VaultInvalid('NOT_OWNER', `ядро описывает сейф с другими ключами (${mismatch.join(', ')}) — это не ваш сейф; бумагу подменили или перепутали`);
  }
  try { fs.unlinkSync(path.join(dir, READY)); } catch {}
  atomicWrite(dir, BUNDLE, JSON.stringify(bundle, null, 2));
  const readBack = JSON.parse(fs.readFileSync(path.join(dir, BUNDLE), 'utf8'));
  if (readBack.checksum !== bundle.checksum)
    throw new VaultInvalid('READBACK_MISMATCH', 'после обратного чтения контрольная сумма не совпала');
  verifyBundle(readBack);
  atomicWrite(dir, READY, JSON.stringify({ readyAt: new Date().toISOString(), checksum: bundle.checksum }));
  return { dir, bundle };
}

module.exports = { exportCore, encodeCore, decodeCore, sealCore, readSealed, restoreBundle, restoreVault, rebuildCancel,
                   CoreError, CORE_VERSIONS, HRP };
