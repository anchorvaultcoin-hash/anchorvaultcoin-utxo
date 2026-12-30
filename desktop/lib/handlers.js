// Логика IPC настольного пульта — без electron.
//
// main.js только связывает эти функции с ipcMain, а всё, что решает судьбу
// ключа (согласие на замену, подпись, сеть транзакции, запись фразы в файл),
// живёт здесь и проверяется обычным node с подделками окон и хранилища.
//
// Два набора каналов, и main.js пускает каждый только из своего окна:
//   CHANNELS      ('sw-*', 'seed-*') — страница пульта. Секретную фразу она не
//                 получает ни в одном ответе и передать сюда не может.
//   SEED_CHANNELS ('seedui-*')       — доверенное окно фраз (seed_window.html):
//                 только в нём фраза показывается и вводится.
//
// Зависимости внедряются:
//   store      — desktop/lib/wallet_store.js
//   seeds      — desktop/lib/seeds.js
//   confirm    — (title, message, detail, okLabel) → Promise<boolean>;
//                в приложении это НАТИВНОЕ окно главного процесса. Страница
//                живёт в WebView и при компрометации может просить подпись
//                молча; окно главного процесса из страницы не подделать.
//   saveDialog — (options) → Promise<{ canceled, filePath }>
//   seedWindow — драйвер окна фраз: open(onClosed) показывает окно и зовёт
//                onClosed(), когда оно закрыто (человеком или через close());
//                close() закрывает его. В приложении — BrowserWindow из
//                main.js, в тестах — подделка.
//   randomInt  — (n) → целое из [0, n); по умолчанию crypto.randomInt
//   ethers     — модуль ethers v6 или функция, которая его вернёт (грузится
//                только для подписи)
//   fs, homedir, expectedChain, expectedContract

'use strict';
const path = require('path');
const fsDefault = require('fs');
const os = require('os');
const crypto = require('crypto');
const { createDecoder, MAX_SHOWN } = require('./tx_decode.js');
const VF = require('./vault_files.js');
const CF = require('./core_file.js');
const QR = require('./qr.js');

const CANCELLED = 'Отменено пользователем';
// Отказ человека — не сбой: код отличает его от неудачи со словом «отмена» в тексте.
const cancelled = (msg = CANCELLED) => Object.assign(new Error(msg), { code: 'CANCELLED' });
const SEED_BUSY = 'Уже идёт работа с секретной фразой — закончите её в окне приложения или закройте это окно';
const PHRASE_FROM_PAGE = 'Секретная фраза от страницы не принимается: она вводится только в окне приложения';
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Имя структуры EIP-712 не может совпадать со встроенным типом: поле типа
// «uint» окно показало бы числом, а ethers подписал бы структуру «uint».
const BUILTIN_TYPE_RE = /^(u?int\d*|bytes\d*|address|bool|string)$/;

/* Ключи приложения — ровно три роли пульта. Раньше годилось любое имя: код,
   внедрённый в страницу, заводил свой ключ под новым именем без единого окна,
   и окно транзакции подписывало его адрес «ключ приложения «…»». */
const WALLET_IDS = Object.freeze(['owner', 'main', 'recovery']);
const LANGS = Object.freeze(['ru', 'en', 'zh']);
const VERIFY_WORDS = 3;                    // сколько слов спрашивает проверка записи

/* Фраза в памяти главного процесса — в Buffer: строку JS затереть нельзя, а
   буфер можно. Строка появляется только на время действия (отдать слова окну,
   сверить ответ, вывести ключ), ссылок на неё не остаётся. */
function secretBox(phrase) {
  let buf = Buffer.from(String(phrase), 'utf8');
  return {
    phrase() {
      if (!buf) throw new Error('Фраза уже стёрта из памяти');
      return buf.toString('utf8');
    },
    wipe() { if (buf) buf.fill(0); buf = null; },
  };
}

// Значение для окна подтверждения. Полностью, а не «0x1234…cdef»: подмена
// адреса похожим на начало и конец — обычная атака, и сокращение ей помогает.
// Не помещается — отказ: вырезанная середина прячет как раз подменённое.
function full(label, v) {
  const s = (v !== null && typeof v === 'object')
    ? JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)
    : String(v);
  if (s.length > MAX_SHOWN) throw new Error(`Поле подписи ${label} длиннее ${MAX_SHOWN} символов — не подписываю`);
  return s;
}

// Строка в кавычках. Невидимые знаки JSON оставляет как есть, а U+2028 рисует в окне лишнюю строку и U+202E
// переворачивает текст — такие показываются кодом.
const quoted = (v) => JSON.stringify(v).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// Значение для текста ошибки (не для окна подписи) — можно и сократить
function preview(v) {
  const s = typeof v === 'string' ? quoted(v) : String(v);
  return s.length > 80 ? s.slice(0, 40) + '…' + s.slice(-30) : s;
}

/* Число поля EIP-712 — только bigint, безопасное целое number или строка из
   цифр. Раньше строка не из цифр шла в ethers как есть, а BigInt() внутри него
   срезает пробелы и переводы строк по краям и понимает 0x: в окне — пустые
   строки или hex, подписано — другое число. */
function strictInt(label, type, v) {
  let n;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^\d{1,78}$/.test(v)) n = BigInt(v);
  else throw new Error(`Поле подписи ${label} (${type}): нужно целое число десятичными цифрами, получено ${preview(v)}`);
  const m = /^(u?)int(\d*)$/.exec(type);
  const bits = BigInt(m[2] || 256);
  const lo = m[1] ? 0n : -(1n << (bits - 1n));
  const hi = m[1] ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n;
  if (n < lo || n > hi) throw new Error(`Поле подписи ${label}: ${n} вне диапазона ${type}`);
  return n;
}

// Плата за газ, о которой окно предупреждает отдельной строкой. Обычная операция сейфа стоит в сотни раз меньше:
// такая сумма значит, что сеть перегружена или узел назвал чужую цену.
const GAS_LOUD = 20000000000000000n;       // 0,02 ETH — тот же порог, что и вопрос в самом приложении

// wei → ETH для человека
function fmtEth(v) {
  try {
    const n = BigInt(v || 0);
    if (n === 0n) return '0 ETH';
    const W = 1000000000000000000n;
    const frac = (n % W).toString().padStart(18, '0').slice(0, 6).replace(/0+$/, '');
    return frac ? `${n / W}.${frac} ETH` : `${n / W} ETH`;
  } catch (_) { return String(v); }
}

function big(name, v, def) {
  const x = (v === undefined || v === null || v === '') ? def : v;
  try {
    const n = BigInt(x);
    if (n < 0n) throw new Error();
    return n;
  } catch (_) { throw new Error(`Некорректное поле транзакции ${name}: ${preview(x)}`); }
}

