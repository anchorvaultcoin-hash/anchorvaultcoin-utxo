#!/usr/bin/env node
// СОЗДАНИЕ СЕЙФА — команда для человека, а не для разработчика.
//
// Зачем отдельный скрипт. Сейф нельзя создать в браузере: рождаются приватные
// ключи, поднимаются изолированные процессы-подписанты, пишется каталог на диск.
// Поэтому пульт про создание только РАССКАЗЫВАЕТ, а делает эту работу здесь, на
// машине владельца.
//
// Что происходит по шагам:
//   1. проверяется сеть и узел (кошелёк должен иметь баланс — пополнение делает он);
//   2. рождаются ключи ТРЁХ РАЗНЫХ доменов: main и pult из основной фразы,
//      revault — из СВОЕЙ отдельной фразы (класс U-13: один seed на всё = одна
//      кража на всё), ключ якоря сторожа — случайный;
//   3. строится сейф: предподписанная цепочка отмен глубины --depth;
//   4. bundle проверяется и помечается READY — и только ПОСЛЕ этого публикуется
//      пополнение (иначе деньги могут лечь на адрес без готового пути наружу);
//   5. печатается ядро резерва: одна строка, из которой сейф восстанавливается
//      без этого репозитория.
//
// Секреты печатаются ОДИН раз в консоль и НЕ пишутся на диск. Исключение —
// ключ якоря сторожа: он не открывает деньги сейфа, им оплачивается разгон
// отмены, и сторожу он нужен постоянно.
//
// Запуск:
//   node scripts/vault_new.js --dir ~/btc-vault --net btc-signet --amount 0.001
//   AV_RPC_URL=http://127.0.0.1:38332/ AV_RPC_AUTH=user:pass node scripts/vault_new.js …

const fs = require('fs');
const os = require('os');
const path = require('path');
const { hex } = require('@scure/base');
const { rememberVault } = require('../src/vault/registry.js');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { createVault, loadVault, withoutSignatures } = require('../src/vault/covenant/lifecycle.js');
const { sealCore } = require('../src/vault/recovery/core.js');
const { generateRevaultMnemonic } = require('../src/vault/keys/domains.js');
const OK = require('../src/vault/keys/owner.js');
const { anchorFor } = require('../src/vault/covenant/transitions.js');
const { NETWORKS, assertMainnetOpen, assertVaultAmount } = require('../src/vault/network_rules/networks.js');

// ── аргументы ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name) => argv.includes('--' + name);

if (has('help') || !argv.length) {
  console.log(`создание сейфа

  --dir <путь>        куда положить сейф (каталог создаётся, должен быть пустым)
  --net <сеть>        btc-signet | btc-regtest | ltc-testnet4 | ltc-regtest
  --amount <BTC>      сколько положить в сейф (пополняет кошелёк узла)
  --level <уровень>   SAFE | VAULT | FORTRESS (на regtest ещё TEST_FAST), по умолчанию SAFE
  --depth <N>         сколько заранее подписанных отмен, по умолчанию 2
  --mnemonic-file <путь>  взять основную фразу из файла вместо новой
  --words <12|24>     длина новых фраз (владельца и revault), по умолчанию 24
  --fund-fee-rate <сат/вБ>  ставка комиссии пополнения (если узел не может оценить её сам)
  --old-kind          прежний вид сейфа (Taproot): только на regtest, для проверок
  --yes               не спрашивать «фразы записаны?» перед отправкой денег (для автоматизации)

  переменные окружения: AV_RPC_URL, AV_RPC_AUTH (по умолчанию av:avtest), AV_RPC_WALLET (кошелёк узла, по умолчанию av)`);
  process.exit(0);
}

