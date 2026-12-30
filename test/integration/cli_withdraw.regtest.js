// ВЫВОД ИЗ СЕЙФА КОМАНДОЙ ВЛАДЕЛЬЦА — на живом узле, от начала до конца.
//
// До `scripts/vault_withdraw.js` вывести деньги из сейфа мог только программист:
// модуль умел всё нужное, но человеку дать было нечего. Здесь проверяется именно
// путь человека — командами, а не вызовами функций:
//   * вывод в два шага с ожиданием N блоков между ними;
//   * раньше срока завершить нельзя (отказ ДО публикации, а не от сети);
//   * чужая фраза, адрес самого сейфа и чужая сеть узла отвергаются;
//   * разрешение сторожу пишется, и сторож по нему вывод НЕ отменяет;
//   * без разрешения (вывод начал не владелец) сторож отменяет;
//   * отмена командой возвращает деньги в сейф следующего уровня.

require('../finish.js');
const OLD = process.env.AV_KIND === 'tr' ? ['--old-kind'] : [];            // прежний вид сейфа — тоже под проверкой
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { watchOnce } = require('../../src/vault/watcher/watcher.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const ROOT = path.join(__dirname, '..', '..');
const run = (args) => execFileSync('node', args, { encoding: 'utf8', cwd: ROOT });
const tryRun = (args) => { try { return { ok: true, out: run(args) }; } catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') }; } };

const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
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

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wd-'));
  const phrase = generateMnemonic(wordlist, 256);
  const phraseFile = path.join(work, 'owner.txt');
  fs.writeFileSync(phraseFile, phrase + '\n', { mode: 0o600 });
  const strangerFile = path.join(work, 'stranger.txt');
  fs.writeFileSync(strangerFile, generateMnemonic(wordlist, 256) + '\n', { mode: 0o600 });
  const W = ['scripts/vault_withdraw.js'];

  console.log('══ вывод из сейфа: два шага и ожидание между ними ══\n');
  const dir = path.join(work, 'vault');
  run(['scripts/vault_new.js', ...OLD, '--dir', dir, '--net', 'btc-regtest', '--amount', '0.25', '--depth', '2', '--mnemonic-file', phraseFile]);
  await mine(1);
  const bundle = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const N = bundle.N;
  const K = require('../../src/vault/covenant/kinds.js');
  const ownOf = (b) => ({ main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault, ...(K.kindOf(b) === 'wsh' ? { all: K.keysMark(K.allKeys(b)) } : {}) });
  const own = ownOf(bundle);
  const node = async (m, p) => rpc(m, p);

  // Идентификатор для оплаты быстрого вывода в ANCR: только из паспорта, без узла.
  const fid = run([...W, 'fee-id', '--dir', dir]);
  const { feeOpId } = require('../../src/vault/fee_control/ancr_fee.js');
  say(fid.includes(feeOpId(bundle)), 'fee-id: команда называет идентификатор операции этого сейфа', fid.trim().split('\n')[0].slice(0, 100));
  let st = run([...W, 'status', '--dir', dir]);
  say(/деньги В СЕЙФЕ/.test(st) && /0\.25000000/.test(st), 'status: деньги в сейфе, сумма названа', st.trim().split('\n')[1]);

  const dest = await rpc('getnewaddress', ['', 'bech32m'], true);
  let r = tryRun([...W, 'finish', '--dir', dir, '--to', dest, '--mnemonic-file', phraseFile, '--yes']);
  say(!r.ok && /NOT_STARTED/.test(r.out), 'finish до start отвергнут', r.out.trim().split('\n').pop());

  r = tryRun([...W, 'start', '--dir', dir, '--mnemonic-file', strangerFile, '--yes']);
  say(!r.ok && /NOT_OWNER/.test(r.out), 'start с чужой фразой отвергнут: ключи не совпали с паспортом', r.out.trim().split('\n').pop());
  say(!fs.existsSync(path.join(dir, 'unvault-notes.json')), 'при чужой фразе разрешение сторожу не записано');

  r = tryRun([...W, 'start', '--dir', dir, '--mnemonic-file', phraseFile, '--yes']);
  say(r.ok && /вывод начат: [0-9a-f]{64}/.test(r.out), 'start: переход опубликован', r.out.trim().split('\n').slice(-2)[0]);
  say(r.ok && r.out.indexOf('разрешение сторожу записано') < r.out.indexOf('вывод начат:'),
      'разрешение сторожу записано ДО публикации перехода (иначе сторож примет вывод за кражу)');
  const notes = JSON.parse(fs.readFileSync(path.join(dir, 'unvault-notes.json'), 'utf8'));
  say((fs.statSync(path.join(dir, 'unvault-notes.json')).mode & 0o777) === 0o600, 'файл разрешений закрыт (600)');

  // Сторож читает то же разрешение и вывод владельца НЕ отменяет.
  let w = await watchOnce({ rpc: node, bundle, notes, ownerKeys: own });
  say(w.report[0].state === 'UNVAULTED' && w.report[0].action === 'owner-unvault',
      'сторож по разрешению из файла признаёт вывод законным и не отменяет его', `${w.report[0].state} / ${w.report[0].action}`);

  r = tryRun([...W, 'start', '--dir', dir, '--mnemonic-file', phraseFile, '--yes']);
  say(!r.ok && /ALREADY_STARTED/.test(r.out), 'повторный start отвергнут: вывод уже начат');

  await mine(1);
  r = tryRun([...W, 'finish', '--dir', dir, '--to', dest, '--mnemonic-file', phraseFile, '--yes']);
  say(!r.ok && /IMMATURE/.test(r.out), `finish раньше ${N} блоков отвергнут ДО публикации`, r.out.trim().split('\n').pop());

  await mine(N);
  st = run([...W, 'status', '--dir', dir]);
  say(/ВЫВОД НАЧАТ/.test(st) && /завершить вывод — finish/.test(st) && /разрешение сторожу: есть/.test(st),
      'status после ожидания: можно завершать, разрешение на месте', st.trim().split('\n').slice(1).join(' | '));

  r = tryRun([...W, 'finish', '--dir', dir, '--to', bundle.vault.address, '--mnemonic-file', phraseFile, '--yes']);
  say(!r.ok && /VAULT_ADDRESS/.test(r.out), 'finish на адрес самого сейфа отвергнут: оттуда деньги не выйдут');
  r = tryRun([...W, 'finish', '--dir', dir, '--to', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', '--mnemonic-file', phraseFile, '--yes']);
  say(!r.ok && /WRONG_NETWORK/.test(r.out), 'finish на адрес другой сети отвергнут');
  r = tryRun([...W, 'finish', '--dir', dir, '--to', dest, '--mnemonic-file', strangerFile, '--yes']);
  say(!r.ok && /NOT_OWNER/.test(r.out), 'finish с чужой фразой отвергнут');

  const before = await rpc('getreceivedbyaddress', [dest, 0], true);
  r = tryRun([...W, 'finish', '--dir', dir, '--to', dest.toUpperCase(), '--mnemonic-file', phraseFile, '--fee-rate', '5', '--yes']);
  say(r.ok && /вывод отправлен: [0-9a-f]{64}/.test(r.out), 'finish: вывод подписан и опубликован (адрес набран ЗАГЛАВНЫМИ — как из QR)',
      r.out.trim().split('\n').pop());
  say(r.ok && r.out.indexOf('ПОДТВЕРДИТЕ ВЫВОД') < r.out.indexOf('вывод отправлен:') && new RegExp(dest).test(r.out),
      'перед отправкой показаны получатель и комиссия из байтов транзакции');
  await mine(1);
  const got = await rpc('getreceivedbyaddress', [dest, 1], true);
  const carried = Number(bundle.presigned.chain.levels[0].transition.carried) / 1e8;
  say(got - before > carried - 0.0001 && got - before < carried, 'деньги пришли на адрес владельца: вся сумма минус комиссия',
      `получено ${(got - before).toFixed(8)} из ${carried.toFixed(8)}`);
  st = run([...W, 'status', '--dir', dir]);
  say(/нет ни одного выхода этого сейфа/.test(st), 'status после вывода: сейф пуст');

  console.log('\n══ вывод начал НЕ владелец: сторож отменяет, владелец отменяет командой ══\n');
  const dir2 = path.join(work, 'vault2');
  run(['scripts/vault_new.js', ...OLD, '--dir', dir2, '--net', 'btc-regtest', '--amount', '0.2', '--depth', '2', '--mnemonic-file', phraseFile]);
  await mine(1);
  const b2 = JSON.parse(fs.readFileSync(path.join(dir2, 'bundle.json'), 'utf8'));
  const own2 = ownOf(b2);
  // Переход публикует «вор»: у него только байты паспорта, разрешения нет.
  await rpc('sendrawtransaction', [b2.presigned.chain.levels[0].transition.raw]);
  st = run([...W, 'status', '--dir', dir2]);
  say(/ВЫВОД НАЧАТ/.test(st) && /разрешение сторожу: НЕТ/.test(st), 'status: вывод начат без разрешения — сказано прямо');
  w = await watchOnce({ rpc: node, bundle: b2, notes: {}, ownerKeys: own2, dryRun: true });
  say(w.report[0].action === 'would-cancel', 'сторож без разрешения считает вывод чужим и готов его отменить', w.report[0].action);
  r = tryRun([...W, 'cancel', '--dir', dir2, '--yes']);
  say(r.ok && /отмена отправлена: [0-9a-f]{64}/.test(r.out), 'cancel: отмена опубликована командой, без ключей', r.out.trim().split('\n').pop());
  await mine(1);
  st = run([...W, 'status', '--dir', dir2]);
  say(/деньги В СЕЙФЕ \(уровень 1\)/.test(st), 'после отмены деньги снова в сейфе — на следующем уровне цепочки', st.trim().split('\n')[1]);
  r = tryRun([...W, 'cancel', '--dir', dir2, '--yes']);
  say(!r.ok && /NOTHING_TO_CANCEL/.test(r.out), 'повторная отмена отвергнута: отменять нечего');
  // После отмены деньги на следующем уровне: свой вывод идёт оттуда, у нынешнего вида сейфа — другими ключами.
  r = tryRun([...W, 'start', '--dir', dir2, '--mnemonic-file', phraseFile, '--yes']);
  say(r.ok && /вывод начат: [0-9a-f]{64}/.test(r.out), 'владелец начинает свой вывод с уровня 1', r.out.trim().split('\n').pop());
  w = await watchOnce({ rpc: node, bundle: b2, notes: JSON.parse(fs.readFileSync(path.join(dir2, 'unvault-notes.json'), 'utf8')), ownerKeys: own2 });
  say(w.report.some((x) => x.level === 1 && x.action === 'owner-unvault'), 'разрешение с уровня 1 сторож признаёт', JSON.stringify(w.report));
  await mine(b2.P);
  const slowTo = await rpc('getnewaddress', ['', 'bech32'], true);
  r = tryRun([...W, 'finish', '--dir', dir2, '--to', slowTo, '--mnemonic-file', phraseFile, '--path', 'deviceLoss', '--fee-rate', '5', '--yes']);
  await mine(1);
  say(r.ok && await rpc('getreceivedbyaddress', [slowTo, 1], true) > 0.19, 'медленный вывод с уровня 1 по одной основной фразе: деньги пришли', r.out.trim().split('\n').pop());

  console.log('\n══ комиссия проекта в монете (до листинга) ══\n');
  {
    // Адрес проекта для комиссии — из окружения: эта лазейка открыта только на
    // regtest (см. codePolicy в ancr_fee.js), на публичных сетях комиссия задаётся кодом.
    const project = await rpc('getnewaddress', ['project', 'bech32'], true);
    const env = { ...process.env, AV_REGTEST_COIN_FEE_ADDRESS: project };
    const runEnv = (args) => { try { return { ok: true, out: execFileSync('node', args, { encoding: 'utf8', cwd: ROOT, env }) }; }
                               catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') }; } };
    const dir3 = path.join(work, 'vault3');
    run(['scripts/vault_new.js', ...OLD, '--dir', dir3, '--net', 'btc-regtest', '--amount', '0.25', '--depth', '1', '--mnemonic-file', phraseFile]);
    await mine(1);
    const b3 = JSON.parse(fs.readFileSync(path.join(dir3, 'bundle.json'), 'utf8'));
    const fee = (BigInt(b3.funding.amount) * 50n + 9999n) / 10000n;
    let r3 = runEnv([...W, 'fee-id', '--dir', dir3]);
    say(r3.ok && r3.out.includes(project) && /0\.5 %/.test(r3.out), 'fee-id: названа комиссия в монете и адрес проекта', (r3.out.match(/комиссия быстрого вывода:.*/) || [''])[0].slice(0, 120));
    run([...W, 'start', '--dir', dir3, '--mnemonic-file', phraseFile, '--yes']);
    await mine(N + 1);
    const dest3 = await rpc('getnewaddress', ['', 'bech32m'], true);
    r3 = runEnv([...W, 'finish', '--dir', dir3, '--to', dest3, '--mnemonic-file', phraseFile, '--fee-rate', '5', '--yes']);
    say(r3.ok && /вывод отправлен: [0-9a-f]{64}/.test(r3.out) && /комиссия проекта \(0\.5 % от суммы сейфа\)/.test(r3.out),
        'быстрый вывод с комиссией в монете отправлен; комиссия проекта показана отдельной строкой', r3.out.trim().split('\n').pop());
    await mine(1);
    const gotProject = await rpc('getreceivedbyaddress', [project, 1], true);
    say(BigInt(Math.round(gotProject * 1e8)) === fee, `адрес проекта получил ровно 0,5 % от суммы сейфа (${fee} сат)`, `получено ${gotProject}`);
    const gotDest = await rpc('getreceivedbyaddress', [dest3, 1], true);
    const carried3 = BigInt(b3.presigned.chain.levels[0].transition.carried);
    say(BigInt(Math.round(gotDest * 1e8)) > carried3 - fee - 5000n && BigInt(Math.round(gotDest * 1e8)) < carried3 - fee,
        'владелец получил всё остальное минус комиссия сети', `получено ${gotDest}`);
    // Медленный путь в том же режиме бесплатен: проверяется решением, без ожидания P блоков.
    const { assertFastWithdrawPaid, codePolicy } = require('../../src/vault/fee_control/ancr_fee.js');
    process.env.AV_REGTEST_COIN_FEE_ADDRESS = project;
    const pol = codePolicy('btc-regtest');
    const slow = await assertFastWithdrawPaid({ bundle: b3, path: 'deviceLoss', txHash: null, ethRpc: null, policy: pol });
    delete process.env.AV_REGTEST_COIN_FEE_ADDRESS;
    const eff = { policy: pol['btc-regtest'] };
    say(eff.policy.mode === 'coin' && slow.required === false, 'медленный вывод в режиме «в монете» — бесплатный');
  }

  console.log('\n══ узел не в той сети ══\n');
  {
    // Паспорт regtest, а «узел» отвечает нулевым блоком другой сети.
    const http = require('http');
    const fake = http.createServer((q, res) => { let b = ''; q.on('data', c => { b += c; }); q.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f', error: null, id: 1 })); }); });
    await new Promise(x => fake.listen(0, '127.0.0.1', x));
    // Запуск НЕ блокирующий: узел-макет живёт в этом же процессе и обязан успеть ответить.
    const out = await new Promise((resolve) => require('child_process').execFile('node', [...W, 'status', '--dir', dir2],
      { encoding: 'utf8', cwd: ROOT, env: { ...process.env, AV_RPC_URL: `http://127.0.0.1:${fake.address().port}/` } },
      (err, stdout, stderr) => resolve(String(stdout || '') + String(stderr || ''))));
    say(/NODE_NETWORK_MISMATCH/.test(out), 'команда отказывается работать с узлом другой сети', out.trim().split('\n').pop().slice(0, 110));
    await new Promise(x => fake.close(x));
  }

  fs.rmSync(work, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.message); process.exit(2); });
