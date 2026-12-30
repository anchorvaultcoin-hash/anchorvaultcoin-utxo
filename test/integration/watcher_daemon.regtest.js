// СТОРОЖ КАК ПРОГРАММА — на живом узле.
//
// Библиотека сторожа проверена давно и подробно; здесь проверяется то, чего до
// сих пор не было вовсе: что её можно ЗАПУСТИТЬ командой и она делает своё дело.
//   * спокойный сейф — никаких действий, ключи владельца закрепляются;
//   * вывод без разрешения — отмена опубликована, с разгоном, и деньги снова в сейфе;
//   * вывод владельца (команда vault_withdraw start) — НЕ отменяется;
//   * подменённый паспорт с чужими ключами — отказ NOT_OWNER, а не обслуживание;
//   * узел другой сети в списке — не используется, о нём сказано.

require('../finish.js');
const OLD = process.env.AV_KIND === 'tr' ? ['--old-kind'] : [];            // прежний вид сейфа — тоже под проверкой
const { execFileSync, execFile } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const ROOT = path.join(__dirname, '..', '..');
const PORT = process.env.AV_REGTEST_PORT || 18443;
const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${PORT}/`;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json();
  if (j.error) throw new Error(`${m}: ${j.error.message}`);
  return j.result;
}
const mine = async (n) => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)], true);
const run = (args) => execFileSync('node', args, { encoding: 'utf8', cwd: ROOT });
// Сторож запускается НЕ блокирующе: в одной из проверок узел-макет живёт в этом же процессе.
const watch = (args, env = {}) => new Promise((resolve) => execFile('node', ['scripts/watcher.js', ...args, '--once'],
  { encoding: 'utf8', cwd: ROOT, env: { ...process.env, ...env }, timeout: 120000 },
  (err, stdout, stderr) => resolve({ code: err ? (err.code || 1) : 0, out: String(stdout || '') + String(stderr || '') })));

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wdm-'));
  const phraseFile = path.join(work, 'owner.txt');
  fs.writeFileSync(phraseFile, generateMnemonic(wordlist, 256) + '\n', { mode: 0o600 });
  const rpcFile = path.join(work, 'nodes.txt');
  const nodeUrl = `http://av:avtest@127.0.0.1:${PORT}/`;
  fs.writeFileSync(rpcFile, `# свой узел\n${nodeUrl}\n`, { mode: 0o600 });
  const state = path.join(work, 'state'), feeKey = path.join(work, 'fee.key');
  const dir = path.join(work, 'vault');
  run(['scripts/vault_new.js', ...OLD, '--dir', dir, '--net', 'btc-regtest', '--amount', '0.25', '--depth', '2', '--mnemonic-file', phraseFile]);
  await mine(1);
  const bundle = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const base = ['--rpc-file', rpcFile, '--vault', dir, '--state', state];

  console.log('══ спокойный сейф ══\n');
  let r = await watch([...base, '--fee-key', feeKey, '--init-fee-key']);
  say(r.code === 0 && /состояние|IDLE, действие none/.test(r.out), 'спокойный сейф: сторож отработал обход без действий', (r.out.match(/уровень 0: .*/) || [''])[0]);
  say(/ключи владельца ЗАКРЕПЛЕНЫ/.test(r.out) && fs.existsSync(path.join(state, 'pins.json')), 'ключи владельца закреплены при первом запуске');
  say(/узел один/.test(r.out), 'об одном узле в списке сказано прямо');
  say(fs.existsSync(feeKey) && (fs.statSync(feeKey).mode & 0o777) === 0o600, 'ключ комиссии создан с правами 600');
  const feeAddr = (r.out.match(/адрес для комиссии разгона \(btc-regtest\): (\S+)/) || [])[1];
  say(!!feeAddr, 'адрес для комиссии разгона назван', feeAddr);
  // Несколько мелких монет на комиссию.
  for (let i = 0; i < 3; i++) await rpc('sendtoaddress', [feeAddr, 0.001], true);
  await mine(1);

  console.log('\n══ чужой вывод: отмена с разгоном ══\n');
  await rpc('sendrawtransaction', [bundle.presigned.chain.levels[0].transition.raw]);   // «вор»: только байты паспорта
  r = await watch([...base, '--fee-key', feeKey]);
  const cancelTxid = bundle.presigned.chain.levels[0].cancel.txid;
  say(/ЧУЖОЙ ВЫВОД ОТМЕНЁН/.test(r.out) && r.out.includes(cancelTxid), 'вывод без разрешения отменён, тревога названа', (r.out.match(/ТРЕВОГА.*/) || [''])[0].slice(0, 150));
  const pool = await rpc('getrawmempool');
  say(pool.includes(cancelTxid), 'отмена действительно в мемпуле узла');
  const bump = (r.out.match(/разгон ([0-9a-f]{64})/) || [])[1];
  say(!!bump && pool.includes(bump), 'разгон отмены собран ключом из файла сейфа и принят узлом', bump ? bump.slice(0, 16) + '…' : (r.out.match(/разгон НЕ ушёл: .*/) || ['разгона нет'])[0]);
  await mine(1);
  const st = run(['scripts/vault_withdraw.js', 'status', '--dir', dir]);
  say(/деньги В СЕЙФЕ \(уровень 1\)/.test(st), 'после отмены деньги снова в сейфе — на следующем уровне', st.trim().split('\n')[1]);

  console.log('\n══ вывод владельца не отменяется ══\n');
  run(['scripts/vault_withdraw.js', 'start', '--dir', dir, '--mnemonic-file', phraseFile, '--yes']);
  r = await watch([...base, '--fee-key', feeKey]);
  say(/С РАЗРЕШЕНИЕМ владельца/.test(r.out) && !/ЧУЖОЙ ВЫВОД ОТМЕНЁН/.test(r.out), 'вывод с разрешением владельца сторож не отменяет, но сообщает о нём',
      (r.out.match(/ТРЕВОГА.*/) || [''])[0].slice(0, 130));
  const pool2 = await rpc('getrawmempool');
  say(!pool2.includes(bundle.presigned.chain.levels[1].cancel ? bundle.presigned.chain.levels[1].cancel.txid : 'x'), 'отмены второго уровня в мемпуле нет');

  console.log('\n══ подменённый паспорт ══\n');
  {
    // Второй сейф ТОГО ЖЕ владельца кладём на место первого, а в закреплённых
    // ключах подменяем revault: так выглядит паспорт, собранный чужим.
    const pins = JSON.parse(fs.readFileSync(path.join(state, 'pins.json'), 'utf8'));
    const addr = Object.keys(pins)[0];
    const forged = path.join(work, 'forged-state');
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, 'pins.json'), JSON.stringify({ [addr]: { ...pins[addr], revault: 'ab'.repeat(32) } }), { mode: 0o600 });
    r = await watch(['--rpc-file', rpcFile, '--vault', dir, '--state', forged]);
    say(/NOT_OWNER/.test(r.out), 'паспорт, чьи ключи не совпали с закреплёнными, не обслуживается (NOT_OWNER)', (r.out.match(/ТРЕВОГА.*/) || [''])[0].slice(0, 140));
  }

  console.log('\n══ узел другой сети в списке ══\n');
  {
    const http = require('http');
    const fake = http.createServer((q, res) => { let b = ''; q.on('data', c => { b += c; }); q.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f', error: null, id: 1 })); }); });
    await new Promise(x => fake.listen(0, '127.0.0.1', x));
    const two = path.join(work, 'two.txt');
    fs.writeFileSync(two, `http://127.0.0.1:${fake.address().port}/\n${nodeUrl}\n`, { mode: 0o600 });
    r = await watch(['--rpc-file', two, '--vault', dir, '--state', state]);
    say(/не годится для btc-regtest/.test(r.out) && /уровень \d: /.test(r.out), 'узел другой сети исключён из обхода, сейф обслужен оставшимся', (r.out.match(/узел .* не годится.*/) || [''])[0].slice(0, 120));
    await new Promise(x => fake.close(x));
    // Файл узлов, открытый другим пользователям, — отказ: в нём пароли узлов.
    fs.chmodSync(two, 0o644);
    r = await watch(['--rpc-file', two, '--vault', dir, '--state', state]);
    say(r.code !== 0 && /нужно 600/.test(r.out), 'файл узлов с открытыми правами отвергнут', r.out.trim().split('\n').pop().slice(0, 120));
  }

  fs.rmSync(work, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.message); process.exit(2); });
