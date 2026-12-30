// Экспорт сейфа в стандартный дескриптор вывода (BIP-380/381/386).
//
// Зачем. Дескриптор — это способ восстановить средства БЕЗ нашего кода:
// строку можно импортировать в обычный Bitcoin Core, который сам соберёт
// дерево, сам посчитает адрес и сам сможет наблюдать и тратить. Для сейфа
// это не украшение, а часть плана восстановления: одна текстовая строка в
// холодном хранении переживёт исчезновение этого репозитория.
//
// Дескриптор собирается из РАЗОБРАННЫХ байтов листьев, а не из входных
// параметров: если в скрипт попало не то, дескриптор разойдётся с адресом,
// и дифференциальный тест это увидит.

const { hex } = require('@scure/base');
const { parseLeaf } = require('../tx_parser/parse.js');
const { NUMS } = require('./covenant.js');
const { pathInScript } = require('./spend.js');

// ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-03): дескриптор — это путь восстановления БЕЗ нашего
// кода, то есть денежный путь. Все отказы здесь были безкодовыми `Error`:
// вызывающий (ПУЛЬТ, скрипт восстановления) не мог отличить «дерево изменилось»
// от «плохой символ в строке» иначе как разбором текста сообщения. Код есть.
class DescriptorError extends Error {
  constructor(code, msg) { super(msg); this.name = 'DescriptorError'; this.code = code; }
}

const INPUT_CHARSET =
  "0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#\"\\ ";
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function polymod(c, val) {
  const c0 = Number(c >> 35n);
  c = ((c & 0x7ffffffffn) << 5n) ^ BigInt(val);
  if (c0 & 1)  c ^= 0xf5dee51989n;
  if (c0 & 2)  c ^= 0xa9fdca3312n;
  if (c0 & 4)  c ^= 0x1bab10e32dn;
  if (c0 & 8)  c ^= 0x3706b1677an;
  if (c0 & 16) c ^= 0x644d626ffdn;
  return c;
}

// Контрольная сумма BIP-380. Без неё Core дескриптор не примет.
function descriptorChecksum(desc) {
  let c = 1n, cls = 0, clscount = 0;
  for (const ch of desc) {
    const pos = INPUT_CHARSET.indexOf(ch);
    if (pos === -1) throw new DescriptorError('BAD_CHAR', `недопустимый символ в дескрипторе: «${ch}»`);
    c = polymod(c, pos & 31);
    cls = cls * 3 + (pos >> 5);
    if (++clscount === 3) { c = polymod(c, cls); cls = 0; clscount = 0; }
  }
  if (clscount > 0) c = polymod(c, cls);
  for (let j = 0; j < 8; j++) c = polymod(c, 0);
  c ^= 1n;
  let out = '';
  for (let j = 0; j < 8; j++) out += CHECKSUM_CHARSET[Number((c >> BigInt(5 * (7 - j))) & 31n)];
  return out;
}

const withChecksum = d => `${d}#${descriptorChecksum(d)}`;

// Ключ в дескрипторе. Если известно происхождение — пишем его как
// [отпечаток/путь]ключ. Это не косметика: без происхождения восстановление из
// секретной фразы умеет только наблюдать, а вывести ключ для подписи — нет.
function keyExpr(pubHex, origins) {
  const o = origins && origins[pubHex];
  if (!o) return pubHex;
  const path = String(o.path || '').replace(/^m/, '');
  const fp = String(o.fingerprint || '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(fp)) throw new DescriptorError('BAD_ORIGIN_FINGERPRINT', `некорректный отпечаток: ${o.fingerprint}`);
  if (!/^(\/\d+'?)*$/.test(path)) throw new DescriptorError('BAD_ORIGIN_PATH', `некорректный путь вывода: ${o.path}`);
  return `[${fp}${path}]${pubHex}`;
}

// Один лист → выражение miniscript. Форма выводится из РАЗБОРА байтов.
function leafExpr(script, origins) {
  const p = parseLeaf(script);
  const k = i => keyExpr(p.keys[i], origins);
  if (p.shape === 'KEY')     return `pk(${k(0)})`;
  if (p.shape === 'CSV_KEY') return `and_v(v:older(${p.csv}),pk(${k(0)}))`;
  if (p.shape === 'CSV_2KEY')
    return `and_v(v:older(${p.csv}),and_v(v:pk(${k(0)}),pk(${k(1)})))`;
  throw new DescriptorError('LEAF_SHAPE', `лист формы ${p.shape} не выражается дескриптором`);
}

// Дерево UNVAULT имеет форму {A,{B,C}} — та же, что строит p2tr.
// Форма не угадывается: она проверяется по фактическим merkle path.
function assertShape(state) {
  const depth = {};
  for (const [cb, sv] of state.p.tapLeafScript) {
    const s = hex.encode(sv.slice(0, -1));
    const name = Object.entries(state.scripts).find(([, v]) => hex.encode(v) === s)[0];
    depth[name] = cb.merklePath.length;
  }
  return depth;
}

// Нынешний вид: выражение miniscript целиком — из разобранных байтов скрипта; ключ, стоящий там хешем, сверен с ним.
function wshExpr(state, origins) {
  const at = (path) => { const s = pathInScript(state, path); return { csv: s.csv, k: s.keys.map((h) => keyExpr(h, origins)) }; };
  if (state.kind === 'VAULT') return `pk(${at('unvault').k[0]})`;
  const n = at('normal'), c = at('cancel'), d = at('deviceLoss');
  return `or_i(pkh(${c.k[0]}),or_i(and_v(v:older(${n.csv}),and_v(v:pk(${n.k[0]}),pk(${n.k[1]}))),and_v(v:older(${d.csv}),pkh(${d.k[0]}))))`;
}

function descriptorFor(state, origins = null) {
  if (state.family === 'wsh') return withChecksum(`wsh(${wshExpr(state, origins)})`);
  const d = assertShape(state);
  if (state.kind === 'VAULT') {
    if (d.leafU !== 0) throw new DescriptorError('TREE_SHAPE', 'дерево VAULT должно состоять из одного листа');
    return withChecksum(`tr(${hex.encode(NUMS)},${leafExpr(state.scripts.leafU, origins)})`);
  }
  if (state.kind === 'UNVAULT') {
    if (d.leafA !== 1 || d.leafB !== 2 || d.leafC !== 2)
      throw new DescriptorError('TREE_SHAPE', `форма дерева UNVAULT изменилась: ${JSON.stringify(d)}`);
    const body = `{${leafExpr(state.scripts.leafA, origins)},` +
                 `{${leafExpr(state.scripts.leafB, origins)},${leafExpr(state.scripts.leafC, origins)}}}`;
    return withChecksum(`tr(${hex.encode(NUMS)},${body})`);
  }
  throw new DescriptorError('UNKNOWN_STATE', `неизвестное состояние: ${state.kind}`);
}

module.exports = { descriptorFor, descriptorChecksum, withChecksum, leafExpr, keyExpr, DescriptorError };
