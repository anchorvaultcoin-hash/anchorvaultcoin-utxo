#!/usr/bin/env node
// МОСТ ПУЛЬТА ↔ UTXO-МОДУЛЬ. Только для ТЕСТОВОГО пульта.
//
// Зачем он есть. UTXO-модуль — это Node: он читает каталог сейфа, поднимает
// изолированные процессы-подписанты, говорит с узлом. Браузерная страница этого
// не может. Второй реализации проверок в браузере быть НЕ ДОЛЖНО: две
// реализации одного правила расходятся, и расхождение всегда обнаруживается на
// деньгах. Поэтому страница ничего не считает сама — она спрашивает у моста, а
// мост зовёт РЕАЛЬНЫЕ функции модуля.
//
// Границы, которые мост держит жёстко:
//   * слушает только 127.0.0.1 (никакого внешнего интерфейса);
//   * НИКОГДА не принимает секреты: запрос с полем, похожим на приватный ключ,
//     фразу или seed, отвергается целиком — со СТРАНИЦЫ секрет не проходит;
//   * встроенный кошелёк (--wallet) — исключение ровно в одном месте: ключ
//     открывается ПРИ СТАРТЕ моста паролем из терминала или переменной
//     окружения и живёт в памяти процесса. Через HTTP он не передаётся ни в
//     одну сторону, и адрес узла страница тоже больше не вводит;
//   * ничего не публикует в сеть: обход сторожа вызывается только в режиме
//     dryRun, то есть «реши и покажи», без sendrawtransaction;
//   * ничего не пишет на диск.
//
// Запуск:  node scripts/pult_bridge.js [порт]      (по умолчанию 8777)
//          node scripts/pult_bridge.js --allow-send --wallet ~/btc-wallet \
//               --rpc http://user:pass@127.0.0.1:18443/
//          пароль кошелька: переменная AV_WALLET_PASSWORD или ввод в терминале

const http = require('http');
const fs = require('fs');
const pathMod = require('path');
const { verifyBundle, anchorKindOf, VaultInvalid } = require('../src/vault/covenant/lifecycle.js');
const { parseTx } = require('../src/vault/tx_parser/parse.js');
const { watchOnce, WatcherError } = require('../src/vault/watcher/watcher.js');
const { NETWORKS, capabilityOf, normalizeAddress, assertNodeNetwork } = require('../src/vault/network_rules/networks.js');
const { openWallet, broadcast: walletBroadcast, satsToBtc, btcToSats, maxMoneySatsFor, WalletError,
        recordSent, readSent, reviewSent } = require('../src/vault/wallet/embedded.js');
const { checkFee } = require('../src/vault/covenant/transitions.js');
const { knownVaultsStatus, registryFile } = require('../src/vault/registry.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');

const PORT = Number(process.argv.find(a => /^\d+$/.test(a)) || 8777);
// Денежные ручки (подготовить перевод, отправить) выключены по умолчанию.
// Включаются флагом --allow-send: чтобы «мост только читает» оставалось
// правдой у всех, кто его просто запустил.
const ALLOW_SEND = process.argv.includes('--allow-send');
// Встроенный кошелёк: каталог с зашифрованной фразой и адрес узла — ИСТОЧНИКА
// ДАННЫХ ЦЕПИ. Оба задаются при запуске, а не страницей: «укажите свой узел» в
// интерфейсе больше нет, и подписывает не кошелёк узла, а этот кошелёк.
const argAfter = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
};
const WALLET_DIR = argAfter('--wallet') || process.env.AV_WALLET_DIR || null;
// Подтверждение перевода В ТЕРМИНАЛЕ. Заголовки защищают от чужой страницы, но
// не от процесса на той же машине: он подделает и Origin, и Sec-Fetch-Site.
// И «хранится одна подготовка» не спасает, если страница подготовит своё
// последним. Единственное, чего не может ни то, ни другое, — нажать Enter в
// терминале владельца, увидев там получателя и сумму, разобранные ИЗ БАЙТОВ.
// Класс «действие без подписи второй стороны». У горячего кошелька вторая
// сторона — человек, и его подтверждение было НЕОБЯЗАТЕЛЬНЫМ: без флага любая
// программа на этой же машине могла двигать деньги молча (заголовки она
// подделает, а мост слушает localhost). Теперь всё наоборот: если терминал есть,
// подтверждение ВКЛЮЧЕНО по умолчанию, а выключается осознанно (--no-confirm).
// Там, где терминала нет (тесты, служба), подтверждать всё равно некому —
// включать его значило бы просто запретить переводы, поэтому там мост говорит
// об этом вслух при старте.
// Правило вынесено в функцию НАРОЧНО: в тестах терминала нет, и зашитое в
// переменную решение проверить было бы нечем — поломку такого правила не поймал
// бы ни один тест.
function confirmSendsFrom(argv, isTTY) {
  if (argv.includes('--no-confirm')) return false;      // выключено осознанно
  if (argv.includes('--confirm')) return true;          // включено явно
  return !!isTTY;                                       // есть терминал — спрашиваем человека
}
const CONFIRM_SENDS = confirmSendsFrom(process.argv, process.stdin.isTTY);
// Каталоги сейфов, переводы на адреса которых запрещены. Адрес сейфа и адрес
// кошелька выглядят одинаково (оба начинаются на bc1p), но монета, отправленная
// на сейф ОБЫЧНЫМ переводом, оттуда не выйдет никогда: выходы сейфа тратятся
// только заранее подписанными транзакциями, а для новой монеты их не существует.
// Страница уже сверяет адрес с загруженным паспортом, но полагаться на браузер
// в таком вопросе нельзя — мост знает адреса сам.
const VAULT_DIRS = process.argv.reduce((acc, a, i) => {
  if (a === '--vault' && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) acc.push(process.argv[i + 1]);
  return acc;
}, []);
// Флаг легко забыть, а последствие необратимо — поэтому сейфы, созданные на этой
// машине, мост берёт из реестра сам. Отказаться можно явно: --no-vault-registry.
const USE_VAULT_REGISTRY = !process.argv.includes('--no-vault-registry');
const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;
// Адрес узла можно дать тремя способами. Аргумент командной строки — худший из
// них: /proc/<pid>/cmdline на Linux читают ВСЕ пользователи машины, то есть
// пароль от узла виден постороннему. Поэтому есть файл и переменная окружения,
// а строка процесса ниже затирается.
const RPC_FILE = argAfter('--rpc-file');
const CHAIN_RPC = (() => {
  if (RPC_FILE) {
    try { return fs.readFileSync(RPC_FILE, 'utf8').trim() || null; }
    catch (e) { console.error(`не читается ${RPC_FILE}: ${e.message}`); process.exit(1); }
  }
  return argAfter('--rpc') || process.env.AV_PULT_RPC || null;
})();
// Затираем командную строку: всё, что было в аргументах, исчезает из списка
// процессов. Сделать это надо ПОСЛЕ разбора аргументов и до любой работы.
if (CHAIN_RPC && argAfter('--rpc') && /\/\/[^@/]*:[^@/]*@/.test(CHAIN_RPC)) {
  try { process.title = 'anchorvault-pult'; } catch { /* не вышло — не беда */ }
  console.error('внимание: адрес узла с паролем передан аргументом командной строки. ' +
    'Он был виден в списке процессов всем пользователям машины до этой секунды. ' +
    'Надёжнее: AV_PULT_RPC=… или --rpc-file <файл с правами 600>.');
}
const HOST = '127.0.0.1';
const MAX_INSPECT_NODES = 8;                // столько узлов в кворуме — с запасом
const MAX_BODY = 8 * 1024 * 1024;          // bundle с байтами пополнения бывает крупным
const RPC_TIMEOUT_MS = 10 * 60 * 1000;     // потолок ожидания узла: scantxoutset бывает долгим
// Потолок на РАЗМЕР ответа узла. Обход UTXO-сета по пятистам адресам — это
// десятки килобайт; шестьдесят четыре мегабайта даны с огромным запасом, но
// конечны, и этим отличаются от «сколько пришлёт, столько и съедим».
const MAX_RPC_BYTES = 64 * 1024 * 1024;
const SECRET_KEYS = /(priv|secret|mnemonic|seed|passphrase|password|pwd|wif|xprv|token)/i;
// Учётные данные умеют прятаться не только в имени поля: `rpc` с
// `http://user:pass@host` — это тоже пароль, пришедший со страницы.
const CREDS_IN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i;

