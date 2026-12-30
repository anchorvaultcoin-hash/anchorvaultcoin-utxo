// Дифференциальная проверка против второй независимой реализации — Bitcoin Core.
//
// Мы отдаём Core только текстовый дескриптор, собранный из РАЗОБРАННЫХ байтов
// наших тапскриптов. Core сам компилирует miniscript в байты, сам считает
// tapleaf-хэши, сам строит merkle root, сам делает TapTweak и сам выводит
// выходной ключ. Совпадение означает, что обе реализации согласны во всём.
//
// Сверяются выходные ключи (32 байта), а не адреса: у LTC свой префикс bech32,
// о котором Core не знает, но ключ обязан совпадать.

require('../finish.js');
const { hex, bech32m } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildVaultState, buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { descriptorFor, descriptorChecksum } = require('../../src/vault/covenant/descriptor.js');
const { covenantLevels } = require('../../src/vault/covenant/timelocks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const RPC = `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = []) {
  const r = await fetch(RPC, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const mkKey = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const programOf = a => hex.encode(Uint8Array.from(bech32m.fromWords(bech32m.decode(a).words.slice(1))));

(async () => {
  // Контрольная сумма — против тест-вектора BIP-380 и против самого Core.
  say(descriptorChecksum('raw(deadbeef)') === '89f8spxm', 'контрольная сумма BIP-380: тест-вектор', '89f8spxm');

  console.log('\n══ Выходной ключ: наш расчёт против расчёта Bitcoin Core ══\n');
  for (const netKey of ['btc-regtest', 'btc-mainnet', 'ltc-mainnet', 'ltc-regtest']) {
    for (const level of Object.keys(covenantLevels(netKey))) {
      const main = mkKey(), pult = mkKey(), revault = mkKey();
      const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey, level, anchorPub: ANCHOR_KEY.pub });
      const desc = descriptorFor(U);

      // Core пересчитывает контрольную сумму сам — заодно проверяем нашу.
      const canonical = (await rpc('getdescriptorinfo', [desc])).descriptor;
      if (canonical !== desc) { say(false, `${netKey}/${level}: дескриптор не канонический`,
        `наш  ${desc}\n       Core ${canonical}`); continue; }

      const [addr] = await rpc('deriveaddresses', [desc]);
      const ours = hex.encode(U.p.tweakedPubkey), theirs = programOf(addr);
      say(ours === theirs, `${netKey}/${level}: выходной ключ UNVAULT совпал`,
          ours === theirs ? `N=${U.N} P=${U.P}` : `наш ${ours}\n       Core ${theirs}`);
    }
  }

  console.log('\n══ VAULT ══\n');
  {
    const eph = mkKey();
    const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: 'btc-regtest' });
    const desc = descriptorFor(V);
    const canonical = (await rpc('getdescriptorinfo', [desc])).descriptor;
    say(canonical === desc, 'дескриптор VAULT канонический для Core');
    const [addr] = await rpc('deriveaddresses', [desc]);
    say(hex.encode(V.p.tweakedPubkey) === programOf(addr), 'выходной ключ VAULT совпал', V.p.address);
    say(addr === V.p.address, 'и адрес совпал побуквенно', addr);
  }

  console.log('\n══ Core читает наши байты тапскриптов ══\n');
  {
    const main = mkKey(), pult = mkKey(), revault = mkKey();
    const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                  netKey: 'btc-regtest', level: 'VAULT', anchorPub: ANCHOR_KEY.pub });
    const expect = {
      leafA: `${U.N} OP_CHECKSEQUENCEVERIFY OP_VERIFY ${hex.encode(main.pub)} OP_CHECKSIGVERIFY ${hex.encode(pult.pub)} OP_CHECKSIG`,
      leafB: `${hex.encode(revault.pub)} OP_CHECKSIG`,
      leafC: `${U.P} OP_CHECKSEQUENCEVERIFY OP_VERIFY ${hex.encode(main.pub)} OP_CHECKSIG`,
    };
    for (const [name, script] of Object.entries(U.scripts)) {
      const dec = await rpc('decodescript', [hex.encode(script)]);
      say(dec.asm === expect[name], `Core разобрал ${name} ровно как ожидалось`,
          dec.asm === expect[name] ? '' : `Core:  ${dec.asm}\n       ждали: ${expect[name]}`);
    }
  }

  console.log('\n══ Импорт сейфа в кошелёк Core (наблюдение без нашего кода) ══\n');
  {
    const main = mkKey(), pult = mkKey(), revault = mkKey();
    const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                  netKey: 'btc-regtest', level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });
    const wname = 'watch' + Date.now();
    await rpc('createwallet', [wname, true, true, '', false, true, false]);   // descriptor watch-only
    const res = await fetch(RPC + 'wallet/' + wname, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: AUTH },
      body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: 'importdescriptors',
                             params: [[{ desc: descriptorFor(U), timestamp: 'now', internal: false }]] }) });
    const j = await res.json();
    const imported = j.result && j.result[0] && j.result[0].success;
    say(!!imported, 'дескриптор сейфа импортируется в Bitcoin Core',
        imported ? 'средства можно наблюдать и восстанавливать без нашего кода'
                 : JSON.stringify(j.result || j.error).slice(0, 200));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
