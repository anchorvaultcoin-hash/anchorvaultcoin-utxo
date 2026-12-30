// ФАЗЗЕР ВСТРОЕННОГО КОШЕЛЬКА.
//
// Детерминированный (фиксированный сид): случайные наборы монет, суммы, ставки
// комиссии, сети. Проверяются не «упало/не упало», а ИНВАРИАНТЫ — то, что
// обязано выполняться при ЛЮБОМ входе:
//
//   1. наружу выходит только WalletError (контракт модуля), не сырое исключение;
//   2. если перевод собран — входы равны выходам плюс комиссия, до сатоши;
//   3. получателю уходит ровно запрошенное (или всё, если sendAll);
//   4. комиссия в пределах жёстких потолков и не ниже запрошенной ставки;
//   5. каждый выход, кроме получателя, принадлежит кошельку;
//   6. ни один выход не ниже порога пыли ЭТОЙ сети;
//   7. потраченные монеты — только из переданного набора, каждая не дважды;
//   8. «занятая» монета (её уже тратит другая транзакция — узел отвечает на
//      gettxout пустотой) НИКОГДА не попадает во входы: кошелёк обязан собрать
//      перевод из остальных или отказать понятным кодом;
//   9. если занятых монет нет, сверка с узлом не меняет НИ ОДНОГО решения:
//      те же входы, те же выходы, та же комиссия и тот же txid. Сами байты
//      сравнивать нельзя: подпись Шнорра берёт случайность, и две сборки одной
//      и той же траты дают разные подписи при одном txid.
//
// Запуск: node test/fuzz/wallet.fuzz.js [итераций] [сид]

require('../finish.js');
const { walletFromMnemonic, btcToSats, WalletError } = require('../../src/vault/wallet/embedded.js');
const { parseTx } = require('../../src/vault/tx_parser/parse.js');
const { dustThresholdFor, checkFee, HARD } = require('../../src/vault/covenant/transitions.js');
const { hex } = require('@scure/base');

const N = Number(process.argv[2] || 400);
let seed = Number(process.argv[3] || 20260925);
// xorshift32: одинаковый прогон при одном сиде — падение можно воспроизвести.
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const M = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal will';
const OTHER = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NETS = ['btc-regtest', 'btc-signet', 'ltc-regtest', 'ltc-testnet4'];

const wallets = new Map(), dests = new Map();
for (const n of NETS) {
  wallets.set(n, walletFromMnemonic({ mnemonic: M, netKey: n }));
  dests.set(n, walletFromMnemonic({ mnemonic: OTHER, netKey: n }).receiveAddress(int(0, 3)));
}

let built = 0, refused = 0;
const refusals = new Map();
const problems = [];
const note = (i, what, detail) => problems.push(`итерация ${i}: ${what}${detail ? ' — ' + detail : ''}`);