// Секреты через мост не проходят. Проверяется ВСЯ структура запроса, включая
// вложенные объекты: пульт подписывает сам, мосту знать нечего.
function assertNoSecrets(v, where = 'body', depth = 0) {
  if (v === null || typeof v !== 'object') return;
  // Раньше на глубине 13 проверка МОЛЧА прекращалась — и секрет, завёрнутый в
  // тринадцать объектов, проходил. Слишком глубокая структура сама по себе
  // подозрительна: отказываем, а не закрываем глаза.
  if (depth > 12) {
    const e = new Error(`структура запроса глубже 12 уровней (${where}): такие тела мост не принимает`);
    e.status = 400; e.code = 'TOO_DEEP'; throw e;
  }
  for (const [k, val] of Object.entries(v)) {
    if (SECRET_KEYS.test(k)) {
      const e = new Error(`поле «${where}.${k}» похоже на секрет: мост не принимает приватные ключи и фразы`);
      e.status = 400; e.code = 'SECRET_REJECTED';
      throw e;
    }
    if (typeof val === 'string' && CREDS_IN_URL.test(val)) {
      const e = new Error(`в поле «${where}.${k}» адрес с логином и паролем: учётные данные через страницу не передаются`);
      e.status = 400; e.code = 'SECRET_REJECTED';
      throw e;
    }
    assertNoSecrets(val, `${where}.${k}`, depth + 1);
  }
}

const addrOf = (scriptHex, netKey) => {
  try { return btc.Address(NETWORKS[netKey]).encode(btc.OutScript.decode(hex.decode(scriptHex))); }
  catch { return null; }              // якорь и нестандартные выходы адреса не имеют
};

