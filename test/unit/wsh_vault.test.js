// НЫНЕШНИЙ ВИД СЕЙФА BTC/LTC (P2WSH, паспорт версии 2): скрипты, ключи, подписи, паспорт, привязка к человеку,
// место подписи под паролем, строка восстановления, трата, сторож.
// То же против настоящих узлов — test/integration/wsh_vault.regtest.js.
require('../finish.js');
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const btc = require('@scure/btc-signer');
const { hex, bech32, bech32m } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { ripemd160 } = require('@noble/hashes/legacy.js');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync } = require('@scure/bip39');
const S = require('../../src/vault/covenant/spend.js');
const K = require('../../src/vault/covenant/kinds.js');
const C = require('../../src/vault/covenant/covenant.js');
const P = require('../../src/vault/tx_parser/parse.js');
const T = require('../../src/vault/covenant/transitions.js');
const LC = require('../../src/vault/covenant/lifecycle.js');
const Co = require('../../src/vault/recovery/core.js');
const W = require('../../src/vault/watcher/watcher.js');
const D = require('../../src/vault/keys/domains.js');
const { descriptorFor } = require('../../src/vault/covenant/descriptor.js');
const { spendWithChangeVault, prepareChangeSpend } = require('../../src/vault/covenant/change_vault.js');
const { deriveVaultKeys, newMnemonic } = require('../../src/vault/keys/keys.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const O = require('../../src/vault/keys/owner.js');
const { person, makeWsh } = require('../new_vault.js');

let ok = 0, bad = 0;
const say = (g, name, more = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${name}${more && !g ? `\n       ${more}` : ''}`); };
const codeOf = (fn) => { try { fn(); return 'принято'; } catch (e) { return e.code || e.message; } };
const codeOfAsync = async (fn) => { try { await fn(); return 'принято'; } catch (e) { return e.code || e.message; } };
const refuse = (name, fn, want) => { const got = codeOf(fn); say(got === want, name, `ожидали ${want}, вышло ${got}`); };
const refuseAsync = async (name, fn, want) => { const got = await codeOfAsync(fn); say(got === want, name, `ожидали ${want}, вышло ${got}`); };
const clone = (x) => JSON.parse(JSON.stringify(x));
const reseal = (x) => { const { checksum, ...rest } = x; return { ...rest, checksum: LC.checksumOf(rest) }; };
const h160 = (h) => hex.encode(ripemd160(sha256(hex.decode(h))));
// Число в скрипте — своя запись, не из проверяемого кода.
const num = (n) => {
  if (n <= 16) return (0x50 + n).toString(16);
  const b = []; for (let x = n; x > 0; x >>= 8) b.push(x & 255);
  if (b.at(-1) & 0x80) b.push(0);
  return hex.encode(Uint8Array.from([b.length, ...b]));
};
const HRP = { 'btc-mainnet': 'bc', 'btc-signet': 'tb', 'btc-regtest': 'bcrt', 'ltc-mainnet': 'ltc', 'ltc-regtest': 'rltc' };
const addressOf = (net, ws) => bech32.encode(HRP[net], [0, ...bech32.toWords(sha256(hex.decode(ws)))]);
const wit = (raw) => btc.RawTx.decode(hex.decode(raw)).witnesses[0];
const withWit = (raw, w) => { const t = btc.RawTx.decode(hex.decode(raw)); t.witnesses = [w]; return hex.encode(btc.RawTx.encode(t)); };
const txOf = (raw) => btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
const idOf = (raw) => txOf(raw).id;

function scripts() {
  console.log('── скрипты: байт в байт, как их пишет сеть ──');
  for (const [net, level] of [['btc-mainnet', 'SAFE'], ['btc-mainnet', 'VAULT'], ['btc-mainnet', 'FORTRESS'], ['btc-signet', 'SAFE'], ['btc-regtest', 'TEST_FAST'],
    ['ltc-mainnet', 'SAFE'], ['ltc-mainnet', 'VAULT'], ['ltc-mainnet', 'FORTRESS'], ['ltc-regtest', 'TEST_FAST']]) {
    const k = person(net, 0).sets[0], U = K.unvaultOf('wsh', k, { netKey: net, level }), V = K.vaultOf('wsh', k.main, net);
    const want = `6376a914${h160(k.revault)}88ac6763${num(U.N)}b26921${k.main}ad21${k.pult}ac67${num(U.P)}b26976a914${h160(k.late)}88ac6868`;
    // Сроки — те же, что у прежнего вида сейфа в этой сети.
    const old = K.unvaultOf('tr', { main: k.main.slice(2), pult: k.pult.slice(2), revault: k.revault.slice(2) }, { netKey: net, level });
    say(U.N === old.N && U.P === old.P && U.N > 0 && U.P > U.N, `${net} ${level}: сроки N=${U.N}, P=${U.P}`);
    say(hex.encode(U.scripts.ws) === want && hex.encode(U.p.script) === `0020${hex.encode(sha256(hex.decode(want)))}` && U.p.address === addressOf(net, want),
      `${net} ${level}: скрипт вывода и его адрес`, `${hex.encode(U.scripts.ws)}\n       ${want}`);
    say(hex.encode(V.scripts.ws) === `21${k.main}ac` && V.p.address === addressOf(net, `21${k.main}ac`), `${net} ${level}: скрипт хранения и его адрес`);
    // Описание для Bitcoin Core: порядок ключей и сроки — буква в букву. Контрольную сумму проверяет сам узел (regtest).
    const text = `wsh(or_i(pkh(${k.revault}),or_i(and_v(v:older(${U.N}),and_v(v:pk(${k.main}),pk(${k.pult}))),and_v(v:older(${U.P}),pkh(${k.late})))))`;
    say(descriptorFor(U).replace(/#[a-z0-9]{8}$/, '') === text && descriptorFor(V).startsWith(`wsh(pk(${k.main}))#`), `${net} ${level}: описание для Bitcoin Core`, descriptorFor(U));
    const s = P.parseUnvaultScript(U.scripts.ws);
    say(s.normal.csv === U.N && s.deviceLoss.csv === U.P && s.cancel.csv === null && s.normal.keys.join() === [k.main, k.pult].join() &&
      s.cancel.hash === h160(k.revault) && s.deviceLoss.hash === h160(k.late), `${net} ${level}: разбор скрипта возвращает то же`);
    say(S.sequenceOf(U, 'normal') === U.N && S.sequenceOf(U, 'deviceLoss') === U.P && S.sequenceOf(U, 'cancel') === 0xfffffffd, `${net} ${level}: срок входа взят из скрипта`);
  }
  const k = person('btc-regtest', 0).sets[0], ws = K.unvaultOf('wsh', k, { netKey: 'btc-regtest', level: 'TEST_FAST' }).scripts.ws, same = JSON.stringify(P.parseUnvaultScript(ws));
  let miss = 0, crash = 0;
  for (let i = 0; i < ws.length; i++) for (const d of [1, 0x80, 0xff]) {
    const x = Uint8Array.from(ws); x[i] ^= d;
    try { if (JSON.stringify(P.parseUnvaultScript(x)) === same) miss++; } catch (e) { if (!e.code) crash++; }
  }
  say(miss === 0 && crash === 0, `любой изменённый байт скрипта виден при разборе (${ws.length} байт × 3)`, `незамечено ${miss}, без кода ${crash}`);
  const vault = K.vaultOf('wsh', k.main, 'btc-regtest').scripts.ws;
  // Тот же ключ, записанный длиннее (4c21 вместо 21): сеть такой скрипт исполнит, но адрес у него другой.
  const long = (script, key) => { const h = hex.encode(script); if (h.split('21' + key).length !== 2) throw new Error('ключа нет в скрипте'); return hex.decode(h.replace('21' + key, '4c21' + key)); };
  for (const [name, fn] of [['хвост у скрипта вывода', () => P.parseUnvaultScript(Uint8Array.from([...ws, 0x51]))], ['хвост у скрипта хранения', () => P.parseVaultScript(Uint8Array.from([...vault, 0x51]))],
    ['ключ в скрипте вывода записан длиннее', () => P.parseUnvaultScript(long(ws, k.main))], ['ключ в скрипте хранения записан длиннее', () => P.parseVaultScript(long(vault, hex.encode(vault.subarray(1, 34))))],
    ['скрипт вывода вместо хранения', () => P.parseVaultScript(ws)], ['скрипт хранения вместо вывода', () => P.parseUnvaultScript(vault)], ['пустой скрипт', () => P.parseUnvaultScript(new Uint8Array(0))]]) {
    const got = codeOf(fn); say(/^[A-Z_]+$/.test(got), `${name} — отказ`, got);
  }
}