const NETKEY = arg('net');
const net = NETWORKS[NETKEY];
if (!net) { console.error('укажите --net: ' + Object.keys(NETWORKS).filter(k => NETWORKS[k].release !== 'rejected').join(' | ')); process.exit(2); }
// Боевая сеть открывается одной строкой в таблице выпуска (networks.js), а не
// флагом этой команды.
try { assertMainnetOpen(NETKEY, 'vault'); }
catch (e) {
  console.error(`сеть ${NETKEY} — боевая. Этот модуль в майнет не выпущен.`);
  console.error('Пользуйтесь тестовыми сетями: btc-signet, ltc-testnet4, btc-regtest, ltc-regtest.');
  process.exit(2);
}
const DIR = arg('dir');
if (!DIR) { console.error('укажите --dir: куда положить сейф'); process.exit(2); }
const IS_REGTEST = net.chain === 'regtest';
const LEVEL = arg('level', IS_REGTEST ? 'TEST_FAST' : 'SAFE');
const DEPTH = Number(arg('depth', 2));
const WORDS = Number(arg('words', 24));
if (WORDS !== 12 && WORDS !== 24) { console.error('--words: 12 или 24'); process.exit(2); }
const AMOUNT = Number(arg('amount', IS_REGTEST ? 0.3 : 0.001));
const IS_LTC = NETKEY.startsWith('ltc');
const KEYED = net.anchor === 'p2wsh-key';
const FEE = BigInt(process.env.AV_FEE || (IS_LTC ? 9000 : 2000));
const CFEE = BigInt(process.env.AV_CANCEL_FEE || (IS_LTC ? 12000 : 2500));
// Новые сейфы — только нынешнего вида (P2WSH): до первой траты ключи в сети не видны.
const KIND = has('old-kind') ? 'tr' : 'wsh';
if (KIND === 'tr' && !IS_REGTEST) { console.error('--old-kind: прежний вид сейфа открывается только на regtest, для проверок'); process.exit(2); }
if (!Number.isInteger(DEPTH) || DEPTH < 0 || DEPTH > 10) { console.error('--depth: целое 0..10'); process.exit(2); }
if (!(AMOUNT > 0)) { console.error('--amount: положительное число'); process.exit(2); }
const FUND_FEE_RATE = arg('fund-fee-rate', process.env.AV_FUND_FEE_RATE || null) === null ? null
  : Number(arg('fund-fee-rate', process.env.AV_FUND_FEE_RATE));
if (FUND_FEE_RATE !== null && !(FUND_FEE_RATE >= 1 && FUND_FEE_RATE <= 1000)) { console.error('--fund-fee-rate: от 1 до 1000 сат/вБ'); process.exit(2); }
// Лимит вклада боевой сети — до любых действий: ни ключей, ни каталога, ни узла.
try { assertVaultAmount(NETKEY, BigInt(Math.round(AMOUNT * 1e8))); }
catch (e) { console.error(e.message); process.exit(2); }

// ── узел ─────────────────────────────────────────────────────────────────────
const RPC = process.env.AV_RPC_URL || net.rpc;
const AUTH = 'Basic ' + Buffer.from(process.env.AV_RPC_AUTH || 'av:avtest').toString('base64');
// Кошелёк узла, из которого пополняется сейф. «av» — имя тестовых стендов проекта.
const RPC_WALLET = process.env.AV_RPC_WALLET || 'av';
let rpcId = 0;
async function rpc(m, p = [], wallet = false) {
  if (!RPC) throw new Error(`для сети ${NETKEY} не задан адрес узла: укажите AV_RPC_URL`);
  const r = await fetch(RPC + (wallet ? `wallet/${encodeURIComponent(RPC_WALLET)}` : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++rpcId, method: m, params: p }) });
  const j = await r.json().catch(() => { throw new Error(`${m}: узел ответил не JSON`); });
  if (j.error) throw new Error(`${m}: ${j.error.message}`);
  return j.result;
}
const addrOf = (spk) => spk.address || (spk.addresses && spk.addresses[0]);

// Пополнение собирает кошелёк узла. Байты НЕ публикуются здесь: их опубликует
// шаг 4, когда bundle уже готов и проверен.
const makeFunder = (amt) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  // Ставку пополнения можно назвать явно: узел в тихой сети (signet, свежий
  // узел) не умеет оценить её сам и отказывает «Fee estimation failed».
  const fundOpts = { replaceable: false };
  if (FUND_FEE_RATE !== null) fundOpts.fee_rate = FUND_FEE_RATE;
  const funded = await rpc('fundrawtransaction', [raw, fundOpts], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  if (vout < 0) throw new Error('в пополнении нет выхода на адрес сейфа');
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};

const line = (s = '') => console.log(s);
const box = (title, body) => { line(); line('┌─ ' + title); for (const b of body) line('│  ' + b); line('└─'); };