// ── ручки ────────────────────────────────────────────────────────────────────
const routes = {
  'GET /health': async () => ({
    ok: true, module: 'anchorvaultcoin-utxo', mode: ALLOW_SEND ? 'read+send' : 'read-only', allowSend: ALLOW_SEND,
    networks: Object.keys(NETWORKS).filter(k => { try { return capabilityOf(k).tier === 'full'; } catch { return false; } }),
  }),

  // Проверка bundle РЕАЛЬНОЙ функцией модуля. Пульт показывает то, что вернулось.
  'POST /verify': async ({ bundle }) => {
    const { V, U, Us, total } = verifyBundle(bundle);
    const anchorKind = anchorKindOf(bundle);
    const chain = bundle.presigned.chain;
    const card = NETWORKS[bundle.netKey];
    return {
      ok: true,
      netKey: bundle.netKey, netName: card.name, ticker: card.ticker, blockSeconds: card.blockSeconds,
      level: bundle.level, N: bundle.N, P: bundle.P,
      vault: V.p.address, unvault: U.p.address, total: String(total),
      anchorKind, anchorPub: bundle.keys.anchor || null,
      checksum: bundle.checksum,
      // Заявление setup-а против проверки: пульт обязан показывать именно так.
      domainClaim: !!bundle.domainVerified,
      domainVerified: false,
      depth: chain ? chain.depth : 0,
      levels: (chain ? chain.levels : []).map(L => ({
        index: L.index, vault: L.vault.address, unvault: Us[L.index].p.address,
        from: `${L.from.txid}:${L.from.vout}`, fromAmount: L.from.amount,
        transitionTxid: L.transition.txid, carried: L.transition.carried, fee: L.transition.fee,
        cancel: L.cancel ? { txid: L.cancel.txid, to: L.cancel.to, amount: L.cancel.amount, fee: L.cancel.fee } : null,
      })),
    };
  },

  // Окно подтверждения: ВСЁ из байтов, ничего из параметров вызова.
  'POST /decode': async ({ raw, prevAmounts = null, netKey }) => {
    if (!NETWORKS[netKey]) { const e = new Error(`неизвестная сеть: ${netKey}`); e.status = 400; e.code = 'UNKNOWN_NETWORK'; throw e; }
    const p = parseTx(raw, prevAmounts === null ? undefined : prevAmounts);
    return {
      ok: true, txid: btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).id,
      version: p.version, locktime: p.locktime, vsize: p.vsize,
      fee: p.fee === undefined ? null : String(p.fee),
      inputs: p.inputs.map(i => ({ outpoint: `${i.txid}:${i.vout}`, sequence: i.sequence, witnessItems: i.witnessItems })),
      outputs: p.outputs.map(o => ({ index: o.index, amount: String(o.amount), script: o.script, address: addrOf(o.script, netKey) })),
      source: 'разобрано из байтов транзакции',
    };
  },

  // ── простой перевод BTC/LTC ──────────────────────────────────────────────
  // Ключей у моста нет и не будет: транзакцию собирает и подписывает КОШЕЛЁК
  // УЗЛА пользователя (его собственный bitcoind). Мост только просит и
  // возвращает готовые байты — их пульт показывает человеку ДО отправки.
  // Две ручки вместо одной намеренно: между «подготовить» и «отправить» стоит
  // подтверждение по байтам, а не по параметрам формы.
  // Путь предыдущего поколения: подписывает КОШЕЛЁК УЗЛА. Оставлен для
  // совместимости, но адрес узла больше не берётся из запроса (это был SSRF:
  // страница называла любой адрес, и мост туда шёл), и комиссия узла проверяется
  // тем же жёстким потолком, что у всех денежных путей модуля.
  'POST /prepare-send': async ({ netKey, toAddress, amount, feeRate = null, subtractFee = false, acknowledgeReorg = false }) => {
    requireSend();
    const rpcUrl = requireChainRpcUrl();
    const card = NETWORKS[netKey];
    if (!card) { const e = new Error(`неизвестная сеть: ${netKey}`); e.status = 400; e.code = 'UNKNOWN_NETWORK'; throw e; }
    if (card.chain === 'main') { const e = new Error(`сеть ${netKey} боевая: этот модуль в майнет не выпущен`); e.status = 400; e.code = 'MAINNET_BLOCKED'; throw e; }
    // Тот же класс «одно правило, два пути»: встроенный кошелёк разбирает сумму
    // СТРОКОЙ, точно до сатоши, и отвергает всё, что не похоже на число с восемью
    // знаками. Здесь же стоял Number(): «1e-7» превращалось в десять сатоши, а
    // длинные суммы теряли последний знак ещё до того, как их увидел узел.
    let amtSatsExact;
    try { amtSatsExact = btcToSats(amount, maxMoneySatsFor(netKey)); }
    catch (e) { const x = new Error(e.message); x.status = 400; x.code = 'BAD_AMOUNT'; throw x; }
    if (amtSatsExact <= 0n) { const e = new Error('сумма должна быть положительной'); e.status = 400; e.code = 'BAD_AMOUNT'; throw e; }
    // Узлу сумма уходит ТОЧНОЙ СТРОКОЙ: число с плавающей точкой на больших
    // суммах врёт в последнем знаке, и узел построил бы перевод не на ту сумму.
    const amtStr = satsToBtc(amtSatsExact);
    const amt = Number(amtStr);
    if (typeof toAddress !== 'string' || !toAddress.trim()) { const e = new Error('не указан получатель'); e.status = 400; e.code = 'BAD_ADDRESS'; throw e; }
    // Нормализация ОБЯЗАНА стоять ДО запрета сейфа, а не после: иначе адрес
    // сейфа, набранный заглавными, проходит запрет (таблица адресов строчная), и
    // монета уходит туда, откуда её не достать. Тот же общий normalizeAddress,
    // что у встроенного кошелька: здесь пробелы не обрезались вовсе, и адрес,
    // скопированный с пробелом на конце, получал «не разбирается в сети».
    const to = normalizeAddress(toAddress, card);
    refreshVaultAddresses();
    assertNotVaultAddress(to);
    // Тот же класс: запрет «не готовь новый перевод, пока прошлый выпал из
    // цепи» стоял только у встроенного кошелька. Откат бьёт по обоим путям
    // одинаково, значит и запрет должен стоять на обоих.
    await assertNoReorgedHere(acknowledgeReorg);
    const node = makeRpc(rpcUrl);
    const wallet = (m, p) => node(m, p, true);
    // Адрес обязан разбираться в ЭТОЙ сети: иначе деньги уйдут в пустоту.
    // И тот же класс в третий раз: встроенный кошелёк собирает адрес ОБРАТНО и
    // сверяет с набранным, а здесь адрес только разбирался. Адрес, который
    // разбирается, но собирается обратно в другой, увёл бы деньги не туда.
    let outScriptCheck;
    try { outScriptCheck = btc.OutScript.encode(btc.Address(card).decode(to)); }
    catch { const e = new Error(`адрес не разбирается в сети ${netKey}`); e.status = 400; e.code = 'WRONG_NETWORK'; throw e; }
    if (btc.Address(card).encode(btc.OutScript.decode(outScriptCheck)) !== to) {
      const e = new Error('адрес получателя не совпадает после обратной сборки');
      e.status = 400; e.code = 'WRONG_NETWORK'; throw e;
    }
    await requireNodeNetwork(netKey);
    const draft = await node('createrawtransaction', [[], [{ [to]: amtStr }]]);
    const opts = { replaceable: false };
    if (feeRate) opts.fee_rate = Number(feeRate);
    if (subtractFee) opts.subtractFeeFromOutputs = [0];
    const funded = await wallet('fundrawtransaction', [draft, opts]);
    // H-03: потолок комиссии — жёсткий инвариант, и путь через кошелёк узла не
    // исключение. Раньше здесь checkFee не звали вовсе, и «ставка» из запроса
    // могла увести майнеру сколько угодно.
    const feeSats = BigInt(Math.round(Number(funded.fee) * 1e8));
    const amtSats = amtSatsExact;
    try { checkFee(feeSats < 0n ? -feeSats : feeSats, amtSats + (feeSats < 0n ? -feeSats : feeSats)); }
    catch (e) { const x = new Error(e.message); x.status = 422; x.code = e.code || 'FEE_TOO_HIGH'; throw x; }
    const signed = await wallet('signrawtransactionwithwallet', [funded.hex]);
    if (!signed.complete) { const e = new Error('кошелёк узла не смог подписать перевод полностью'); e.status = 422; e.code = 'SIGN_INCOMPLETE'; throw e; }
    const dec = await node('decoderawtransaction', [signed.hex]);
    const outs = dec.vout.map(o => ({ index: o.n, amount: String(Math.round(o.value * 1e8)),
                                      address: (o.scriptPubKey.address) || (o.scriptPubKey.addresses || [])[0] || null }));
    // Класс «одно правило, два пути, разная строгость»: у встроенного
    // кошелька на адрес сейфа проверялся КАЖДЫЙ выход, а здесь — только
    // названный получатель. Сдачу выбирает узел, и если его кошелёк когда-либо
    // импортировал адрес сейфа, монета ушла бы туда, откуда её не достать.
    for (const o of outs) if (o.address) assertNotVaultAddress(o.address);
    const toOut = outs.find(o => o.address === to);
    return {
      ok: true, raw: signed.hex, txid: dec.txid, vsize: dec.vsize,
      fee: String(Math.round(Number(funded.fee) * 1e8)),
      toAddress: to, sent: toOut ? toOut.amount : null,
      outputs: outs, netKey, source: 'подписано кошельком вашего узла, в сеть НЕ отправлено',
    };
  },

  // Эта ручка публикует готовые байты. Пока она не спрашивала подтверждения,
  // она была обходом: подготовить перевод через /wallet/prepare, а отправить
  // здесь — мимо терминала. Теперь правила те же, что у /wallet/send.
  'POST /broadcast': async ({ netKey, raw, acknowledgeReorg = false }) => {
    requireSend();
    const rpcUrl = requireChainRpcUrl();
    refreshVaultAddresses();
    await assertNoReorgedHere(acknowledgeReorg);
    const card = NETWORKS[netKey];
    if (!card) { const e = new Error(`неизвестная сеть: ${netKey}`); e.status = 400; e.code = 'UNKNOWN_NETWORK'; throw e; }
    if (card.chain === 'main') { const e = new Error(`сеть ${netKey} боевая: этот модуль в майнет не выпущен`); e.status = 400; e.code = 'MAINNET_BLOCKED'; throw e; }
    if (typeof raw !== 'string' || !/^[0-9a-fA-F]+$/.test(raw)) { const e = new Error('raw: ожидались hex-байты подписанной транзакции'); e.status = 400; e.code = 'BAD_TX'; throw e; }
    // txid считается ИЗ БАЙТОВ и узел отдельно спрашивается, видит ли он перевод
    // у себя, — то же правило, что у /wallet/send. Раньше эта ручка возвращала
    // то, что сказал узел: узел, ответивший чужим txid, отправлял человека к
    // несуществующей транзакции в обозревателе, а «принято» без публикации
    // читалось как успех. Отказы узла заодно переводятся на человеческий язык.
    // ТРЕТИЙ ПУТЬ ДЕНЕГ — И ЗАПРЕТА НА НЁМ НЕ БЫЛО.
    // Оба пути «подготовить» проверяют КАЖДЫЙ выход на адрес сейфа и отказывают:
    // монета, ушедшая на адрес сейфа обычным переводом, не вернётся никогда. Эта
    // ручка публикует готовые байты и не проверяла выходы ВООБЩЕ. Защитой считалась
    // метка «АДРЕС СЕЙФА» на экране подтверждения — но подтверждение есть только
    // при живом терминале: запусти мост службой или через nohup, и защиты нет
    // совсем, молча. Класс тот же, что весь этот раунд: одно правило, три пути,
    // разная строгость.
    // Запретить всё нельзя: законный переход самого сейфа платит именно на адрес
    // сейфа. Но его txid известен заранее из паспорта — по нему и отличаем.
    // Сравнение идёт по СКРИПТАМ выходов (R8-6): раньше адреса выходов писались
    // в алфавите сети ИЗ ЗАПРОСА, и с чужим названием сети запрет молчал.
    assertNoVaultOutputs(raw);
    // Узел обязан быть в названной сети: иначе запрет боевой сети выше, как и всё,
    // что показывается человеку, держится на слове страницы.
    await requireNodeNetwork(netKey);
    // Вопрос человеку — ПОСЛЕДНИМ, когда байты и сеть уже проверены. Раньше он
    // стоял первым: мусорный запрос занимал единственный терминал на две минуты,
    // а человек подтверждал перевод, который мост затем сам же отвергал.
    if (CONFIRM_SENDS) {
      const known = PREPARED.get(raw);
      await confirmInTerminal(raw, known ? known.prevAmounts : null, netKey);
    }
    const txid = await walletBroadcast(makeRpc(rpcUrl), raw);
    // Тот же класс, третье место: переводы этим путём не попадали в журнал
    // ВООБЩЕ. Значит ни предупреждение «прошлый перевод ещё летит», ни запрет
    // после отката их не видели — ни здесь, ни у встроенного кошелька. Монеты
    // тут не наши (их выбирает узел), но txid и потраченные outpoint'ы знать
    // достаточно: на них и стоит вся логика журнала.
    let journal = null;
    if (WALLET_DIR) {
      try {
        const tx = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
        const inputs = [];
        for (let i = 0; i < tx.inputsLength; i++) {
          const inp = tx.getInput(i);
          inputs.push(`${hex.encode(inp.txid)}:${inp.index}`);
        }
        recordSent(WALLET_DIR, { txid, inputs, raw, viaNodeWallet: true });
      } catch (e) { journal = e.message; }
    }
    return { ok: true, txid, journalError: journal };
  },

  // ── ВСТРОЕННЫЙ КОШЕЛЁК ────────────────────────────────────────────────────
  // Заменяет собой «укажите свой узел»: ключи держит сам кошелёк, а узел нужен
  // только как ИСТОЧНИК ДАННЫХ ЦЕПИ и ретранслятор — и задаётся он при запуске
  // моста, не страницей. Поэтому ни одна из этих ручек не принимает ни адреса
  // узла, ни пароля: страница знать о них не должна.
  'GET /wallet': async () => {
    const card = WALLET ? NETWORKS[WALLET.netKey] : null;
    return {
      ok: true,
      enabled: !!WALLET_DIR, configured: !!WALLET, allowSend: ALLOW_SEND,
      chainSource: !!CHAIN_RPC,
      netKey: WALLET ? WALLET.netKey : null,
      netName: card ? card.name : null, ticker: card ? card.ticker : null,
      address: WALLET ? WALLET.receiveAddress(0) : null,
      dir: WALLET_DIR,
    };
  },

  // Баланс — из UTXO-сета узла: кошелька в узле не нужно, импортировать адреса
  // тоже не нужно. Видны только ПОДТВЕРЖДЁННЫЕ монеты, и об этом сказано прямо.
  'POST /wallet/balance': async ({ count = undefined } = {}) => {
    const w = requireWallet();
    const r = await w.scan(chainRpc(), count ? { count: Math.min(Number(count) || 20, 100) } : {});
    return {
      ok: true, netKey: w.netKey, address: w.receiveAddress(0),
      total: String(r.total), btc: satsToBtc(r.total), confirmedOnly: true, height: r.height,
      window: r.window,
      utxos: r.utxos.map(u => ({ outpoint: `${u.txid}:${u.vout}`, amount: String(u.amount), address: u.address })),
      // Незрелая награда за блок — не «пропавшие деньги», а ожидание: показываем
      // её отдельно и говорим, сколько блоков осталось.
      immatureTotal: String(r.immatureTotal), immatureBtc: satsToBtc(r.immatureTotal),
      immature: r.immature.map(u => ({ outpoint: `${u.txid}:${u.vout}`, amount: String(u.amount),
                                       address: u.address, matureIn: u.matureIn })),
    };
  },

  // Подготовить перевод: собирает и подписывает ВСТРОЕННЫЙ кошелёк, в сеть
  // ничего не уходит. Человек подтверждает то, что разобрано из байтов.
  'POST /wallet/prepare': async ({ toAddress, amount, feeRate = null, sendAll = false, acknowledgeReorg = false }) => {
    requireSend();
    // Адрес получателя проверяется ДО состояния кошелька: «это адрес сейфа» —
    // ответ по существу, он не зависит от того, открыт ли кошелёк.
    refreshVaultAddresses();
    assertNotVaultAddress(toAddress);
    const w = requireWallet();
    // Что стало с прошлыми отправками. Если предыдущий перевод ещё летит или
    // пропал после отката блока, человек должен это видеть ДО того, как
    // отправит второй раз: кошелёк истории не помнит, а сеть — помнит.
    let pending = [];
    try {
      pending = (await reviewSent(chainRpc(), WALLET_DIR))
        .filter(r => r.state === 'pending' || r.state === 'reorged' || r.state === 'lost');
    } catch { pending = []; }
    // Адреса сдачи ПРОШЛЫХ переводов берём из журнала: иначе, как только
    // прошлая сдача потрачена, её адрес выглядит свободным и используется
    // второй раз — и все переводы кошелька связываются на цепи.
    let avoidChange = [];
    try {
      avoidChange = readSent(WALLET_DIR).map(r => r.changeIndex)
        .filter(i => Number.isInteger(i) && i >= 0);
    } catch { avoidChange = []; }
    // Перевод, который БЫЛ в блоке, а потом из цепи исчез (откат блока), может
    // вернуться в неё в любой момент. Отправить в этот момент второй — значит
    // заплатить получателю дважды. Предупреждения рядом с кнопкой тут мало:
    // нужен явный ответ человека. Остальные состояния не блокируются — «ещё
    // летит» это обычное дело (монеты заняты, возьмутся другие), а «не прошёл»
    // как раз и требует отправить заново.
    assertNoReorged(pending, acknowledgeReorg);
    await requireNodeNetwork(w.netKey);
    const p = await w.prepareSend({ rpc: chainRpc(), toAddress, amount, feeRate, sendAll: !!sendAll, avoidChange });
    p.pendingSends = pending.map(r => ({ txid: r.txid, state: r.state, at: r.at }));
    // Отправить можно ТОЛЬКО то, что этот же мост подготовил и показал.
    // Иначе страница (или что-то, что до неё дотянулось) могла бы принести
    // посторонние байты и получить их публикацию нашими руками.
    // Хранится РОВНО ОДНА подготовка — последняя. Иначе страница могла бы
    // подготовить перевод себе, следом подготовить безобидный, показать человеку
    // безобидный, а отправить первый: мост-то проверяет лишь «эти байты я
    // готовил». Одна запись убирает разрыв между показанным и отправляемым.
    // Проверяется не только адрес, который назвали, но и КАЖДЫЙ выход готовой
    // транзакции: сдача, второй выход, что угодно. Адрес сейфа не должен
    // попасть туда никаким путём.
    for (const o of (p.outputs || []))
      if (o.address) assertNotVaultAddress(o.address);
    PREPARED.clear();
    PREPARED.set(p.raw, { outpoints: new Set((p.inputs || []).map(i => i.outpoint)),
                          prevAmounts: (p.inputs || []).map(i => BigInt(i.amount)),
                          changeIndex: p.changeIndex });
    return p;
  },

  'POST /wallet/send': async ({ raw, acknowledgeReorg = false }) => {
    requireSend();
    const w = requireWallet();
    if (typeof raw !== 'string' || !PREPARED.has(raw)) {
      const e = new Error('эти байты мост не готовил: отправить можно только подготовленный им перевод');
      e.status = 400; e.code = 'UNKNOWN_TX'; throw e;
    }
    const rec = PREPARED.get(raw);
    refreshVaultAddresses();
    // Между подготовкой и этой секундой мог случиться откат блока.
    let rows = [];
    try { rows = await reviewSent(chainRpc(), WALLET_DIR); } catch { rows = []; }
    assertNoReorged(rows, acknowledgeReorg);
    // Одно правило на всех путях публикации: выходы сверяются со скриптами
    // сейфов и здесь, а не только при подготовке. Между подготовкой и отправкой
    // сейф мог появиться в реестре (его как раз перечитали строкой выше).
    assertNoVaultOutputs(raw);
    await requireNodeNetwork(w.netKey);
    if (CONFIRM_SENDS) await confirmInTerminal(raw, rec.prevAmounts, w.netKey);
    const txid = await walletBroadcast(chainRpc(), raw);
    // Запись в журнал ПОСЛЕ успешной публикации: иначе журнал полон переводов,
    // которых не было. Ошибка записи не отменяет уже ушедший перевод, поэтому
    // она не валит ответ, а попадает в него отдельным полем.
    let journal = null;
    try { recordSent(WALLET_DIR, { txid, inputs: [...rec.outpoints], raw, changeIndex: rec.changeIndex }); }
    catch (e) { journal = e.message; }
    // Запись снимается: повторно те же байты уже не отправить. Проверять
    // «не пересекается ли с другими подготовками» больше нечего — их не
    // бывает: подготовка всегда одна, старую вытесняет новая (см. выше).
    PREPARED.delete(raw);
    return { ok: true, txid, journalError: journal };
  },

  // Решение сторожа БЕЗ публикации: dryRun. rpcs — адреса узлов, без секретов.
  'POST /inspect': async ({ bundle, ownerKeys = null, rpcs = [] }) => {
    // ПОТОЛОК НА ЧИСЛО АДРЕСОВ. Список приходит со страницы, и потолка не было:
    // тысяча адресов — тысяча одновременных соединений из ОДНОГО запроса
    // (Promise.allSettled внутри сторожа опрашивает их все разом), а мост
    // однопоточный и на это время не отвечает никому. Это тот же класс, что
    // NEW-23 (кошелёк, засыпанный пылью): работа, которую заказывает чужая
    // сторона, обязана быть ограничена.
    const asked = Array.isArray(rpcs) ? rpcs : [];
    if (asked.length > MAX_INSPECT_NODES) {
      const e = new Error(`адресов узлов ${asked.length}, больше ${MAX_INSPECT_NODES} мост не опрашивает`);
      e.status = 400; e.code = 'TOO_MANY_RPC'; throw e;
    }
    // Повторы склеиваются ЗДЕСЬ же, а не только в сторожe: один узел, названный
    // дважды, не должен выглядеть в отчёте как два независимых.
    const nodes = [];
    const seen = new Set();
    for (const u of asked) {
      const url = assertLocalRpc(u);
      const key = nodeKeyOf(url);
      if (seen.has(key)) continue;
      seen.add(key);
      nodes.push(makeRpc(url));
    }
    if (!nodes.length) { const e = new Error('нужен хотя бы один URL узла'); e.status = 400; e.code = 'NO_RPC'; throw e; }
    const r = await watchOnce({ rpcs: nodes, bundle, notes: {}, dryRun: true, ownerKeys });
    return { ok: true, dryRun: true, ...r };
  },
};