function ownKeys() {
  console.log('── ключи человека ──');
  const phrase = newMnemonic(24), reserve = D.generateRevaultMnemonic(24);
  const at = (words, p) => hex.encode(HDKey.fromMasterSeed(mnemonicToSeedSync(words)).derive(p).publicKey);
  for (const [net, coin] of [['btc-mainnet', 0], ['ltc-mainnet', 2], ['btc-signet', 1], ['ltc-regtest', 1]]) {
    const ks = deriveVaultKeys(phrase, net, 3), rs = D.revaultKeysFromMnemonic(reserve, net, 3), scan = { netKeys: [net], scanDepth: 3 };
    say(ks.every((k, i) => hex.encode(k.main.pub) === at(phrase, `m/48'/${coin}'/0'/2'/0/${i}`) && hex.encode(k.late.pub) === at(phrase, `m/48'/${coin}'/0'/2'/2/${i}`) &&
      hex.encode(k.pult.pub) === at(phrase, `m/48'/${coin}'/1'/2'/0/${i}`) && hex.encode(rs[i].pub) === at(reserve, `m/48'/${coin}'/0'/2'/0/${i}`)), `${net}: пути ключей те, что умеют холодные кошельки`);
    say(ks.every((k, i) => [k.main, k.late, k.pult, rs[i]].every((x) => hex.encode(secp256k1.getPublicKey(x.priv, true)) === hex.encode(x.pub)) &&
      ['main', 'pult', 'late'].every((n) => k[n].origin === k[n].fingerprint + k[n].path.slice(1))), `${net}: открытый ключ — от своего закрытого, происхождение записано`);
    say(new Set(ks.flatMap((k, i) => [k.main, k.late, k.pult, rs[i]].map((x) => hex.encode(x.pub).slice(2)))).size === 12, `${net}: у каждого уровня свои ключи, ни один не повторяется`);
    say(rs.every((r) => r.domain === D.DOMAIN.ISOLATED && r.path === undefined && r.seedFingerprint === D.seedFingerprint(reserve)), `${net}: запасные ключи помечены своей фразой`);
    say(D.assertRevaultIsolated(rs, [phrase], scan) === true, `${net}: запасные ключи не выводятся из основной фразы`);
    // Ключ основной фразы, выданный за запасной: метка врёт, находит его только перебор путей — и на последнем уровне тоже.
    for (const n of ['main', 'late', 'pult'])
      refuse(`${net}: ключ ${n} вместо запасного на последнем уровне`, () => D.assertRevaultIsolated([rs[0], rs[1], { priv: ks[2][n].priv, pub: ks[2][n].pub, domain: D.DOMAIN.ISOLATED, seedFingerprint: D.seedFingerprint(reserve) }], [phrase], scan), 'DERIVED_FROM_SEED');
  }
  // Метка тоже проверяется у каждого ключа списка, а не только у первого.
  { const rs = D.revaultKeysFromMnemonic(reserve, 'btc-mainnet', 3), own = D.revaultKeysFromMnemonic(phrase, 'btc-mainnet', 3);
    refuse('запасной ключ уровня 1 помечен основной фразой', () => D.assertRevaultIsolated([rs[0], own[1], rs[2]], [phrase], { netKeys: ['btc-mainnet'], scanDepth: 1 }), 'SAME_SEED'); }
  // Одно место для ключей обоих видов сейфа: им пользуются приложение и команды.
  { const net = 'btc-regtest', me = person(net, 2, { owner: phrase, reserve }), own = O.ownerKeys('wsh', phrase, net, 3), rev = O.revaultKeys('wsh', reserve, net, 3), old = O.ownerKeys('tr', phrase, net, 3), oldRev = O.revaultKeys('tr', reserve, net, 3), h = (x) => hex.encode(x.pub);
    say(own.length === 3 && own.every((k, i) => ['main', 'pult', 'late'].every((n) => h(k[n]) === me.sets[i][n]) && h(rev[i]) === me.sets[i].revault), 'нынешний вид: набор ключей на каждый уровень');
    say(JSON.stringify(O.expectedKeys('wsh', own, rev)) === JSON.stringify(me.expected), 'ожидание от паспорта: нулевой уровень и отпечаток всех');
    say([0, 1, 2].every((i) => O.ofLevel(own, i) === own[i] && O.ofLevel(old, i) === old[0]), 'ключи берутся со своего уровня, у прежнего вида они одни на все');
    say(old.length === 1 && h(old[0].main).length === 64 && oldRev.length === 1 && h(oldRev[0]) === h(D.revaultFromMnemonic(reserve)) && O.expectedKeys('tr', old, oldRev).all === undefined, 'прежний вид: ключи и ожидание — как раньше');
    const b = { keys: me.sets[0] }, other = O.ownerKeys('wsh', reserve, net, 1);
    say(O.isOwner(own, b) && !O.isOwner(other, b) && !O.isOwner([{ ...own[0], pult: other[0].pult }], b) && !O.isOwner([{ ...own[0], main: other[0].main }], b), 'чужая фраза своей не считается');
    const bytes = rev.map((k) => k.priv), was = bytes.every((x) => x.some(Boolean)); O.wipe(rev); O.wipe(null);
    say(was && bytes.every((x) => x.every((q) => q === 0)) && rev.every((k) => k.priv === null), 'запасные ключи после работы стираются все'); }
  refuse('ноль уровней', () => deriveVaultKeys(phrase, 'btc-mainnet', 0), 'BAD_LEVELS');
  refuse('дробное число уровней', () => D.revaultKeysFromMnemonic(reserve, 'btc-mainnet', 1.5), 'BAD_LEVELS');
  refuse('чужая сеть', () => deriveVaultKeys(phrase, 'btc-nowhere', 1), 'UNKNOWN_NETWORK');
  refuse('чужая сеть у запасной фразы', () => D.revaultKeysFromMnemonic(reserve, 'btc-nowhere', 1), 'UNKNOWN_NETWORK');
  refuse('опечатка в запасной фразе', () => D.revaultKeysFromMnemonic(reserve.replace(/^\w+/, 'zzzz'), 'btc-mainnet', 1), 'BAD_MNEMONIC');
  refuse('пустой список запасных ключей', () => D.assertRevaultIsolated([], [phrase]), 'MISSING_KEY');

  const k = person('btc-regtest', 0).keys[0], mirror = (p) => { const m = Uint8Array.from(p); m[0] ^= 1; return m; }, off = Uint8Array.from([2, ...new Uint8Array(32).fill(0xff)]);
  const build = (x) => C.buildUnvaultStateW({ mainPub: k.main.pub, pultPub: k.pult.pub, latePub: k.late.pub, revaultPub: k.revault.pub, netKey: 'btc-regtest', level: 'TEST_FAST', ...x });
  refuse('ключ без знака (32 байта) в новый скрипт не берётся', () => build({ mainPub: k.main.pub.slice(1) }), 'BAD_KEY');
  refuse('несжатая метка ключа', () => build({ latePub: Uint8Array.from([4, ...k.late.pub.slice(1)]) }), 'BAD_KEY');
  refuse('ключ не на кривой', () => build({ pultPub: off }), 'KEY_NOT_ON_CURVE');
  refuse('late = main', () => build({ latePub: k.main.pub }), 'DUPLICATE_KEY');
  refuse('revault = main с другим знаком', () => build({ revaultPub: mirror(k.main.pub) }), 'DUPLICATE_KEY');
  refuse('короткий ключ якоря', () => build({ anchorPub: k.main.pub.slice(1) }), 'BAD_ANCHOR_KEY');
  refuse('ключ якоря не на кривой', () => build({ anchorPub: off }), 'BAD_ANCHOR_KEY');
  refuse('ключ перехода без знака', () => C.buildVaultStateW({ unvaultAuthPub: k.main.pub.slice(1), netKey: 'btc-regtest' }), 'BAD_KEY');
}

