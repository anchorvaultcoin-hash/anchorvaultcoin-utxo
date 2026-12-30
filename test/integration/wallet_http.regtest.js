// СКВОЗНАЯ ПРОВЕРКА ПО НАСТОЯЩЕМУ HTTP: страница → мост → узел → цепь.
//
// Остальные интеграционные тесты зовут обработчики моста НАПРЯМУЮ. Это удобно,
// но мимо целого слоя: маршрутизации, разбора тела, проверки источника запроса,
// заголовков и кодов ответа. Ошибка в этом слое (незарегистрированный маршрут,
// слишком строгая проверка заголовков, тело, которое не доходит) не видна ни
// одному из тех тестов — зато видна человеку сразу же, как «пульт не работает».
//
// Здесь всё идёт так, как ходит браузер: fetch с Origin и Content-Type, ответы
// разбираются как JSON, а в конце перевод ищется в мемпуле узла.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const rpcUrl = RPC.replace('://', `://${AUTH}@`);

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-http-'));
  const PASS = 'пароль для сквозного прогона';
  const { createWallet, openWallet } = require('../../src/vault/wallet/embedded.js');
  const made = createWallet({ dir, netKey: NETKEY, password: PASS });
  const wallet = openWallet({ dir, password: PASS });

  // Каталог кошелька мосту нужен не только ради ключей: в нём лежит журнал
  // исходящих, без которого он отказывается двигать деньги.
  process.env.AV_WALLET_DIR = dir;
  process.env.AV_PULT_RPC = rpcUrl;
  process.argv.push('--allow-send');
  const bridge = require('../../scripts/pult_bridge.js');
  bridge.attachWallet(wallet);

  await new Promise(r => bridge.server.listen(0, '127.0.0.1', r));
  const port = bridge.server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  // Ровно те заголовки, которые ставит браузер на своей же странице.
  const call = async (p, body) => {
    const r = await fetch(origin + p, body === undefined ? { headers: { Origin: origin } } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify(body),
    });
    let j = null; try { j = await r.json(); } catch { j = null; }
    return { status: r.status, body: j };
  };

  console.log('══ пульт и состояние кошелька ══\n');
  {
    const page = await fetch(origin + '/pulse_test_utxo.html');
    say(page.status === 200, 'мост отдаёт страницу пульта');
    const st = await call('/wallet');
    say(st.status === 200 && st.body.ok && st.body.address === made.address,
        'GET /wallet по HTTP отвечает и знает адрес кошелька', st.body && st.body.address);
    say(st.body.chainSource === true && st.body.allowSend === true, 'узел задан, переводы разрешены');
  }

  console.log('\n══ деньги приходят и видны ══\n');
  const DEST = await node('getnewaddress', [], true);
  await node('sendtoaddress', [made.address, 0.5], true);
  await node('generatetoaddress', [1, DEST], true);
  {
    const b = await call('/wallet/balance', {});
    say(b.status === 200 && b.body && b.body.total === '50000000', 'баланс по HTTP сходится',
        `статус ${b.status}, ${JSON.stringify(b.body).slice(0, 160)}`);
  }

  console.log('\n══ подготовка и отправка по HTTP ══\n');
  let prepared = null;
  {
    const p = await call('/wallet/prepare', { toAddress: DEST, amount: '0.05', feeRate: 4 });
    say(p.status === 200 && p.body && p.body.ok && /^[0-9a-f]{64}$/.test(p.body.txid || ''), 'перевод подготовлен',
        `статус ${p.status}, ${JSON.stringify(p.body).slice(0, 160)}`);
    say(!!p.body && p.body.sent === '5000000', 'сумма в ответе та, что просили', p.body && p.body.sent);
    say(!!p.body && Array.isArray(p.body.outputs) && p.body.outputs.some(o => o.address === DEST),
        'получатель есть среди выходов, разобранных ИЗ БАЙТОВ');
    prepared = p.body;
    const inMempool = await node('getmempoolentry', [p.body.txid]).then(() => true).catch(() => false);
    say(!inMempool, 'подготовка ничего не опубликовала');
  }
  {
    const s = await call('/wallet/send', { raw: prepared.raw });
    say(s.status === 200 && s.body.ok && s.body.txid === prepared.txid, 'отправка вернула тот же txid', s.body && s.body.txid);
    const entry = await node('getmempoolentry', [prepared.txid]).catch(() => null);
    say(!!entry, 'перевод лежит в мемпуле узла — деньги действительно пошли');
    const again = await call('/wallet/send', { raw: prepared.raw });
    say(again.status >= 400 && again.body.code === 'UNKNOWN_TX',
        'те же байты второй раз мост не отправляет', again.body && again.body.code);
  }

  console.log('\n══ чужая страница и мусор ══\n');
  {
    const foreign = await fetch(origin + '/wallet/balance', {
      // В заголовок HTTP можно класть только латиницу: кириллица роняет сам fetch.
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    });
    say(foreign.status === 403, 'запрос с чужого origin отвергается', String(foreign.status));
    const badType = await fetch(origin + '/wallet/balance', {
      method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: origin }, body: '{}',
    });
    say(badType.status >= 400, 'тело не-JSON не принимается', String(badType.status));
    const secret = await call('/wallet/prepare', { toAddress: DEST, amount: '0.01', passphrase: 'x' });
    say(secret.status >= 400 && secret.body.code === 'SECRET_REJECTED',
        'поле, похожее на секрет, не проходит и по HTTP', secret.body && secret.body.code);
  }

  await new Promise(r => bridge.server.close(r));
  wallet.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