// Адреса сейфов читаются ОДИН раз при старте: bundle проверяется настоящей
// функцией модуля, а не разбирается на месте.
const VAULT_ADDRESSES = new Map();
// txid предподписанных переходов сейфов: им платить на адрес сейфа ЗАКОННО.
const VAULT_TXIDS = new Map();
// Те же выходы сейфов, но СКРИПТАМИ (R8-6). Адрес — это запись скрипта в алфавите
// конкретной сети, и пока запрет сравнивал адреса, сеть для этой записи бралась
// из ЗАПРОСА: назови чужую сеть — тот же выход сейфа получает другой префикс, в
// таблицу не попадает, и запрет молчит. Скрипт от сети не зависит.
const VAULT_SCRIPTS = new Map();
let VAULT_STAMP = null;
// Один каталог сейфа: его адреса попадают в запрет. `strict` решает, что делать
// с нечитаемым каталогом: названный человеком в --vault валит старт (он явно
// сказал, чего хочет), а взятый из реестра — только предупреждение, потому что
// каталог могли перенести или удалить, и это не причина не запускать мост.
function addVaultDir(dir, strict) {
  const file = pathMod.join(dir, 'bundle.json');
  let bundle;
  try { bundle = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    const msg = `сейф ${dir}: не читается ${file} — ${e.message}`;
    if (strict) { console.error(msg); process.exit(1); }
    console.error(`${msg} (запись реестра пропущена)`);
    return false;
  }
  try {
    const { V, Us } = verifyBundle(bundle);
    VAULT_ADDRESSES.set(V.p.address, dir);
    for (const u of Us) { VAULT_ADDRESSES.set(u.p.address, dir); VAULT_SCRIPTS.set(hex.encode(u.p.script), dir); }
    VAULT_SCRIPTS.set(hex.encode(V.p.script), dir);
    for (const L of (bundle.presigned && bundle.presigned.chain ? bundle.presigned.chain.levels : [])) {
      if (L.vault && L.vault.address) VAULT_ADDRESSES.set(L.vault.address, dir);
      if (L.vault && typeof L.vault.script === 'string') VAULT_SCRIPTS.set(L.vault.script.toLowerCase(), dir);
    }
    // txid ЗАКОННЫХ предподписанных переходов сейфа. Они платят НА адрес сейфа —
    // отмена именно этим и работает, — поэтому запрет «не платить в сейф» обязан
    // их пропускать. Отличить законный переход от ошибки можно надёжно: их txid
    // известны заранее из паспорта, подписаны при создании сейфа и другими быть
    // не могут.
    for (const t of [bundle.presigned && bundle.presigned.unvault,
                     ...(bundle.presigned && bundle.presigned.chain ? bundle.presigned.chain.levels : [])
                       .flatMap(L => [L.transition, L.cancel])])
      if (t && typeof t.txid === 'string') VAULT_TXIDS.set(t.txid.toLowerCase(), dir);
    return true;
  } catch (e) {
    const msg = `сейф ${dir}: bundle не проходит проверку — ${e.code || ''} ${e.message}`;
    if (strict) { console.error(msg); process.exit(1); }
    console.error(`${msg} (запись реестра пропущена)`);
    return false;
  }
}