function signatures() {
  console.log('── подписи ──');
  const k = person('btc-regtest', 0).keys[0], pub = hex.encode(k.main.pub), V = K.vaultOf('wsh', pub, 'btc-regtest'), n = 60;
  let len = 0, low = 0, good = 0;
  for (let i = 0; i < n; i++) {
    const h = crypto.getRandomValues(new Uint8Array(32)), sig = S.signHash(V, h, k.main.priv);
    len += sig.length === 71 && sig[0] === 0x30 && sig[1] === 68 && sig[70] === 1;
    low += !secp256k1.Signature.fromBytes(sig.subarray(0, 70), 'der').hasHighS(); good += S.checkSig(V, h, sig, pub);
  }
  say(len === n && low === n && good === n, 'длина подписи всегда 71 байт, вид ALL, малое S', `${len}/${low}/${good} из ${n}`);
  const h = new Uint8Array(32).fill(7), sig = S.signHash(V, h, k.main.priv), other = Uint8Array.from(sig); other[70] = 0x83;
  say(!S.checkSig(V, h, other, pub), 'другой вид подписи (не ALL) не проходит');
  // Та же подпись с большим S сети не годится. У неё всегда лишний нуль впереди, поэтому подбираем r покороче: длина та же, 71.
  let high = null;
  for (let i = 0; i < 20000 && !high; i++) {
    const s = secp256k1.Signature.fromBytes(secp256k1.sign(h, k.main.priv, { format: 'compact', prehash: false, extraEntropy: crypto.getRandomValues(new Uint8Array(32)) }), 'compact');
    const d = new secp256k1.Signature(s.r, secp256k1.Point.Fn.ORDER - s.s).toBytes('der'); if (d.length === 70) high = Uint8Array.from([...d, 1]);
  }
  say(high && high.length === 71 && !S.checkSig(V, h, high, pub), 'подпись с большим S не проходит', high ? '' : 'не удалось подобрать образец');
  say(!S.checkSig(V, h, sig, hex.encode(k.pult.pub)) && !S.checkSig(V, new Uint8Array(32), sig, pub) && !S.checkSig(V, h, sig.subarray(0, 70), pub) && !S.checkSig(V, h, 'ab', pub), 'чужой ключ, другое содержимое, обрезанная подпись — отказ');
  say(!S.checkSig(V, h, schnorr.sign(h, k.main.priv), pub), 'подпись прежнего вида сюда не подходит');
}

