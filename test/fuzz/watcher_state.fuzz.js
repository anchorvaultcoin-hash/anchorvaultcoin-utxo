// ПРЕДФИНАЛЬНЫЙ ПРОХОД, §23: фаззинг ПОСЛЕДОВАТЕЛЬНОСТЕЙ состояний сторожа.
//
// Отдельные функции проверяются юнит-тестами, но сторож живёт в цикле: узлы
// меняют ответы между обходами, врут по-разному, пропадают и возвращаются, пул
// выходов на комиссию пустеет. Здесь генерируются СЛЕДОВАТЕЛЬНОСТИ таких
// обходов и проверяются инварианты, которые обязаны держаться в любой из них:
//
//   1. из watchOnce наружу выходит только WatcherError (или отчёт), а не
//      случайное исключение чужой библиотеки;
//   2. вердикт — всегда из известного набора;
//   3. отмена уровня публикуется ТОЛЬКО если у уровня она есть;
//   4. выход на комиссию расходуется НЕ БОЛЬШЕ, чем было реальных публикаций
//      ребёнка (P-05: ложная тревога не должна съедать пул);
//   5. обход всегда завершается (нет зависаний по времени).
//
// Генератор детерминирован: сид фиксирован, поэтому падение воспроизводится.

require('../finish.js');
const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { watchOnce, rotatingFeeSource, WatcherError } = require('../../src/vault/watcher/watcher.js');

const N = Number(process.argv[2] || 200);
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
const levels = bundle.presigned.chain.levels;
const own = { main: bundle.keys.main, pult: bundle.keys.pult, revault: bundle.keys.revault };
const VERDICTS = new Set(['OK', 'NO_EVIDENCE', 'PUBLISH_FAILED', 'PUBLISH_UNCONFIRMED', 'NODE_DOWN',
                          'BAD_NODE_REPLY', 'NODE_NO_PACKAGE_RELAY']);

// Детерминированный генератор (xorshift32): один сид — один и тот же прогон.
let seed = 0x9e3779b9;
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 0x100000000; };
const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];

const txidOf = raw => btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;

// Узел с заданным «характером».
function makeNode(kind, log) {
  return async (m, p = []) => {
    if (kind === 'down') throw new Error('ECONNREFUSED');
    if (m === 'help') return kind === 'packages' ? 'submitpackage "package"' : 'help: unknown command: submitpackage';
    if (m === 'getmempoolentry') {
      if (kind === 'liar-mempool') return { vsize: 100, fees: { base: 0.00001 } };
      throw new Error('Transaction not in mempool');
    }
    if (m === 'getrawtransaction') throw new Error('No such transaction');
    if (m === 'gettxout') {
      if (kind === 'garbage') return 'oops';
      const isUnvault = levels.some(L => p[0] === L.transition.txid && p[1] === 0);
      const isVault = levels.some(L => p[0] === L.from.txid && p[1] === L.from.vout);
      if (kind === 'liar-unvaulted') return isUnvault ? { confirmations: 2, value: 0.0006 } : null;
      if (kind === 'idle') return isVault ? { confirmations: 5, value: 0.0007 } : null;
      if (kind === 'passed') return null;
      if (kind === 'unvaulted') return isUnvault ? { confirmations: 2, value: 0.0006 } : null;
      return null;
    }
    if (m === 'sendrawtransaction') {
      log.push(p[0]);
      if (kind === 'reject-all') throw new Error('bad-txns-inputs-missingorspent');
      if (kind === 'reject-fee') throw new Error('min relay fee not met');
      return txidOf(p[0]);
    }
    if (m === 'submitpackage') { log.push('pkg-child'); return { 'tx-results': {} }; }
    throw new Error(`узел-макет не знает ${m}`);
  };
}

const KINDS = ['idle', 'unvaulted', 'passed', 'liar-unvaulted', 'liar-mempool', 'garbage', 'down', 'reject-all', 'reject-fee', 'packages'];
let runs = 0, fails = [];
const cancelRaws = new Set(levels.filter(L => L.cancel).map(L => L.cancel.raw));

(async () => {
  for (let i = 0; i < N; i++) {
    const sweeps = 1 + Math.floor(rnd() * 4);
    const nodes = 1 + Math.floor(rnd() * 3);
    const pool = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, k) => {
      const priv = Uint8Array.from(randomBytes(32));
      return { txid: (k + 33).toString(16).padStart(2, '0').repeat(32), vout: 0, amount: 200_000n, priv };
    });
    const src = rotatingFeeSource(async (spent) => pool.find(u => !spent.has(`${u.txid}:${u.vout}`)) || null);
    const withFee = rnd() < 0.7;
    const log = [];
    let childSends = 0;
    for (let sw = 0; sw < sweeps; sw++) {
      const rpcs = Array.from({ length: nodes }, () => makeNode(pick(KINDS), log));
      const t0 = Date.now();
      let r = null, err = null;
      try {
        r = await watchOnce({ rpcs, bundle, notes: {}, ownerKeys: own,
                              feeSource: withFee ? src : null, bumpFeeSats: 20_000n });
      } catch (e) { err = e; }
      const ms = Date.now() - t0;
      runs++;
      if (ms > 5000) fails.push(`обход занял ${ms} мс (итерация ${i})`);
      if (err && !(err instanceof WatcherError))
        fails.push(`наружу вышло ${err.name}/${err.code || '—'}: ${String(err.message).slice(0, 60)} (итерация ${i})`);
      if (r && !VERDICTS.has(r.verdict)) fails.push(`неизвестный вердикт ${r.verdict} (итерация ${i})`);
      if (r) for (const row of r.report) {
        const L = levels.find(x => x.index === row.level);
        if (!L.cancel && /cancel-published/.test(row.action))
          fails.push(`опубликована отмена у уровня без отмены (итерация ${i})`);
      }
    }
    // Инвариант P-05: израсходованных выходов не больше, чем реально ушедших детей.
    // Ребёнок мог уйти и отдельной транзакцией, и внутри пакета — считаем оба пути.
    const childrenSent = log.filter(raw => typeof raw === 'string' && (raw === 'pkg-child' || !cancelRaws.has(raw))).length;
    if (withFee && src.spentSet.size > childrenSent)
      fails.push(`израсходовано ${src.spentSet.size} выходов при ${childrenSent} отправленных детях (итерация ${i})`);
  }

  console.log(`обходов: ${runs}, итераций: ${N}`);
  if (fails.length) {
    console.log(`\nНАРУШЕНИЯ (${fails.length}):`);
    for (const f of fails.slice(0, 10)) console.log('  ' + f);
    process.exit(1);
  }
  console.log('Проблем не найдено.');
  process.exit(0);
})().catch(e => { console.error('ФАТАЛЬНО:', e); process.exit(2); });