// Все каталоги сейфов: названные человеком (--vault) и записанные в реестр этой
// машины при создании сейфа.
// Список каталогов сейфов и признак того, что реестр прочитан ЧЕСТНО.
// Испорченный файл реестра — это не «сейфов нет», это «мы не знаем, какие есть».
// Принять одно за другое значит тихо снять запрет на перевод в сейф.
let REGISTRY_COMPLAINT = null;
// Один раз потеряв содержимое реестра, мы больше не можем отличить «человек убрал
// сейф» от «запись о сейфе пропала вместе с файлом». Поэтому с этого момента
// список адресов в памяти только пополняется: лишний запрет никому не стоит
// денег, а недостающий — стоит монеты, которую не вернуть.
let REGISTRY_LOST = false;
function vaultDirList() {
  const out = [];
  for (const d of VAULT_DIRS) out.push({ dir: d, strict: true });
  let registryOk = true;
  if (USE_VAULT_REGISTRY) {
    let st;
    try { st = knownVaultsStatus(); }
    catch (e) { st = { vaults: [], ok: false, reason: e.message }; }
    registryOk = st.ok;
    if (!st.ok) {
      REGISTRY_LOST = true;
      const complaint = `реестр сейфов испорчен (${registryFile()}): ${st.reason}`;
      // Жалуемся один раз на одну и ту же беду, но жалуемся громко: пока файл
      // не в порядке, мост работает на уже известных адресах и новых не узнает.
      if (REGISTRY_COMPLAINT !== complaint) {
        REGISTRY_COMPLAINT = complaint;
        console.error(`${complaint}. Уже известные адреса сейфов ОСТАЮТСЯ под запретом, ` +
          'но новые сейфы мост не увидит. Почините файл или укажите сейфы флагом --vault.');
      }
    } else if (REGISTRY_COMPLAINT) {
      REGISTRY_COMPLAINT = null;
      console.log('реестр сейфов снова читается');
    }
    for (const d of st.vaults)
      if (!out.some(x => pathMod.resolve(x.dir) === pathMod.resolve(d))) out.push({ dir: d, strict: false });
  }
  return { dirs: out, registryOk };
}

// Отпечаток того, из чего собран запрет: сам реестр и каждый bundle.json.
function vaultStamp(list) {
  const parts = [];
  for (const f of [registryFile(), ...list.map(x => pathMod.join(x.dir, 'bundle.json'))]) {
    try { const st = fs.statSync(f); parts.push(`${f}=${st.mtimeMs}:${st.size}`); }
    catch { parts.push(`${f}=нет`); }
  }
  return parts.join('|');
}

function loadVaultAddresses() {
  const { dirs } = vaultDirList();
  let taken = 0;
  for (const { dir, strict } of dirs) if (addVaultDir(dir, strict) && !strict) taken++;
  if (taken) console.log(`сейфы из реестра этой машины: ${taken} (${registryFile()})`);
  VAULT_STAMP = vaultStamp(dirs);
  // Молчание здесь было бы худшим вариантом: человек считает, что мост его
  // прикрывает, а мост не знает ни одного адреса сейфа.
  if (ALLOW_SEND && VAULT_ADDRESSES.size === 0)
    console.log('внимание: переводы включены, но ни один сейф не известен — ' +
      'мост НЕ сможет остановить перевод на адрес вашего сейфа (монета там останется навсегда). ' +
      'Укажите сейф: --vault <каталог с bundle.json>');
}

// Сейф могут создать, восстановить или сменить ПОЗЖЕ — когда мост уже работает.
// Прочитанный один раз при старте список тогда устаревает молча, и обычный
// перевод на адрес нового сейфа пройдёт: монета останется там навсегда. Поэтому
// перед каждым денежным решением состояние сверяется по отпечатку файлов.
// Перечитывание не может ОСЛАБИТЬ запрет: каталог, который вдруг перестал
// читаться, сохраняет уже известные адреса (и мост об этом говорит), а исчезает
// из запрета только то, что человек сам убрал из реестра.
function refreshVaultAddresses() {
  const { dirs, registryOk } = vaultDirList();
  const stamp = vaultStamp(dirs);
  if (stamp === VAULT_STAMP) return false;
  const prev = new Map(VAULT_ADDRESSES);
  const failed = new Set();
  const prevTx = new Map(VAULT_TXIDS);
  const prevScripts = new Map(VAULT_SCRIPTS);
  VAULT_ADDRESSES.clear();
  VAULT_TXIDS.clear();
  VAULT_SCRIPTS.clear();
  for (const { dir } of dirs) if (!addVaultDir(dir, false)) failed.add(pathMod.resolve(dir));
  // Разрешение на законный переход возвращается по тому же правилу, что запрет
  // адреса: нечитаемый каталог или испорченный реестр не должны превращать
  // законную отмену в «перевод в сейф».
  for (const [txid, dir] of prevTx)
    if (!VAULT_TXIDS.has(txid) && (!registryOk || REGISTRY_LOST || failed.has(pathMod.resolve(dir))))
      VAULT_TXIDS.set(txid, dir);
  for (const [addr, dir] of prev) {
    if (VAULT_ADDRESSES.has(addr)) continue;
    // Возвращаем адрес, если его каталог сейчас не читается — ИЛИ если не
    // читается сам реестр. Испорченный файл реестра выглядит как пустой список,
    // и без этого одна повреждённая строка на диске молча снимала бы весь
    // запрет. Найдено фаззером реестра.
    if (!registryOk || REGISTRY_LOST || failed.has(pathMod.resolve(dir))) VAULT_ADDRESSES.set(addr, dir);
  }
  // Скрипты возвращаются по тому же правилу, что адреса: перечитывание не может
  // ослабить запрет.
  for (const [script, dir] of prevScripts)
    if (!VAULT_SCRIPTS.has(script) && (!registryOk || REGISTRY_LOST || failed.has(pathMod.resolve(dir))))
      VAULT_SCRIPTS.set(script, dir);
  VAULT_STAMP = stamp;
  return true;
}

function assertNotVaultAddress(address) {
  // Сравнение было ПОБУКВЕННЫМ, и адрес сейфа, набранный ЗАГЛАВНЫМИ (запись,
  // допустимая по BIP-173 и штатная для QR-кодов), этого запрета НЕ срабатывал.
  // Потери тогда не случалось лишь потому, что заглавный адрес отвергала
  // обратная сборка ниже — то есть защиту держал совсем другой дефект. Теперь
  // запрет стоит сам: проверяются и строка как есть, и её строчная форма.
  // Base58 (1…/3…/M…) регистрозависим, но ложных совпадений это не даёт:
  // строчная форма base58-адреса не равна ни одному ключу в таблице.
  const s = String(address || '').trim();
  const dir = VAULT_ADDRESSES.get(s) || VAULT_ADDRESSES.get(s.toLowerCase());
  if (!dir) return;
  const e = new Error(`${address} — адрес вашего СЕЙФА (${dir}). Обычный перевод туда отправлять нельзя: ` +
    'деньги на адресе сейфа тратятся только заранее подписанными транзакциями, а для новой монеты их нет — ' +
    'она останется там навсегда. Чтобы положить деньги в сейф, создайте новый сейф командой vault:new');
  e.status = 400; e.code = 'VAULT_ADDRESS'; throw e;
}