function passports(all) {
  console.log('── паспорт ──');
  for (const [net, x] of Object.entries(all)) {
    const b = x.bundle, lv = b.presigned.chain.levels, L = LC.loadVault(x.dir, { expectedKeys: x.who.expected, mnemonics: [x.who.owner], domainScan: { netKeys: [net], scanDepth: 3 } });
    say(L.bound && L.domainVerified && b.version === 2 && b.kind === 'wsh' && L.unvaults.length === 3, `${net}: создан, перечитан, привязан к человеку`);
    say(lv.every((l, i) => l.unvault.address === L.unvaults[i].p.address && JSON.stringify(l.keys) === JSON.stringify(x.who.sets[i])) &&
      new Set(lv.flatMap((l) => [l.vault.address, l.unvault.address])).size === 6, `${net}: на каждом уровне свои адреса и ключи`);
    say(b.vault.descriptor.startsWith('wsh(pk(') && b.unvault.descriptor.startsWith('wsh(or_i(pkh('), `${net}: описание для Bitcoin Core есть у обоих состояний`);
    // Обе фразы одного человека не должны быть одной и той же: сейф, чьи запасные ключи выводятся из основной фразы, не принимается.
    let same = null; try { LC.loadVault(x.dir, { expectedKeys: x.who.expected, mnemonics: [x.who.reserve], domainScan: { netKeys: [net], scanDepth: 3 } }); } catch (e) { same = e.code; }
    say(same === 'DOMAIN_CLAIM_FALSE', `${net}: запасные ключи из основной фразы — отказ`, String(same));
    const rates = lv.flatMap((l) => [l.transition, l.cancel].filter(Boolean)).map((t) => Number(t.fee) / txOf(t.raw).vsize);
    say(rates.every((r) => r >= (net.startsWith('ltc') ? 50 : 2)), `${net}: ставка заранее подписанных не ниже пола`, rates.join(' '));
  }
  const b0 = all['btc-regtest'].bundle, lv = (m) => m.presigned.chain.levels, OUT = hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(3), true)), zero = new Uint8Array(71);
  // Свидетель не входит в номер транзакции: такую подмену не видят ни связи уровней, ни номера.
  const setW = (t, fn) => { const id = idOf(t.raw); t.raw = withWit(t.raw, fn([...wit(t.raw)])); if (idOf(t.raw) !== id) throw new Error('номер изменился'); };
  for (const [name, mut, want] of [
    ['подпись перехода уровня 1 затёрта', (m) => setW(lv(m)[1].transition, (w) => [zero, w[1]]), 'BAD_SIGNATURE'],
    ['подпись перехода уровня 1 взята у уровня 0', (m) => setW(lv(m)[1].transition, (w) => [wit(lv(m)[0].transition.raw)[0], w[1]]), 'BAD_SIGNATURE'],
    ['у перехода последнего уровня лишний элемент', (m) => setW(lv(m)[2].transition, (w) => [new Uint8Array(0), ...w]), 'WITNESS_SCRIPT'],
    ['подпись отмены затёрта', (m) => setW(lv(m)[0].cancel, (w) => [zero, ...w.slice(1)]), 'CANCEL_BAD_SIGNATURE'],
    ['подпись отмены уровня 1 — от уровня 0', (m) => setW(lv(m)[1].cancel, (w) => [wit(lv(m)[0].cancel.raw)[0], ...w.slice(1)]), 'CANCEL_BAD_SIGNATURE'],
    ['в отмене другой ключ', (m) => setW(lv(m)[0].cancel, (w) => [w[0], hex.decode(OUT), ...w.slice(2)]), 'CANCEL_WITNESS'],
    ['выбор пути записан иначе (02 вместо 01)', (m) => setW(lv(m)[1].cancel, (w) => [w[0], w[1], Uint8Array.from([2]), w[3]]), 'CANCEL_WITNESS'],
    ['у отмены лишний элемент', (m) => setW(lv(m)[0].cancel, (w) => [new Uint8Array(0), ...w]), 'CANCEL_WITNESS'],
    ['у отмены лишний элемент в конце', (m) => setW(lv(m)[0].cancel, (w) => [...w, w.at(-1)]), 'CANCEL_WITNESS'],
    ['ключи паспорта не те, что у нулевого уровня', (m) => { m.keys.late = OUT; }, 'KEY_MISMATCH'],
    ['ключ main уровня 1 подменён', (m) => { lv(m)[1].keys.main = OUT; }, 'DEST_MISMATCH'],
    ['ключ late уровня 2 подменён', (m) => { lv(m)[2].keys.late = OUT; }, 'DEST_MISMATCH'],
    ['адрес UNVAULT уровня 1 подменён', (m) => { lv(m)[1].unvault.address = lv(m)[0].unvault.address; }, 'UNVAULT_MISMATCH'],
    ['скрипт UNVAULT уровня 2 подменён', (m) => { lv(m)[2].unvault.ws = lv(m)[1].unvault.ws; }, 'UNVAULT_MISMATCH'],
    ['ключ уровня 1 повторён на уровне 2', (m) => { lv(m)[2].keys.revault = lv(m)[1].keys.revault; }, 'KEY_REUSED'],
    ['ключ повторён с другим знаком', (m) => { const k = lv(m)[1].keys.main; lv(m)[2].keys.pult = (k[1] === '2' ? '03' : '02') + k.slice(2); }, 'KEY_REUSED'],
    ['ключ перехода = ключ человека с ДРУГОГО уровня', (m) => { lv(m)[1].vault.authPub = lv(m)[2].keys.main; }, 'EPHEMERAL_IS_OWNER_KEY'],
    ['ключ перехода = ключ якоря', (m) => { lv(m)[1].vault.authPub = m.keys.anchor; }, 'EPHEMERAL_IS_OWNER_KEY'],
    ['один ключ перехода на два уровня', (m) => { lv(m)[2].vault.authPub = lv(m)[1].vault.authPub; }, 'EPHEMERAL_REUSED'],
    ['чужой ключ перехода', (m) => { lv(m)[1].vault.authPub = OUT; }, 'VAULT_MISMATCH'],
    ['номер уровня переставлен', (m) => { lv(m)[1].index = 0; }, 'CHAIN_SHAPE'],
    ['версия 1 у нового паспорта', (m) => { m.version = 1; }, 'BUNDLE_SCHEMA'],
    ['версия 3', (m) => { m.version = 3; }, 'BUNDLE_VERSION'],
    ['вид снят', (m) => { delete m.kind; }, 'BUNDLE_SCHEMA'],
    ['вид «tr»', (m) => { m.kind = 'tr'; }, 'BUNDLE_SCHEMA'],
    ['ключ без знака', (m) => { m.keys.main = m.keys.main.slice(2); }, 'BUNDLE_SCHEMA'],
    ['метка ключа 04', (m) => { lv(m)[1].keys.pult = `04${lv(m)[1].keys.pult.slice(2)}`; }, 'BUNDLE_SCHEMA'],
    ['у уровня нет ключей', (m) => { delete lv(m)[1].keys; }, 'BUNDLE_SCHEMA'],
    ['у уровня нет UNVAULT', (m) => { delete lv(m)[2].unvault; }, 'BUNDLE_SCHEMA'],
    ['описание для Bitcoin Core вырезано', (m) => { delete m.unvault.descriptor; }, 'BUNDLE_SCHEMA'],
    ['описание подменено', (m) => { m.unvault.descriptor = m.vault.descriptor; }, 'DESCRIPTOR_MISMATCH'],
    ['срок N подменён', (m) => { m.N += 1; }, 'TIMELOCK_MISMATCH'],
  ]) { const m = clone(b0); mut(m); refuse(`${name} → ${want}`, () => LC.verifyBundle(reseal(m)), want); }
  // Прежний паспорт, названный новым, не проходит.
  const old = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
  refuse('прежний паспорт под видом нового → BUNDLE_SCHEMA', () => LC.verifyBundle(reseal({ ...old, version: 2 })), 'BUNDLE_SCHEMA');
  refuse('и с приписанным видом — тоже', () => LC.verifyBundle(reseal({ ...old, version: 2, kind: 'wsh' })), 'BUNDLE_SCHEMA');
}

