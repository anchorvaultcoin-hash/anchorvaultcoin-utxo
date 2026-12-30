// Ядро резерва (recovery/core.js): bundle → ядро → строка QR → ядро → bundle.
//
// Что доказывается на живом узле:
//   * ПОЛНОЕ ядро восстанавливает bundle с ТОЙ ЖЕ контрольной суммой — без
//     единого приватного ключа;
//   * ядро МИНИМУМ + ключ revault даёт цепочку с теми же txid;
//   * восстановленный переход и восстановленная отмена принимаются узлом;
//   * порча одного символа строки, подмена подписи, чужая сеть — отвергаются
//     до записи, с понятным кодом;
//   * восстановленный bundle грузится штатным loadVault как READY;
//   * строка ядра помещается в один QR-код (alphanumeric, версия 40, уровень L).

require('../finish.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { hex } = require('@scure/base');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault, VaultInvalid, BUNDLE, checksumOf } = require('../../src/vault/covenant/lifecycle.js');
const { exportCore, encodeCore, decodeCore, restoreBundle, restoreVault, CoreError } =
  require('../../src/vault/recovery/core.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', LEVEL = 'TEST_FAST', DEPTH = 2;
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
const QR_V40_L_ALNUM = 4296;    // ёмкость QR версии 40, уровень L, alphanumeric
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
// Litecoin Core 0.21 отдаёт addresses[], Bitcoin Core — address.
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), `av-core-${tag}-`));
const makeFunder = (amt = 0.5) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};
async function expectErr(label, fn, cls, code) {
  try { await fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) { say(e instanceof cls && e.code === code, label, `ожидали ${code}, получили ${e.name}/${e.code || '—'}: ${e.message}`); }
}
// Bundle без raw пополнения: в ядро он не входит (после публикации он в цепи).
const withoutFundingRaw = b => { const { checksum, ...rest } = b; rest.funding = { ...rest.funding, raw: null }; return { ...rest, checksum: checksumOf(rest) }; };

