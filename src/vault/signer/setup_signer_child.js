// Изолированный setup-signer. Отдельный ПРОЦЕСС, а не отдельная функция.
//
// Честная формулировка (§9): мы не «гарантированно уничтожаем ключ из памяти».
// Мы ограничиваем экспозицию секрета временем жизни и границей процесса:
//   * приватный ключ не попадает в кучу родителя вообще;
//   * процесс не пишет на диск и не логирует секрет;
//   * после terminate процесс завершается, и его память возвращается ОС.
// Что это НЕ даёт: защиты от swap, core dump, ptrace и от компрометации
// самого setup-процесса (это Model B).

const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { secureRandom, selfTest } = require('../keys/entropy.js');
const { hex } = require('@scure/base');
const K = require('../covenant/kinds.js');
const { signHash } = require('../covenant/spend.js');
const { prepareUnvaultTransition, finalizeUnvaultTransition, checkPresignFeeRate } = require('../covenant/transitions.js');
const { parseTx } = require('../tx_parser/parse.js');

selfTest();                                   // U-12: генератор проверяется до рождения ключа
let priv = secureRandom(32);
let pub = hex.encode(schnorr.getPublicKey(priv)), pub33 = hex.encode(secp256k1.getPublicKey(priv, true));
let signCount = 0;

function wipeAndExit(code) {
  if (priv) priv.fill(0);
  priv = null; pub = null; pub33 = null;
  process.exit(code);
}

// НАХОДКА U-7 (REPORT_23): один эфемерный ключ — ОДНА подпись. Ключ уровня
// подписывает ровно один переход VAULT→UNVAULT; вторая подпись под другим
// sighash — это альтернативная трата того же VAULT-выхода куда угодно. Раньше
// процесс подписывал сколько угодно раз до terminate; теперь после первой
// подписи ключ стирается немедленно, а не «когда родитель попросит».
process.on('message', (m) => {
  try {
    if (m.type === 'terminate') {
      process.send({ type: 'terminated', signCount });
      setImmediate(() => wipeAndExit(0));
      return;
    }
    if (!priv) { process.send({ type: 'error', id: m && m.id, message: 'ключ уже уничтожен: одна подпись на ключ' }); return; }
    if (m.type === 'signTransition') {
      // AV-R2-01 (второе мнение, раунд 2): подписант БОЛЬШЕ НЕ подписывает
      // произвольные 32 байта. Раньше он был одноразовым signing oracle: код,
      // захвативший родительский процесс (вредная зависимость — см. A-1),
      // считал sighash транзакции, уводящей VAULT-выход куда угодно, и просил
      // подписать именно его. leafU — это просто «<ключ> CHECKSIG», он не
      // ограничивает выходы; одна такая подпись = вывод средств.
      //
      // Теперь родитель присылает ОПИСАНИЕ перехода, а транзакцию и sighash
      // строит сам подписант — из СВОЕГО публичного ключа (VAULT) и из карточки
      // сети (таймлоки, якорь, пол комиссии). Подписать что-либо, кроме
      // «VAULT на моём ключе → UNVAULT по этим ключам», он физически не может.
      // Остаточный риск: родитель подставит ЧУЖИЕ main/pult — но тогда они
      // лягут в bundle, и владелец увидит это при загрузке (expectedKeys, U-15).
      const t = m.template || {};
      const kind = t.kind === 'wsh' ? 'wsh' : 'tr';
      const V = K.vaultOf(kind, K.authOf(kind, { pub, pub33 }), t.netKey);
      const U = K.unvaultOf(kind, { main: t.mainPub, pult: t.pultPub, late: t.latePub, revault: t.revaultPub },
        { netKey: t.netKey, level: t.level, anchorPub: t.anchorPub ? hex.decode(t.anchorPub) : null });
      const prepared = prepareUnvaultTransition({ vaultState: V, unvaultState: U,
        utxo: { txid: t.utxo.txid, vout: t.utxo.vout, amount: BigInt(t.utxo.amount) }, feeSats: BigInt(t.feeSats) });
      signCount++;
      const sigBytes = signHash(V, prepared.sighash, priv);
      const sig = hex.encode(sigBytes);
      priv.fill(0); priv = null;                 // одна подпись — и ключа больше нет
      // Пол ставки — на ФАКТИЧЕСКИХ байтах: подписант не выпускает наружу
      // подпись под переходом, который не пролезет в мемпул (U-3).
      const fin = finalizeUnvaultTransition({ prepared, vaultState: V, signature: sigBytes });
      checkPresignFeeRate(t.netKey, fin.fee, parseTx(fin.raw, [BigInt(t.utxo.amount)]).vsize, 'переход (подписант)');
      // Родитель обязан сверить: он считает тот же sighash сам, и
      // finalizeUnvaultTransition откажется принять подпись под другим.
      process.send({ type: 'sig', id: m.id, sig,
                     sighash: hex.encode(prepared.sighash),
                     vault: V.p.address, unvault: U.p.address });
    } else {
      process.send({ type: 'error', id: m && m.id, message: `неизвестная команда: ${m.type}` });
    }
  } catch (e) {
    process.send({ type: 'error', id: m && m.id, message: e.message });
  }
});

// Секрет наружу не отдаётся никогда — только публичный ключ.
process.send({ type: 'ready', pub, pub33 });

// Обрыв связи с родителем = немедленное уничтожение.
process.on('disconnect', () => wipeAndExit(0));