async function whose(all) {
  console.log('── чей это сейф ──');
  const x = all['btc-regtest'], thief = person('btc-regtest', 2);
  // Подделка: нулевой уровень — ключи человека, дальше — вора. Сам по себе такой паспорт безупречен.
  const forged = await makeWsh({ who: x.who, keys: [x.who.keys[0], thief.keys[1], thief.keys[2]], mnemonics: [] });
  say(codeOf(() => LC.verifyBundle(forged.bundle)) === 'принято', 'поддельный паспорт с чужими ключами на следующих уровнях сам по себе верен');
  refuse('но своим его пульт не считает', () => LC.loadVault(forged.dir, { expectedKeys: x.who.expected }), 'NOT_OWNER');
  refuse('и настоящий без отпечатка всех уровней — тоже', () => LC.loadVault(x.dir, { expectedKeys: { ...x.who.expected, all: undefined } }), 'NOT_OWNER');
  // main и pult — открытые ключи, их знает каждый, кто видел паспорт: чужим должен быть признан и паспорт с одним лишь чужим revault.
  const other = { ...x.who.expected, revault: thief.expected.revault };
  refuse('чужой только запасной ключ', () => LC.loadVault(x.dir, { expectedKeys: other }), 'NOT_OWNER');
  await refuseAsync('и сторож с чужим запасным ключом не работает', () => W.watchOnce({ rpc: async () => null, bundle: x.bundle, ownerKeys: other }), 'NOT_OWNER');
  refuse('чужие ключи нулевого уровня', () => LC.loadVault(x.dir, { expectedKeys: thief.expected }), 'NOT_OWNER');
  await refuseAsync('сторож поддельный паспорт не обслуживает', () => W.watchOnce({ rpc: async () => null, bundle: forged.bundle, ownerKeys: x.who.expected }), 'NOT_OWNER');
  for (const [name, b, want] of [['строка от поддельного паспорта как своя не разворачивается', forged.bundle, false], ['а от настоящего — разворачивается', x.bundle, true]]) {
    const dir = fs.mkdtempSync(`${x.dir}-r`), got = await codeOfAsync(() => Co.restoreVault({ core: Co.decodeCore(Co.encodeCore(Co.exportCore(b))), dir, expectedKeys: x.who.expected }));
    say(want ? got === 'принято' : got !== 'принято' && /OWNER|KEY/.test(got), name, got); fs.rmSync(dir, { recursive: true, force: true });
  }
  refuse('запасной ключ из основной фразы виден при загрузке', () => LC.loadVault(x.dir, { mnemonics: [x.who.reserve], domainScan: { netKeys: ['btc-regtest'], scanDepth: 3 } }), 'DOMAIN_CLAIM_FALSE');
  forged.done();
}

