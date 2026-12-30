#!/usr/bin/env node
// ВЫВОД ИЗ СЕЙФА — команда владельца.
//
// До этой команды вывести деньги из сейфа можно было только своим кодом: модуль
// умел всё нужное (предподписанный переход, разрешение сторожу, трата из UNVAULT),
// но программы, которая делает это по шагам для человека, не было. Сейф, в
// который можно положить и из которого нельзя забрать без программиста, — не сейф.
//
// Вывод всегда в два шага, и между ними — ожидание. Это и есть защита:
//
//   start   публикует ЗАРАНЕЕ ПОДПИСАННЫЙ переход VAULT → UNVAULT и кладёт рядом
//           с сейфом разрешение для сторожа (подписи main и pult). Без разрешения
//           сторож примет вывод за кражу и отменит его.
//   finish  когда прошло N блоков — подписывает и публикует перевод из UNVAULT на
//           ваш адрес. Сумма, получатель и комиссия показываются ИЗ БАЙТОВ готовой
//           транзакции, и без ответа «да» ничего не уходит.
//   cancel  отменяет начатый вывод заранее подписанной отменой: деньги
//           возвращаются в сейф следующего уровня. Ключи для этого не нужны —
//           так и задумано: отменить должен суметь и сторож.
//   status  где сейчас деньги и что можно сделать.
//
// Чего команда НЕ делает (честно): частичный вывод (выводится всё — сдача из
// UNVAULT требует нового сейфа, см. change_vault.js), разгон застрявшей
// транзакции, аварийный путь по одному ключу main (--path deviceLoss есть, но
// ждать его надо P блоков) и вывод по холодному ключу revault.
//
// Основная фраза: --mnemonic-file <файл> или ввод в терминале без показа на
// экране. Аргументом командной строки фраза НЕ принимается: командную строку
// видят все пользователи машины.

const fs = require('fs');
const path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const OK = require('../src/vault/keys/owner.js');
const K = require('../src/vault/covenant/kinds.js');
const { loadVault } = require('../src/vault/covenant/lifecycle.js');
const { buildUnvaultSpend } = require('../src/vault/covenant/transitions.js');
const { parseTx } = require('../src/vault/tx_parser/parse.js');
const { inspectLevel, authorizeUnvault, verifyUnvaultNote, noteKey } = require('../src/vault/watcher/watcher.js');
const { NETWORKS, normalizeAddress, assertNodeNetwork, assertMainnetOpen } = require('../src/vault/network_rules/networks.js');
const { assertFastWithdrawPaid, feeTxList, feeOpId, policyFor, feeForVault, coinFeeForVault, formatAncr, livePolicy, FEE_POLICY } = require('../src/vault/fee_control/ancr_fee.js');

const NOTES_FILE = 'unvault-notes.json';
const FEE_RECORD_FILE = 'fee-accepted.json';

// ── аргументы ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const CMD = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;
const arg = (name, def = null) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name) => argv.includes('--' + name);

if (!CMD || has('help') || !['status', 'start', 'finish', 'cancel', 'fee-id'].includes(CMD)) {
  console.log(`вывод из сейфа

  status  --dir <каталог сейфа>
  start   --dir <каталог> [--mnemonic-file <файл с основной фразой>] [--revault-file <файл с запасной фразой>]
          (сейф FORTRESS: вывод подтверждается запасной фразой — без неё сторож отменит вывод)
  finish  --dir <каталог> --to <адрес> [--mnemonic-file <файл>] [--fee-rate <сат/вБ>] [--path normal|deviceLoss]
          [--fee-tx <хэш перевода ANCR>[,<хэш доплаты>…]]  (если быстрый вывод оплачивается в ANCR)
  fee-id  --dir <каталог>   идентификатор операции для оплаты быстрого вывода в ANCR
  cancel  --dir <каталог>

  --yes   не спрашивать подтверждение в терминале (для автоматизации)

  переменные окружения: AV_RPC_URL, AV_RPC_AUTH (по умолчанию av:avtest), AV_ETH_RPC (узел Ethereum: переключатель UTXO ⇄ ANCR и проверка оплаты; off — не обращаться)`);
  process.exit(CMD && !has('help') ? 2 : 0);
}

