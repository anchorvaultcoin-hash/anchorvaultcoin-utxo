// РАУНД 4, находка R4-05: смерть или заморозка setup-signer'а не должна
// оставлять родителя ждать вечно.
//
// Раньше `child.on('exit')` только помечал `alive = false`, а ожидающие
// промисы не отклонялись никем. Значит подписант, погибший ПОСЛЕ получения
// запроса и ДО ответа (OOM-killer, SIGKILL, падение в обработчике, обрыв IPC),
// останавливал `createVault` насмерть: ни ошибки, ни возможности повторить —
// и никакого следа в логах. Тот же класс, что найденный в раунде 3 дефект
// «ответ без id» в дочернем процессе, только с другой стороны канала.
//
// Проверяется на РЕАЛЬНОМ процессе: SIGSTOP замораживает подписанта (запрос
// уходит, ответа не будет никогда), дальше — SIGKILL либо истечение потолка.
// У каждого ожидания свой сторож на 5 с: если исправление снять, тест упадёт
// по сторожу, а не повиснет.

require('../finish.js');
const { spawnSetupSigner } = require('../../src/vault/signer/setup_signer.js');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const anchorPriv = Uint8Array.from(randomBytes(32));
const TPL = {
  netKey: 'btc-regtest', level: 'TEST_FAST',
  mainPub: hex.encode(K().pub), pultPub: hex.encode(K().pub), revaultPub: hex.encode(K().pub),
  anchorPub: hex.encode(secp256k1.getPublicKey(anchorPriv, true)),
  utxo: { txid: 'ab'.repeat(32), vout: 0, amount: '20000000' }, feeSats: '3000',
};

// Сторож: любое ожидание обязано завершиться, иначе это и есть тот самый висяк.
const within = (ms, promise) => Promise.race([
  promise.then(v => ({ settled: true, value: v }), e => ({ settled: true, error: e })),
  new Promise(r => setTimeout(() => r({ settled: false }), ms)),
]);

(async () => {
  // 1. Подписант убит, пока запрос в полёте.
  {
    const s = await spawnSetupSigner();
    process.kill(s.child.pid, 'SIGSTOP');            // заморожен: ответа не будет
    const inFlight = s.signTransition(TPL);
    await new Promise(r => setTimeout(r, 100));       // запрос успел уйти в канал
    process.kill(s.child.pid, 'SIGKILL');
    const r = await within(5000, inFlight);
    say(r.settled, 'R4-05: запрос завершился, а не повис навсегда', r.settled ? '' : 'сторож 5 с: промис не завершился');
    say(r.error && r.error.code === 'DEAD', 'R4-05: причина названа — DEAD', r.error ? `${r.error.code}: ${r.error.message}` : 'ошибки нет');
    const t = await within(3000, s.terminate());
    say(t.settled && t.value && t.value.alreadyDead === true, 'terminate() на мёртвом подписанте отвечает сразу', JSON.stringify(t.value));
  }

  // 2. Подписант завис (жив, но не отвечает) — срабатывает потолок ожидания.
  {
    const s = await spawnSetupSigner();
    process.kill(s.child.pid, 'SIGSTOP');
    const r = await within(5000, s.signTransition(TPL, { timeoutMs: 400 }));
    say(r.settled && r.error && r.error.code === 'TIMEOUT', 'R4-05: зависший подписант снимается по потолку',
        r.error ? `${r.error.code}: ${r.error.message}` : 'промис не отклонён');
    process.kill(s.child.pid, 'SIGCONT');
    await within(3000, s.terminate());
  }

  // 2bis. Отправка в канал падает синхронно (EPIPE / ERR_IPC_CHANNEL_CLOSED).
  //       Это окно между проверкой `alive` и самим send: процесс успел умереть.
  //       Сбой воспроизводится ДЕТЕРМИНИРОВАННО подменой send — иначе исход
  //       зависит от того, кто успел раньше: обработчик exit или наш вызов.
  {
    const s = await spawnSetupSigner();
    s.child.send = () => { const e = new Error('channel closed'); e.code = 'ERR_IPC_CHANNEL_CLOSED'; throw e; };
    const r = await within(5000, s.signTransition(TPL));
    say(r.settled && r.error && r.error.name === 'SignerError' && r.error.code === 'IPC_FAILED',
        'P-15: сбой отправки — типизированный SignerError/IPC_FAILED, не сырая ошибка канала',
        r.error ? `${r.error.name}/${r.error.code}` : 'не отклонён');
    say(s.pending.size === 0, 'P-15: запись о запросе не осталась в pending', `pending=${s.pending.size}`);
    await within(4000, s.terminate());
  }
  // И реалистичный вариант того же: канал закрыт по-настоящему. Здесь исход
  // допускает оба кода — процесс мог успеть завершиться раньше отправки.
  {
    const s = await spawnSetupSigner();
    s.child.disconnect();
    const r = await within(5000, s.signTransition(TPL));
    say(r.settled && r.error && ['IPC_FAILED', 'DEAD'].includes(r.error.code),
        'P-15: реально закрытый канал — запрос завершается, а не висит', r.error ? `${r.error.code}` : 'не отклонён');
    await within(4000, s.terminate());
  }

  // 3. Контроль: живой подписант по-прежнему отвечает штатно (потолок не мешает).
  {
    const s = await spawnSetupSigner();
    const r = await within(5000, s.signTransition(TPL));
    say(r.settled && r.value && typeof r.value.sig === 'string' && r.value.sig.length === 128,
        'контроль: живой подписант отвечает подписью', r.error ? `${r.error.code}: ${r.error.message}` : '');
    say(!!r.value && schnorr.verify(hex.decode(r.value.sig), hex.decode(r.value.sighash), hex.decode(s.pub)),
        'контроль: подпись проходит проверку под его же sighash');
    await s.terminate();
  }

  // 4. Телефон: таймеры браузера — числа, методов у них нет. Просьба о завершении обязана дойти и там,
  //    а зависший подписант — быть убит.
  {
    const real = global.setTimeout; global.setTimeout = (...x) => Number(real(...x));
    try {
      const s = await spawnSetupSigner();
      const r = await within(5000, s.signTransition(TPL)), end = await within(5000, s.terminate());
      say(r.settled && r.value && end.settled && !end.error && end.value.exitCode === 0 && s.alive === false,
          'таймеры-числа (телефон): подпись есть, подписант завершился сам', `${r.error || ''} ${end.error || JSON.stringify(end.value)}`);
      const f = await spawnSetupSigner(); f.child.kill('SIGSTOP');
      const dead = await within(6000, f.terminate());
      say(dead.settled && !dead.error && f.alive === false, 'таймеры-числа: зависший подписант убит через 3 с', `${dead.error || JSON.stringify(dead.value)}`);
    } finally { global.setTimeout = real; }
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