async function creation() {
  console.log('── создание: что не принимается ──');
  const who = person('btc-regtest', 2), fake = who.keys.map((k) => ({ pub: hex.encode(k.main.pub.slice(1)), pub33: hex.encode(k.main.pub) }));
  await refuseAsync('ключей меньше, чем уровней', () => makeWsh({ who, keys: who.keys.slice(0, 2) }), 'BAD_KEYS');
  await refuseAsync('нет ключа late', () => makeWsh({ who, keys: who.keys.map(({ late, ...k }) => k) }), 'MISSING_KEY');
  await refuseAsync('ключ повторён на двух уровнях', () => makeWsh({ who, keys: [who.keys[0], who.keys[1], { ...who.keys[2], main: who.keys[1].main }] }), 'KEY_REUSED');
  await refuseAsync('подписант вернул ключ человека', () => makeWsh({ who, signers: fake }), 'EPHEMERAL_IS_OWNER_KEY');
  await refuseAsync('нет закрытого ключа отмены уровня 1', () => makeWsh({ who, keys: who.keys.map((k, i) => (i === 1 ? { ...k, revault: { ...k.revault, priv: null } } : k)) }), 'NO_REVAULT_KEY');
  const gone = person('btc-regtest', 2); gone.keys.forEach((k) => { k.revault.keepPriv = false; });
  const y = await makeWsh({ who: gone });
  say(gone.keys.every((k) => k.revault.priv === null && k.revault.spent === true), 'закрытые ключи отмен ВСЕХ уровней стёрты сразу после подписания'); y.done();
}

function underPassword(b) {
  console.log('── подписи под паролем ──');
  const { bundle: locked, raws } = LC.lockTransitions(b), open = LC.transitionsOf(b), shut = LC.transitionsOf(locked), sigs = open.map((r) => hex.encode(wit(r)[0]));
  say(shut.length === open.length && shut.every(LC.isBlank) && !open.some(LC.isBlank) && sigs.every((s) => !JSON.stringify(locked).includes(s)), 'в запертом паспорте ни одной подписи перехода');
  say(shut.every((r, i) => r.length === open[i].length && idOf(r) === idOf(open[i])), 'место подписи — нули той же длины, номера транзакций прежние');
  refuse('запертый паспорт как обычный не принимается', () => LC.verifyBundle(locked), 'BAD_SIGNATURE');
  say(codeOf(() => LC.verifyBundle(locked, { locked: true })) === 'принято' && LC.unlockTransitions(locked, raws).checksum === b.checksum, 'с паролем он снова тот же, байт в байт');
  const w = clone(locked), t = w.presigned.chain.levels[1].transition; t.raw = withWit(t.raw, [new Uint8Array(64), wit(t.raw)[1]]);
  refuse('нули чужой длины за запертую подпись не сходят', () => LC.verifyBundle(reseal(w), { locked: true }), 'BAD_SIGNATURE');
}