function createHandlers(deps = {}) {
  const {
    store, seeds, confirm, saveDialog, seedWindow, utxo = null, vault = null,
    fs = fsDefault, homedir = os.homedir(),
    expectedChain = 1, expectedContract = '',
    // Сети, в которых приложение подписывает: пара «сеть — контракт сейфов» и
    // токены, которые знает расшифровка. Основная сеть и Sepolia (тренировка).
    networks = null,
    randomInt = crypto.randomInt,
    outdated = () => null,                 // номер версии, если она неактуальна: новые сейфы в ней не открываются
  } = deps;
  if (!store || !seeds || typeof confirm !== 'function')
    throw new Error('createHandlers: нужны store, seeds и confirm');

  const NETS = Object.freeze((Array.isArray(networks) && networks.length ? networks
    : [{ chain: Number(expectedChain), contract: expectedContract, name: Number(expectedChain) === 1 ? 'Ethereum' : 'сеть ' + expectedChain }])
    .map(n => Object.freeze({ chain: Number(n.chain), contract: String(n.contract || ''), name: String(n.name || n.chain), tokens: n.tokens })));

  const loadEthers = () => {
    const e = typeof deps.ethers === 'function' ? deps.ethers() : deps.ethers;
    if (!e || typeof e.Wallet !== 'function') throw new Error('ethers недоступен — подпись невозможна');
    return e;
  };

  const argsOf = (a) => (a && typeof a === 'object' && !Array.isArray(a)) ? a : {};

  function idOf(a) {
    const walletId = a.walletId === undefined ? 'main' : a.walletId;
    if (typeof walletId !== 'string' || !WALLET_IDS.includes(walletId))
      throw new Error('Недопустимое имя ключа: только owner, main или recovery');
    return walletId;
  }

  const langOf = (v) => LANGS.includes(v) ? v : 'ru';

  // Страница фразу не присылает — ни для импорта, ни «на всякий случай»
  function noPhrase(a) {
    if ('mnemonic' in a) throw new Error(PHRASE_FROM_PAGE);
  }

  const addressOf = (walletId) => {
    const w = store.list().find(x => x.walletId === walletId);
    return w ? w.address : null;
  };

  // Всё, что показывает окно или меняет хранилище, идёт по одному: страница
  // не может завалить человека стопкой окон подтверждения, а две записи в
  // wallets.json не перебивают друг друга.
  let queue = Promise.resolve();
  const serial = (fn) => (a) => {
    const run = queue.then(() => fn(argsOf(a)));
    queue = run.catch(() => {});
    return run;
  };

  /* Создание или импорт поверх существующего ключа уничтожает прежний
     безвозвратно. Спрашиваем в нативном окне — из страницы это не обойти.
     Импорт той же фразы (тот же адрес) ничего не уничтожает — не спрашиваем. */
  async function guardOverwrite(walletId, action, newAddress) {
    const old = addressOf(walletId);
    if (!old) return;
    if (newAddress && old.toLowerCase() === newAddress.toLowerCase()) return;
    const ok = await confirm(
      'Замена существующего ключа',
      `Ключ «${walletId}» уже существует`,
      `Текущий адрес: ${old}\n\n` +
      `${action} заменит его безвозвратно. Если на этом адресе остались средства или ` +
      `сейфы, а секретная фраза не записана — доступ к ним пропадёт навсегда.\n\nПродолжить?`,
      'Заменить ключ');
    if (!ok) throw cancelled();
  }

  const h = {};

  h['sw-getAddress'] = async (a) => {
    const walletId = idOf(argsOf(a));
    return { address: addressOf(walletId) };
  };

  h['sw-listWallets'] = async () => ({ wallets: store.list() });

  /* ── ОКНО ФРАЗ ────────────────────────────────────────────────────────────
     Секретная фраза живёт только в главном процессе и в доверенном окне
     (seed_window.html). Страница пульта запускает работу (создать, ввести,
     проверить), а в ответ получает адрес ключа или отпечаток фразы — и ничего
     больше. Сеанс один: пока окно открыто, второй запрос отвергается. */
  let session = null;        // идущий сеанс или null
  let windowOpen = false;    // окно ещё не закрылось (в том числе после успеха)
  let gone = Promise.resolve();
  const ALL_KINDS = ['create-eth', 'create-utxo', 'import-eth', 'check-utxo', 'create-wallet', 'check-wallet', 'import-utxo', 'restore-all', 'vault-phrases', 'vault-revault', 'vault-password', 'vault-phone'];
  const NO_SESSION = 'Нет активной работы с секретной фразой';

  function openSession(s) {
    if (session || windowOpen) throw new Error(SEED_BUSY);
    if (!seedWindow || typeof seedWindow.open !== 'function') throw new Error('Окно фраз недоступно');
    return new Promise((resolve, reject) => {
      const mine = { ...s, resolve, settled: false };
      session = mine;
      windowOpen = true;
      let bye; gone = new Promise((r) => { bye = r; });
      const closed = () => {
        setImmediate(bye);
        // Окно закрыто — человеком или нами после успеха. Фраза стирается.
        windowOpen = false;
        if (session === mine) session = null;
        if (mine.box) mine.box.wipe();
        if (mine.settled) return;
        mine.settled = true;
        if (mine.onClose) resolve(mine.onClose()); else reject(cancelled());
      };
      try { seedWindow.open(closed); }
      catch (e) { windowOpen = false; session = null; bye(); if (mine.box) mine.box.wipe(); reject(e); }
    });
  }
  // Окна идут одно за другим (пароль → запасная фраза → код для телефона): прежнее ещё закрывается, а следующее уже нужно.
  async function freeWindow() {
    if (!session && windowOpen) { let t; await Promise.race([gone, new Promise((r) => { t = setTimeout(r, 5000); })]); clearTimeout(t); }
    if (session || windowOpen) throw new Error(SEED_BUSY);
  }
  // Успех: ответ странице пульта, фраза стёрта, окно закрывается.
  function finish(result) {
    const s = session;
    session = null;
    s.settled = true;
    if (s.box) s.box.wipe();
    s.resolve(result);
    seedWindow.close();
  }
  const need = (...kinds) => {
    if (!session || !kinds.includes(session.kind)) throw new Error(NO_SESSION);
    return session;
  };

  h['sw-createWallet'] = serial(async (a) => {
    const walletId = idOf(a);
    noPhrase(a);
    const wc = a.wordCount === undefined ? 12 : Number(a.wordCount);
    if (wc !== 12 && wc !== 24) throw new Error('wordCount должен быть 12 или 24');
    if (session || windowOpen) throw new Error(SEED_BUSY);
    await seeds.init();
    await guardOverwrite(walletId, 'Создание нового ключа');
    const mnemonic = seeds.generateEthMnemonic(wc);
    const { address } = seeds.ethFromMnemonic(mnemonic);
    // Ключ ляжет в хранилище только после проверки записи (seedui-verify):
    // ключ, фразу которого человек не записал, — это будущая потеря денег.
    return openSession({ kind: 'create-eth', lang: langOf(a.lang), walletId, address, box: secretBox(mnemonic) });
  });

  h['sw-importWallet'] = serial(async (a) => {
    const walletId = idOf(a);
    noPhrase(a);
    await seeds.init();
    return openSession({ kind: 'import-eth', lang: langOf(a.lang), walletId });
  });

  h['sw-signTypedData'] = serial(async (a) => {
    const walletId = idOf(a);
    const { domain, primaryType, types, message } = a;
    if (!domain || typeof domain !== 'object' || typeof primaryType !== 'string' ||
        !types || typeof types !== 'object' || !message || typeof message !== 'object')
      throw new Error('Неполные данные для подписи');
    if (!addressOf(walletId)) throw new Error('Кошелёк не найден');

    const typesClean = { ...types };
    delete typesClean.EIP712Domain;
    const fields = typesClean[primaryType];
    if (primaryType === 'EIP712Domain' || !NAME_RE.test(primaryType) || BUILTIN_TYPE_RE.test(primaryType) || !Array.isArray(fields))
      throw new Error('Неизвестный тип подписи: ' + preview(primaryType));
    /* Ровно один тип — сама операция. ethers сам выбирает, какую структуру
       подписать, по набору типов: с лишним типом в окне была бы одна
       структура, а под подписью — другая. */
    if (Object.keys(typesClean).length !== 1)
      throw new Error('Набор типов подписи должен состоять из одного типа — самой операции');

    /* Каждое поле — по объявленному типу, а не по содержимому: имя сейфа
       «2024» — строка, и подпись с числом вместо неё не сойдётся. Имя поля
       проверяется: из него строится окно, и перевод строки в имени нарисовал
       бы там чужие строки. Вложенные структуры и массивы пульт не подписывает —
       в них числа прошли бы мимо строгой проверки. */
    const msgClean = {}, rows = [];
    for (const f of fields) {
      if (!f || typeof f.name !== 'string' || !NAME_RE.test(f.name) || typeof f.type !== 'string')
        throw new Error('Недопустимое описание поля подписи');
      const v = message[f.name];
      const bad = () => new Error(`Поле подписи ${f.name} (${f.type}): недопустимое значение ${preview(v)}`);
      let x = v, s;
      if (/^u?int(\d{1,3})?$/.test(f.type)) { x = strictInt(f.name, f.type, v); s = x.toString(); }
      else if (f.type === 'address') { if (typeof v !== 'string' || !ADDR_RE.test(v)) throw bad(); s = v; }
      else if (f.type === 'string') { if (typeof v !== 'string') throw bad(); s = quoted(v); }
      else if (f.type === 'bool') { if (typeof v !== 'boolean') throw bad(); s = String(v); }
      else if (/^bytes(\d{1,2})?$/.test(f.type)) { if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw bad(); s = v; }
      else throw new Error(`Тип поля ${f.name} (${preview(f.type)}) не поддерживается`);
      msgClean[f.name] = x;
      rows.push(`  ${f.name}: ${full(f.name, s)}`);
    }

    // Домен — так же полностью и строго: chainId по правилам чисел
    const domainClean = { ...domain }, domRows = [];
    for (const k of Object.keys(domain))
      if (!['name', 'version', 'chainId', 'verifyingContract', 'salt'].includes(k))
        throw new Error(`Неизвестное поле домена подписи: ${preview(k)}`);
    if (domain.chainId !== undefined) domainClean.chainId = strictInt('chainId', 'uint256', domain.chainId);
    if (domain.verifyingContract !== undefined && (typeof domain.verifyingContract !== 'string' || !ADDR_RE.test(domain.verifyingContract)))
      throw new Error('Некорректный verifyingContract: ' + preview(domain.verifyingContract));
    for (const k of ['name', 'version', 'chainId', 'verifyingContract', 'salt']) {
      if (domainClean[k] === undefined) continue;
      const v = domainClean[k], text = k === 'name' || k === 'version';
      if (text && typeof v !== 'string') throw new Error(`Поле домена ${k} должно быть строкой`);
      domRows.push(`  ${k}: ${full(k, text ? quoted(v) : v)}`);
    }

    /* Приложение подписывает операции ТОЛЬКО контракта сейфов в своей сети.
       Подпись EIP-712 для другого контракта — это, например, Permit: разрешение
       списать токены, которое посторонний предъявит сам. Тот же approve
       транзакцией отвергается до окна — и здесь отказ, а не предупреждение. */
    const net = NETS.find(n => BigInt(n.chain) === domainClean.chainId);
    if (!net)
      throw new Error(`Подпись для чужой сети (${preview(domain.chainId)}): приложение подписывает только для сетей ${NETS.map(n => n.chain).join(', ')}`);
    if (typeof domain.verifyingContract !== 'string' || !net.contract ||
        domain.verifyingContract.toLowerCase() !== String(net.contract).toLowerCase())
      throw new Error('Подпись для другого контракта: приложение подписывает операции только контракта сейфов');
    const ok = await confirm(
      'Подпись операции',
      `Операция: ${primaryType}`,
      `Ключ: ${walletId} (${addressOf(walletId)})\n\nДомен:\n${domRows.join('\n')}\n\nДанные:\n${rows.join('\n')}\n\n` +
      'Подписывайте только то, что сами запустили в приложении.',
      'Подписать');
    if (!ok) throw cancelled('Подпись отменена');

    const { Wallet } = loadEthers();
    const signature = await new Wallet(store.getKey(walletId)).signTypedData(domainClean, typesClean, msgClean);
    return { signature };
  });

  h['sw-signTransaction'] = serial(async (a) => {
    const walletId = idOf(a);
    const { to, data } = a;
    if (typeof to !== 'string' || !ADDR_RE.test(to)) throw new Error('Некорректный адрес получателя');
    // Подпись под чужую сеть — это готовая транзакция, которую кто-то другой
    // отправит там, где у человека тоже есть средства. Отказ, а не предупреждение.
    const net = NETS.find(n => Number(a.chainId) === n.chain);
    if (!net) throw new Error('Транзакция адресована чужой сети');
    if (!addressOf(walletId)) throw new Error('Кошелёк не найден');
    const dataStr = data === undefined || data === null || data === '' ? '0x' : String(data);
    if (!/^0x([0-9a-fA-F]{2})*$/.test(dataStr)) throw new Error('Поле data должно быть hex');

    const value = big('value', a.value, 0);
    const nonce = big('nonce', a.nonce, undefined);
    const gasLimit = big('gasLimit', a.gasLimit, 350000);
    let maxFee = big('maxFeePerGas', a.maxFeePerGas, 30000000000);
    let prio = big('maxPriorityFeePerGas', a.maxPriorityFeePerGas, 1500000000);
    // Сеть отвергает транзакцию, если чаевые выше общего потолка
    // («priorityFee cannot be more than maxFee»).
    if (maxFee < 1n) maxFee = 1n;
    if (prio > maxFee) prio = maxFee;

    // Расшифровка в главном процессе и ДО окна: чего приложение само не
    // отправляет (чужой адрес, чужая функция, approve постороннему) — отказ
    // без окна; остальное — в окно полностью, без сырого hex.
    const E = loadEthers();
    const labels = {};
    for (const w of store.list()) labels[String(w.address).toLowerCase()] = `ключ приложения «${w.walletId}»`;
    const tx = createDecoder(E)({ to, data: dataStr, value, contract: net.contract, labels, tokens: net.tokens });
    if (tx.vaultFn === 'openVault' && outdated())
      throw Object.assign(new Error(`ваша версия ${outdated()} неактуальна и больше не работает: новые сейфы в ней не открываются. Обновите приложение`), { code: 'OUTDATED' });

    const ok = await confirm(
      'Отправка транзакции',
      tx.summary,
      `Ключ: ${walletId} (${addressOf(walletId)})\nСеть: ${net.name} (${net.chain})\n` +
      `Лимит газа: ${gasLimit}\nНаибольшая плата за газ: ${fmtEth(gasLimit * maxFee)}\n` +
      (gasLimit * maxFee > GAS_LOUD ? '⚠ Плата за газ намного выше обычной. Если вы не спешите, отмените и повторите позже.\n' : '') + '\n' +
      `${tx.lines.join('\n')}\n\nПодтверждайте только те операции, которые запустили сами.`,
      'Отправить');
    if (!ok) throw cancelled('Транзакция отменена');

    const { Wallet } = E;
    const signedTx = await new Wallet(store.getKey(walletId)).signTransaction({
      to, value, data: dataStr, chainId: net.chain, nonce: Number(nonce),
      maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, gasLimit, type: 2,
    });
    return { signedTx };
  });

  h['sw-deleteWallet'] = serial(async (a) => {
    const walletId = idOf(a);
    const addr = addressOf(walletId);
    if (!addr) return { success: true };
    const ok = await confirm(
      'Удаление ключа',
      `Удалить ключ «${walletId}»?`,
      `Адрес: ${addr}\n\nКлюч будет стёрт из защищённого хранилища. Восстановить его можно ` +
      'только по секретной фразе. Если она не записана — доступ к средствам на этом адресе ' +
      'пропадёт навсегда.',
      'Удалить');
    if (!ok) throw cancelled();
    store.remove(walletId);
    return { success: true };
  });

  // Основная фраза сейфа. Приложение её не хранит: показывает в окне
  // фраз, проверяет запись и стирает. Сейф создаёт scripts/vault_new.js.
  h['seed-createUtxo'] = serial(async (a) => {
    noPhrase(a);
    const n = a.words === undefined ? 24 : Number(a.words);
    if (n !== 12 && n !== 24) throw new Error('Фраза UTXO-сейфа — 12 или 24 слова');
    if (session || windowOpen) throw new Error(SEED_BUSY);
    await seeds.init();
    const mnemonic = seeds.generateUtxoMnemonic(n);
    return openSession({ kind: 'create-utxo', lang: langOf(a.lang), fingerprint: seeds.utxoFingerprint(mnemonic), box: secretBox(mnemonic) });
  });

  // Кошелёк BTC/LTC для приёма (например, комиссия проекта): 12 или 24 слова на
  // выбор, проверка записи, затем адреса. Странице — только адреса, фраза в файл не пишется:
  // это фраза от денег, и открытым текстом на диске ей делать нечего.
  h['seed-createWallet'] = serial(async (a) => {
    noPhrase(a);
    const wc = a.wordCount === undefined ? 12 : Number(a.wordCount);
    if (wc !== 12 && wc !== 24) throw new Error('wordCount должен быть 12 или 24');
    if (session || windowOpen) throw new Error(SEED_BUSY);
    await seeds.init();
    const mnemonic = seeds.generateWalletMnemonic(wc);
    return openSession({ kind: 'create-wallet', lang: langOf(a.lang), addrs: seeds.walletAddresses(mnemonic, 1), box: secretBox(mnemonic) });
  });

  // Проверить записанную фразу кошелька: ввод — в окне фраз; адреса сверяются с
  // теми, что показало создание.
  h['seed-checkWallet'] = serial(async (a) => {
    noPhrase(a);
    await seeds.init();
    return openSession({ kind: 'check-wallet', lang: langOf(a.lang), onClose: () => ({ checked: false }) });
  });

  // Проверить уже записанную фразу UTXO: ввод — в окне фраз. Закрытое без
  // проверки окно — не ошибка, а «не проверено».
  h['seed-checkUtxo'] = serial(async (a) => {
    noPhrase(a);
    await seeds.init();
    return openSession({ kind: 'check-utxo', lang: langOf(a.lang), onClose: () => ({ checked: false }) });
  });

  /* ── КОШЕЛЁК BTC/LTC ('utxo-*') ──────────────────────────────────────────
     Вход — по своей фразе в окне фраз; странице — отпечаток и адреса. Баланс и
     переводы — utxo_service.js: подпись в главном процессе, перед публикацией
     нативное окно с разобранной из байтов транзакцией. */
  function utxoService() {
    if (!utxo) throw new Error('Кошелёк BTC/LTC в этой сборке недоступен');
    return utxo;
  }
  const coinArgs = (a) => {
    if (a.coin !== 'btc' && a.coin !== 'ltc') throw new Error('Монета: только btc или ltc');
    if (a.mainnet !== undefined && typeof a.mainnet !== 'boolean') throw new Error('mainnet: true или false');
    return { coin: a.coin, mainnet: a.mainnet === true };
  };
  h['utxo-status'] = async () => utxoService().status();

  /* ── СЕЙФЫ BTC/LTC ('vault-*') ─────────────────────────────────────────────
     Логика — движок src/vault (vault_service.js). Здесь — проверка того, что
     прислала страница; деньги и ключи страница не видит. */
  function vaultService() {
    if (!vault) throw new Error('Сейфы BTC/LTC в этой сборке недоступны');
    return vault;
  }
  const vid = (a) => { if (typeof a.id !== 'string' || !/^[0-9a-f]{16}$/.test(a.id)) throw new Error('Неверный номер сейфа'); return a.id; };
  h['vault-list'] = async (a) => {
    const c = a && a.coin !== undefined ? coinArgs(a) : null;
    return { vaults: await vaultService().list(c ? { coin: c.coin, mainnet: c.mainnet } : {}) };
  };
  h['vault-create'] = serial(async (a) => {
    noPhrase(a);
    const c = coinArgs(a);
    if (typeof a.level !== 'string' || typeof a.amount !== 'string' || a.amount.length > 20) throw new Error('Уровень и сумма сейфа — строками');
    if (session || windowOpen) throw new Error(SEED_BUSY);
    const words = a.words === undefined ? 24 : Number(a.words);
    if (words !== 12 && words !== 24) throw new Error('Фразы сейфа — 12 или 24 слова');
    // Аварийный адрес страница не передаёт: он берётся из вкладки «Аварийный адрес», где его подтвердил человек.
    if (a.reserve !== undefined && a.reserve !== null) throw new Error('Аварийный адрес задаётся только во вкладке «Аварийный адрес»');
    return vaultService().create({ ...c, level: a.level, amount: a.amount, lang: langOf(a.lang), words });
  });
  h['vault-start'] = serial(async (a) => vaultService().start({ id: vid(a), lang: langOf(a.lang) }));
  h['vault-finish'] = serial(async (a) => {
    if (typeof a.to !== 'string' || a.to.length > 100) throw new Error('Адрес получателя не указан');
    if (a.feeRate !== undefined && a.feeRate !== null && a.feeRate !== '' && !(typeof a.feeRate === 'number' && Number.isFinite(a.feeRate))) throw new Error('Ставка — число');
    return vaultService().finish({ id: vid(a), to: a.to, feeRate: a.feeRate, again: a.again === true, lang: langOf(a.lang) });
  });
  h['vault-cancel'] = serial(async (a) => vaultService().cancel({ id: vid(a) }));
  h['vault-reserve-preview'] = async (a) => vaultService().reservePreview({ id: vid(a) });
  // Аварийный адрес монеты (вкладка «Аварийный адрес»): один на сеть, без него сейф не открыть.
  h['vault-reserve-address'] = async (a) => vaultService().reserveAddress(coinArgs(a));
  h['vault-reserve-address-set'] = serial(async (a) => {
    if (typeof a.address !== 'string' || a.address.length > 120) throw new Error('Аварийный адрес — строкой');
    return vaultService().setReserveAddress({ ...coinArgs(a), address: a.address });
  });
  h['vault-reserve-address-cancel'] = serial(async (a) => vaultService().cancelReserveAddress(coinArgs(a)));
  h['vault-reserve'] = serial(async (a) => {
    if (typeof a.tail !== 'string' || a.tail.length > 8) throw new Error('Подтверждение — последние 4 символа аварийного адреса');
    return vaultService().reserve({ id: vid(a), tail: a.tail, lang: langOf(a.lang) });
  });
  h['vault-core'] = serial(async (a) => vaultService().core({ id: vid(a), lang: langOf(a.lang) }));
  // Сохранить строку восстановления вне приложения и вернуть по ней сейф. Страница передаёт только текст строки или
  // файла с ней; основную фразу человек вводит в отдельном окне.
  h['vault-core-save'] = serial(async (a) => { noPhrase(a); return vaultService().saveCore({ id: vid(a), lang: langOf(a.lang) }); });
  h['vault-restore'] = serial(async (a) => {
    noPhrase(a);
    if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > CF.MAX_TEXT) throw new Error('Нужна строка восстановления или файл с ней');
    return vaultService().restore({ text: a.text, mainnet: a.mainnet === true, lang: langOf(a.lang) });
  });
  // Пароль сейфов: страница только просит, сам пароль человек вводит в отдельном окне.
  h['vault-protect'] = serial(async (a) => { noPhrase(a); return vaultService().protect({ lang: langOf(a.lang) }); });
  h['vault-password'] = serial(async (a) => { noPhrase(a); return vaultService().changePassword({ lang: langOf(a.lang) }); });
  // Второе устройство: начало вывода и закрытие сейфа — на телефоне; телефон потерян — вернуть запасной фразой.
  h['vault-phone'] = serial(async (a) => { noPhrase(a); return vaultService().phoneGive({ id: vid(a), lang: langOf(a.lang) }); });
  h['vault-phone-lost'] = serial(async (a) => { noPhrase(a); return vaultService().phoneLost({ id: vid(a), lang: langOf(a.lang) }); });
  h['vault-watchplan'] = async (a) => vaultService().watchPlan({ id: vid(a) });

  // Окно фраз нового сейфа (зовёт vault_service при создании): обе фразы
  // показываются по очереди и проверяются; закрыли окно — отказ, сейф не пополняется.
  // После фраз — строка восстановления (file: имя и текст файла): окно не отпускает, пока она не записана. У сейфа,
  // чью строку не сохранили раньше, показывается только она.
  async function showVaultPhrases({ owner, revault, file, lang, address }) {
    await freeWindow();
    await seeds.init();
    const roles = [owner && 'owner', revault && 'revault'].filter(Boolean), boxes = [owner, revault].filter(Boolean).map((x) => secretBox(x));
    return openSession({ kind: 'vault-phrases', lang: langOf(lang), boxes, roles, step: 0, address, file: file || null, saved: null,
      box: { wipe: () => boxes.forEach(b => b.wipe()) } });
  }
  const atFile = (s) => s.kind === 'vault-phrases' && s.step === s.boxes.length;

  // Запасная фраза для вывода из сейфа FORTRESS (зовёт vault_service.start).
  // Страница фразы не видит: она уходит только в vault_service, который
  // подписывает ею разрешение сторожу. check(phrase) — «это revault этого сейфа?».
  // back — телефон потерян: фраза открывает запечатанную копию подписей, окно говорит именно об этом.
  async function askVaultRevault({ lang, check, back = false }) {
    await freeWindow();
    if (typeof check !== 'function') throw new Error('askVaultRevault: нужна проверка фразы');
    await seeds.init();
    return openSession({ kind: 'vault-revault', lang: langOf(lang), check, back: back === true });
  }
  // Основная фраза сейфа с бумаги (зовёт vault_service.restore). about — сумма, адрес и уровень: человек сверяет, что
  // сейф его. То же окно, что и у запасной фразы; страница пульта фразы не видит.
  async function askVaultOwner({ lang, check, about }) {
    await freeWindow();
    if (typeof check !== 'function') throw new Error('askVaultOwner: нужна проверка фразы');
    await seeds.init();
    return openSession({ kind: 'vault-revault', lang: langOf(lang), check, back: false, owner: about || {} });
  }

  // Пароль сейфов (зовёт vault_service). mode: 'new' — придумать, 'enter' — ввести, 'change' — прежний, затем новый.
  // Забытый пароль заменяет основная фраза сейфа с бумаги (checkPhrase), после неё человек задаёт новый. Страница пульта
  // пароля не видит, на диск он не пишется.
  async function askVaultPassword({ lang, mode, about = null, check = null, checkPhrase = null }) {
    await freeWindow();
    if (!['new', 'enter', 'change'].includes(mode) || (mode !== 'new' && typeof check !== 'function')) throw new Error('askVaultPassword: нужна проверка пароля');
    await seeds.init();
    return openSession({ kind: 'vault-password', lang: langOf(lang), mode, about, check, checkPhrase, stage: mode === 'new' ? 'set' : 'enter', busy: false });
  }

  // Код для телефона (зовёт vault_service). 'give' — доверить сейф: в конце человек вводит шесть цифр с телефона (check);
  // 'start' — разрешение на вывод: его проверит телефон. Рисует код окно, страница пульта его не видит.
  const PHONE_TRIES = 5;
  async function showPhoneCode({ lang, mode, frames, about = null, check = null }) {
    await freeWindow();
    if (!['give', 'start'].includes(mode) || !Array.isArray(frames) || !frames.length || (mode === 'give' && typeof check !== 'function')) throw new Error('showPhoneCode: нужны коды');
    return openSession({ kind: 'vault-phone', lang: langOf(lang), mode, about, check, codes: frames.map((x) => QR.encode(x)), tries: 0 });
  }

  /* ЕДИНОЕ ВОССТАНОВЛЕНИЕ: одна фраза → кошелёк Ethereum (m/44'/60'/0'/0/0)
     и кошелёк BTC/LTC (84/86/49/44). Рабочий (Main) и запасной (Recovery)
     ключи сейфов из неё НЕ выводятся: у каждого своя фраза, и контракт требует,
     чтобы они отличались от кошелька Ethereum (двойная защита). Сейфы BTC/LTC по
     фразе кошелька не восстанавливаются — пульт говорит, что для них нужно. */
  h['seed-restoreAll'] = serial(async (a) => {
    noPhrase(a);
    utxoService();
    await seeds.init();
    return openSession({ kind: 'restore-all', lang: langOf(a.lang) });
  });

  async function restoreAll(s, phrase) {
    const { address, privateKey } = seeds.ethFromMnemonic(phrase, seeds.ANY_LENGTHS);
    // Фраза рабочего или запасного ключа как кошелёк Ethereum — это одна фраза на
    // оба фактора. Отказ, а не предупреждение.
    for (const id of ['main', 'recovery']) {
      const a2 = addressOf(id);
      if (a2 && a2.toLowerCase() === address.toLowerCase())
        throw new Error(`Это фраза ключа «${id === 'main' ? 'Основной ключ' : 'Запасной ключ'}», а не кошелька Ethereum. ` +
          'Кошелёк Ethereum должен отличаться от ключей сейфа — восстановите его по его собственной фразе.');
    }
    const fp = await utxoService().fingerprintOfPhrase(phrase);
    const oldEth = addressOf('owner'), oldFp = utxoService().status().fingerprint;
    const lines = [];
    if (oldEth && oldEth.toLowerCase() !== address.toLowerCase()) lines.push(`Кошелёк Ethereum: ${oldEth} → ${address}`);
    if (oldFp && oldFp !== fp) lines.push(`Кошелёк BTC/LTC: отпечаток ${oldFp} → ${fp}`);
    // Одно окно на все замены: либо заменяется всё, либо ничего.
    if (lines.length) {
      const ok = await confirm('Замена кошельков', 'Восстановление заменит кошельки в приложении',
        lines.join('\n') + '\n\nПрежние ключи будут стёрты из приложения. Деньги и сейфы на их адресах останутся в сети, ' +
        'но вернуться к ним можно будет только по их фразам. Фразы записаны?', 'Заменить');
      if (!ok) throw cancelled();
    }
    if (session !== s) throw new Error(NO_SESSION);     // окно закрыли, пока висел вопрос
    store.put('owner', address, privateKey);
    const w = await utxoService().login(phrase, { confirmed: true });
    finish({ eth: address, fingerprint: w.fingerprint, btc: w.btc, ltc: w.ltc });
    return { closed: true };
  }
  h['utxo-login'] = serial(async (a) => {
    noPhrase(a);
    utxoService();
    await seeds.init();
    return openSession({ kind: 'import-utxo', lang: langOf(a.lang) });
  });
  h['utxo-logout'] = serial(async () => utxoService().logout());
  const recvIdx = (a) => { const i = a.index === undefined || a.index === null ? 0 : a.index; if (!Number.isInteger(i) || i < 0 || i > 10) throw new Error('Номер адреса — от 0 до 10'); return i; };
  h['utxo-balance'] = async (a) => utxoService().scan({ ...coinArgs(argsOf(a)), index: recvIdx(argsOf(a)) });
  h['utxo-receive'] = async (a) => utxoService().receive({ ...coinArgs(argsOf(a)), index: recvIdx(argsOf(a)) });
  h['utxo-health'] = async (a) => utxoService().health(coinArgs(argsOf(a)));
  // История операций кошелька BTC/LTC — только чтение из обозревателей.
  h['utxo-history'] = async (a) => utxoService().history(coinArgs(argsOf(a)));
  h['utxo-prepare'] = serial(async (a) => {
    noPhrase(a);
    const c = coinArgs(a);
    if (typeof a.to !== 'string' || a.to.length > 100) throw new Error('Адрес получателя не указан');
    if (a.amount !== 'max' && (typeof a.amount !== 'string' || a.amount.length > 20)) throw new Error('Сумма — строкой, например 0.001, или max');
    if (a.feeRate !== undefined && a.feeRate !== null && a.feeRate !== '' && !(typeof a.feeRate === 'number' && Number.isFinite(a.feeRate)))
      throw new Error('Ставка комиссии — число сат/вБ');
    return utxoService().prepare({ ...c, to: a.to, amount: a.amount, feeRate: a.feeRate });
  });
  h['utxo-send'] = serial(async (a) => utxoService().send({ id: a.id }));

  // Фраза в файл — для vault_new --mnemonic-file. Это открытый текст на диске,
  // поэтому сначала честное предупреждение, и только потом выбор файла.
  async function saveUtxoFile(phrase, fp) {
    const ok = await confirm(
      'Фраза в файл',
      'Фраза ляжет в файл открытым текстом',
      `Отпечаток фразы: ${fp}\n\n` +
      'Любая программа, запущенная от вашего имени, и любой, кто получит копию диска, ' +
      'прочитает её. Удалите файл сразу после создания сейфа (vault_new --mnemonic-file). ' +
      'Надёжнее — бумага.',
      'Понимаю, выбрать файл');
    if (!ok) throw cancelled();

    if (typeof saveDialog !== 'function') throw new Error('Окно выбора файла недоступно');
    const r = await saveDialog({
      title: 'Сохранить основную фразу сейфа',
      defaultPath: path.join(homedir, 'owner.txt'),
      buttonLabel: 'Сохранить',
      filters: [{ name: 'Текст', extensions: ['txt'] }],
    });
    if (!r || r.canceled || !r.filePath) throw cancelled();
    const file = String(r.filePath);

    // 'wx': существующий файл не перезаписывается — им может оказаться
    // другая фраза, и её потеря необратима.
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (e) {
      if (e.code === 'EEXIST') throw new Error(`Файл ${file} уже существует — фраза не записана. Выберите другое имя.`);
      throw new Error(`Не удалось создать ${file}: ${e.message}`);
    }
    try {
      fs.writeSync(fd, phrase + '\n');
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } catch (e) {
      try { fs.closeSync(fd); } catch (_) { /* уже закрыт */ }
      fd = null;
      try { fs.unlinkSync(file); } catch (_) { /* нечего удалять */ }
      throw new Error(`Не удалось записать ${file}: ${e.message}`);
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
    return { path: file };
  }
  // Строка восстановления — в файл. Денег она не открывает, но без неё пропавший компьютер забирает с собой и сейф,
  // поэтому запись проверяется чтением. Чужой файл не перезаписывается: в нём может быть строка другого сейфа. Права и
  // сброс на диск умеет не всякая флешка — их отказ записи не отменяет.
  async function saveCoreFile({ name, text }) {
    if (typeof saveDialog !== 'function') throw new Error('Окно выбора файла недоступно');
    const r = await saveDialog({ title: 'Сохранить строку восстановления', defaultPath: path.join(homedir, name),
      buttonLabel: 'Сохранить', filters: [{ name: 'Текст', extensions: ['txt'] }] });
    if (!r || r.canceled || !r.filePath) throw cancelled();
    const file = String(r.filePath), same = () => { try { return fs.readFileSync(file, 'utf8') === text; } catch (_) { return false; } };
    let fd = null;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, text);
      try { fs.fsyncSync(fd); } catch (_) { /* см. выше */ }
    } catch (e) {
      if (e.code === 'EEXIST') { if (same()) return { path: file }; throw new Error(`Файл ${file} уже существует — строка не записана. Выберите другое имя.`); }
      if (fd !== null) { try { fs.unlinkSync(file); } catch (_) { /* нечего удалять */ } }
      throw new Error(`Не удалось записать ${file}: ${e.message}`);
    } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* уже закрыт */ } } }
    if (!same()) throw new Error(`Не удалось записать ${file}: файл читается иначе, чем записан`);
    return { path: file };
  }

  /* ── КАНАЛЫ ОКНА ФРАЗ ('seedui-*') ────────────────────────────────────────
     main.js принимает их только от окна фраз. Не идут через общую очередь:
     сеанс сам держит её, пока окно открыто. */
  const wordsOf = (v) => (Array.isArray(v) ? v.slice(0, 24) : []).map(w => seeds.normalizeMnemonic(String(w).slice(0, 32)));

  // Что показать: окно спрашивает само, при каждом открытии экрана с фразой.
  h['seedui-task'] = async () => {
    const s = need(...ALL_KINDS);
    const t = { kind: s.kind, lang: s.lang };
    if (s.kind === 'create-eth') Object.assign(t, { walletId: s.walletId, address: s.address, words: s.box.phrase().split(' ') });
    if (s.kind === 'create-utxo') Object.assign(t, { fingerprint: s.fingerprint, words: s.box.phrase().split(' '), verified: s.verified === true });
    if (s.kind === 'create-wallet') Object.assign(t, { addresses: s.addrs, words: s.box.phrase().split(' '), verified: s.verified === true });
    if (s.kind === 'import-eth') Object.assign(t, { walletId: s.walletId, replaces: addressOf(s.walletId) });
    if (s.kind === 'import-utxo') Object.assign(t, { replaces: utxoService().status().fingerprint });
    if (s.kind === 'restore-all') Object.assign(t, { replacesEth: addressOf('owner'), replacesUtxo: utxoService().status().fingerprint });
    if (s.kind === 'vault-password') Object.assign(t, { mode: s.mode, stage: s.stage, about: s.about, forgot: typeof s.checkPhrase === 'function' });
    if (s.kind === 'vault-revault') { t.back = s.back; if (s.owner) t.owner = s.owner; }
    if (s.kind === 'vault-phone') Object.assign(t, { mode: s.mode, about: s.about, codes: s.codes });
    if (atFile(s)) Object.assign(t, { step: s.step, total: s.boxes.length, address: s.address, file: true, saved: s.saved });
    else if (s.kind === 'vault-phrases') Object.assign(t, { step: s.step, total: s.boxes.length, role: s.roles[s.step], words: s.boxes[s.step].phrase().split(' '), address: s.address });
    return t;
  };

  h['seedui-wordlist'] = async () => { need(...ALL_KINDS); await seeds.init(); return seeds.wordlist(); };

  // Проверка записи: номера слов выбирает главный процесс, случайно и заново
  // при каждом запросе («показать ещё раз» → новые номера).
  const boxOf = (s) => s.kind === 'vault-phrases' ? s.boxes[s.step] : s.box;
  h['seedui-challenge'] = async () => {
    const s = need('create-eth', 'create-utxo', 'create-wallet', 'vault-phrases');
    if (atFile(s)) throw new Error(NO_SESSION);
    const n = boxOf(s).phrase().split(' ').length, pos = [];
    while (pos.length < VERIFY_WORDS) {
      const p = randomInt(n) + 1;
      if (!pos.includes(p)) pos.push(p);
    }
    s.positions = pos.sort((x, y) => x - y);
    return { positions: s.positions.slice() };
  };

  // Ответ — только «какие номера неверны». Верно всё — ключ сохраняется (ETH)
  // или открывается сохранение в файл (UTXO).
  h['seedui-verify'] = async (a) => {
    const s = need('create-eth', 'create-utxo', 'create-wallet', 'vault-phrases');
    if (!s.positions) throw new Error('Сначала запросите номера слов для проверки');
    const answers = argsOf(argsOf(a).answers);
    const words = boxOf(s).phrase().split(' ');
    const wrong = s.positions.filter(p => seeds.normalizeMnemonic(String(answers[p] === undefined ? '' : answers[p]).slice(0, 32)) !== words[p - 1]);
    if (wrong.length) return { ok: false, wrong };
    s.positions = null;
    if (s.kind === 'vault-phrases') {
      s.step++;
      if (s.step < s.boxes.length || s.file) return { ok: true, next: true };
      finish({ verified: true, owner: s.roles.includes('owner'), core: false });
      return { ok: true, closed: true };
    }
    if (s.kind === 'create-eth') {
      const { address, privateKey } = seeds.ethFromMnemonic(s.box.phrase());
      store.put(s.walletId, address, privateKey);
      finish({ address });
      return { ok: true, closed: true };
    }
    s.verified = true;
    return { ok: true };
  };

  h['seedui-save'] = async () => {
    const s = need('create-utxo', 'vault-phrases');
    if (s.kind === 'vault-phrases') {
      if (!atFile(s) || !s.file) throw new Error('Сначала проверьте запись фразы');
      const r = await saveCoreFile(s.file);
      if (session !== s) throw new Error(NO_SESSION);          // пока выбирали файл, окно закрыли
      s.saved = r.path;
      return r;
    }
    if (s.verified !== true) throw new Error('Сначала проверьте запись фразы');
    return saveUtxoFile(s.box.phrase(), s.fingerprint);
  };

  h['seedui-done'] = async () => {
    const s = need('create-utxo', 'create-wallet', 'vault-phrases');
    if (s.kind === 'vault-phrases') {
      if (!atFile(s) || !s.saved) throw new Error('Сначала сохраните строку восстановления');
      finish({ verified: true, owner: s.roles.includes('owner'), core: true });
      return { closed: true };
    }
    if (s.verified !== true) throw new Error('Сначала проверьте запись фразы');
    finish(s.kind === 'create-wallet' ? { btc: s.addrs.btc[0], ltc: s.addrs.ltc[0] } : { fingerprint: s.fingerprint });
    return { closed: true };
  };

  // Разбор вводимой фразы: какие слова не из словаря, сходится ли контрольная
  // сумма; у верной фразы — адрес ключа или отпечаток, чтобы человек их сверил.
  // Пароль сейфов. Ответ окну — только «подошёл» или причина отказа одним словом.
  h['seedui-phone'] = async (a) => {
    const s = need('vault-phone'), code = argsOf(a).code;
    if (s.mode === 'start' || s.check(typeof code === 'string' ? code.slice(0, 20) : '') === true) { finish({ ok: true }); return { ok: true, closed: true }; }
    if (++s.tries >= PHONE_TRIES) { seedWindow.close(); return { ok: false, closed: true }; }      // угадывать цифры не даём
    return { ok: false, left: PHONE_TRIES - s.tries };
  };
  h['seedui-password'] = async (a) => {
    const s = need('vault-password'), word = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
    const password = word(argsOf(a).password);
    if (s.busy) return { ok: false, why: 'busy' };
    if (s.stage === 'enter') {
      let good = false;
      s.busy = true;
      try { good = (await s.check(password)) === true; } finally { s.busy = false; }
      if (session !== s) throw new Error(NO_SESSION);          // пока шла проверка, окно закрыли
      if (!good) return { ok: false, why: 'wrong' };
      if (s.mode === 'enter') { finish({ password }); return { ok: true, closed: true }; }
      s.stage = 'set';
      return { ok: true, next: 'set' };
    }
    if (s.stage !== 'set') throw new Error(NO_SESSION);
    const why = VF.passwordProblem(password) || (VF.cleanPassword(password) !== VF.cleanPassword(word(argsOf(a).repeat)) ? 'differ' : null);
    if (why) return { ok: false, why };
    finish({ password, phrase: s.byPhrase === true });
    return { ok: true, closed: true };
  };
  h['seedui-forgot'] = async () => {
    const s = need('vault-password');
    if (s.stage !== 'enter' || s.busy || typeof s.checkPhrase !== 'function') throw new Error(NO_SESSION);
    s.stage = 'phrase';
    return { ok: true };
  };
  const passPhrase = (s) => { if (s.kind === 'vault-password' && s.stage !== 'phrase') throw new Error(NO_SESSION); };

  h['seedui-validate'] = async (a) => {
    const s = need('import-eth', 'check-utxo', 'check-wallet', 'import-utxo', 'restore-all', 'vault-revault', 'vault-password');
    passPhrase(s);
    await seeds.init();
    const words = wordsOf(argsOf(a).words);
    const any = s.kind === 'import-utxo' || s.kind === 'restore-all';
    const r = seeds.inspectWords(words, any ? seeds.ANY_LENGTHS : seeds.ETH_LENGTHS);
    if (r.ok && any) r.wallet = await utxoService().preview(words.join(' '));
    if (r.ok && s.kind === 'restore-all') r.eth = seeds.ethFromMnemonic(words.join(' '), seeds.ANY_LENGTHS).address;
    if (r.ok && s.kind === 'check-wallet') r.addresses = seeds.walletAddresses(words.join(' '), 3);
    if (r.ok && s.kind === 'import-eth') r.address = seeds.ethFromMnemonic(words.join(' ')).address;
    if (r.ok && s.kind === 'check-utxo') r.fingerprint = seeds.utxoFingerprint(words.join(' '));
    if (r.ok && s.kind === 'vault-revault') r.match = s.check(words.join(' ')) === true;
    if (r.ok && s.kind === 'vault-password') r.match = (await s.checkPhrase(words.join(' '))) === true;
    return r;
  };

  h['seedui-submit'] = async (a) => {
    const s = need('import-eth', 'check-utxo', 'check-wallet', 'import-utxo', 'restore-all', 'vault-revault', 'vault-password');
    passPhrase(s);
    await seeds.init();
    const phrase = wordsOf(argsOf(a).words).join(' ');
    const why = seeds.describeMnemonicError(phrase, (s.kind === 'import-utxo' || s.kind === 'restore-all') ? seeds.ANY_LENGTHS : seeds.ETH_LENGTHS);
    if (why) throw new Error('Фраза не принята: ' + why);
    if (s.kind === 'restore-all') return restoreAll(s, phrase);
    if (s.kind === 'vault-password') {
      if ((await s.checkPhrase(phrase)) !== true) throw new Error('Это не фраза этого сейфа');
      if (session !== s) throw new Error(NO_SESSION);
      s.byPhrase = true; s.stage = 'set';
      return { next: 'set' };
    }
    if (s.kind === 'vault-revault') {
      if (s.check(phrase) !== true) throw new Error(s.owner ? 'Это не основная фраза этого сейфа' : 'Это не запасная фраза этого сейфа');
      finish({ phrase });
      return { closed: true };
    }
    if (s.kind === 'import-utxo') {
      const r = await utxoService().login(phrase);
      // Пока висел вопрос о замене, окно могли закрыть — тогда ответ уже не нужен.
      if (session !== s) throw new Error(NO_SESSION);
      finish(r);
      return { closed: true };
    }
    if (s.kind === 'check-wallet') {
      const ad = seeds.walletAddresses(phrase, 1);
      finish({ checked: true, btc: ad.btc[0], ltc: ad.ltc[0] });
      return { closed: true };
    }
    if (s.kind === 'check-utxo') {
      const nw = phrase.split(' ').length;
      if (nw !== 12 && nw !== 24) throw new Error('Фраза UTXO-сейфа — 12 или 24 слова');
      finish({ checked: true, fingerprint: seeds.utxoFingerprint(phrase) });
      return { closed: true };
    }
    const { address, privateKey } = seeds.ethFromMnemonic(phrase);
    await guardOverwrite(s.walletId, 'Импорт ключа', address);
    // Пока висел вопрос о замене, окно могли закрыть — тогда ничего не пишем.
    if (session !== s) throw new Error(NO_SESSION);
    store.put(s.walletId, address, privateKey);
    finish({ address });
    return { closed: true };
  };

  h['seedui-cancel'] = async () => {
    need(...ALL_KINDS);
    seedWindow.close();
    return { closed: true };
  };

  // Пока окно фраз открыто, новый запрос к нему отвергается сразу, а не
  // встаёт в очередь: иначе страница набросала бы окон «на потом».
  for (const ch of ['sw-createWallet', 'sw-importWallet', 'seed-createUtxo', 'seed-checkUtxo', 'seed-createWallet', 'seed-checkWallet', 'utxo-login', 'seed-restoreAll']) {
    const run = h[ch];
    h[ch] = (a) => (session || windowOpen) ? Promise.reject(new Error(SEED_BUSY)) : run(a);
  }

  Object.defineProperty(h, 'showVaultPhrases', { value: showVaultPhrases, enumerable: false });
  Object.defineProperty(h, 'askVaultPassword', { value: askVaultPassword, enumerable: false });
  Object.defineProperty(h, 'showPhoneCode', { value: showPhoneCode, enumerable: false });
  Object.defineProperty(h, 'askVaultRevault', { value: askVaultRevault, enumerable: false });
  Object.defineProperty(h, 'askVaultOwner', { value: askVaultOwner, enumerable: false });
  return h;
}