(async () => {
  line(`сейф на ${net.name}, уровень ${LEVEL}, отмен в запасе: ${DEPTH}`);
  const info = await rpc('getblockchaininfo');
  if (info.chain !== net.chain) throw new Error(`узел в сети ${info.chain}, а выбрана карточка ${NETKEY}`);
  if (!IS_REGTEST && info.initialblockdownload) throw new Error('узел ещё синхронизируется — дождитесь конца загрузки');
  const bal = await rpc('getbalance', [], true);
  if (bal < AMOUNT + 0.0005) throw new Error(`на кошельке узла ${bal}, нужно минимум ${AMOUNT + 0.0005}`);
  if (fs.existsSync(path.join(DIR, 'bundle.json'))) throw new Error(`в ${DIR} уже есть сейф — выберите другой каталог`);
  fs.mkdirSync(DIR, { recursive: true });

  // ── ключи трёх доменов ──
  const ownerPhrase = arg('mnemonic-file')
    ? fs.readFileSync(arg('mnemonic-file'), 'utf8').trim()
    : generateMnemonic(wordlist, WORDS === 24 ? 256 : 128);
  const keys = OK.ownerKeys(KIND, ownerPhrase, NETKEY, DEPTH + 1);
  const revaultPhrase = generateRevaultMnemonic(WORDS);
  const revault = OK.revaultKeys(KIND, revaultPhrase, NETKEY, DEPTH + 1).map((k) => Object.assign(k, { keepPriv: true }));
  const anchorPriv = Uint8Array.from(randomBytes(32));
  const anchorPub = secp256k1.getPublicKey(anchorPriv, true);

  // ПРАВА НА ФАЙЛ КЛЮЧА ПРОВЕРЯЮТСЯ ДО СЕЙФА И ДО ДЕНЕГ.
  // Эта проверка стояла ПОСЛЕ публикации пополнения и завершала процесс. На
  // каталоге без прав POSIX (флешка FAT/exFAT/NTFS, SMB, /mnt/c) она срабатывает
  // всегда — и деньги оставались на адресе сейфа, а основной фразы ещё не были
  // показаны и не лежали нигде. Заморозка навсегда. Отказ правильный, но стоять
  // он обязан там, где отказаться ещё можно: до создания сейфа.
  // Ключ якоря нужен сторожу постоянно; денег сейфа он не открывает — но им
  // ЗАНИМАЮТ якорный выход, а значит срывают разгон отмены. Без разгона скупая
  // отмена не проходит в блок, и по истечении таймлока выигрывает атакующий.
  // Поэтому файл секретный, и права на него ПРОВЕРЯЮТСЯ, а не только просятся:
  // параметр mode у writeFileSync действует ТОЛЬКО при создании файла. Если файл
  // уже есть с правами 644 (прошлая версия, правка руками, распакованный архив),
  // ключ ложится в него открытым для любого пользователя машины — проверено.
  const keyFile = path.join(DIR, 'watcher-anchor.key');
  fs.writeFileSync(keyFile, hex.encode(anchorPriv) + '\n', { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch (e) {
    console.error(`не удалось закрыть права на ${keyFile}: ${e.message}`);
  }
  {
    const m = fs.statSync(keyFile).mode & 0o777;
    if (m !== 0o600) {
      // Молчать здесь нельзя: это ключ, и он лежит открытым.
      console.error(`ОТКАЗ: у файла ключа якоря права ${m.toString(8)}, нужно 600. ` +
        'Файл удалён, чтобы ключ не остался открытым. Проверьте права на каталог и повторите.');
      try { fs.unlinkSync(keyFile); } catch { /* уже нет */ }
      process.exit(1);
    }
  }


  line('\nсоздаю сейф (рождаются одноразовые ключи переходов, каждый подписывает ровно один раз)…');
  let signedFunding = null;
  const V = await withSetupSigners(DEPTH + 1, (ss) => createVault({
    dir: DIR, netKey: NETKEY, level: LEVEL, ...OK.forCreate(KIND, keys, revault),
    mnemonics: [ownerPhrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 },
    anchorPub: KEYED ? anchorPub : null, signers: ss, chainDepth: DEPTH,
    // Подписанное пополнение остаётся в памяти до ответа «да»; в паспорт идут байты без подписей.
    fund: async (address) => { const f = await makeFunder(AMOUNT)(address); signedFunding = f.raw; return { ...f, raw: withoutSignatures(f.raw, f.txid) }; },
    feeSats: FEE, cancelFee: CFEE,
  }));
  const loaded = loadVault(DIR, { expectedKeys: OK.expectedKeys(KIND, keys, revault) });
  if (!loaded.bound) throw new Error('сейф создан, но не сверяется с вашими ключами — это ошибка, не пополняйте его');

  // Каталог запоминается на этой машине: мост читает реестр сам и не даст
  // отправить на адрес сейфа обычный перевод (такая монета оттуда не выйдет
  // никогда). Раньше для этого нужно было не забыть флаг --vault у моста.
  const remembered = rememberVault(DIR);
  if (!remembered)
    line('внимание: каталог сейфа не удалось записать в реестр — запускайте мост с --vault ' + DIR);

  const spec = anchorFor(NETKEY, KEYED ? anchorPub : null);
  const core = sealCore(V.bundle);

  box('ЗАПИШИТЕ НА БУМАГУ — ЭТО ПОКАЗЫВАЕТСЯ ОДИН РАЗ', [
    'Основная фраза (из неё ключи, которыми вы выводите деньги):',
    '', ...chunk(ownerPhrase), '',
    'Запасная фраза (на крайний случай; хранить ОТДЕЛЬНО от первой, лучше в другом месте):',
    '', ...chunk(revaultPhrase), '',
    'Если обе фразы окажутся в одних руках — сейф теряет смысл. Это разные домены.',
  ]);
  box('ЯДРО РЕЗЕРВА (одна строка = весь сейф, без приватных ключей)', [
    ...core.match(/.{1,72}/g),
    '',
    'Из этой строки сейф восстанавливается без нашего кода и без bundle.json.',
    'Напечатайте её или сделайте QR. Секретов в ней нет.',
  ]);
  // СЕКРЕТЫ — ВЛАДЕЛЬЦУ, И ТОЛЬКО ПОТОМ ДЕНЬГИ В СЕЙФ.
  // Фразы существуют только в памяти этого процесса. Пока пополнение
  // публиковалось раньше их показа, любой сбой между двумя шагами (отказ по
  // правам файла, ошибка записи, обрыв связи с узлом уже после приёма транзакции)
  // оставлял монету на адресе, от которого ни у кого нет ключей. Теперь к моменту
  // публикации всё, что нужно для вывода, уже показано человеку, а при живом
  // терминале он ещё и подтверждает, что записал.
  if (process.stdin.isTTY && !has('yes')) {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => rl.question(
      '\nОбе фразы записаны на бумагу? Деньги уйдут в сейф только после ответа «да»: ', resolve));
    rl.close();
    if (!/^(да|д|yes|y)$/i.test(String(answer).trim())) {
      line(`пополнение НЕ отправлено. Сейф в ${DIR} создан, но пуст — каталог можно удалить.`);
      process.exit(1);
    }
  }

  // Пополнение публикуется ПОСЛЕ готового bundle: иначе деньги могут лечь на
  // адрес, для которого путь наружу ещё не подписан (B-2 аудита REPORT_15).
  let fundTxid;
  try { fundTxid = await rpc('sendrawtransaction', [signedFunding]); }
  catch (e) {
    throw new Error(`пополнение не подтверждено узлом (${e.message}). Проверьте адрес сейфа ` +
      `${V.bundle.vault.address} в обозревателе: если монеты там нет — сейф пуст и каталог ${DIR} можно удалить; ` +
      'если есть — сейф пополнен, фразы выше от него');
  }
  line(`пополнение отправлено: ${fundTxid}`);

  box('ЧТО ДАЛЬШЕ', [
    `Каталог сейфа:        ${DIR}`,
    `Адрес сейфа:          ${V.bundle.vault.address}`,
    `Положено:             ${AMOUNT} ${net.ticker} (ждём подтверждения)`,
    `Якорь:                ${spec ? spec.kind + ', ' + spec.value + ' сат' : 'нет'}`,
    `Ключ якоря сторожа:   ${keyFile} (нужен сторожу для разгона отмены)`,
    `Записан в реестр:     ${remembered || 'НЕТ — запускайте мост с --vault ' + DIR}`,
    '',
    'В пульте: раздел «Сейф на Bitcoin (UTXO)» → «Открыть паспорт сейфа» →',
    `выберите файл ${path.join(DIR, 'bundle.json')}`,
    '',
    'Сторож (он публикует отмену, если вывод затеяли не вы) запускается отдельно —',
    'см. docs/WATCHER.md. Без него сейф защищён только задержкой.',
  ]);
})().catch((e) => { console.error('\nне получилось: ' + e.message); process.exit(1); });

function chunk(phrase) {
  const w = phrase.split(/\s+/);
  const out = [];
  for (let i = 0; i < w.length; i += 6) out.push(w.slice(i, i + 6).map((x, k) => `${String(i + k + 1).padStart(2)}. ${x}`).join('   '));
  return out;
}
