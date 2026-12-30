// Замечание 4: холодное восстановление ГОЛЫМ Bitcoin Core, без нашего кода.
//
// Дескриптор — это не украшение отчёта, а план восстановления. Проверяется
// буквально: строка импортируется в обычный кошелёк Core, и Core сам находит
// средства, сам строит трату по нужному листу, сам выставляет nSequence и сам
// подписывает. Наш код в этой части не участвует вообще.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { descriptorFor, withChecksum } = require('../../src/vault/covenant/descriptor.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const LEVEL = 'TEST_FAST';
const net = NETWORKS[NETKEY];
// Адрес узла: AV_RPC_URL важнее карточки — его задаёт scripts/with_regtest.sh от
// выбранного порта. Без этого тест шёл на порт из карточки и при параллельном
// прогоне разговаривал с ЧУЖИМ узлом (найдено в раунде 7).
const RPC = process.env.AV_RPC_URL || net.rpc, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], wallet = null) {
  const url = wallet ? RPC + 'wallet/' + wallet : RPC;
  const r = await fetch(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const mk = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const wif = priv => btc.WIF(net).encode(priv);

(async () => {
  const main = mk(), pult = mk(), revault = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: LEVEL, anchorPub: ANCHOR_KEY.pub });
  console.log(`UNVAULT ${U.p.address}   N=${U.N} P=${U.P}\n`);

  // Дескриптор с ПУБЛИЧНЫМИ ключами — тот, что лежит в bundle.
  const watchDesc = descriptorFor(U);

  // Тот же дескриптор, но с приватными ключами: холодное восстановление из
  // резервной копии. Форма выражения та же, подставлены WIF вместо x-only.
  const privDescBody = watchDesc.split('#')[0]
    .replace(new RegExp(hex.encode(main.pub), 'g'), wif(main.priv))
    .replace(new RegExp(hex.encode(pult.pub), 'g'), wif(pult.priv))
    .replace(new RegExp(hex.encode(revault.pub), 'g'), wif(revault.priv));
  // ВНИМАНИЕ: getdescriptorinfo возвращает дескриптор БЕЗ приватных ключей —
  // просить у Core контрольную сумму для приватной формы бессмысленно.
  // Считаем её сами (BIP-380), тем самым заодно проверяя свою реализацию.
  const privDesc = withChecksum(privDescBody);
  const info = await rpc('getdescriptorinfo', [privDesc]);
  say(info.checksum === privDesc.split('#')[1],
      'наша контрольная сумма для приватной формы совпала с расчётом Core',
      `#${info.checksum}`);
  say(info.hasprivatekeys === true, 'Core подтверждает: в дескрипторе есть приватные ключи');

  // ── чистый кошелёк Core, только импорт строки ──
  const w = 'restore' + Date.now();
  await rpc('createwallet', [w, false, true, '', false, true, false]);   // blank, descriptors, с ключами
  const imp = await rpc('importdescriptors', [[{ desc: privDesc, timestamp: 'now', active: false, internal: false }]], w);
  say(imp[0] && imp[0].success, 'дескриптор импортирован в чистый кошелёк',
      imp[0] && imp[0].success ? '' : JSON.stringify(imp).slice(0, 300));

  const [derived] = await rpc('deriveaddresses', [privDesc]);
  say(derived === U.p.address, 'Core вывел ТОТ ЖЕ адрес сейфа', derived);

  // ── пополняем и ждём созревания ──
  const userAddr = await rpc('getnewaddress', [], 'av');
  const fundTxid = await rpc('sendtoaddress', [U.p.address, 1.0], 'av');
  await rpc('generatetoaddress', [U.N + 1, userAddr], 'av');

  const unspent = await rpc('listunspent', [0, 9999999, [U.p.address]], w);
  say(unspent.length === 1, 'Core сам видит выход сейфа как свой',
      unspent.length ? `${unspent[0].amount} BTC, подтверждений ${unspent[0].confirmations}` : 'не найден');

  // ── трата: строит и подписывает Core, мы только просим ──
  const psbt = await rpc('walletcreatefundedpsbt', [
    [{ txid: unspent[0].txid, vout: unspent[0].vout, sequence: U.N }],
    [{ [userAddr]: 0.99 }], 0, { fee_rate: 5, changeAddress: userAddr }], w);
  const processed = await rpc('walletprocesspsbt', [psbt.psbt], w);
  say(!!processed.complete, 'Core подписал трату по листу сейфа сам',
      processed.complete ? '' : 'PSBT не завершён — Core не смог удовлетворить скрипт');
  if (!processed.complete) { console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(1); }

  const final = await rpc('finalizepsbt', [processed.psbt]);
  const txid = await rpc('sendrawtransaction', [final.hex]);
  await rpc('generatetoaddress', [1, userAddr], 'av');
  const conf = await rpc('getrawtransaction', [txid, true]);
  say(conf.confirmations >= 1, 'средства выведены ОДНИМ Bitcoin Core, без нашего кода',
      `txid ${txid}`);

  const spent = await rpc('decoderawtransaction', [final.hex]);
  say(spent.vin[0].sequence === U.N, 'Core сам выставил nSequence, равный CSV из скрипта',
      `sequence ${spent.vin[0].sequence}, CSV в скрипте ${U.N}`);

  // ── происхождение ключей в дескрипторе ──
  console.log('\n══ Дескриптор с происхождением ключей ══\n');
  {
    const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
    const { generateMnemonic } = require('@scure/bip39');
    const { wordlist } = require('@scure/bip39/wordlists/english.js');
    const phrase = generateMnemonic(wordlist, 256);
    const m = deriveAuthKey(phrase, NETKEY, { index: 0 });
    const p = deriveAuthKey(phrase, NETKEY, { index: 1 });
    const r = mk();
    const U2 = buildUnvaultState({ mainPub: m.pub, pultPub: p.pub, revaultPub: r.pub,
                                   netKey: NETKEY, level: LEVEL, anchorPub: ANCHOR_KEY.pub });
    const origins = {
      [hex.encode(m.pub)]: { fingerprint: m.fingerprint, path: m.path },
      [hex.encode(p.pub)]: { fingerprint: p.fingerprint, path: p.path },
    };
    const withOrigin = descriptorFor(U2, origins);
    const plain = descriptorFor(U2);
    say(withOrigin !== plain && withOrigin.includes(`[${m.fingerprint}`),
        'дескриптор содержит происхождение ключей', `[${m.origin}]`);

    const infoO = await rpc('getdescriptorinfo', [withOrigin]);
    say(infoO.checksum === withOrigin.split('#')[1], 'Core принял дескриптор с происхождением');
    const [a1] = await rpc('deriveaddresses', [withOrigin]);
    const [a2] = await rpc('deriveaddresses', [plain]);
    say(a1 === a2 && a1 === U2.p.address,
        'происхождение не меняет адрес — это метаданные, а не часть скрипта', a1);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
