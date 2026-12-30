#!/usr/bin/env node
// СТОРОЖ — программа, а не только библиотека.
//
// Вся защита сейфа держится на том, что чужой вывод будет ЗАМЕЧЕН и ОТМЕНЁН,
// пока идёт ожидание. Умеет это модуль src/vault/watcher/watcher.js, но до сих
// пор запускать его было нечем: в документации стоял эскиз из пяти строк. Сейф
// без работающего сторожа защищён только задержкой — то есть не защищён от того,
// кто готов подождать.
//
// Что делает программа: раз в --interval секунд обходит сейфы и для каждого
// зовёт watchOnce. Чужой вывод (без разрешения владельца) отменяется заранее
// подписанной отменой; если задан ключ для комиссии — вместе с разгоном.
//
//   node scripts/watcher.js --rpc-file <файл> [--vault <каталог> ...] [--once]
//
//   --rpc-file <файл>   адреса узлов, по одному в строке (http://user:pass@host:port/).
//                       Файл с правами 600. Узлов должно быть НЕ МЕНЬШЕ ДВУХ и
//                       разных: один узел можно обмануть или затмить.
//   --vault <каталог>   сейф (можно несколько раз). Без флага берутся сейфы из
//                       реестра этой машины.
//   --state <каталог>   где сторож держит своё: закреплённые ключи владельца
//                       (pins.json). По умолчанию ~/.anchorvault-watcher
//   --fee-key <файл>    ключ (hex, 32 байта, права 600) адреса, с которого платится
//                       разгон отмены. Нет файла при --init-fee-key — создаётся.
//   --bump-fee <сат>    комиссия разгона, по умолчанию 10000
//   --interval <сек>    пауза между обходами, по умолчанию 30
//   --once              один обход и выход (для cron и проверок)
//   --on-alert <прог>   программа, которой передаётся текст тревоги (аргументом)
//
// ЗАКРЕПЛЕНИЕ КЛЮЧЕЙ. Паспорт сейфа лежит на диске, и подменить его может тот, кто
// пишет в каталог. Поэтому ключи владельца (main, pult, revault) сторож запоминает
// при ПЕРВОМ запуске в своём каталоге и дальше сверяет паспорт с запомненным.
// Подменённый паспорт получает отказ NOT_OWNER, а не обслуживание.
//
// Чего программа НЕ делает: не хранит ключей сейфа (их у неё нет), не шлёт
// уведомления сама (--on-alert вызывает вашу программу: почта, Telegram — что
// угодно) и не защищает от полного затмения, когда ВСЕ её узлы видят одну ложь.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { loadVault } = require('../src/vault/covenant/lifecycle.js');
const { watchOnce, rotatingFeeSource } = require('../src/vault/watcher/watcher.js');
const K = require('../src/vault/covenant/kinds.js');
const { knownVaults } = require('../src/vault/registry.js');
const { NETWORKS, assertNodeNetwork, assertMainnetOpen } = require('../src/vault/network_rules/networks.js');
const { dustThresholdFor } = require('../src/vault/covenant/transitions.js');

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const args = (name) => argv.reduce((acc, a, i) => (a === '--' + name && argv[i + 1] && !argv[i + 1].startsWith('--') ? [...acc, argv[i + 1]] : acc), []);
const has = (name) => argv.includes('--' + name);

if (has('help') || !argv.length) {
  console.log(`сторож сейфов

  node scripts/watcher.js --rpc-file <файл с адресами узлов> [--vault <каталог> ...] [--once]

  --rpc-file <файл>   адреса узлов, по одному в строке; права 600; узлов — не меньше двух РАЗНЫХ
  --vault <каталог>   сейф (можно несколько раз); без флага — сейфы из реестра этой машины
  --state <каталог>   закреплённые ключи владельца (по умолчанию ~/.anchorvault-watcher)
  --fee-key <файл>    ключ адреса, с которого платится разгон отмены (--init-fee-key создаст)
  --bump-fee <сат>    комиссия разгона, по умолчанию 10000
  --interval <сек>    пауза между обходами, по умолчанию 30
  --once              один обход и выход
  --on-alert <прог>   программа, которой передаётся текст тревоги`);
  process.exit(0);
}

