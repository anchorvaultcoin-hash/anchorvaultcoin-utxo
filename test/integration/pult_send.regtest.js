// ПРОСТОЙ ПЕРЕВОД BTC/LTC ИЗ ПУЛЬТА — тот же раздел, что и переводы эфира.
//
// Ключей у моста нет и быть не должно. Поэтому перевод собирает и подписывает
// КОШЕЛЁК УЗЛА пользователя (его собственный bitcoind), а мост только просит и
// возвращает готовые байты. Между «подготовить» и «отправить» стоит показ
// человеку того, что РЕАЛЬНО уйдёт в сеть — разобранного из байтов, а не из
// полей формы.
//
// Проверяется:
//   * без флага --allow-send переводы выключены вовсе;
//   * подготовка ничего не публикует: транзакции в мемпуле нет;
//   * сумма, получатель и комиссия в ответе сходятся с байтами;
//   * адрес чужой сети отвергается ДО подписи;
//   * отправка публикует ровно те байты, которые показали.

// Адрес узла больше НЕ приходит в теле запроса: это был SSRF — страница
// называла любой адрес, и мост туда шёл. Теперь он берётся из конфигурации
// моста, поэтому тест задаёт его так же, как это делает запуск с --rpc.
require('../finish.js');
const RPC_ENV = (process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`)
  .replace('://', `://${process.env.AV_RPC_AUTH || 'av:avtest'}@`);
process.env.AV_PULT_RPC = RPC_ENV;
const { routes } = require('../../scripts/pult_bridge.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const rpcUrl = RPC.replace('://', `://${AUTH}@`);
const NETKEY = 'btc-regtest';

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

(async () => {
  const dest = await node('getnewaddress', [], true);

  console.log('══ выключено по умолчанию ══\n');
  {
    // Модуль уже загружен без --allow-send: любая денежная ручка обязана отказать.
    let e = null;
    try { await routes['POST /prepare-send']({ netKey: NETKEY, toAddress: dest, amount: 0.001 }); } catch (x) { e = x; }
    say(e && e.code === 'SEND_DISABLED', 'без флага --allow-send перевод не готовится', e && e.code);
    let e2 = null;
    try { await routes['POST /broadcast']({ netKey: NETKEY, raw: '00' }); } catch (x) { e2 = x; }
    say(e2 && e2.code === 'SEND_DISABLED', 'и не отправляется', e2 && e2.code);
  }

  // Дальше — как если бы мост запустили с флагом.
  process.argv.push('--allow-send');
  delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
  const sendable = require('../../scripts/pult_bridge.js').routes;

  console.log('\n══ подготовка перевода: подписано, но НЕ отправлено ══\n');
  const AMOUNT = 0.05;
  const p = await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: dest, amount: AMOUNT });
  say(p.ok && /^[0-9a-f]{64}$/.test(p.txid), 'перевод собран и подписан кошельком узла', p.txid.slice(0, 16) + '…');
  say(p.sent === String(Math.round(AMOUNT * 1e8)), 'сумма получателю сходится с запрошенной', `${p.sent} сат`);
  say(p.toAddress === dest && p.outputs.some(o => o.address === dest), 'получатель в байтах тот же, что просили');
  say(Number(p.fee) > 0 && Number(p.fee) < 100000, 'комиссия посчитана узлом и разумна', `${p.fee} сат`);
  {
    let inMempool = false;
    try { await node('getmempoolentry', [p.txid]); inMempool = true; } catch {}
    say(!inMempool, 'подготовка НИЧЕГО не опубликовала — в мемпуле перевода нет');
  }
  {
    // Байты обязаны разбираться тем же модулем, что и всё остальное.
    const d = await sendable['POST /decode']({ raw: p.raw, netKey: NETKEY });
    say(d.txid === p.txid && d.outputs.some(o => o.address === dest && o.amount === p.sent),
        'разбор байтов даёт того же получателя и ту же сумму');
  }

  console.log('\n══ чужая сеть и мусор отвергаются до подписи ══\n');
  {
    let e = null;
    try { await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount: 0.01 }); } catch (x) { e = x; }
    say(e && e.code === 'WRONG_NETWORK', 'адрес майнета в regtest отвергнут', e && e.code);
    let e2 = null;
    try { await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: dest, amount: -1 }); } catch (x) { e2 = x; }
    say(e2 && e2.code === 'BAD_AMOUNT', 'отрицательная сумма отвергнута', e2 && e2.code);
    let e3 = null;
    try { await sendable['POST /prepare-send']({ netKey: 'btc-mainnet', toAddress: dest, amount: 0.01 }); } catch (x) { e3 = x; }
    say(e3 && e3.code === 'MAINNET_BLOCKED', 'боевая сеть закрыта и здесь', e3 && e3.code);
  }

  console.log('\n══ сумма и адрес разбираются так же строго, как у встроенного кошелька ══\n');
  {
    // Класс «одно правило, два пути». Встроенный кошелёк разбирает сумму
    // строкой, точно до сатоши, и собирает адрес обратно, сверяя с набранным.
    // Здесь раньше стоял Number() и разбор без обратной сборки.
    const bad = async (amount) => {
      try { await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: dest, amount }); return null; }
      catch (e) { return e.code; }
    };
    say(await bad('1e-7') === 'BAD_AMOUNT', 'запись через степень десятки не принимается', '1e-7');
    say(await bad('0.000000001') === 'BAD_AMOUNT', 'девять знаков после точки не принимаются');
    say(await bad('0,05') === 'BAD_AMOUNT', 'запятая вместо точки не принимается');
    say(await bad(' 0.05 ') !== 'BAD_AMOUNT', 'пробелы по краям — не повод отказать');
    // Точность: запрошенное уходит до сатоши, а не «примерно столько же».
    const exact = await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: dest, amount: '0.10000001' });
    say(exact.sent === '10000001', 'сумма уходит РОВНО запрошенная, до сатоши', `${exact.sent} сат`);
    // Адрес ЗАГЛАВНЫМИ по BIP-173 ДОПУСТИМ, и именно так его пишут QR-коды
    // (в алфавитно-цифровом режиме QR заглавные дают код меньшего размера).
    // Раньше он отвергался как «чужая сеть» — неверное объяснение верного
    // адреса. Проверяется не код ответа, а РЕЗУЛЬТАТ на настоящем узле: деньги
    // должны уйти на ТОТ ЖЕ адрес в его канонической записи.
    const upper = await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: dest.toUpperCase(), amount: '0.01' });
    say(upper.toAddress === dest && upper.outputs.some(o => o.address === dest),
        'адрес ЗАГЛАВНЫМИ принят, и узел строит перевод на ТОТ ЖЕ адрес',
        `${upper.toAddress === dest ? 'адрес канонический' : upper.toAddress}, выходов ${upper.outputs.length}`);
    say(upper.sent === '1000000', 'сумма при заглавном адресе та же, до сатоши', `${upper.sent} сат`);
    // Пробелы по краям — тоже верный адрес: его так скопировали.
    const padded = await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: `  ${dest} `, amount: '0.01' });
    say(padded.toAddress === dest, 'адрес с пробелами по краям принят', String(padded.toAddress) === dest ? 'да' : String(padded.toAddress));
    // СМЕШАННЫЙ регистр остаётся запрещённым: BIP-173 требует отвергать, иначе
    // контрольная сумма перестаёт защищать от опечатки.
    let mixed = null;
    try {
      const m = dest.slice(0, 6).toUpperCase() + dest.slice(6);
      await sendable['POST /prepare-send']({ netKey: NETKEY, toAddress: m, amount: '0.01' });
    } catch (e) { mixed = e.code; }
    say(mixed === 'WRONG_NETWORK', 'адрес СМЕШАННЫМ регистром отвергнут (BIP-173)', String(mixed));
  }

  console.log('\n══ отправка: в сеть уходят ИМЕННО показанные байты ══\n');
  {
    const r = await sendable['POST /broadcast']({ netKey: NETKEY, raw: p.raw });
    say(r.txid === p.txid, 'узел подтвердил тот же txid, что показывали человеку', r.txid.slice(0, 16) + '…');
    const entry = await node('getmempoolentry', [p.txid]).catch(() => null);
    say(!!entry, 'перевод в мемпуле узла');
    let e = null;
    try { await sendable['POST /broadcast']({ netKey: NETKEY, raw: 'нехекс' }); } catch (x) { e = x; }
    say(e && e.code === 'BAD_TX', 'мусор вместо транзакции отвергается', e && e.code);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