(async () => {
  for (let i = 0; i < N; i++) {
    const netKey = pick(NETS);
    const w = wallets.get(netKey), dest = dests.get(netKey);
    const keys = [...w.knownScripts(12).values()];

    // набор монет: от одной до восьми, суммы от пыли до целого биткоина
    const utxos = [];
    for (let k = 0, n = int(1, 8); k < n; k++) {
      const key = pick(keys);
      const amount = BigInt(pick([int(200, 1000), int(1000, 50_000), int(50_000, 3_000_000), int(3_000_000, 100_000_000)]));
      utxos.push({ txid: hex.encode(Uint8Array.from({ length: 32 }, () => int(0, 255))), vout: int(0, 3),
                   amount, script: key.script, address: key.address, path: key.path });
    }
    const total = utxos.reduce((s, u) => s + u.amount, 0n);
    const sendAll = rnd() < 0.2;
    // сумма: иногда заведомо больше баланса, иногда пыль, иногда разумная
    const amountSats = pick([
      total / BigInt(int(2, 6)), total + BigInt(int(1, 1000)), BigInt(int(1, 400)),
      total - BigInt(int(1, 2000)), BigInt(int(1000, 5_000_000)),
    ]);
    const amount = (Number(amountSats) / 1e8).toFixed(8);
    const feeRate = pick([0.5, 1, 2, 3, 5, 12, 40, 120, 700, 3000]);

    // Половина прогонов идёт через сверку с узлом, и часть монет при этом
    // «занята»: их уже тратит другая транзакция (чаще всего предыдущий перевод
    // этого же кошелька, ещё не попавший в блок). Узел отвечает на такую монету
    // пустотой — как настоящий bitcoind с include_mempool.
    const withNode = rnd() < 0.5;
    const busy = new Set();
    if (withNode) for (const u of utxos) if (rnd() < 0.3) busy.add(`${u.txid}:${u.vout}`);
    const rpc = !withNode ? null : async (m, a) => {
      if (m !== 'gettxout') throw new Error('фаззер: неожиданный вызов ' + m);
      const key = `${a[0]}:${a[1]}`;
      if (busy.has(key)) return null;
      const u = utxos.find(x => `${x.txid}:${x.vout}` === key);
      if (!u) return null;
      return { value: Number(u.amount) / 1e8, scriptPubKey: { hex: hex.encode(u.script) }, confirmations: 3 };
    };

    let p = null;
    try {
      p = await w.prepareSend({ utxos, toAddress: dest, amount, feeRate, sendAll, rpc, verifyInputs: withNode });
    } catch (e) {
      if (!(e instanceof WalletError)) { note(i, 'наружу вышла НЕ WalletError', `${e.name}: ${e.message}`); continue; }
      refused++; refusals.set(e.code, (refusals.get(e.code) || 0) + 1);
      continue;
    }
    built++;

    // (8) занятая монета во входах — это подпись, которую сеть отвергнет.
    for (const x of p.inputs)
      if (busy.has(x.outpoint)) note(i, 'во входах ЗАНЯТАЯ монета', x.outpoint);

    // (9) сверка с узлом, которому нечего возразить, результат не меняет.
    if (withNode && busy.size === 0) {
      let plain = null;
      try { plain = await w.prepareSend({ utxos, toAddress: dest, amount, feeRate, sendAll }); } catch { plain = null; }
      if (plain && (plain.txid !== p.txid || plain.fee !== p.fee
                    || plain.inputs.map(x => x.outpoint).join() !== p.inputs.map(x => x.outpoint).join()))
        note(i, 'сверка с узлом изменила решение', `txid ${plain.txid.slice(0, 12)} против ${p.txid.slice(0, 12)}`);
    }

    // ── инварианты собранного перевода ──
    const spent = p.inputs.map(x => x.outpoint);
    if (new Set(spent).size !== spent.length) note(i, 'один и тот же вход использован дважды');
    const available = new Set(utxos.map(u => `${u.txid}:${u.vout}`));
    for (const o of spent) if (!available.has(o)) note(i, 'потрачена монета, которой не давали', o);

    const inSum = p.inputs.reduce((s, x) => s + BigInt(x.amount), 0n);
    const outSum = p.outputs.reduce((s, o) => s + BigInt(o.amount), 0n);
    if (inSum !== outSum + BigInt(p.fee)) note(i, 'баланс не сходится', `входы ${inSum}, выходы ${outSum}, комиссия ${p.fee}`);

    const toDest = p.outputs.filter(o => o.address === dest);
    if (toDest.length !== 1) note(i, `выходов получателю ${toDest.length}, должен быть один`);
    else if (!sendAll && toDest[0].amount !== String(btcToSats(amount)))
      note(i, 'получателю ушло не запрошенное', `${toDest[0].amount} вместо ${btcToSats(amount)}`);

    for (const o of p.outputs) {
      if (o.address !== dest && !o.mine) note(i, 'выход не получателю и не наш', o.address || o.script);
      const dust = dustThresholdFor(hex.decode(o.script), netKey);
      if (BigInt(o.amount) < dust) note(i, 'выход ниже порога пыли', `${o.amount} < ${dust} (${netKey})`);
    }

    try { checkFee(BigInt(p.fee), inSum); }
    catch (e) { note(i, 'комиссия прошла мимо жёсткого потолка', `${p.fee} при входах ${inSum}: ${e.message}`); }

    const parsed = parseTx(p.raw, p.inputs.map(x => BigInt(x.amount)));
    if (String(parsed.fee) !== p.fee) note(i, 'комиссия в байтах не та', `${parsed.fee} против ${p.fee}`);
    if (Number(p.fee) < Math.floor(parsed.vsize * feeRate)) note(i, 'комиссия ниже запрошенной ставки', `${p.fee} при ${parsed.vsize} вБ × ${feeRate}`);
    if (BigInt(p.fee) > HARD.MAX_FEE_SATS) note(i, 'комиссия выше абсолютного потолка', p.fee);
  }

  console.log(`фаззер кошелька: ${N} итераций, собрано ${built}, штатных отказов ${refused}`);
  console.log('отказы по кодам:', [...refusals.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', ') || '—');
  if (problems.length) {
    console.log(`\nПРОБЛЕМЫ (${problems.length}):`);
    for (const p of problems.slice(0, 20)) console.log('  ' + p);
    process.exit(1);
  }
  console.log('проблем не найдено');
  process.exit(0);
})().catch(e => { console.error('фаззер упал:', e); process.exit(2); });