// Тот же запрет по ГОТОВЫМ БАЙТАМ: ни один выход не должен вести в сейф, если
// это не заранее подписанный переход самого сейфа (его txid известен из
// паспорта). Сравниваются скрипты, поэтому ни сеть из запроса, ни регистр, ни
// запись адреса на исход не влияют. Одно правило для всех путей публикации.
function assertNoVaultOutputs(raw) {
  let tx;
  try { tx = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }); }
  catch (e) { const x = new Error(`байты транзакции не разбираются: ${e.message}`); x.status = 400; x.code = 'BAD_TX'; throw x; }
  if (VAULT_TXIDS.has(tx.id.toLowerCase())) return;
  for (let i = 0; i < tx.outputsLength; i++) {
    const dir = VAULT_SCRIPTS.get(hex.encode(tx.getOutput(i).script));
    if (!dir) continue;
    const e = new Error(`выход №${i} этой транзакции ведёт на адрес вашего СЕЙФА (${dir}). Обычный перевод туда отправлять нельзя: ` +
      'деньги на адресе сейфа тратятся только заранее подписанными транзакциями, а для новой монеты их нет — ' +
      'она останется там навсегда. Чтобы положить деньги в сейф, создайте новый сейф командой vault:new');
    e.status = 400; e.code = 'VAULT_ADDRESS'; throw e;
  }
}

// Узел, заданный при запуске, обязан быть в той сети, о которой идёт речь.
// Без этого «боевая сеть закрыта», лимит вклада и адреса на экране подтверждения
// решались бы по названию сети, которое прислала страница.
async function requireNodeNetwork(netKey) {
  try { await assertNodeNetwork(chainRpc(), netKey); }
  catch (e) {
    if (e.status) throw e;                       // «источник цепи не задан» — уже ответ по существу
    const x = new Error(e.message); x.status = e.code === 'NODE_FAILED' ? 502 : 400;
    x.code = e.code || 'NODE_NETWORK_MISMATCH'; throw x;
  }
}

// Перевод, который БЫЛ в блоке и выпал из цепи, может вернуться в неё в любой
// момент; второй перевод в этот момент означает заплатить получателю дважды.
// Проверка нужна ОБОИМ денежным путям: между подготовкой и отправкой проходит
// время, и откат мог случиться как раз в этом промежутке — тогда отправка
// уходила бы мимо запрета, поставленного на подготовку.
function assertNoReorged(rows, acknowledgeReorg) {
  const reorged = (rows || []).filter(r => r.state === 'reorged');
  if (!reorged.length || acknowledgeReorg) return;
  const e = new Error(`перевод ${reorged[0].txid} был подтверждён, а затем выпал из цепи (откат блока). ` +
    'Он может вернуться в неё в любой момент — тогда получатель получит деньги дважды. ' +
    'Дождитесь, пока он подтвердится снова или окончательно исчезнет, либо подтвердите отправку явно');
  e.status = 409; e.code = 'REORGED_PENDING'; e.txids = reorged.map(r => r.txid);
  throw e;
}

// Запрет после отката для путей, где журнал спрашивается отдельно. У встроенного
// кошелька строки `pending` уже посчитаны, поэтому там зовут assertNoReorged
// напрямую; здесь — сами.
async function assertNoReorgedHere(acknowledgeReorg) {
  if (!WALLET_DIR || acknowledgeReorg) return;
  let rows = [];
  try { rows = await reviewSent(chainRpc(), WALLET_DIR); } catch { rows = []; }
  assertNoReorged(rows, acknowledgeReorg);
}

function requireSend() {
  if (!ALLOW_SEND) {
    const e = new Error('переводы выключены: запустите мост с флагом --allow-send');
    e.status = 403; e.code = 'SEND_DISABLED';
    throw e;
  }
}

// Встроенный кошелёк живёт в памяти моста: фраза расшифровывается ОДИН раз при
// старте и через HTTP не ходит ни туда, ни обратно.
let WALLET = null;
// raw → outpoint'ы, которые этот перевод тратит. Набор нужен дважды: отправить
// можно только подготовленное здесь, и после публикации снимаются все
// подготовки, тратящие те же монеты, — иначе вторая кнопка «Отправить»
// отправляла бы заведомо мёртвую транзакцию.
const PREPARED = new Map();

function attachWallet(w) { WALLET = w; return WALLET; }

function requireWallet() {
  if (!WALLET_DIR) {
    const e = new Error('встроенный кошелёк не подключён: запустите мост с --wallet <каталог>');
    e.status = 400; e.code = 'NO_WALLET'; throw e;
  }
  if (!WALLET) {
    const e = new Error('кошелёк не открыт: мост запущен без пароля');
    e.status = 400; e.code = 'WALLET_LOCKED'; throw e;
  }
  return WALLET;
}

// Источник данных цепи. Это НЕ «узел с кошельком»: ключей у него нет, ему нужно
// только уметь scantxoutset и sendrawtransaction.
function requireChainRpcUrl() {
  if (!CHAIN_RPC) {
    const e = new Error('не задан источник данных цепи: запустите мост с --rpc <адрес узла>');
    e.status = 400; e.code = 'NO_CHAIN_SOURCE'; throw e;
  }
  return assertLocalRpc(CHAIN_RPC);
}

function chainRpc() {
  if (!CHAIN_RPC) {
    const e = new Error('не задан источник данных цепи: запустите мост с --rpc <адрес узла>');
    e.status = 400; e.code = 'NO_CHAIN_SOURCE'; throw e;
  }
  return makeRpc(CHAIN_RPC);
}

// Подтверждение перевода в терминале владельца. Показывается то, что РЕАЛЬНО
// лежит в байтах (parseTx), а не то, что прислала страница: получатель, сумма,
// комиссия. Без ответа «да» в отведённое время перевод не уходит.
// Строки экрана подтверждения считаются отдельно от чтения терминала: иначе их
// нельзя проверить тестом (терминала в тестах нет), а это единственное место,
// где человек видит, что РЕАЛЬНО уйдёт в сеть.
function confirmLines(raw, prevAmounts, netKey) {
  const p = parseTx(raw, prevAmounts && prevAmounts.length ? prevAmounts : undefined);
  const txid = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true }).id;
  const out = [];
  // Печатаются ВСЕ выходы до единого и рядом — наш он, чужой или адрес СЕЙФА.
  // Иначе спрятанный лишний выход на чужой адрес выглядел бы как обычная сдача.
  // Адрес сейфа отмечается особо: эти байты мост мог и не готовить (их приносят
  // сюда готовыми), и запретить их нельзя — переход самого сейфа законно платит
  // на адрес сейфа. Значит решение за человеком, и он должен видеть, что это оно.
  const mineScripts = WALLET ? WALLET.knownScripts(WALLET.SCAN_WINDOW || 100) : new Map();
  for (const o of p.outputs) {
    const addr = addrOf(o.script, netKey);
    const mark = VAULT_SCRIPTS.has(String(o.script).toLowerCase())
      ? ' ← АДРЕС СЕЙФА: обычный перевод туда не достать (законно только для перехода самого сейфа)'
      : mineScripts.has(o.script) ? ' (ваш адрес — сдача)' : ' ← ЧУЖОЙ адрес';
    out.push(`  ${satsToBtc(o.amount)} → ${addr || '(нестандартный выход)'}${mark}`);
  }
  out.push(`  комиссия: ${p.fee === undefined ? '—' : satsToBtc(p.fee)}`);
  out.push(`  txid: ${txid}`);
  return out;
}

// Терминал ОДИН, и вопрос «всё верно?» в нём может стоять только один. Два
// перевода, пришедшие одновременно, раньше открывали два чтения одного и того же
// stdin: в терминале два вопроса вперемешку, а введённое «да» доставалось тому,
// кто первым успел его перехватить — то есть человек мог подтвердить не тот
// перевод, который читал. Второй перевод в это время получает честный отказ.
let CONFIRM_LOCK = false;
async function withConfirmLock(fn) {
  if (CONFIRM_LOCK) {
    const e = new Error('в терминале уже ждёт подтверждения другой перевод: ответьте на него и повторите');
    e.status = 409; e.code = 'CONFIRM_BUSY'; throw e;
  }
  CONFIRM_LOCK = true;
  try { return await fn(); }
  finally { CONFIRM_LOCK = false; }
}

async function confirmInTerminal(raw, prevAmounts, netKey) {
  if (!process.stdin.isTTY) {
    const e = new Error('подтверждение включено (--confirm), но терминала нет: подтвердить перевод некому');
    e.status = 403; e.code = 'NO_TERMINAL'; throw e;
  }
  return withConfirmLock(() => confirmOnce(raw, prevAmounts, netKey));
}