async function recovery(all) {
  console.log('── строка восстановления ──');
  const same = (a, b) => { const y = clone(b), z = clone(a); y.funding.raw = null; delete y.checksum; delete z.checksum; return LC.checksumOf(y) === LC.checksumOf(z); };
  for (const [net, x] of Object.entries(all)) {
    const full = Co.encodeCore(Co.exportCore(x.bundle)), min = Co.encodeCore(Co.exportCore(x.bundle, { minimal: true })), was = x.bundle.presigned.chain.levels;
    say(same(await Co.restoreBundle(Co.decodeCore(full)), x.bundle), `${net}: из полной строки (${full.length} знаков) паспорт собран заново и совпал`);
    const z = Co.readSealed(Co.sealCore(x.bundle)), k0 = x.who.keys[0];
    say(z.net === net && z.tail === x.bundle.vault.address.slice(-8) && JSON.stringify(z.open(k0.main.priv, 0)) === JSON.stringify(Co.decodeCore(full)) && JSON.stringify(z.open(k0.revault.priv, 1)) === JSON.stringify(Co.decodeCore(full)) && [[k0.main, 1], [k0.revault, 0], [k0.pult, 0], [k0.pult, 1]].every(([k, i]) => z.open(k.priv, i) === null), `${net}: запечатанную строку открывают основной и запасной ключ, и только они`);
    const m = await Co.restoreBundle(Co.decodeCore(min), { revaultKey: x.who.keys.map((k) => k.revault) });
    say(codeOf(() => LC.verifyBundle(m)) === 'принято' && m.presigned.chain.levels.every((l, i) => l.transition.raw === was[i].transition.raw && (!l.cancel || l.cancel.txid === was[i].cancel.txid)), `${net}: из короткой строки и запасной фразы — те же транзакции`);
    await refuseAsync(`${net}: короткая строка без запасной фразы`, () => Co.restoreBundle(Co.decodeCore(min)), 'NO_REVAULT');
    await refuseAsync(`${net}: короткая строка с чужой запасной фразой`, () => Co.restoreBundle(Co.decodeCore(min), { revaultKey: person(net, 2).keys.map((k) => k.revault) }), 'WRONG_REVAULT');
  }
  const core = Co.exportCore(all['btc-regtest'].bundle), text = Co.encodeCore(core), NO = 1e6;
  const payload = new Uint8Array(zlib.inflateRawSync(Buffer.from(bech32m.fromWords(bech32m.decode(text.toLowerCase(), NO).words))));
  const re = (first, body = payload.subarray(1)) => bech32m.encode(Co.HRP, bech32m.toWords(zlib.deflateRawSync(Uint8Array.from([first, ...body]))), NO).toUpperCase();
  say(payload[0] === 2 && JSON.stringify(Co.decodeCore(re(2))) === JSON.stringify(Co.decodeCore(text)), 'первый байт строки — версия паспорта');
  refuse('строка будущей версии названа новой, а не испорченной', () => Co.decodeCore(re(4, new TextEncoder().encode('другое устройство строки'))), 'VERSION');
  const sum = (b) => Buffer.concat([b, require('crypto').createHash('sha256').update(b).digest().subarray(0, 4)]);
  refuse('обрывок под видом запечатанной строки', () => Co.readSealed(re(3, sum(Buffer.from('другое устройство строки')))), 'SHAPE');
  { // Все контрольные суммы пересчитаны заново, изменён один байт: выдаёт это только печать, и видна она на любом месте.
    const x = all['btc-regtest'], k0 = x.who.keys[0], sealed = Co.sealCore(x.bundle), raw = zlib.inflateRawSync(Buffer.from(bech32m.fromWords(bech32m.decode(sealed.toLowerCase(), NO).words))).subarray(1, -4);
    const by = (b) => { try { const z = Co.readSealed(re(3, sum(b))); return [z.open(k0.main.priv, 0), z.open(k0.revault.priv, 1)].map((c) => !!c).join(); } catch (e) { return String(e.code || e.message); } };
    const R = 2 + raw[1] + 8, at = { 'знаки адреса': R - 1, 'разовый ключ': R + 5, 'место основной фразы': R + 36, 'место запасной фразы': R + 68, 'содержимое': raw.length - 40, 'печать': raw.length - 1 };
    const got = Object.entries(at).map(([name, i]) => { const b = Buffer.from(raw); b[i] ^= 1; return [name, by(b)]; });
    say(by(raw) === 'true,true' && got.every(([, r]) => !r.includes('true')), `запечатанная строка (${sealed.length} знаков) с одним изменённым байтом не открывается ни одной фразой`, JSON.stringify(got));
  }
  refuse('версия снаружи и внутри разная', () => Co.decodeCore(re(1)), 'VERSION');
  for (const [name, mut] of [['ключ без знака', (c) => { c.keys.sets[1][0] = c.keys.sets[1][0].slice(2); }], ['не хватает набора ключей', (c) => { c.keys.sets.pop(); }], ['в наборе лишний ключ', (c) => { c.keys.sets[0].push(c.keys.sets[0][0]); }],
    ['подпись перехода прежней длины', (c) => { c.tsigs[0] = c.tsigs[0].slice(0, 128); }], ['подпись отмены прежней длины', (c) => { c.csigs[0] = c.csigs[0].slice(0, 128); }],
    ['ключ перехода без знака', (c) => { c.auth[2] = c.auth[2].slice(2); }], ['нет ключей', (c) => { c.keys = null; }]]) {
    const c = clone(core); mut(c); refuse(`${name} → SHAPE`, () => Co.encodeCore(c), 'SHAPE');
  }
  const c = clone(core); [c.keys.sets[1], c.keys.sets[2]] = [c.keys.sets[2], c.keys.sets[1]];
  const got = await codeOfAsync(() => Co.restoreBundle(c)); say(/^[A-Z_]+$/.test(got), 'ключи уровней переставлены — сейф не собирается', got);
}