const DIR = arg('dir');
if (!DIR) { console.error('укажите --dir: каталог сейфа'); process.exit(2); }

const line = (s = '') => console.log(s);
const fail = (code, msg) => { const e = new Error(msg); e.code = code; return e; };
const satsToCoin = (v) => { const s = BigInt(v).toString().padStart(9, '0'); return `${s.slice(0, -8)}.${s.slice(-8)}`; };

// ── узел ─────────────────────────────────────────────────────────────────────
let rpcId = 0;
function makeRpc(net, netKey) {
  const url = process.env.AV_RPC_URL || net.rpc;
  const auth = 'Basic ' + Buffer.from(process.env.AV_RPC_AUTH || 'av:avtest').toString('base64');
  return async (m, p = []) => {
    if (!url) throw fail('NO_RPC', `для сети ${netKey} не задан адрес узла: укажите AV_RPC_URL`);
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ jsonrpc: '1.0', id: ++rpcId, method: m, params: p }) });
    const j = await r.json().catch(() => { throw new Error(`${m}: узел ответил не JSON`); });
    if (j.error) throw new Error(`${m}: ${j.error.message}`);
    return j.result;
  };
}

// Узел Ethereum нужен ТОЛЬКО быстрому выводу: прочитать переключатель UTXO ⇄ ANCR
// и проверить оплату в ANCR. Сейф, отмена и медленный путь без него работают.
// Не задан — публичный узел нужной сети; AV_ETH_RPC=off — не обращаться вовсе
// (тогда комиссия в монете).
const PUBLIC_ETH_RPC = { 1: 'https://ethereum-rpc.publicnode.com', 11155111: 'https://ethereum-sepolia-rpc.publicnode.com' };
function makeEthRpc(netKey) {
  const env = process.env.AV_ETH_RPC;
  const url = env === 'off' ? null : env || (FEE_POLICY[netKey] && PUBLIC_ETH_RPC[FEE_POLICY[netKey].ethChainId]);
  if (!url) return null;
  let id = 0;
  return async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json().catch(() => { throw new Error(`${method}: узел ответил не JSON`); });
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
}

// Ставка комиссии для показа человеку (0,5 %).
let FEE_BPS_SHOWN = null;
const bundleFeeShare = () => FEE_BPS_SHOWN === null ? 'доля' : `${FEE_BPS_SHOWN / 100} %`;

// Курс по рынку (переключатель на 1): человек видит, из каких цен и откуда взят
// курс, — иначе тариф в ANCR выглядел бы числом с потолка.
function showMarket(p, netKey) {
  if (!p || p.auto !== true || !p.market) return;
  const T = String(netKey).split('-')[0].toUpperCase();
  line(`курс по рынку: 1 ${T} = $${p.market.coinUsd}, 1 ANCR = $${p.market.ancrUsd} → ${formatAncr(p.ancrPerBtc)} ANCR за 1 ${T}`);
  line(`источники: ${p.market.sources.join('; ')}`);
}