async function confirmOnce(raw, prevAmounts, netKey) {
  const lines = confirmLines(raw, prevAmounts, netKey);
  console.log('\n──────── ПОДТВЕРДИТЕ ПЕРЕВОД ────────');
  for (const l of lines) console.log(l);
  console.log('Всё верно? Введите «да» (у вас 2 минуты), что угодно другое — отказ.');

  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), CONFIRM_TIMEOUT_MS);
    rl.question('> ', (a) => { clearTimeout(timer); resolve(a); });
  });
  rl.close();
  const ok = typeof answer === 'string' && /^(да|yes|y|д)$/i.test(answer.trim());
  if (!ok) {
    console.log(answer === null ? 'время вышло — перевод не отправлен' : 'перевод не отправлен');
    const e = new Error('перевод не подтверждён в терминале');
    e.status = 403; e.code = 'NOT_CONFIRMED'; throw e;
  }
  console.log('подтверждено, отправляю…\n');
}

// Пароль спрашивается в ТЕРМИНАЛЕ (или берётся из переменной окружения для
// автоматизации) и ни на каком шаге не проходит через страницу.
function readPassword(prompt) {
  if (process.env.AV_WALLET_PASSWORD) return Promise.resolve(process.env.AV_WALLET_PASSWORD);
  if (!process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const onData = (ch) => { if (!/[\r\n]/.test(String(ch))) process.stdout.write('*'); };
    process.stdout.write(prompt);
    rl.input.on('data', onData);
    rl.question('', (answer) => { rl.input.off('data', onData); rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

// Адрес узла, пришедший В ЗАПРОСЕ, — это чужой ввод. Без проверки мост
// превращался в открытый прокси: страница присылала любой URL (например,
// сервис метаданных облака или соседний порт на 127.0.0.1), и мост честно шёл
// туда со своей стороны, где никакой CORS уже не мешает. Поэтому разрешены
// только локальные адреса.
function assertLocalRpc(url) {
  let u;
  try { u = new URL(String(url)); }
  catch { const e = new Error('адрес узла не разбирается как URL'); e.status = 400; e.code = 'BAD_RPC'; throw e; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const e = new Error(`недопустимый протокол ${u.protocol}`); e.status = 400; e.code = 'BAD_RPC'; throw e;
  }
  const host = u.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!local) {
    const e = new Error(`узел ${u.hostname} не локальный: мост ходит только на 127.0.0.1`);
    e.status = 400; e.code = 'REMOTE_RPC'; throw e;
  }
  return url;
}

// RPC-клиент к Bitcoin Core. Пароль узла в мост не передаётся: только URL,
// в котором учётные данные уже зашиты пользователем локально (http://user:pass@host).
// Нормализованный «кто это» для узла: по нему сторож склеивает повторы в списке.
// localhost, 127.0.0.1 и ::1 — ОДИН узел под тремя именами; логин с паролём,
// завершающая косая черта и регистр хоста на личность узла не влияют.
function nodeKeyOf(url) {
  try {
    const u = new URL(String(url));
    const bare = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const host = (bare === 'localhost' || bare === '::1' || bare === '0:0:0:0:0:0:0:1') ? '127.0.0.1' : bare;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return String(url); }
}

function makeRpc(url) {
  const call = async (method, params = []) => {
    const u = new URL(url);
    const auth = u.username ? 'Basic ' + Buffer.from(`${u.username}:${decodeURIComponent(u.password)}`).toString('base64') : null;
    // Без таймаута зависший узел держал запрос вечно: и страница, и соединение
    // висели без всякой обратной связи. Сканирование UTXO-сета бывает долгим,
    // поэтому потолок щедрый, но конечный.
    // ПЕРЕНАПРАВЛЕНИЯ ЗАПРЕЩЕНЫ. Без `redirect: 'error'` обещание «мост ходит
    // только на 127.0.0.1» было неправдой: assertLocalRpc проверяет ПЕРВЫЙ
    // адрес, а fetch по умолчанию идёт по ответу 307 куда угодно, сохраняя и
    // метод, и тело. Проверено на стенде: мост уходил на 127.0.0.2 — хост,
    // который assertLocalRpc явно отвергает. Пароль узла Node при смене хоста
    // отрезает сам, но данные цепи (и sendrawtransaction) приходили бы от хоста,
    // которого владелец никогда не разрешал. Настоящий узел не перенаправляет
    // никогда, поэтому отказ здесь не ломает ни одного честного случая.
    let res;
    try {
      res = await fetch(`${u.protocol}//${u.host}${u.pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify({ jsonrpc: '1.0', id: 'pult', method, params }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (e) {
      if (/redirect/i.test(String(e && e.message)) || (e && e.cause && /redirect/i.test(String(e.cause.message))))
        throw new Error('узел ответил перенаправлением: мост по перенаправлениям не ходит — ' +
          'иначе проверка «только 127.0.0.1» ничего не значит');
      throw e;
    }
    // Ответ читается С ПОТОЛКОМ. Без него сломанный или враждебный узел клал
    // мост одним ответом: 200 МБ ответа съедали 400 МБ памяти, а матрица атак
    // при этом утверждает, что узел «не может уронить модуль». Проверено: без
    // потолка утверждение было неверным.
    let text;
    if (!res.body) text = await res.text();
    else {
      const reader = res.body.getReader();
      const chunks = []; let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_RPC_BYTES) {
          try { await reader.cancel(); } catch { /* уже закрыт */ }
          throw new Error(`ответ узла больше ${Math.round(MAX_RPC_BYTES / 1048576)} МБ — это не похоже на ответ узла`);
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    }
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`узел ответил не JSON: ${text.slice(0, 80)}`); }
    if (j.error) throw new Error(j.error.message || String(j.error.code));
    return j.result;
  };
  // Метка нужна сторожу: без неё «два узла» в кворуме считались строками списка.
  call.nodeId = nodeKeyOf(url);
  return call;
}

// Статика ТОГО ЖЕ происхождения. Браузер запрещает странице ходить на другой
// порт (CORS и песочницы предпросмотра), а держать пульт и мост на разных
// портах незачем: это один локальный инструмент. Отдаём только файлы из docs/,
// только на чтение, только разрешённые расширения, без выхода за каталог.
const DOCS = pathMod.join(__dirname, '..', 'docs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
                '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
                '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const file = pathMod.resolve(DOCS, rel);
  if (!file.startsWith(DOCS + pathMod.sep)) { res.writeHead(403); return res.end('нет'); }
  const type = TYPES[pathMod.extname(file).toLowerCase()];
  if (!type) { res.writeHead(404); return res.end('нет'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('нет'); }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(buf);
  });
}

// Кто имеет право обращаться к мосту. Раньше здесь стояло
// `access-control-allow-origin: *`, и это была ДЫРА: CORS не запрещает браузеру
// ОТПРАВИТЬ кросс-origin запрос, он лишь решает, можно ли прочитать ответ, —
// а звёздочка читать разрешала. Любая открытая в браузере страница могла
// сделать POST /wallet/prepare {sendAll:true, toAddress:<свой>} и следом
// /wallet/send, и весь кошелёк уезжал без единого клика человека.
// Воспроизведено на живом мосту, поэтому проверок три и все обязательные.
// Свой origin считается по АДРЕСУ, на который пришёл запрос, а не по константе
// порта: мост можно запустить на любом порту, и тогда его собственная страница
// оказалась бы «чужой» (этот дефект поймал тест, а не рассуждение).
function selfOrigins(req) {
  const host = String(req.headers.host || '');
  const m = host.match(/^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i);
  if (!m) return new Set();
  const port = m[2];
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
}

function assertSameOrigin(req) {
  // ПЕРВЫМ делом — сам адрес, по которому к нам обратились. Без этого работает
  // классический DNS rebinding: атакующий домен начинает указывать на
  // 127.0.0.1, и тогда у запроса Origin и Host совпадают между собой —
  // проверка «origin равен host» довольна, а страница-то чужая. Поэтому Host
  // обязан быть локальным именем, а не чем угодно, что резолвится в 127.0.0.1.
  // Заголовок Host обязан быть ровно один. Их дублирование — приём запутывания
  // посредников (request smuggling): разные звенья берут разные значения.
  // Локальному мосту посредники не нужны, поэтому такой запрос просто не наш.
  let hosts = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2)
    if (String(req.rawHeaders[i]).toLowerCase() === 'host') hosts++;
  if (hosts > 1) {
    const e = new Error('в запросе несколько заголовков Host');
    e.status = 400; e.code = 'BAD_HOST'; throw e;
  }
  // Запрос в абсолютной форме («POST http://чужое/wallet/prepare») — способ
  // разойтись с маршрутизацией: Host один, а цель в строке запроса другая.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.url || '')) {
    const e = new Error('запрос в абсолютной форме не принимается');
    e.status = 400; e.code = 'BAD_REQUEST_TARGET'; throw e;
  }
  const mine = selfOrigins(req);
  if (!mine.size) {
    const e = new Error(`обращение по адресу «${req.headers.host || '(без Host)'}»: мост доступен только как 127.0.0.1 или localhost`);
    e.status = 403; e.code = 'BAD_HOST'; throw e;
  }
  const origin = req.headers.origin;
  if (origin && !mine.has(origin)) {
    const e = new Error(`запрос пришёл со стороннего адреса ${origin}: мост обслуживает только свою страницу`);
    e.status = 403; e.code = 'CROSS_ORIGIN'; throw e;
  }
  // Современные браузеры сами сообщают, откуда запрос. Значение, отличное от
  // same-origin, означает чужую вкладку — даже если Origin не прислан.
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') {
    const e = new Error(`запрос помечен браузером как ${site}: мост обслуживает только свою страницу`);
    e.status = 403; e.code = 'CROSS_ORIGIN'; throw e;
  }
  // Тело без `content-type: application/json` — это «простой» запрос, который
  // браузер отправляет БЕЗ предварительной проверки. Требуя json, мы обязываем
  // браузер сначала спросить разрешения, а его мы не даём.
  if (req.method !== 'GET' && req.method !== 'OPTIONS') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') {
      const e = new Error('ожидался content-type: application/json');
      e.status = 415; e.code = 'BAD_CONTENT_TYPE'; throw e;
    }
  }
}

const server = http.createServer((req, res) => {
  // Абсолютная форма строки запроса отсекается до всякой маршрутизации:
  // «POST http://чужое/wallet/prepare» не должен даже выбирать ручку.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.url || '')) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, code: 'BAD_REQUEST_TARGET', error: 'запрос в абсолютной форме не принимается' }));
  }
  const origin = req.headers.origin;
  const mineOrigins = selfOrigins(req);
  const send = (status, obj) => {
    const body = JSON.stringify(obj);
    const head = { 'content-type': 'application/json; charset=utf-8', 'vary': 'origin' };
    // Ответ читать разрешаем ТОЛЬКО своей же странице, и никому больше.
    if (origin && mineOrigins.has(origin)) {
      head['access-control-allow-origin'] = origin;
      head['access-control-allow-headers'] = 'content-type';
    }
    res.writeHead(status, head);
    res.end(body);
  };
  if (req.method === 'OPTIONS') {
    if (origin && !mineOrigins.has(origin))
      return send(403, { ok: false, code: 'CROSS_ORIGIN', error: 'мост обслуживает только свою страницу' });
    return send(204, {});
  }
  const route = `${req.method} ${req.url.split('?')[0]}`;
  const handler = routes[route];
  if (!handler) {
    // Кривая percent-кодировка в пути роняла ВЕСЬ мост: decodeURIComponent
    // бросает URIError, обработчик сервера ничем не обёрнут, и Node убивает
    // процесс. Один запрос `GET /%` — и кошелёк заперт до перезапуска.
    if (req.method === 'GET') {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.url || '')) { res.writeHead(400); return res.end('плохой адрес'); }
      try { return serveStatic(req, res); }
      catch (e) { res.writeHead(400); return res.end('плохой адрес'); }
    }
    return send(404, { ok: false, code: 'NO_ROUTE', error: `нет ручки ${route}` });
  }

  try { assertSameOrigin(req); }
  catch (e) { return send(e.status || 403, { ok: false, code: e.code || 'CROSS_ORIGIN', error: e.message }); }

  // ТЕЛО СОБИРАЕТСЯ БАЙТАМИ И ПЕРЕВОДИТСЯ В ТЕКСТ ОДИН РАЗ (R8-12).
  // Стояло `body += c`: каждый кусок превращался в текст ОТДЕЛЬНО, и символ не из
  // латиницы (путь к каталогу, подпись), попавший на границу кусков, портился —
  // запрос приходил с другими данными, чем отправили. Заодно не работал обещанный
  // ответ 413: соединение рвалось до события end, и отвечать было уже некому.
  const chunks = [];
  let size = 0, tooBig = false;
  req.on('data', (c) => {
    if (tooBig) return;
    size += c.length;
    if (size > MAX_BODY) {
      tooBig = true;
      send(413, { ok: false, code: 'TOO_BIG', error: `тело запроса больше ${MAX_BODY} байт` });
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (tooBig) return;
    const body = Buffer.concat(chunks).toString('utf8');
    let input = {};
    try { input = body ? JSON.parse(body) : {}; }
    catch (e) { return send(400, { ok: false, code: 'BAD_JSON', error: `тело не разбирается: ${e.message}` }); }
    try {
      assertSameOrigin(req);
      assertNoSecrets(input);
      const out = await handler(input);
      send(200, out);
    } catch (e) {
      const status = e.status || (e instanceof VaultInvalid || e instanceof WatcherError || e instanceof WalletError ? 422 : 500);
      send(status, { ok: false, code: e.code || 'ERROR', error: e.message, kind: e.name });
    }
  });
});

// Открытие встроенного кошелька при старте. Отказ здесь — это отказ СТАРТА:
// мост, который делает вид, что кошелёк есть, хуже, чем мост, который честно
// не запустился.
async function bootWallet() {
  loadVaultAddresses();
  if (!WALLET_DIR) return;
  const pass = await readPassword(`пароль кошелька (${WALLET_DIR}): `);
  if (pass === null) {
    console.error('кошелёк не открыт: пароль не введён (нет терминала и нет AV_WALLET_PASSWORD)');
    process.exit(1);
  }
  try {
    attachWallet(openWallet({ dir: WALLET_DIR, password: pass }));
  } catch (e) {
    console.error(`кошелёк не открылся: ${e.code || ''} ${e.message}`);
    process.exit(1);
  }
  if (!CHAIN_RPC)
    console.log('внимание: источник данных цепи не задан (--rpc) — баланс и переводы работать не будут');
}

if (require.main === module) {
  // Понятный отказ вместо стектрейса: мост запускают руками, и «порт занят» —
  // самая частая причина неудачного старта (обычно он уже работает в другом окне).
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`порт ${PORT} занят — скорее всего мост уже запущен.`);
      console.error(`  открыть пульт:      http://${HOST}:${PORT}/pulse_test_utxo.html`);
      console.error(`  кто держит порт:    ss -ltnp | grep ${PORT}`);
      console.error(`  другой порт:        node scripts/pult_bridge.js ${PORT + 1}`);
    } else if (e.code === 'EACCES') {
      console.error(`нет прав слушать порт ${PORT}: возьмите порт выше 1024`);
    } else {
      console.error(`мост не запустился: ${e.code || ''} ${e.message}`);
    }
    process.exit(1);
  });
  bootWallet().then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`мост пульта: http://${HOST}:${PORT}  (${ALLOW_SEND ? 'чтение и переводы' : 'только чтение'}, секреты не принимаются)`);
      console.log(`тестовый ПУЛЬТ: http://${HOST}:${PORT}/pulse_test_utxo.html`);
      console.log(`ручки: GET /health, GET /wallet, POST /verify, POST /decode, POST /inspect, POST /wallet/balance${ALLOW_SEND ? ', POST /wallet/prepare, POST /wallet/send, POST /prepare-send, POST /broadcast' : ''}`);
      if (WALLET) {
        console.log(`встроенный кошелёк: ${WALLET.netKey}, адрес пополнения ${WALLET.receiveAddress(0)}`);
        console.log(`источник данных цепи: ${CHAIN_RPC ? CHAIN_RPC.replace(/\/\/[^@]*@/, '//***@') : 'НЕ ЗАДАН (--rpc)'}`);
      } else {
        console.log('встроенный кошелёк не подключён (--wallet <каталог>) — переводы BTC/LTC в пульте будут недоступны');
      }
      if (VAULT_ADDRESSES.size)
        console.log(`адреса сейфов под защитой: ${VAULT_ADDRESSES.size} (переводы на них запрещены)`);
      if (!ALLOW_SEND) console.log('переводы выключены (флаг --allow-send включает их)');
      else console.log(CONFIRM_SENDS
        ? 'каждый перевод подтверждается ЗДЕСЬ, в терминале'
        : 'ВНИМАНИЕ: подтверждение в терминале выключено' +
          (process.stdin.isTTY ? ' флагом --no-confirm' : ' — терминала нет, подтверждать некому') +
          '. Любая программа на этой машине сможет двигать деньги молча.');
    });
  });
}

module.exports = { server, routes, assertNoSecrets, makeRpc, attachWallet, loadVaultAddresses, refreshVaultAddresses, VAULT_ADDRESSES, VAULT_SCRIPTS, assertNoVaultOutputs, confirmLines, withConfirmLock, confirmSendsFrom, PORT };