async function spending(x) {
  console.log('── трата ──');
  const b = x.bundle, U = LC.loadVault(x.dir).unvaults, lv = b.presigned.chain.levels;
  const wait = { normal: (u) => u.N, cancel: () => 0, deviceLoss: (u) => u.P };
  const spend = (i, p, { conf = wait[p](U[i]), keys = x.who.keys[i], sendAmount = 'all' } = {}) => T.buildUnvaultSpend({ unvaultState: U[i], path: p,
    utxo: { txid: lv[i].transition.txid, vout: 0, amount: BigInt(lv[i].transition.carried), confirmations: conf }, toAddress: b.vault.address, sendAmount, feeSats: 2500n, network: NETWORKS['btc-regtest'], keys });
  for (let i = 0; i < 3; i++) for (const p of ['normal', 'cancel', 'deviceLoss']) {
    const got = codeOf(() => { const w = wit(spend(i, p).raw); if (S.witnessProblem(U[i], p, w, null) !== 'signature') throw new Error('не тот состав свидетеля'); });
    say(got === 'принято', `уровень ${i}, ${p}: трата собирается ключами этого уровня`, got);
    if (i) refuse(`уровень ${i}, ${p}: ключи соседнего уровня не подходят`, () => spend(i, p, { keys: x.who.keys[i - 1] }), 'WRONG_KEY');
  }
  for (const p of ['normal', 'deviceLoss']) { const got = codeOf(() => spend(0, p, { conf: wait[p](U[0]) - 1 })); say(/^[A-Z_]+$/.test(got), `${p}: на блок раньше срока не собирается`, got); }
  refuse('часть суммы вывести нельзя: сдача осталась бы под раскрытыми ключами', () => spend(0, 'normal', { sendAmount: 100_000n }), 'CHANGE_FORBIDDEN');
  const at = { txid: lv[0].transition.txid, vout: 0, amount: BigInt(lv[0].transition.carried), confirmations: 99 };
  refuse('трата со сдачей не готовится', () => prepareChangeSpend({ unvaultState: U[0], utxo: at, toAddress: b.vault.address, sendAmount: 100_000n, feeSats: 2500n, network: NETWORKS['btc-regtest'], changeScript: new Uint8Array(34) }), 'KIND_UNSUPPORTED');
  await refuseAsync('и сейф под сдачу не собирается', () => spendWithChangeVault({ unvaultState: U[0], utxo: at, toAddress: b.vault.address, sendAmount: 100_000n, feeSats: 2500n, keys: x.who.keys[0], network: NETWORKS['btc-regtest'], newVault: { dir: `${x.dir}-c` }, allowNoCancelChain: true }), 'KIND_UNSUPPORTED');
  refuse('ключ, не сходящийся с хешем в скрипте, в трату не идёт', () => S.pathInScript({ ...U[0], pubs: { ...U[0].pubs, revault: x.who.sets[1].revault } }, 'cancel'), 'WRONG_KEY');
  refuse('неизвестный путь', () => S.pathInScript(U[0], 'panic'), 'UNKNOWN_PATH');
}

async function watching(x) {
  console.log('── сторож ──');
  const b = x.bundle, lv = b.presigned.chain.levels;
  // Узел: на цепи открыт вывод уровня i; отправленную отмену узел принимает.
  const node = (up) => {
    const sent = [];
    return Object.assign(async (m, p = []) => {
      if (m === 'gettxout') return p[0] === up.transition.txid && p[1] === 0 ? { confirmations: 1, value: Number(up.transition.carried) / 1e8 } : null;
      if (m === 'sendrawtransaction') { sent.push(p[0]); return idOf(p[0]); }
      if (m === 'getmempoolentry') { if (sent.some((r) => idOf(r) === p[0])) return { vsize: 199, fees: { base: 0.000025 } }; throw new Error('Transaction not in mempool'); }
      return null;
    }, { sent });
  };
  for (const i of [0, 1]) {
    const { txid, vout } = lv[i].from, note = (ks) => ({ [W.noteKey(txid, vout)]: W.authorizeUnvault({ netKey: 'btc-regtest', txid, vout, mainPriv: ks.main.priv, pultPriv: ks.pult.priv }) });
    const look = async (notes) => { const n = node(lv[i]), r = await W.watchOnce({ rpc: n, bundle: b, ownerKeys: x.who.expected, notes }); return { row: r.report.find((q) => q.state === 'UNVAULTED') || {}, sent: n.sent }; };
    const alien = await look({}), mine = await look(note(x.who.keys[i])), wrong = await look(note(x.who.keys[i ? 0 : 1]));
    say(alien.row.authorized === false && alien.sent.length === 1 && alien.sent[0] === lv[i].cancel.raw, `уровень ${i}: чужой вывод — отправлена отмена этого уровня`, JSON.stringify(alien.row));
    say(mine.row.action === 'owner-unvault' && mine.sent.length === 0, `уровень ${i}: разрешение ключами этого уровня — свой вывод`, JSON.stringify(mine.row));
    say(wrong.row.authorized === false && wrong.sent.length === 1, `уровень ${i}: разрешение ключами другого уровня не считается`, JSON.stringify(wrong.row));
    const one = note(x.who.keys[i])[W.noteKey(txid, vout)], ok = (n, net = 'btc-regtest', v = vout) => W.verifyUnvaultNote(n, txid, v, { main: x.who.sets[i].main, pult: x.who.sets[i].pult, revault: x.who.sets[i].revault }, net);
    say(ok(one) && !ok({ ...one, outpoint: `${txid}:${vout + 7}` }) && !ok(one, 'btc-mainnet') && !ok({ ...one, sigPult: undefined }) && !ok(one, 'btc-regtest', vout + 7), `уровень ${i}: разрешение годится только для своей монеты, своей сети и с обеими подписями`);
  }
}

(async () => {
  scripts(); ownKeys(); signatures();
  const nets = [['btc-regtest', 'TEST_FAST'], ['btc-mainnet', 'SAFE'], ['ltc-mainnet', 'FORTRESS']];
  const all = Object.fromEntries(await Promise.all(nets.map(async ([net, level]) => [net, await makeWsh({ netKey: net, level })])));
  passports(all); await whose(all); await creation(); underPassword(all['btc-mainnet'].bundle); await recovery(all); await spending(all['btc-regtest']); await watching(all['btc-regtest']);
  Object.values(all).forEach((x) => x.done());
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