// ── ввод ─────────────────────────────────────────────────────────────────────
function ask(prompt, { hidden = false } = {}) {
  return new Promise((resolve) => {
    // Скрытый ввод: строка читается, но на экран не выводится НИЧЕГО — у readline
    // вместо терминала «глухой» выход, а приглашение печатается отдельно.
    const sink = new (require('stream').Writable)({ write(chunk, enc, cb) { cb(); } });
    const rl = require('readline').createInterface({ input: process.stdin, output: hidden ? sink : process.stdout, terminal: true });
    if (hidden) process.stdout.write(prompt);
    rl.question(hidden ? '' : prompt, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}
async function confirm(question) {
  if (has('yes')) return;
  if (!process.stdin.isTTY) throw fail('NO_TERMINAL', 'подтвердить некому: терминала нет. Для автоматизации есть --yes');
  const a = await ask(`${question} Введите «да»: `);
  if (!/^(да|д|yes|y)$/i.test(String(a).trim())) throw fail('NOT_CONFIRMED', 'не подтверждено — ничего не отправлено');
}
async function readPhrase() {
  const file = arg('mnemonic-file');
  if (file) return fs.readFileSync(file, 'utf8').trim().split(/\s+/).join(' ');
  if (!process.stdin.isTTY) throw fail('NO_PHRASE', 'основная фраза не задана: укажите --mnemonic-file');
  return String(await ask('Основная фраза (ввод не показывается): ', { hidden: true })).trim().split(/\s+/).join(' ');
}

// Ключи владельца из фразы — и сверка с паспортом. Не та фраза обнаруживается
// ЗДЕСЬ, а не отказом сети после публикации.
const levelsIn = (bundle) => (bundle.presigned.chain ? bundle.presigned.chain.levels.length : 1);
function ownerKeys(phrase, bundle, level) {
  const list = OK.ownerKeys(K.kindOf(bundle), phrase, bundle.netKey, levelsIn(bundle));
  if (!OK.isOwner(list, bundle))
    throw fail('NOT_OWNER', 'эта фраза не от этого сейфа: ключи main и pult из неё не совпадают с паспортом');
  return OK.ofLevel(list, level);
}

// ── записка сторожу ──────────────────────────────────────────────────────────
function readNotes(dir) {
  const f = path.join(dir, NOTES_FILE);
  if (!fs.existsSync(f)) return {};
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { throw fail('NOTES_CORRUPT', `файл разрешений ${f} не читается: ${e.message}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw fail('NOTES_CORRUPT', `файл разрешений ${f} испорчен`);
  return j;
}
function writeNotes(dir, notes) {
  const f = path.join(dir, NOTES_FILE), tmp = f + '.новый';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(notes, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
}

// Запись о принятой оплате быстрого вывода — отдельным файлом, а не в файле
// разрешений: тот читает сторож, и бухгалтерия комиссии его трогать не должна.
// Испорченная запись — не беда: оплата просто проверяется по текущему курсу.
function readFeeRecord(dir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, FEE_RECORD_FILE), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; }
  catch { return null; }
}
function writeFeeRecord(dir, rec) {
  const f = path.join(dir, FEE_RECORD_FILE), tmp = f + '.новый';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(rec, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
}

// ── состояние ────────────────────────────────────────────────────────────────
// Уровни цепочки проходятся по порядку: деньги лежат на первом уровне, который
// не пройден. IDLE — в сейфе, UNVAULTED — вывод начат и окно идёт.
async function locate(rpc, bundle) {
  const levels = bundle.presigned.chain
    ? bundle.presigned.chain.levels
    : [{ index: 0, from: bundle.funding, transition: bundle.presigned.unvault, cancel: null }];
  for (const L of levels) {
    const st = await inspectLevel(rpc, L);
    if (st.state !== 'PASSED') return { L, state: st.state, confirmations: st.confirmations, levels };
  }
  return { L: null, state: 'PASSED', confirmations: null, levels };
}

async function inMempoolOrChain(rpc, txid, vout) {
  try { await rpc('getmempoolentry', [txid]); return true; } catch { /* не в мемпуле — может, уже в блоке */ }
  try { return (await rpc('gettxout', [txid, vout, true])) !== null; } catch { return false; }
}
async function publish(rpc, raw, what) {
  const want = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;
  let got;
  try { got = await rpc('sendrawtransaction', [raw]); }
  catch (e) {
    if (/already|txn-already/i.test(e.message) && await inMempoolOrChain(rpc, want, 0)) return want;
    throw fail('PUBLISH_FAILED', `${what}: узел не принял транзакцию — ${e.message}`);
  }
  // txid считается из байтов, а узел отдельно спрашивается, видит ли он её.
  if (got !== want || !(await inMempoolOrChain(rpc, want, 0)))
    throw fail('PUBLISH_UNCONFIRMED', `${what}: узел ответил «принято», но транзакции ${want} у себя не показывает`);
  return want;
}

(async () => {
  const { bundle, unvaults: Us, vault: V } = loadVault(DIR);
  const netKey = bundle.netKey, net = NETWORKS[netKey];
  // Жёсткий запрет проекта: боевая сеть закрыта, пока её не открыл владелец проекта.
  try { assertMainnetOpen(netKey, 'vault'); } catch (e) { throw fail(e.code, e.message); }
  if (CMD === 'fee-id') {
    line(`идентификатор операции «быстрый вывод из этого сейфа»: ${feeOpId(bundle)}`);
    line('его дописывают к переводу ANCR на адрес проекта; оплата за один сейф другому не подходит');
    const live = await livePolicy(netKey, { ethRpc: makeEthRpc(netKey) });
    if (live.note) line(live.note);
    const p = policyFor(netKey, live.policy);
    if (!p) line('в этой сети быстрый вывод сейчас бесплатный');
    else if (p.mode === 'coin') {
      const c = coinFeeForVault(bundle, p);
      line(`комиссия быстрого вывода: ${satsToCoin(c.amount)} ${net.ticker} (${p.feeBps / 100} % от суммы сейфа) — отдельным выходом той же транзакции на ${c.address}`);
    } else {
      showMarket(p, netKey);
      line(`тариф быстрого вывода: ${formatAncr(feeForVault(bundle, p))} ANCR на ${p.feeAddress}`);
      if (p.auto === true) {
        line('курс считается заново при finish: платите ближе к концу ожидания, перед самой командой finish');
        line('если курс за это время уйдёт больше чем на 10 %, finish назовёт разницу — её доплачивают вторым переводом');
        line('с тем же идентификатором и передают оба хэша через запятую: --fee-tx <хэш>,<хэш доплаты>');
      }
    }
    line('медленный вывод (--path deviceLoss), отмена и сторож — бесплатны всегда');
    return;
  }
  const rpc = makeRpc(net, netKey);
  await assertNodeNetwork(rpc, netKey);
  const N = bundle.N, P = bundle.P;
  const where = await locate(rpc, bundle);
  const L = where.L;

  if (CMD === 'status') {
    line(`сейф ${bundle.vault.address} (${net.name}), обычный вывод через ${N} блоков, по одной основной фразе — через ${P}`);
    if (!L) { line('состояние: на узле нет ни одного выхода этого сейфа — он либо выведен, либо ещё не пополнен'); return; }
    const amount = where.state === 'IDLE' ? L.from.amount : L.transition.carried;
    if (where.state === 'IDLE') {
      line(`состояние: деньги В СЕЙФЕ (уровень ${L.index}), ${satsToCoin(amount)} ${net.ticker}, подтверждений ${where.confirmations}`);
      line('что можно: начать вывод — команда start');
      if (!L.cancel) line('внимание: это ПОСЛЕДНИЙ уровень цепочки — начатый отсюда вывод отменить заранее подписанной отменой уже нельзя');
    } else {
      const left = Math.max(0, N - where.confirmations);
      line(`состояние: ВЫВОД НАЧАТ (уровень ${L.index}), ${satsToCoin(amount)} ${net.ticker}, подтверждений ${where.confirmations}`);
      line(left ? `что можно: ждать ещё ${left} блоков и затем finish; либо отменить — cancel` : 'что можно: завершить вывод — finish; либо отменить — cancel');
      const note = readNotes(DIR)[noteKey(L.from.txid, L.from.vout)];
      const ok = verifyUnvaultNote(note, L.from.txid, L.from.vout, K.levelKeys(bundle, L.index), netKey);
      line(ok ? 'разрешение сторожу: есть (сторож этот вывод не отменит)'
              : 'разрешение сторожу: НЕТ — сторож считает этот вывод чужим и отменит его. Если вывод начали не вы — так и должно быть');
    }
    return;
  }

  if (CMD === 'start') {
    if (!L) throw fail('NO_EVIDENCE', 'на узле нет выходов этого сейфа: выводить нечего (или сейф ещё не пополнен)');
    if (where.state !== 'IDLE') throw fail('ALREADY_STARTED', `вывод уже начат (уровень ${L.index}): дождитесь ${N} блоков и выполните finish`);
    const keys = ownerKeys(await readPhrase(), bundle, L.index);
    line(`начинаю вывод: ${satsToCoin(L.from.amount)} ${net.ticker} из сейфа уровня ${L.index}; завершить можно будет через ${N} блоков`);
    if (!L.cancel) line('внимание: это ПОСЛЕДНИЙ уровень цепочки отмен — отменить этот вывод заранее подписанной отменой будет нельзя');
    await confirm('Начать вывод?');
    // Разрешение пишется ДО публикации: сторож обходит сейфы постоянно, и
    // переход, появившийся раньше разрешения, он примет за кражу и отменит.
    const notes = readNotes(DIR);
    let paper = [];
    if (bundle.level === 'FORTRESS') {
      const rf = arg('revault-file');
      if (!rf && !process.stdin.isTTY) throw fail('NO_REVAULT', 'сейф FORTRESS: вывод подтверждается запасной фразой — укажите --revault-file');
      const rph = rf ? fs.readFileSync(rf, 'utf8').trim().split(/\s+/).join(' ')
        : String(await ask('Запасная фраза с бумаги (ввод не показывается): ', { hidden: true })).trim().split(/\s+/).join(' ');
      paper = OK.revaultKeys(K.kindOf(bundle), rph, netKey, levelsIn(bundle));
      if (hex.encode(paper[0].pub) !== bundle.keys.revault) { OK.wipe(paper); throw fail('WRONG_REVAULT', 'это не запасная фраза этого сейфа — вывод не начат'); }
    }
    let note;
    try { note = authorizeUnvault({ netKey, txid: L.from.txid, vout: L.from.vout, mainPriv: keys.main.priv, pultPriv: keys.pult.priv, revaultPriv: paper.length ? OK.ofLevel(paper, L.index).priv : null }); }
    finally { OK.wipe(paper); }
    if (!verifyUnvaultNote(note, L.from.txid, L.from.vout, K.levelKeys(bundle, L.index), netKey) || (bundle.level === 'FORTRESS' && !note.sigRevault))
      throw fail('NOTE_INVALID', 'разрешение не прошло собственную проверку — вывод не начат');
    notes[noteKey(L.from.txid, L.from.vout)] = note;
    writeNotes(DIR, notes);
    line(`разрешение сторожу записано: ${path.join(DIR, NOTES_FILE)}`);
    const txid = await publish(rpc, L.transition.raw, 'переход VAULT → UNVAULT');
    line(`вывод начат: ${txid}`);
    line(`дальше: дождитесь ${N} подтверждений и выполните finish --dir ${DIR} --to <ваш адрес>`);
    return;
  }

  if (CMD === 'cancel') {
    if (!L || where.state !== 'UNVAULTED') throw fail('NOTHING_TO_CANCEL', 'отменять нечего: вывод не начат');
    if (!L.cancel) throw fail('TERMINAL_LEVEL', 'это последний уровень цепочки: заранее подписанной отмены для него нет. Вернуть деньги в сейф отсюда можно только запасной фразой');
    line(`отменяю вывод уровня ${L.index}: деньги вернутся в сейф следующего уровня (${L.cancel.to})`);
    await confirm('Отменить вывод?');
    const txid = await publish(rpc, L.cancel.raw, 'отмена');
    line(`отмена отправлена: ${txid}`);
    return;
  }

  if (CMD === 'finish') {
    if (!L || where.state !== 'UNVAULTED') throw fail('NOT_STARTED', 'вывод не начат: сначала выполните start');
    const pathName = arg('path', 'normal');
    if (!['normal', 'deviceLoss'].includes(pathName)) throw fail('BAD_PATH', '--path: normal или deviceLoss');
    const toRaw = arg('to');
    if (!toRaw) throw fail('NO_DESTINATION', 'укажите --to: адрес, на который вывести');
    const to = normalizeAddress(toRaw, net);
    // Получатель не должен быть адресом этого же сейфа: монета, пришедшая на
    // адрес VAULT обычным переводом, не выйдет оттуда никогда.
    let toScript;
    try { toScript = hex.encode(btc.OutScript.encode(btc.Address(net).decode(to))); }
    catch { throw fail('WRONG_NETWORK', `адрес получателя не разбирается в сети ${netKey}: ${toRaw}`); }
    const own = new Set([hex.encode(V.p.script), ...Us.map((u) => hex.encode(u.p.script)),
      ...where.levels.map(x => x.vault && x.vault.script).filter(Boolean).map(s => String(s).toLowerCase())]);
    if (own.has(toScript)) throw fail('VAULT_ADDRESS', 'получатель — адрес этого же сейфа. Вывести на него нельзя: деньги оттуда не выйдут');

    // ОПЛАТА БЫСТРОГО ВЫВОДА — ДО ключей и подписи. Медленный путь бесплатен
    // всегда; там, где оплата не требуется, проверка ничего не делает.
    let paid = { required: false };
    try {
      // Ставка и адрес — из кода; монета или ANCR — по переключателю Creator в
      // Ethereum (livePolicy). Медленному пути Ethereum не нужен вовсе.
      const ethRpc = pathName === 'normal' ? makeEthRpc(netKey) : null;
      const live = pathName === 'normal' ? await livePolicy(netKey, { ethRpc }) : { policy: FEE_POLICY, note: null };
      if (live.note) line(live.note);
      const policy = live.policy;
      if (policy[netKey]) FEE_BPS_SHOWN = policy[netKey].feeBps;
      showMarket(policy[netKey], netKey);
      // Оплата, которую эта команда уже приняла раньше (finish прервали после
      // проверки): если названы те же переводы, сдвиг курса доплаты не требует.
      const opId = feeOpId(bundle);
      const given = arg('fee-tx') ? feeTxList(arg('fee-tx')) : [];
      const rec = readFeeRecord(DIR);
      const acceptedBefore = rec && rec.opId === opId && Array.isArray(rec.txs) && rec.txs.length && rec.txs.every(h => given.includes(h))
        && /^[1-9][0-9]{0,77}$/.test(String(rec.total)) ? BigInt(rec.total) : null;
      paid = await assertFastWithdrawPaid({ bundle, path: pathName, txHash: arg('fee-tx'), ethRpc, policy, acceptedBefore });
      if (paid.mode === 'ancr') writeFeeRecord(DIR, { opId, txs: paid.txs, total: paid.amount.toString(), at: new Date().toISOString() });
      if (paid.mode === 'ancr') line(`оплата быстрого вывода подтверждена: ${formatAncr(paid.amount)} ANCR (тариф ${formatAncr(paid.tariff)}${paid.auto ? ', по рынку' : ''}), подтверждений ${paid.confirmations}`);
    } catch (e) { throw fail(e.code || 'FEE_REQUIRED', e.message); }

    const phrase = await readPhrase();
    // Какие из ключей нужны пути, решает сам скрипт сейфа: у прежнего вида медленный вывод — main, у нынешнего — late.
    const keys = ownerKeys(phrase, bundle, L.index);
    const utxo = { txid: L.transition.txid, vout: 0, amount: BigInt(L.transition.carried), confirmations: where.confirmations };

    // Ставка: названная человеком, иначе оценка узла, иначе пол сети. Размер
    // берётся у НАСТОЯЩЕЙ подписанной транзакции: первая сборка — чтобы его
    // узнать, вторая — уже с итоговой комиссией. Потолки комиссии держит сам
    // сборщик (checkFee).
    let rate = arg('fee-rate') !== null ? Number(arg('fee-rate')) : null;
    if (rate === null) {
      try { const est = await rpc('estimatesmartfee', [6]); if (est && est.feerate > 0) rate = Math.ceil(est.feerate * 1e5); } catch { /* узел без оценки */ }
      if (rate === null) rate = net.presignMinFeeRate || 2;
    }
    if (!(rate >= 1) || rate > 5000) throw fail('BAD_FEERATE', 'ставка комиссии: от 1 до 5000 сат/вБ');
    // Комиссия проекта в монете — отдельный выход той же транзакции (режим coin).
    const projectFee = paid.mode === 'coin' ? { script: paid.output.script, amount: paid.output.amount } : null;
    if (projectFee && own.has(String(paid.output.script).toLowerCase()))
      throw fail('VAULT_ADDRESS', 'адрес проекта для комиссии совпал с адресом этого сейфа — вывод остановлен');
    const build = (feeSats) => buildUnvaultSpend({ unvaultState: Us[L.index], path: pathName, utxo, toAddress: to, projectFee,
      sendAmount: 'all', feeSats, keys, network: net });
    const probe = build(1000n);
    const fee = BigInt(Math.ceil(rate * probe.vsize));
    const spend = build(fee);

    // Человеку показывается то, что РЕАЛЬНО лежит в байтах, а не параметры вызова.
    const p = parseTx(spend.raw, [utxo.amount]);
    line('\n──────── ПОДТВЕРДИТЕ ВЫВОД ────────');
    const toScriptHex = hex.encode(btc.OutScript.encode(btc.Address(net).decode(to)));
    for (const o of p.outputs) {
      let addr = null;
      try { addr = btc.Address(net).encode(btc.OutScript.decode(hex.decode(o.script))); } catch { /* нестандартный выход */ }
      const isFee = projectFee && o.script === projectFee.script && o.amount === projectFee.amount;
      line(`  ${satsToCoin(o.amount)} ${net.ticker} → ${addr || '(нестандартный выход)'}` +
           (o.script === toScriptHex ? '' : isFee ? `  ← комиссия проекта (${bundleFeeShare()} от суммы сейфа)` : '  ← НЕ названный вами адрес'));
    }
    line(`  комиссия: ${satsToCoin(p.fee)} ${net.ticker} (${rate} сат/вБ, ${p.vsize} вБ)`);
    line(`  txid: ${spend.txid}`);
    // Байты обязаны быть ровно тем, что показано: получатель, и — только в режиме
    // «комиссия в монете» — один выход на адрес проекта ровно на рассчитанную сумму.
    const expected = projectFee ? 2 : 1;
    const feeOk = !projectFee || (p.outputs[1] && p.outputs[1].script === projectFee.script && p.outputs[1].amount === projectFee.amount);
    if (p.outputs.length !== expected || p.outputs[0].script !== toScriptHex || !feeOk)
      throw fail('TX_DRIFT', 'собранная транзакция платит не только на названный адрес и комиссию проекта — вывод остановлен');
    await confirm('Всё верно?');
    const txid = await publish(rpc, spend.raw, 'вывод');
    line(`вывод отправлен: ${txid}`);
    return;
  }
})().catch((e) => { console.error(`\nне получилось: ${e.code ? e.code + ': ' : ''}${e.message}`); process.exit(1); });