(async () => {
  console.log(`ядро резерва на ${NETKEY}, глубина цепочки ${DEPTH}\n`);
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const common = { netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
                   mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 }, anchorPub: ANCHOR_KEY.pub };

  const dir = tmp('orig');
  const created = await withSetupSigners(DEPTH + 1, ss =>
    createVault({ ...common, dir, signers: ss, chainDepth: DEPTH, fund: makeFunder(0.5) }));
  await rpc('sendrawtransaction', [created.funding.raw]);
  await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], true)]);
  const orig = created.bundle;
  const origNoRaw = withoutFundingRaw(orig);

  console.log('══ ПОЛНОЕ ядро ══\n');
  const core = exportCore(orig);
  const text = encodeCore(core);
  const fileBytes = Buffer.byteLength(JSON.stringify(orig));
  say(text.startsWith('AVCORE1') && /^[0-9A-Z]+$/.test(text),
      'строка ядра — верхний регистр bech32m, алфавит QR alphanumeric', `${text.length} символов, bundle ${fileBytes} байт`);
  say(text.length <= QR_V40_L_ALNUM, 'помещается в один QR-код (v40, L)', `${text.length} ≤ ${QR_V40_L_ALNUM}`);

  const back = decodeCore(text);
  say(checksumOf(back) === checksumOf(core), 'декодированное ядро совпадает с исходным (канонически)');

  const restored = await restoreBundle(back);
  say(restored.checksum === origNoRaw.checksum,
      'bundle восстановлен из ядра БЕЗ приватных ключей — контрольная сумма та же',
      `${restored.checksum.slice(0, 16)}…`);
  const chainSame = orig.presigned.chain.levels.every((L, i) => {
    const R = restored.presigned.chain.levels[i];
    return L.transition.raw === R.transition.raw && (L.cancel ? L.cancel.raw === R.cancel.raw : !R.cancel);
  });
  say(chainSame, 'все переходы и отмены совпали байт в байт');

  const dir2 = tmp('restored');
  await restoreVault({ dir: dir2, core: back });
  const loaded = loadVault(dir2);
  say(loaded.state === 'READY' && loaded.bundle.checksum === restored.checksum,
      'восстановленный каталог грузится штатным loadVault как READY');
  await expectErr('повторное восстановление поверх существующего bundle отвергнуто',
    () => restoreVault({ dir: dir2, core: back }), VaultInvalid, 'BUNDLE_EXISTS');

  // AV-07: ядро с чужими ключами — «не ваш сейф», даже если оно криптографически безупречно.
  const { hex: H } = require('@scure/base');
  const mine = { main: H.encode(main.pub), pult: H.encode(pult.pub), revault: H.encode(revault.pub) };
  const dir3 = tmp('bound');
  const rb = await restoreVault({ dir: dir3, core: back, expectedKeys: mine });
  say(rb.bundle.checksum === restored.checksum, 'AV-07: восстановление с ключами владельца проходит');
  say(loadVault(dir3, { expectedKeys: mine }).bound === true, 'AV-07: и каталог грузится как привязанный');
  const strangerPub = H.encode(require('@noble/curves/secp256k1.js').schnorr.getPublicKey(Uint8Array.from(require('crypto').randomBytes(32))));
  const dir4 = tmp('stranger');
  await expectErr('AV-07: ядро с чужим main отвергается как NOT_OWNER',
    () => restoreVault({ dir: dir4, core: back, expectedKeys: { main: strangerPub, pult: mine.pult, revault: mine.revault } }), VaultInvalid, 'NOT_OWNER');
  // AV-R2-02: без revault в expectedKeys привязка отвергается — публичных main/pult
  // недостаточно, чтобы доказать происхождение bundle (см. lifecycle.js/core.js).
  await expectErr('AV-R2-02: expectedKeys без revault отвергается как NOT_OWNER',
    () => restoreVault({ dir: tmp('norevault'), core: back, expectedKeys: { main: mine.main, pult: mine.pult } }), VaultInvalid, 'NOT_OWNER');
  // R4-03 (раунд 4): НЕСОВПАДЕНИЕ revault при своих main/pult — этого теста не было,
  // а это и есть рабочий вектор (чужое ядро под публичными ключами владельца).
  await expectErr('R4-03: ядро с чужим revault при своих main/pult — NOT_OWNER',
    () => restoreVault({ dir: tmp('foreignrv'), core: back,
                         expectedKeys: { main: mine.main, pult: mine.pult, revault: strangerPub } }), VaultInvalid, 'NOT_OWNER');
  say(!fs.existsSync(path.join(dir4, 'bundle.json')), 'AV-07: чужой bundle на диск не записан');

  console.log('\n══ узел как арбитр ══\n');
  const L0 = restored.presigned.chain.levels[0];
  const [t0] = await rpc('testmempoolaccept', [[L0.transition.raw]]);
  say(!!t0.allowed, 'восстановленный переход уровня 0 принят узлом', t0.allowed ? '' : t0['reject-reason']);
  await rpc('sendrawtransaction', [L0.transition.raw]);
  const [c0] = await rpc('testmempoolaccept', [[L0.cancel.raw]]);
  say(!!c0.allowed, 'восстановленная отмена уровня 0 принята узлом', c0.allowed ? '' : c0['reject-reason']);
  await rpc('sendrawtransaction', [L0.cancel.raw]);
  await rpc('generatetoaddress', [1, await rpc('getnewaddress', [], true)]);
  const L1 = restored.presigned.chain.levels[1];
  const [t1] = await rpc('testmempoolaccept', [[L1.transition.raw]]);
  say(!!t1.allowed, 'после отмены переход уровня 1 (из восстановленного bundle) принят узлом',
      t1.allowed ? '' : t1['reject-reason']);

  console.log('\n══ ядро МИНИМУМ ══\n');
  const minCore = exportCore(orig, { minimal: true });
  const minText = encodeCore(minCore);
  say(minCore.csigs === null && minText.length < text.length, 'ядро МИНИМУМ короче полного',
      `${minText.length} < ${text.length} символов`);
  await expectErr('МИНИМУМ без ключа revault не восстанавливается',
    () => restoreBundle(decodeCore(minText)), CoreError, 'NO_REVAULT');
  await expectErr('МИНИМУМ с чужим ключом revault отвергнут',
    () => restoreBundle(decodeCore(minText), { revaultKey: Object.assign(generateRevaultKey(), { keepPriv: true }) }), CoreError, 'WRONG_REVAULT');
  const minRestored = await restoreBundle(decodeCore(minText), { revaultKey: revault });
  const txidsSame = orig.presigned.chain.levels.every((L, i) => {
    const R = minRestored.presigned.chain.levels[i];
    return L.transition.raw === R.transition.raw && (L.cancel ? L.cancel.txid === R.cancel.txid : !R.cancel);
  });
  say(txidsSame, 'МИНИМУМ + revault: переходы байт в байт, у переподписанных отмен те же txid');

  console.log('\n══ порча ══\n');
  const flip = (s, i) => s.slice(0, i) + (s[i] === 'Q' ? 'P' : 'Q') + s.slice(i + 1);
  await expectErr('один изменённый символ строки — CHECKSUM',
    () => decodeCore(flip(text, Math.floor(text.length / 2))), CoreError, 'CHECKSUM');
  await expectErr('смешанный регистр — MIXED_CASE',
    () => decodeCore(text.slice(0, 10).toLowerCase() + text.slice(10)), CoreError, 'MIXED_CASE');
  await expectErr('чужой префикс — BAD_PREFIX', () => {
    const { bech32m } = require('@scure/base');
    const d = bech32m.decode(text.toLowerCase(), false);
    decodeCore(bech32m.encode('avcorf', d.words, false));
  }, CoreError, 'BAD_PREFIX');

  // Внутренняя контрольная сумма: bech32m верен, а полезная нагрузка подменена.
  await expectErr('подмена полезной нагрузки под верным bech32m — INNER_CHECKSUM', () => {
    const zlib = require('zlib');
    const { bech32m } = require('@scure/base');
    const d = bech32m.decode(text.toLowerCase(), false);
    const payload = Buffer.from(zlib.inflateRawSync(Buffer.from(bech32m.fromWords(d.words))));
    const json = Buffer.from(payload.subarray(1, payload.length - 4).toString().replace('"depth":2', '"depth":1'));
    const forged = Buffer.concat([payload.subarray(0, 1), json, payload.subarray(payload.length - 4)]);
    decodeCore(bech32m.encode('avcore', bech32m.toWords(zlib.deflateRawSync(forged)), false));
  }, CoreError, 'INNER_CHECKSUM');

  const tamper = (mut) => { const c = JSON.parse(JSON.stringify(core)); mut(c); return c; };
  await expectErr('подпись перехода подменена — BAD_TRANSITION_SIG',
    () => restoreBundle(tamper(c => { c.tsigs[1] = c.tsigs[0]; })), CoreError, 'BAD_TRANSITION_SIG');
  await expectErr('подпись отмены подменена — CANCEL_BAD_SIGNATURE (ловит verifyBundle)',
    () => restoreBundle(tamper(c => { c.csigs[0] = c.csigs[1]; })), VaultInvalid, 'CANCEL_BAD_SIGNATURE');
  await expectErr('сумма пополнения изменена — подпись не сходится',
    () => restoreBundle(tamper(c => { c.funding.amount = String(BigInt(c.funding.amount) - 1n); })),
    CoreError, 'BAD_TRANSITION_SIG');
  await expectErr('чужая сеть — UNKNOWN_NETWORK', () => encodeCore(tamper(c => { c.net = 'xyz-mainnet'; })),
    CoreError, 'UNKNOWN_NETWORK');
  await expectErr('лишний ключ setup-подписанта — SHAPE',
    () => encodeCore(tamper(c => { c.auth.push(c.auth[0]); })), CoreError, 'SHAPE');
  await expectErr('битый bundle не экспортируется',
    () => exportCore({ ...orig, checksum: '00' }), VaultInvalid, 'BUNDLE_SCHEMA');

  console.log('\n══ без цепочки (глубина 0) ══\n');
  const dir0 = tmp('d0');
  const c0v = await withSetupSigners(1, ss => createVault({ ...common, dir: dir0, signers: ss, fund: makeFunder(0.3) }));
  const core0 = exportCore(c0v.bundle);
  const r0 = await restoreBundle(decodeCore(encodeCore(core0)));
  say(r0.checksum === withoutFundingRaw(c0v.bundle).checksum && core0.depth === 0 && core0.csigs === null,
      'сейф без цепочки: ядро из одной подписи восстанавливает bundle побайтово',
      `${encodeCore(core0).length} символов`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