const NOTES_FILE = 'unvault-notes.json';
const STATE = arg('state', path.join(process.env.AV_HOME || os.homedir(), '.anchorvault-watcher'));
const INTERVAL = Math.max(5, Number(arg('interval', 30)) || 30);
const BUMP_FEE = BigInt(arg('bump-fee', 10000));
const ON_ALERT = arg('on-alert');
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const say = (s) => console.log(`${stamp()}  ${s}`);

function alert(text) {
  say(`ТРЕВОГА  ${text}`);
  // Программа владельца получает текст ОДНИМ аргументом, без оболочки: в тексте
  // есть данные из сети, и подставлять их в командную строку оболочки нельзя.
  if (ON_ALERT) execFile(ON_ALERT, [text], { timeout: 30000 }, (e) => { if (e) say(`не удалось вызвать ${ON_ALERT}: ${e.message}`); });
}

// ── узлы ─────────────────────────────────────────────────────────────────────
function readSecretFile(file, what) {
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0)
    throw new Error(`${what} ${file} открыт другим пользователям (права ${(st.mode & 0o777).toString(8)}): нужно 600`);
  return fs.readFileSync(file, 'utf8');
}
function nodeIdOf(url) {
  const u = new URL(url);
  const host = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname.toLowerCase()) ? 'loopback' : u.hostname.toLowerCase();
  return `${u.protocol}//${host}:${u.port || (u.protocol === 'https:' ? 443 : 80)}${u.pathname.replace(/\/+$/, '')}`;
}
function makeRpc(url) {
  const u = new URL(url);
  const auth = u.username ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64') : null;
  const target = `${u.protocol}//${u.host}${u.pathname}`;
  let id = 0;
  const call = async (method, params = []) => {
    // Перенаправления запрещены, таймаут конечный: зависший или подменённый узел
    // не должен ни увести запрос в сторону, ни остановить обход остальных сейфов.
    const r = await fetch(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method, params }) });
    const j = await r.json().catch(() => { throw new Error(`${method}: узел ответил не JSON`); });
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
  call.nodeId = nodeIdOf(url);
  call.label = `${u.hostname}:${u.port}`;
  return call;
}

// ── закреплённые ключи владельца ─────────────────────────────────────────────
const pinsFile = () => path.join(STATE, 'pins.json');
function readPins() {
  if (!fs.existsSync(pinsFile())) return {};
  const j = JSON.parse(fs.readFileSync(pinsFile(), 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`файл закреплённых ключей ${pinsFile()} испорчен`);
  return j;
}
function writePins(pins) {
  fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const tmp = pinsFile() + '.новый';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(pins, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, pinsFile());
}

// ── источник комиссии для разгона ────────────────────────────────────────────
function loadFeeKey() {
  const file = arg('fee-key');
  if (!file) return null;
  if (!fs.existsSync(file)) {
    if (!has('init-fee-key')) throw new Error(`нет файла ключа комиссии ${file} (создать: добавьте --init-fee-key)`);
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeSync(fd, hex.encode(Uint8Array.from(randomBytes(32))) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  const priv = hex.decode(readSecretFile(file, 'ключ комиссии').trim());
  if (priv.length !== 32) throw new Error(`ключ комиссии в ${file}: ожидались 32 байта hex`);
  return priv;
}

async function feeCoins(rpc, address, script) {
  const r = await rpc('scantxoutset', ['start', [`addr(${address})`]]);
  if (!r || r.success !== true || !Array.isArray(r.unspents)) throw new Error('узел вернул неожиданный ответ на scantxoutset');
  return r.unspents
    .filter(u => typeof u.txid === 'string' && Number.isInteger(u.vout) && String(u.scriptPubKey).toLowerCase() === script)
    .map(u => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) }));
}

