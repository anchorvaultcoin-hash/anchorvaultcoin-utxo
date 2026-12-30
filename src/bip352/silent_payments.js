// BIP-352 Silent Payments — СТАНДАРТНАЯ реализация.
//
// Никаких упрощений вида «NUMS + случайный nonce». Здесь ровно то, что описано
// в BIP-352: раздельные scan- и spend-ключи получателя, общий секрет из
// допустимых входов транзакции, input_hash, t_k и вывод уникального
// taproot-ключа выхода. Правильность подтверждается официальными векторами,
// причём сверяются и промежуточные величины, а не только итог.

const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { ripemd160 } = require('@noble/hashes/legacy.js');
const { hex, bech32m } = require('@scure/base');

const P = secp256k1.Point;
const N = P.Fn.ORDER;

class SpError extends Error {
  constructor(code, msg) { super(msg); this.name = 'SpError'; this.code = code; }
}

// ── утилиты ──
const cat = (...a) => { const n = a.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const be32 = k => Uint8Array.from([(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]);
const le32 = k => Uint8Array.from([k & 255, (k >>> 8) & 255, (k >>> 16) & 255, (k >>> 24) & 255]);
const be256 = v => { const o = new Uint8Array(32); let x = v; for (let i = 31; i >= 0; i--) { o[i] = Number(x & 255n); x >>= 8n; } return o; };
const toInt = b => { let v = 0n; for (const x of b) v = (v << 8n) | BigInt(x); return v; };
const modN = v => ((v % N) + N) % N;

// Хэш с меткой по BIP-340: sha256(sha256(tag) || sha256(tag) || msg).
function taggedHash(tag, msg) {
  const t = sha256(new TextEncoder().encode(tag));
  return sha256(cat(t, t, msg));
}

const hash160 = b => ripemd160(sha256(b));

// ── разбор входов ──
// Допустимые типы по BIP-352: P2TR (key path), P2WPKH, P2SH-P2WPKH, P2PKH.
// Всё остальное в общий секрет не входит.
const NUMS_H = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';

// Предел размера группы получателей (BIP-352 v1.1.0). Ограничивает
// квадратичное поведение при сканировании специально собранной транзакции:
// без него блок из одной транзакции с 23255 выходами на одного получателя
// сканировался бы за минуты. 2323 — максимум P2TR-выходов в транзакции 100 квБ.
const K_MAX = 2323;

function classifyPrevout(spkHex) {
  const s = spkHex.toLowerCase();
  if (/^5120[0-9a-f]{64}$/.test(s)) return { type: 'p2tr', key: s.slice(4) };
  if (/^0014[0-9a-f]{40}$/.test(s)) return { type: 'p2wpkh', hash: s.slice(4) };
  if (/^a914[0-9a-f]{40}87$/.test(s)) return { type: 'p2sh', hash: s.slice(4, 44) };
  if (/^76a914[0-9a-f]{40}88ac$/.test(s)) return { type: 'p2pkh', hash: s.slice(6, 46) };
  return { type: 'other' };
}

// Разбор свидетеля: последовательность элементов с префиксом количества.
function parseWitness(hexStr) {
  if (!hexStr) return [];
  const b = hex.decode(hexStr);
  let i = 0;
  const n = b[i++]; const out = [];
  for (let k = 0; k < n; k++) {
    let len = b[i++];
    if (len === 0xfd) { len = b[i] | (b[i + 1] << 8); i += 2; }
    out.push(b.slice(i, i + len)); i += len;
  }
  return out;
}

// Вход приходит в двух форматах: из тест-векторов (свидетель — одна строка с
// префиксом количества, scriptSig — строка) и из RPC узла (свидетель — массив
// строк, scriptSig — объект с полем hex). Приводим к одному виду, иначе тест
// на векторах и тест на живом узле проверяли бы разный код.
function normalizeVin(vin) {
  const wit = Array.isArray(vin.txinwitness)
    ? vin.txinwitness.map(w => hex.decode(w))
    : parseWitness(vin.txinwitness);
  const ssHex = typeof vin.scriptSig === 'object' && vin.scriptSig !== null
    ? (vin.scriptSig.hex || '') : (vin.scriptSig || '');
  return { wit, ss: ssHex ? hex.decode(ssHex) : new Uint8Array(0) };
}

// Публичный ключ входа для стороны получателя.
function inputPubkey(vin) {
  const spk = classifyPrevout(vin.prevout.scriptPubKey.hex);
  const { wit, ss } = normalizeVin(vin);

  if (spk.type === 'p2tr') {
    // Script-path со внутренним ключом NUMS исключается спецификацией.
    if (wit.length > 1) {
      let w = wit.slice();
      if (w.length > 1 && w[w.length - 1][0] === 0x50) w = w.slice(0, -1);  // annex
      if (w.length > 1) {
        const cb = w[w.length - 1];
        if (cb.length >= 33 && hex.encode(cb.slice(1, 33)) === NUMS_H) return null;
      }
    }
    return P.fromBytes(cat(Uint8Array.from([2]), hex.decode(spk.key)));   // lift_x, чётный Y
  }
  if (spk.type === 'p2wpkh') {
    const pk = wit[wit.length - 1];
    if (!pk || pk.length !== 33) return null;
    return hex.encode(hash160(pk)) === spk.hash ? P.fromBytes(pk) : null;
  }
  if (spk.type === 'p2sh') {
    // Только вложенный P2WPKH: scriptSig = push(0x160014{20}).
    if (ss.length === 23 && ss[0] === 0x16 && ss[1] === 0x00 && ss[2] === 0x14) {
      const pk = wit[wit.length - 1];
      if (!pk || pk.length !== 33) return null;
      return hex.encode(hash160(pk)) === hex.encode(ss.slice(3)) ? P.fromBytes(pk) : null;
    }
    return null;
  }
  if (spk.type === 'p2pkh') {
    // Ключ ищется с конца scriptSig: берём 33 байта, чей hash160 совпал.
    for (let i = ss.length - 33; i >= 0; i--) {
      const cand = ss.slice(i, i + 33);
      if ((cand[0] === 2 || cand[0] === 3) && hex.encode(hash160(cand)) === spk.hash) {
        try { return P.fromBytes(cand); } catch { return null; }
      }
    }
    return null;
  }
  return null;
}

// Скаляр входа для стороны отправителя.
//
// Важно: отправитель подписывает ДО того, как свидетель существует, поэтому
// проверять ключ по свидетелю нельзя. Проверяем по prevout — так, как и должен
// делать отправитель: выводим публичный ключ из приватного и сверяем с тем,
// что записано в scriptPubKey тратимого выхода.
function inputScalar(vin) {
  const spk = classifyPrevout(vin.prevout.scriptPubKey.hex);
  if (spk.type === 'other') return null;
  if (!vin.private_key) throw new SpError('NO_KEY', 'у входа нет приватного ключа');
  let d = modN(toInt(hex.decode(vin.private_key)));
  if (d === 0n) return null;
  const pub = P.BASE.multiply(d);
  const compressed = pub.toBytes(true);

  if (spk.type === 'p2tr') {
    // Script-path со внутренним ключом NUMS исключается спецификацией:
    // если свидетель уже есть, проверяем и это.
    if (vin.txinwitness && inputPubkey(vin) === null) return null;
    if (hex.encode(compressed.slice(1)) !== spk.key) return null;   // не наш выход
    if (!pub.hasEvenY()) d = modN(N - d);
    return d;
  }
  if (spk.type === 'p2wpkh' || spk.type === 'p2pkh') {
    // Несжатые ключи спецификацией пропускаются: сжатый hash160 не совпадёт.
    return hex.encode(hash160(compressed)) === spk.hash ? d : null;
  }
  if (spk.type === 'p2sh') {
    // Только вложенный P2WPKH. Здесь без scriptSig не обойтись: по одному
    // hash160 скрипта нельзя понять, что внутри.
    const { ss } = normalizeVin(vin);
    if (!(ss.length === 23 && ss[0] === 0x16 && ss[1] === 0x00 && ss[2] === 0x14)) return null;
    if (hex.encode(hash160(compressed)) !== hex.encode(ss.slice(3))) return null;
    return hex.encode(hash160(cat(Uint8Array.from([0x00, 0x14]), hash160(compressed)))) === spk.hash ? d : null;
  }
  return null;
}

// Наименьший outpoint: txid во внутреннем порядке байт + vout как LE32.
function smallestOutpoint(vin) {
  const ser = vin.map(v => cat(hex.decode(v.txid).slice().reverse(), le32(v.vout)));
  ser.sort((a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; });
  return ser[0];
}

function inputHash(vin, Asum) {
  return modN(toInt(taggedHash('BIP0352/Inputs', cat(smallestOutpoint(vin), Asum.toBytes(true)))));
}

// ── адрес ──
function encodeAddress(Bscan, Bspend, hrp = 'sp') {
  const payload = cat(Bscan.toBytes(true), Bspend.toBytes(true));
  const words = [0, ...bech32m.toWords(payload)];
  return bech32m.encode(hrp, words, 1023);
}
function decodeAddress(addr) {
  const d = bech32m.decode(addr, 1023);
  if (d.words[0] !== 0) throw new SpError('BAD_VERSION', `неизвестная версия адреса: ${d.words[0]}`);
  const payload = Uint8Array.from(bech32m.fromWords(d.words.slice(1)));
  if (payload.length !== 66) throw new SpError('BAD_LENGTH', `тело адреса ${payload.length} байт, ожидалось 66`);
  return { hrp: d.prefix, Bscan: P.fromBytes(payload.slice(0, 33)), Bspend: P.fromBytes(payload.slice(33)) };
}

const sharedSecretTweak = (ecdh, k) =>
  modN(toInt(taggedHash('BIP0352/SharedSecret', cat(ecdh.toBytes(true), be32(k)))));

// ── отправитель ──
function createOutputs({ vin, recipients }) {
  const scalars = vin.map(inputScalar).filter(v => v !== null);
  if (!scalars.length) return { outputs: [], reason: 'нет допустимых входов' };
  const aSum = scalars.reduce((s, d) => modN(s + d), 0n);
  if (aSum === 0n) return { outputs: [], reason: 'сумма ключей входов равна нулю' };
  const Asum = P.BASE.multiply(aSum);
  const ih = inputHash(vin, Asum);
  if (ih === 0n) throw new SpError('BAD_INPUT_HASH', 'input_hash оказался нулём');

  // Получатели группируются по scan-ключу: k считается внутри группы.
  const groups = new Map();
  recipients.forEach((addr, idx) => {
    const r = decodeAddress(addr);
    const key = hex.encode(r.Bscan.toBytes(true));
    if (!groups.has(key)) groups.set(key, { Bscan: r.Bscan, items: [] });
    groups.get(key).items.push({ idx, Bspend: r.Bspend });
  });

  for (const g of groups.values()) {
    if (g.items.length > K_MAX)
      throw new SpError('K_MAX_EXCEEDED',
        `в группе с одним scan-ключом ${g.items.length} адресов, предел ${K_MAX}`);
  }

  const outputs = new Array(recipients.length);
  const sharedSecrets = [];
  for (const g of groups.values()) {
    const ecdh = g.Bscan.multiply(modN(ih * aSum));
    g.items.forEach((it, k) => {
      const t = sharedSecretTweak(ecdh, k);
      if (t === 0n) throw new SpError('BAD_TWEAK', 't_k оказался нулём');
      const Pk = it.Bspend.add(P.BASE.multiply(t));
      outputs[it.idx] = hex.encode(Pk.toBytes(true).slice(1));   // x-only
      sharedSecrets.push(hex.encode(ecdh.toBytes(true)));        // по одному на выход
    });
  }
  return { outputs, sharedSecrets, aSum: hex.encode(be256(aSum)), Asum: hex.encode(Asum.toBytes(true)), inputHash: ih };
}

// ── получатель ──
function labelTweak(scanPriv, m) {
  return modN(toInt(taggedHash('BIP0352/Label', cat(be256(scanPriv), be32(m)))));
}

function scanOutputs({ vin, outputs, scanPriv, spendPub, labels = [] }) {
  const pts = vin.map(inputPubkey).filter(p => p !== null);
  if (!pts.length) return { found: [], reason: 'нет допустимых входов' };
  const Asum = pts.reduce((s, p) => (s ? s.add(p) : p), null);
  const b = modN(toInt(hex.decode(scanPriv)));
  const Bspend = P.fromBytes(hex.decode(spendPub));
  const ih = inputHash(vin, Asum);
  const ecdh = Asum.multiply(modN(ih * b));

  // Таблица меток: точка m·G → сам твик.
  const labelMap = new Map();
  for (const m of labels) {
    const t = labelTweak(b, m);
    labelMap.set(hex.encode(P.BASE.multiply(t).toBytes(true)), t);
  }

  const remaining = outputs.map(o => o.toLowerCase());
  const found = [];
  let k = 0;
  for (;;) {
    if (k === K_MAX) break;          // предел сканирования по BIP-352
    const t = sharedSecretTweak(ecdh, k);
    const Pk = Bspend.add(P.BASE.multiply(t));
    const PkX = hex.encode(Pk.toBytes(true).slice(1));
    let hit = null;

    const direct = remaining.indexOf(PkX);
    if (direct >= 0) hit = { output: PkX, tweak: t, index: direct };

    if (!hit && labelMap.size) {
      for (let i = 0; i < remaining.length && !hit; i++) {
        const O = P.fromBytes(cat(Uint8Array.from([2]), hex.decode(remaining[i])));
        for (const cand of [O.subtract(Pk), O.negate().subtract(Pk)]) {
          const lt = labelMap.get(hex.encode(cand.toBytes(true)));
          if (lt !== undefined) { hit = { output: remaining[i], tweak: modN(t + lt), index: i }; break; }
        }
      }
    }
    if (!hit) break;
    found.push({ output: hit.output, tweak: hex.encode(be256(hit.tweak)) });
    remaining.splice(hit.index, 1);
    k++;
  }
  return { found, Asum: hex.encode(Asum.toBytes(true)), sharedSecret: hex.encode(ecdh.toBytes(true)), inputHash: ih };
}

module.exports = {
  taggedHash, encodeAddress, decodeAddress, createOutputs, scanOutputs, K_MAX,
  inputPubkey, inputScalar, inputHash, smallestOutpoint, labelTweak, normalizeVin,
  sharedSecretTweak, classifyPrevout, parseWitness, SpError, P, N, modN, toInt, be256,
};
