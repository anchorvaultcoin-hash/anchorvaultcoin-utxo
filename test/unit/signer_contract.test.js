// РАУНД 4: проверка самого исправления AV-R2-01.
//
// AV-R2-01 убрал у setup-signer'а метод «подпиши эти 32 байта»: родитель
// присылает ОПИСАНИЕ перехода, транзакцию и sighash подписант строит сам из
// СВОЕГО ключа. Цена этого — родитель больше не знает, что именно подписано,
// пока не сверит: ответ обязан совпасть с его собственным sighash
// (`SIGNER_MISMATCH` в chain.js), иначе в bundle ляжет подпись под ДРУГОЙ
// транзакцией — переход окажется нерабочим, а эфемерный ключ уже уничтожен
// (U-7), то есть средства в VAULT без выхода.
//
// В lifecycle.regtest проверялся только ЧЕСТНЫЙ подписант, поэтому ветку
// SIGNER_MISMATCH можно было удалить, не уронив ни один тест. Здесь —
// подписант-макет, который врёт ровно одним способом за раз. Всё офлайн:
// узел не нужен, пополнение фиктивное.

require('../finish.js');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { hex } = require('@scure/base');
const { buildVaultState, buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { prepareUnvaultTransition } = require('../../src/vault/covenant/transitions.js');
const { buildPresignedChain } = require('../../src/vault/covenant/chain.js');

const NETKEY = 'btc-regtest', LEVEL = 'TEST_FAST';
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

// Макет подписанта: ведёт себя как setup_signer_child — строит переход сам.
// lie задаёт единственное отличие от честного поведения.
function fakeSigner({ lie = null } = {}) {
  const k = K();
  return {
    pub: hex.encode(k.pub),
    async signTransition(t) {
      const V = buildVaultState({ unvaultAuthPub: k.pub, netKey: t.netKey });
      let mainPub = hex.decode(t.mainPub);
      let feeSats = BigInt(t.feeSats);
      if (lie === 'fee') feeSats += 500n;          // другая комиссия → другие выходы
      if (lie === 'keys') mainPub = K().pub;      // UNVAULT под ЕГО main-ключом
      const U = buildUnvaultState({ mainPub, pultPub: hex.decode(t.pultPub), revaultPub: hex.decode(t.revaultPub),
        netKey: t.netKey, level: t.level, anchorPub: t.anchorPub ? hex.decode(t.anchorPub) : null });
      const prepared = prepareUnvaultTransition({ vaultState: V, unvaultState: U,
        utxo: { txid: t.utxo.txid, vout: t.utxo.vout, amount: BigInt(t.utxo.amount) }, feeSats });
      const signKey = lie === 'otherkey' ? K().priv : k.priv;
      return { sig: hex.encode(schnorr.sign(prepared.sighash, signKey, randomBytes(32))),
               sighash: hex.encode(prepared.sighash), vault: V.p.address, unvault: U.p.address };
    },
  };
}

(async () => {
  const main = K(), pult = K();
  // Якорь — сжатый 33-байтный ключ (U-8: якорь ключевой во всех сетях).
  const anchorPriv = Uint8Array.from(randomBytes(32));
  const anchor = { priv: anchorPriv, pub: secp256k1.getPublicKey(anchorPriv, true) };
  const revault = K();
  const keysHex = { mainPub: hex.encode(main.pub), pultPub: hex.encode(pult.pub),
                    revaultPub: hex.encode(revault.pub), anchorPub: hex.encode(anchor.pub) };
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: LEVEL, anchorPub: anchor.pub });
  const funding = { txid: 'ab'.repeat(32), vout: 0, amount: '20000000' };

  const build = (signers, depth) => buildPresignedChain({
    vaultState0: buildVaultState({ unvaultAuthPub: hex.decode(signers[0].pub), netKey: NETKEY }),
    unvaultState: U, funding, signers, revaultKey: revault, netKey: NETKEY, level: LEVEL, keysHex,
    transitionFee: 3000n, cancelFee: 3000n, depth });

  const expectCode = async (label, signers, depth, code) => {
    try { await build(signers, depth); say(false, label, 'цепочка собралась!'); }
    catch (e) { say(e.code === code, label, e.code === code ? '' : `ожидали ${code}, получили ${e.code}: ${e.message}`); }
  };

  // Контроль: честный макет проходит — значит стенд верен, а не «всё падает».
  const honest0 = await build([fakeSigner()], 0);
  say(honest0.depth === 0 && honest0.levels.length === 1, 'честный подписант: цепочка глубины 0 собрана');
  const honest1 = await build([fakeSigner(), fakeSigner()], 1);
  say(honest1.levels.length === 2 && honest1.levels[0].cancel && !honest1.levels[1].cancel,
      'честный подписант: глубина 1 — одна отмена, на последнем уровне отмены нет');

  // Врёт комиссией: тот же VAULT и тот же UNVAULT, но выходы другие.
  await expectCode('подписант изменил комиссию → SIGNER_MISMATCH', [fakeSigner({ lie: 'fee' })], 0, 'SIGNER_MISMATCH');
  // Врёт ключами: подписал переход в ЧУЖОЙ UNVAULT (его main вместо нашего).
  await expectCode('подписант подставил свой main в UNVAULT → SIGNER_MISMATCH', [fakeSigner({ lie: 'keys' })], 0, 'SIGNER_MISMATCH');
  // Врёт на уровне 1 — уровни ≥1 обязаны проверяться так же, как уровень 0.
  await expectCode('подписант уровня 1 врёт → SIGNER_MISMATCH', [fakeSigner(), fakeSigner({ lie: 'fee' })], 1, 'SIGNER_MISMATCH');
  // Sighash тот же, подпись чужим ключом: это ловит уже finalizeUnvaultTransition.
  await expectCode('подпись чужим ключом под верным sighash → BAD_SIGNATURE', [fakeSigner({ lie: 'otherkey' })], 0, 'BAD_SIGNATURE');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