// Каналы страницы пульта
const CHANNELS = [
  'sw-getAddress', 'sw-createWallet', 'sw-importWallet', 'sw-listWallets',
  'sw-signTypedData', 'sw-signTransaction', 'sw-deleteWallet',
  'seed-createUtxo', 'seed-checkUtxo', 'seed-createWallet', 'seed-checkWallet', 'seed-restoreAll',
  'utxo-status', 'utxo-login', 'utxo-logout', 'utxo-balance', 'utxo-receive', 'utxo-health', 'utxo-history', 'utxo-prepare', 'utxo-send',
  'vault-list', 'vault-create', 'vault-start', 'vault-finish', 'vault-cancel', 'vault-core', 'vault-watchplan',
  'vault-reserve-preview', 'vault-reserve-address', 'vault-reserve-address-set', 'vault-reserve-address-cancel', 'vault-reserve',
  'vault-protect', 'vault-password', 'vault-phone', 'vault-phone-lost', 'vault-core-save', 'vault-restore',
];
// Каналы окна фраз
const SEED_CHANNELS = [
  'seedui-task', 'seedui-wordlist', 'seedui-challenge', 'seedui-verify',
  'seedui-save', 'seedui-done', 'seedui-validate', 'seedui-submit', 'seedui-cancel',
  'seedui-password', 'seedui-forgot', 'seedui-phone',
];

module.exports = { createHandlers, CHANNELS, SEED_CHANNELS, WALLET_IDS, CANCELLED, SEED_BUSY, PHRASE_FROM_PAGE };
