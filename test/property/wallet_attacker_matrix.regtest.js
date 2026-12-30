// МАТРИЦА АТАКУЮЩИХ ДЛЯ КОШЕЛЬКА И МОСТА.
//
// У сейфа такая матрица есть (test/property/attacker_matrix.regtest.js), у
// кошелька не было. Смысл её не в том, чтобы ещё раз прогнать те же проверки, а
// в том, чтобы модель безопасности стала ИСПОЛНЯЕМОЙ: каждая строка — это
// утверждение «вот этот может вот столько и не больше», и оно проверяется, а не
// написано в документе.
//
// Утверждения намеренно сформулированы как «НЕ может»: то, что система умеет
// делать, проверяют остальные тесты.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWallet, openWallet, walletFromMnemonic, recordSent, WalletError } =
  require('../../src/vault/wallet/embedded.js');

const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.name; } };

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-atk-'));
  const PASS = 'пароль для матрицы атак';
  const made = createWallet({ dir, netKey: NETKEY, password: PASS });
  const wallet = openWallet({ dir, password: PASS });
  const DEST = await node('getnewaddress', [], true);
  await node('sendtoaddress', [made.address, 0.3], true);
  await node('generatetoaddress', [1, DEST], true);
  const rpc = (m, p) => node(m, p);

  console.log('══ 1. ЧУЖАЯ СТРАНИЦА в браузере ══\n');
  {
    process.env.AV_WALLET_DIR = dir;
    process.env.AV_PULT_RPC = RPC.replace('://', `://${AUTH}@`);
    process.argv.push('--allow-send');
    const bridge = require('../../scripts/pult_bridge.js');
    bridge.attachWallet(wallet);
    await new Promise(r => bridge.server.listen(0, '127.0.0.1', r));
    const port = bridge.server.address().port;
    const foreign = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify(body),
      });
      return r.status;
    };
    say(await foreign('/wallet/balance', {}) === 403, 'НЕ может узнать баланс');
    say(await foreign('/wallet/prepare', { toAddress: DEST, amount: '0.01' }) === 403, 'НЕ может подготовить перевод');
    say(await foreign('/wallet/send', { raw: '00' }) === 403, 'НЕ может отправить перевод');
    await new Promise(r => bridge.server.close(r));
  }

  console.log('\n══ 2. ПРОГРАММА на этой машине (заголовки подделает) ══\n');
  {
    const { confirmSendsFrom } = require('../../scripts/pult_bridge.js');
    say(confirmSendsFrom([], true) === true,
        'при живом терминале НЕ может отправить молча: подтверждение спрашивается по умолчанию');
    // А без терминала мост обязан сказать об этом вслух — это граница модели,
    // а не защита. Проверяем, что граница именно такая, а не шире.
    say(confirmSendsFrom([], false) === false,
        'без терминала подтверждать некому — и это честно объявлено, а не спрятано');
  }

  console.log('\n══ 3. ЗЛОНАМЕРЕННЫЙ УЗЕЛ ══\n');
  {
    const k = [...wallet.knownScripts(2).values()].find(x => x.chain === 0 && x.index === 0);
    const real = (await wallet.scan(rpc, { count: 5 })).utxos[0];
    const lie = (patch) => async (m, p) => {
      if (m === 'gettxout') return { value: patch.value ?? Number(real.amount) / 1e8,
                                     scriptPubKey: { hex: patch.script ?? Buffer.from(real.script).toString('hex') },
                                     confirmations: 5 };
      return node(m, p);
    };
    const alien = walletFromMnemonic({ mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', netKey: NETKEY });
    const alienScript = Buffer.from([...alien.knownScripts(1).values()][0].script).toString('hex');
    say(await codeOf(() => wallet.prepareSend({ rpc: lie({ value: 9 }), utxos: [real], toAddress: DEST, amount: '0.01' })) === 'COIN_MISMATCH',
        'НЕ может завысить сумму монеты — подпись фиксирует суммы входов, расхождение ловится ДО подписи');
    say(await codeOf(() => wallet.prepareSend({ rpc: lie({ script: alienScript }), utxos: [real], toAddress: DEST, amount: '0.01' })) === 'COIN_MISMATCH',
        'НЕ может подменить адрес монеты');
    const { broadcast } = require('../../src/vault/wallet/embedded.js');
    const p = await wallet.prepareSend({ rpc, utxos: [real], toAddress: DEST, amount: '0.01', feeRate: 4 });
    say(await codeOf(() => broadcast(async (m) => (m === 'sendrawtransaction' ? p.txid : (() => { throw new Error('нет'); })()), p.raw)) === 'BROADCAST_UNCONFIRMED',
        'НЕ может выдать «отправлено» за публикацию, ничего не опубликовав');
    say(await codeOf(() => wallet.scan(async () => ({ success: true, unspents: 'мусор' }), { count: 2 })) === 'BAD_NODE_REPLY',
        'НЕ может уронить модуль мусором — получает типизированный отказ');
    // Утверждение «не может уронить» проверяется и РАЗМЕРОМ: раньше 200 МБ
    // ответа съедали 400 МБ памяти, то есть утверждение было неверным.
    {
      const http = require('http');
      const flood = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"result":"');
        const chunk = 'A'.repeat(1024 * 1024);
        let n = 0;
        const t = setInterval(() => {
          if (n++ >= 80) { clearInterval(t); try { res.end('","error":null,"id":1}'); } catch { /* закрыт */ } }
          else { try { res.write(chunk); } catch { clearInterval(t); } }
        }, 0);
      });
      await new Promise(r => flood.listen(0, '127.0.0.1', r));
      const { makeRpc } = require('../../scripts/pult_bridge.js');
      const heapBefore = process.memoryUsage().heapUsed;
      let msg = null;
      try { await makeRpc(`http://127.0.0.1:${flood.address().port}/`)('getblockcount'); } catch (e) { msg = e.message; }
      const grew = (process.memoryUsage().heapUsed - heapBefore) / 1048576;
      say(msg !== null && grew < 100, 'НЕ может уронить мост огромным ответом — есть потолок на размер',
          `${String(msg).slice(0, 40)}, память +${grew.toFixed(0)} МБ`);
      await new Promise(r => flood.close(r));
    }
  }

  console.log('\n══ 4. КТО-ТО С ФАЙЛОМ КОШЕЛЬКА, но без пароля ══\n');
  {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'av-atk-copy-'));
    fs.copyFileSync(path.join(dir, 'wallet.json'), path.join(copy, 'wallet.json'));
    fs.chmodSync(path.join(copy, 'wallet.json'), 0o600);
    say(await codeOf(() => openWallet({ dir: copy, password: 'не тот пароль' })) === 'BAD_PASSWORD',
        'НЕ может открыть кошелёк чужим паролем');
    const ks = JSON.parse(fs.readFileSync(path.join(copy, 'wallet.json'), 'utf8'));
    fs.writeFileSync(path.join(copy, 'wallet.json'), JSON.stringify({ ...ks, netKey: 'ltc-regtest' }), { mode: 0o600 });
    say(await codeOf(() => openWallet({ dir: copy, password: PASS })) === 'BAD_PASSWORD',
        'НЕ может подменой сети получить другой кошелёк тем же паролем');
    fs.rmSync(copy, { recursive: true, force: true });
  }

  console.log('\n══ 5. КТО-ТО, КТО МОЖЕТ ПИСАТЬ В ЖУРНАЛ ══\n');
  {
    // Журнал управляет ПРЕДУПРЕЖДЕНИЯМИ, но не деньгами: подделка записи не
    // может заставить кошелёк подписать монету, которой нет.
    recordSent(dir, { txid: 'ff'.repeat(32), inputs: ['ee'.repeat(32) + ':0'], raw: '00', settled: true, height: 1 });
    const spent = { ...(await wallet.scan(rpc, { count: 5 })).utxos[0], txid: 'dd'.repeat(32) };
    say(await codeOf(() => wallet.prepareSend({ rpc, utxos: [spent], toAddress: DEST, amount: '0.01' })) === 'COIN_GONE',
        'НЕ может заставить подписать несуществующую монету — она сверяется с узлом');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  wallet.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
