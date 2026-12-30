// КАЖДЫЙ БИТ ТРАНЗАКЦИИ — ПРОТИВ РАЗБОРА САМОГО УЗЛА.
//
// Пульт показывает человеку то, что вернул НАШ разборщик байтов. Если он в
// чём-то расходится с сетью — человек видит одно, а уходит другое. Проверять
// это на согласии с самим собой бессмысленно, поэтому здесь второй разборщик
// настоящий: `decoderawtransaction` биткоин-узла.
//
// Берётся подписанная транзакция и перебираются ВСЕ её биты. Для каждого
// изменения:
//   * наш разборщик обязан либо разобрать, либо дать ParseError — не упасть;
//   * если разобрали ОБА, их ответы обязаны совпасть до байта: тот же txid,
//     те же суммы выходов, те же скрипты;
//   * если узел отверг, а мы разобрали — это расхождение, и человеку мы
//     показали бы то, чего сеть не примет.
//
// Запуск: ./scripts/with_regtest.sh test/differential/tx_bits.regtest.js

require('../finish.js');
const { parseTx, ParseError } = require('../../src/vault/tx_parser/parse.js');
const { walletFromMnemonic } = require('../../src/vault/wallet/embedded.js');
const { hex } = require('@scure/base');
const btc = require('@scure/btc-signer');

const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

(async () => {
  const M = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal will';
  const w = walletFromMnemonic({ mnemonic: M, netKey: NETKEY });
  const k = [...w.knownScripts(2).values()].find(x => x.chain === 0 && x.index === 0);
  const dest = await node('getnewaddress', [], true);
  const utxos = [{ txid: 'ab'.repeat(32), vout: 0, amount: 5_000_000n,
                   script: k.script, address: k.address, path: k.path }];
  const p = await w.prepareSend({ utxos, toAddress: dest, amount: '0.02', feeRate: 4 });

  const base = Buffer.from(p.raw, 'hex');
  console.log(`транзакция: ${base.length} байт, проверяется ${base.length * 8} изменений (каждый бит)\n`);

  const problems = [];
  let bothOk = 0, bothNo = 0, weNoNodeYes = 0, weYesNodeNo = 0, hugeSkipped = 0;
  const t0 = Date.now();
  for (let i = 0; i < base.length; i++) {
    for (let bit = 0; bit < 8; bit++) {
      const buf = Buffer.from(base); buf[i] ^= (1 << bit);
      const raw = buf.toString('hex');
      const where = `байт ${i}, бит ${bit}`;

      let mine = null, mineErr = null;
      try { mine = parseTx(raw); }
      catch (e) {
        if (!(e instanceof ParseError)) { problems.push(`${where}: наш разбор упал НЕ ParseError — ${e.name}: ${String(e.message).slice(0, 50)}`); continue; }
        mineErr = e.code;
      }

      let theirs = null;
      try { theirs = await node('decoderawtransaction', [raw]); } catch { theirs = null; }

      if (mineErr && !theirs) { bothNo++; continue; }
      if (mineErr && theirs) { weNoNodeYes++; continue; }      // мы строже узла — это безопасно
      if (!mineErr && !theirs) {
        weYesNodeNo++;
        problems.push(`${where}: МЫ разобрали, а узел отверг — показали бы то, чего сеть не примет`);
        continue;
      }
      // разобрали оба: сверяем ВСЁ, что показываем человеку и на чём считаем
      bothOk++;
      // txid считается из байтов нашей библиотекой — сверяем с узлом
      let ourTxid = null;
      try { ourTxid = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).id; } catch { ourTxid = null; }
      if (ourTxid !== theirs.txid) { problems.push(`${where}: разные txid — ${ourTxid} против ${theirs.txid}`); continue; }
      // vsize — по нему считается КОМИССИЯ: расхождение значит неверную ставку
      if (Number(mine.vsize) !== Number(theirs.vsize))
        { problems.push(`${where}: разный размер — ${mine.vsize} против ${theirs.vsize} вБ`); continue; }
      if (Number(mine.version) !== Number(theirs.version))
        { problems.push(`${where}: разная версия — ${mine.version} против ${theirs.version}`); continue; }
      if (Number(mine.locktime) !== Number(theirs.locktime))
        { problems.push(`${where}: разное время блокировки`); continue; }
      if (mine.inputs.length !== theirs.vin.length) { problems.push(`${where}: разное число входов`); continue; }
      for (let n = 0; n < mine.inputs.length; n++) {
        const a = mine.inputs[n], b = theirs.vin[n];
        // ВНИМАНИЕ: у разбора есть и `index` (номер входа в транзакции), и
        // `vout` (номер выхода, на который вход ссылается). Сравнивать надо
        // второй — на первом эта проверка молча сравнивала бы ноль с номером.
        if (String(a.txid).toLowerCase() !== String(b.txid).toLowerCase() || Number(a.vout) !== Number(b.vout)) {
          problems.push(`${where}: вход ${n} указывает на другую монету`); break;
        }
      }
      if (mine.outputs.length !== theirs.vout.length) { problems.push(`${where}: разное число выходов`); continue; }
      for (let o = 0; o < mine.outputs.length; o++) {
        const a = mine.outputs[o], b = theirs.vout[o];
        // Узел отдаёт сумму JSON-числом в монетах. Для сумм больше, чем вообще
        // существует монет (а переворот старшего бита даёт миллиарды биткоинов),
        // такое число уже не точно — не потому что кто-то ошибся, а потому что
        // столько в double не помещается. Сверяем там, где узел точен; наш
        // разбор читает байты целыми числами и не округляет нигде.
        const bSats = BigInt(Math.round(Number(b.value) * 1e8));
        if (BigInt(a.amount) > 2100000000000000n || bSats > 2100000000000000n) { hugeSkipped++; continue; }
        if (BigInt(a.amount) !== bSats) { problems.push(`${where}: выход ${o} — сумма ${a.amount} против ${bSats}`); break; }
        if (String(a.script).toLowerCase() !== String(b.scriptPubKey.hex).toLowerCase()) {
          problems.push(`${where}: выход ${o} — разный скрипт`); break;
        }
      }
    }
  }

  console.log(`изменений: ${base.length * 8}, за ${((Date.now() - t0) / 1000).toFixed(1)} с`);
  console.log(`  разобрали оба и СОШЛИСЬ: ${bothOk}`);
  console.log(`  отвергли оба: ${bothNo}`);
  console.log(`  мы отвергли, узел принял (мы строже — это безопасно): ${weNoNodeYes}`);
  console.log(`  мы приняли, узел отверг: ${weYesNodeNo}`);
  console.log(`  сумм вне точности JSON узла (больше всех существующих монет): ${hugeSkipped}`);
  if (problems.length) {
    console.log(`\nПРОБЛЕМЫ (${problems.length}):`);
    for (const x of problems.slice(0, 15)) console.log('  ' + x);
    process.exit(1);
  }
  console.log('\nрасхождений с узлом нет ни на одном бите');
  process.exit(0);
})().catch(e => { console.error('прогон упал:', e); process.exit(2); });