(async () => {
  const rpcFile = arg('rpc-file');
  const urls = (rpcFile ? readSecretFile(rpcFile, 'файл узлов') : (process.env.AV_WATCHER_RPCS || ''))
    .split(/[\n,]/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  if (!urls.length) throw new Error('не заданы узлы: --rpc-file <файл> или AV_WATCHER_RPCS');
  const nodes = urls.map(makeRpc);
  const distinct = new Set(nodes.map(n => n.nodeId)).size;
  if (distinct < 2)
    say('ВНИМАНИЕ: узел один. Один узел можно обмануть или затмить, и проверить его слово нечем. Нужно не меньше двух РАЗНЫХ узлов.');

  const dirs = args('vault').length ? args('vault') : knownVaults();
  if (!dirs.length) throw new Error('нет сейфов: укажите --vault <каталог> или создайте сейф командой vault:new');

  const feePriv = loadFeeKey();
  const pins = readPins();
  let pinsChanged = false;
  const sources = new Map();          // сейф → источник комиссии (помнит израсходованное между обходами)
  const netChecked = new Set();       // пары «узел+сеть», уже сверенные по нулевому блоку
  const lastSeen = new Map();         // сейф → последнее действие (чтобы не повторять одну тревогу каждые 30 с)
  const live = new Map();             // сейф → узлы, годные на этом обходе (ими пользуется источник комиссии)
  let inUse = new Set();              // UTXO на комиссию, уже выданные в ЭТОМ обходе другому сейфу

  async function sweep() {
    inUse = new Set();
    for (const dir of dirs) {
      let v;
      try { v = loadVault(dir); }
      catch (e) { alert(`сейф ${dir}: паспорт не читается или не проходит проверку — ${e.code || ''} ${e.message}`); continue; }
      const bundle = v.bundle, netKey = bundle.netKey, net = NETWORKS[netKey], addr = bundle.vault.address;
      try {
        assertMainnetOpen(netKey, 'vault');
        // Узел обязан быть в сети сейфа. Узел другой сети честно ответит «выхода
        // нет» на всё — и сторож решил бы, что сейф пуст.
        const good = [];
        for (const n of nodes) {
          const key = `${n.nodeId}|${netKey}`;
          if (!netChecked.has(key)) {
            try { await assertNodeNetwork(n, netKey); netChecked.add(key); }
            catch (e) { say(`узел ${n.label} не годится для ${netKey}: ${e.message}`); continue; }
          }
          good.push(n);
        }
        if (!good.length) throw new Error(`ни один узел не работает в сети ${netKey}`);

        // Закрепление ключей владельца: первый запуск запоминает, дальше сверяет.
        if (!pins[addr]) {
          pins[addr] = { main: bundle.keys.main, pult: bundle.keys.pult, revault: bundle.keys.revault,
            ...(K.kindOf(bundle) === 'wsh' ? { all: K.keysMark(K.allKeys(bundle)) } : {}), dir, at: new Date().toISOString() };
          pinsChanged = true;
          say(`сейф ${addr.slice(0, 20)}…: ключи владельца ЗАКРЕПЛЕНЫ (первый запуск). main ${bundle.keys.main.slice(0, 12)}… revault ${bundle.keys.revault.slice(0, 12)}…`);
        }
        const ownerKeys = { main: pins[addr].main, pult: pins[addr].pult, revault: pins[addr].revault, all: pins[addr].all };

        let notes = {};
        try { const f = path.join(dir, NOTES_FILE); if (fs.existsSync(f)) notes = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; }
        catch (e) { say(`сейф ${addr.slice(0, 20)}…: файл разрешений не читается (${e.message}) — считаю, что разрешений нет`); }

        let feeSource = null;
        if (feePriv) {
          feeSource = sources.get(addr);
          if (!feeSource) {
            const pay = btc.p2wpkh(secp256k1.getPublicKey(feePriv, true), net);
            const script = hex.encode(pay.script);
            const floor = BUMP_FEE + dustThresholdFor(pay.script, netKey);
            let anchorPriv = null;
            try { anchorPriv = hex.decode(readSecretFile(path.join(dir, 'watcher-anchor.key'), 'ключ якоря').trim()); }
            catch (e) { if (bundle.keys.anchor) say(`сейф ${addr.slice(0, 20)}…: ключ якоря не прочитан (${e.message}) — разгон отмены будет невозможен`); }
            feeSource = rotatingFeeSource(async (spent) => {
              // Монеты спрашиваются у первого ответившего узла: один лежащий узел
              // не должен оставлять отмену без разгона.
              let coins = null, lastErr = null;
              for (const n of (live.get(addr) || [])) { try { coins = await feeCoins(n, pay.address, script); break; } catch (e) { lastErr = e; } }
              if (!coins) throw new Error(`монеты на комиссию не получены ни от одного узла: ${lastErr ? lastErr.message : 'узлов нет'}`);
              const c = coins.filter(u => u.amount > floor && !spent.has(`${u.txid}:${u.vout}`) && !inUse.has(`${u.txid}:${u.vout}`))
                             .sort((a, b) => (a.amount < b.amount ? -1 : 1))[0];
              if (!c) return null;
              inUse.add(`${c.txid}:${c.vout}`);
              return { ...c, priv: feePriv };
            }, { anchorPriv });
            feeSource.address = pay.address;
            sources.set(addr, feeSource);
          }
        }
        live.set(addr, good);

        const r = await watchOnce({ rpcs: good, bundle, notes, ownerKeys, feeSource, bumpFeeSats: feeSource ? BUMP_FEE : 0n });
        for (const w of (r.warnings || [])) {
          const k = `${addr}|w|${w.code}`;
          if (lastSeen.get(k) !== w.message) { lastSeen.set(k, w.message); say(`сейф ${addr.slice(0, 20)}…: предупреждение ${w.code} — ${w.message}`); }
        }
        // Говорится о КАЖДОМ уровне, где сторож что-то сделал, а не о последней строке: при возражающем узле
        // обход идёт дальше открытого вывода, и последней могла оказаться спокойная строка.
        const p = r.position, quiet = (p && r.report.find(x => x.level === p.level && x.state === p.state)) || r.report[r.report.length - 1] || {};
        const acts = r.report.filter(x => x.action && x.action !== 'none');
        for (const row of (acts.length ? acts : [quiet])) {
        const sig = `${row.level}|${row.state}|${row.action}|${row.cancelTxid || ''}|${row.bumpTxid || ''}|${row.error || ''}`;
        const seenKey = acts.length ? `${addr}|${row.level}` : addr;
        if (lastSeen.get(seenKey) !== sig) {
          lastSeen.set(seenKey, sig);
          const base = `сейф ${addr.slice(0, 20)}… уровень ${row.level}: ${row.state}, действие ${row.action}`;
          if (row.action === 'none') say(base);
          else if (row.action === 'owner-unvault') alert(`${base} — вывод начат С РАЗРЕШЕНИЕМ владельца. Если это не вы — отменяйте: vault:withdraw cancel`);
          else if (/^cancel-/.test(row.action))
            alert(`${base} — ЧУЖОЙ ВЫВОД ОТМЕНЁН, отмена ${row.cancelTxid}` +
                  (!feeSource ? ', без разгона (ключ комиссии не задан)'
                    : row.bumpTxid ? `, разгон ${row.bumpTxid}`
                    : /уже потрачен/.test(row.bumpError || '') ? ', разгон отправлен ранее'
                    : `, разгон НЕ ушёл: ${row.bumpError || 'причина не названа'}`));
          else alert(`${base}${row.error ? ' — ' + row.error : ''}`);
        }
        }
      } catch (e) {
        alert(`сейф ${addr.slice(0, 20)}…: обход не выполнен — ${e.code || ''} ${e.message}`);
      }
    }
    if (pinsChanged) { writePins(pins); pinsChanged = false; }
  }
  say(`сторож запущен: сейфов ${dirs.length}, узлов ${nodes.length} (разных ${distinct}), обход каждые ${INTERVAL} с` +
      (feePriv ? '' : '; ключ комиссии не задан — отмены пойдут БЕЗ разгона'));
  if (feePriv) {
    const seen = new Set();
    for (const dir of dirs) {
      try { const nk = loadVault(dir).bundle.netKey; if (seen.has(nk)) continue; seen.add(nk);
        say(`адрес для комиссии разгона (${nk}): ${btc.p2wpkh(secp256k1.getPublicKey(feePriv, true), NETWORKS[nk]).address} — держите на нём несколько мелких монет`); }
      catch { /* нечитаемый сейф назовёт обход */ }
    }
  }
  await sweep();
  if (has('once')) return;
  // Следующий обход ставится ПОСЛЕ завершения предыдущего: медленный узел не
  // должен накапливать параллельные обходы одного и того же сейфа.
  for (;;) { await new Promise(r => setTimeout(r, INTERVAL * 1000)); try { await sweep(); } catch (e) { alert(`обход упал: ${e.message}`); } }
})().catch((e) => { console.error(`${stamp()}  сторож не запущен: ${e.message}`); process.exit(1); });
