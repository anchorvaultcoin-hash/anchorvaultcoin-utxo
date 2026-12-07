// Чистая логика окна фраз: состояние слова, разбор вставки, строка состояния,
// тексты на трёх языках. Без DOM и без electron — один и тот же файл грузит
// окно (<script src>) и тест (require).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SeedLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const norm = (w) => String(w === undefined || w === null ? '' : w).trim().toLowerCase();

  // empty — пусто; ok — слово из словаря; partial — начало слова из словаря
  // (человек ещё пишет); bad — такого слова нет.
  function wordState(word, set, list) {
    const w = norm(word);
    if (!w) return 'empty';
    if (set.has(w)) return 'ok';
    return list.some(x => x.startsWith(w)) ? 'partial' : 'bad';
  }

  /* Вставка в первое поле. n — сколько полей сейчас; canResize — можно ли
     сменить длину сетки (импорт: 12 ↔ 24; проверка фразы UTXO — только 24).
       single — одно слово, обычный ввод;
       fill   — ровно n слов, разложить по полям;
       resize — 12 или 24 слова при другой длине сетки: сменить сетку;
       bad    — иное число слов: ничего молча не обрезать. */
  function parsePaste(text, n, canResize) {
    const words = norm(text).split(/\s+/).filter(Boolean);
    if (words.length <= 1) return { kind: 'single', words };
    if (words.length === n) return { kind: 'fill', words };
    const lengths = Array.isArray(canResize) ? canResize : [12, 24];
    if (canResize && lengths.includes(words.length)) return { kind: 'resize', words };
    return { kind: 'bad', words, count: words.length };
  }

  // Что сказать под сеткой, пока главный процесс не проверил контрольную сумму.
  function summary(states) {
    const at = (s) => states.map((x, i) => (x === s ? i + 1 : 0)).filter(Boolean);
    const bad = at('bad');
    if (bad.length) return { kind: 'bad', nums: bad };
    const filled = states.filter(x => x !== 'empty').length;
    if (filled < states.length) return { kind: 'count', k: filled, n: states.length };
    const partial = at('partial');
    if (partial.length) return { kind: 'partial', nums: partial };
    return { kind: 'full' };
  }

  const TEXT = {
    ru: {
      key_owner: 'Кошелёк владельца', key_main: 'Рабочий ключ', key_recovery: 'Запасной ключ',
      title_create_eth: 'Новый ключ Ethereum: {name}',
      title_create_utxo: 'Фраза владельца UTXO-сейфа (BTC, LTC)',
      title_import: 'Восстановить ключ: {name}',
      title_check: 'Проверить фразу UTXO-сейфа',
      title_vault_revault_enter: 'Фраза revault для вывода из FORTRESS',
      vault_revault_enter_hint: 'Сейф уровня FORTRESS: обычный вывод подтверждается аварийной фразой revault с бумаги. Введите её слова по порядку. Фраза не сохраняется: ею подписывается разрешение сторожу, после чего она стирается.',
      st_revault_wrong: 'Фраза верна, но это не фраза revault этого сейфа', st_revault_ok: 'Это фраза revault этого сейфа', btn_sign_revault: 'Подтвердить вывод',
      warn_write: 'Запишите эти слова на бумаге, по порядку. Фраза показывается один раз. Не фотографируйте её, не храните в заметках и никому не отправляйте: кто знает фразу — тот владеет ключом.',
      utxo_about: 'Это фраза владельца BTC/LTC-сейфа: её вводят командам vault_new и vault_withdraw. Приложение её не хранит.',
      lbl_address: 'Адрес ключа', lbl_fp: 'Отпечаток фразы',
      fp_hint: '8 знаков, по которым фразу можно узнать, не показывая её. Запишите рядом с фразой. Секретом не является.',
      btn_written: 'Я записал — проверить запись',
      verify_hint: 'Проверим запись: введите с вашей бумаги слова с этими номерами. Неверное слово подсветится красным.',
      word_n: '№{n}', btn_check: 'Проверить', btn_again: 'Показать фразу ещё раз',
      verify_wrong: 'Не совпадает с фразой: {n}. Проверьте запись.',
      verify_ok_utxo: 'Запись проверена. Фраза есть только у вас на бумаге — приложение её не хранит.',
      save_hint: 'Команде vault_new фразу можно передать файлом (--mnemonic-file). Файл — открытый текст: удалите его сразу после создания сейфа. Надёжнее — бумага и скрытый ввод.',
      btn_save: 'Сохранить в файл', saved: 'Сохранено: {p}. Удалите файл после создания сейфа.', btn_done: 'Готово',
      import_hint: 'Введите слова по порядку или вставьте фразу целиком в первое поле.',
      legend: 'Зелёное — слово из словаря, жёлтое — ещё дописывается, красное — такого слова нет.',
      len_12: '12 слов', len_24: '24 слова',
      replaces: 'Ключ «{name}» уже есть: {a}. Восстановление заменит его — приложение спросит подтверждение.',
      st_count: 'Заполнено {k} из {n}', st_bad: 'Нет такого слова в словаре: {n}', st_partial: 'Допишите слово: {n}',
      st_cs_bad: 'Все слова из словаря, но контрольная сумма не сходится: опечатка в слове или слова не в том порядке',
      st_ok: 'Фраза верна: все слова из словаря, контрольная сумма сходится', st_checking: 'Проверяю…',
      paste_len: 'Вставлено слов: {k}. Фраза — это 12 или 24 слова', paste_len_fixed: 'Вставлено слов: {k}, а нужно {n}',
      btn_restore: 'Восстановить', btn_cancel: 'Отмена', err: 'Ошибка: {m}',
      title_create_wallet: 'Кошелёк BTC и LTC',
      title_check_wallet: 'Проверить фразу кошелька BTC/LTC',
      wallet_about: 'Новый отдельный кошелёк для биткоина и лайткоина. Фраза стандартная (BIP39), подходит к Electrum и Sparrow. Это не фраза владельца сейфа — их нельзя смешивать. Приложение фразу не хранит и в файл не пишет.',
      lbl_btc: 'Адрес Bitcoin (BTC)', lbl_ltc: 'Адрес Litecoin (LTC)',
      wallet_addr_hint: 'Адрес можно показывать другим, чтобы получать на него монеты; фраза остаётся только у вас на бумаге.',
      verify_ok_wallet: 'Запись проверена. Фраза есть только у вас на бумаге. Перед настоящими деньгами: отправьте на адрес малую сумму и убедитесь, что фраза с бумаги восстанавливает этот же адрес в Electrum (BTC) или Electrum-LTC.',
      wallet_check_hint: 'Введите фразу с бумаги. Если она верна, ниже появятся адреса: они должны совпасть с теми, что показало создание.',
      lbl_addr_n: 'Адрес {n}',
      title_import_utxo: 'Войти в свой кошелёк BTC/LTC',
      import_utxo_hint: 'Введите фразу своего кошелька (12, 15, 18, 21 или 24 слова) — из Trust, Exodus, Ledger, Trezor, BlueWallet, Sparrow и других кошельков BIP-39. Приложение хранит ключ зашифрованным в связке ключей системы; фраза на диск не пишется. Фразы Electrum (свой формат) не подходят.',
      utxo_found: 'Первые адреса вашего кошелька всех видов. Узнали свой адрес — фраза та. Баланс по всем видам приложение найдёт само.',
      utxo_replaces: 'В приложении уже есть кошелёк BTC/LTC (отпечаток {a}). Вход заменит его — приложение спросит подтверждение.',
      lbl_wallet_fp: 'Отпечаток кошелька', btn_login: 'Войти',
      len_15: '15 слов', len_18: '18 слов', len_21: '21 слово',
      paste_len_any: 'Вставлено слов: {k}. Фраза — это 12, 15, 18, 21 или 24 слова',
      title_restore_all: 'Восстановить кошелёк по одной фразе',
      restore_all_hint: 'Одна фраза (12, 15, 18, 21 или 24 слова) восстановит Owner wallet в Ethereum (путь m/44\'/60\'/0\'/0/0, как в MetaMask) и кошелёк Bitcoin и Litecoin. Рабочий ключ (Main) и запасной (Recovery) сейфов из неё не восстанавливаются — у каждого своя фраза. Фраза на диск не пишется; ключи хранятся зашифрованными в связке ключей системы.',
      lbl_eth_owner: 'Owner wallet (Ethereum)',
      restore_replaces: 'Восстановление заменит кошельки, которые уже есть в приложении: {a}. Приложение спросит подтверждение.',
      title_vault_owner: 'Новый сейф — фраза 1 из 2: фраза сейфа',
      title_vault_revault: 'Новый сейф — фраза 2 из 2: фраза revault',
      vault_owner_about: 'Фраза сейфа: из неё ключи вывода (main и pult). Приложение хранит её зашифрованной, чтобы выводить кнопками; бумага нужна, если приложение или компьютер пропадут.',
      vault_revault_about: 'Фраза revault — аварийный ключ сейфа. Приложение её НЕ хранит. Запишите и держите отдельно от первой фразы, лучше в другом месте: если обе окажутся в одних руках, сейф теряет смысл.',
      lbl_vault_addr: 'Адрес сейфа',
    },
    en: {
      key_owner: 'Owner wallet', key_main: 'Everyday key', key_recovery: 'Backup key',
      title_create_eth: 'New Ethereum key: {name}',
      title_create_utxo: 'UTXO vault owner phrase (BTC, LTC)',
      title_import: 'Restore key: {name}',
      title_check: 'Check a UTXO vault phrase',
      title_vault_revault_enter: 'Revault phrase to withdraw from FORTRESS',
      vault_revault_enter_hint: 'FORTRESS vault: a normal withdrawal is confirmed with the emergency revault phrase from paper. Enter its words in order. The phrase is not stored: it signs the watcher authorization and is then erased.',
      st_revault_wrong: 'The phrase is valid, but it is not the revault phrase of this vault', st_revault_ok: 'This is the revault phrase of this vault', btn_sign_revault: 'Confirm withdrawal',
      warn_write: 'Write these words down on paper, in order. The phrase is shown once. Do not photograph it, do not keep it in notes and do not send it to anyone: whoever knows the phrase owns the key.',
      utxo_about: 'This is the owner phrase of a BTC/LTC vault: it is given to the vault_new and vault_withdraw commands. The app does not keep it.',
      lbl_address: 'Key address', lbl_fp: 'Phrase fingerprint',
      fp_hint: '8 characters that identify the phrase without revealing it. Write them next to the phrase. Not a secret.',
      btn_written: 'I have written it down — check my copy',
      verify_hint: 'Let us check your copy: enter the words with these numbers from your paper. A wrong word lights up red.',
      word_n: '#{n}', btn_check: 'Check', btn_again: 'Show the phrase again',
      verify_wrong: 'Does not match the phrase: {n}. Check your copy.',
      verify_ok_utxo: 'Your copy is verified. The phrase exists only on your paper — the app does not keep it.',
      save_hint: 'The phrase can be given to vault_new as a file (--mnemonic-file). The file is plain text: delete it right after creating the vault. Paper and hidden input are safer.',
      btn_save: 'Save to a file', saved: 'Saved: {p}. Delete the file after creating the vault.', btn_done: 'Done',
      import_hint: 'Enter the words in order or paste the whole phrase into the first field.',
      legend: 'Green — the word is in the dictionary, yellow — still being typed, red — no such word.',
      len_12: '12 words', len_24: '24 words',
      replaces: 'The key "{name}" already exists: {a}. Restoring will replace it — the app will ask for confirmation.',
      st_count: '{k} of {n} filled', st_bad: 'No such word in the dictionary: {n}', st_partial: 'Finish the word: {n}',
      st_cs_bad: 'All words are in the dictionary, but the checksum fails: a typo or the words are in the wrong order',
      st_ok: 'The phrase is valid: all words are in the dictionary and the checksum matches', st_checking: 'Checking…',
      paste_len: '{k} words pasted. A phrase has 12 or 24 words', paste_len_fixed: '{k} words pasted, but {n} are needed',
      btn_restore: 'Restore', btn_cancel: 'Cancel', err: 'Error: {m}',
      title_create_wallet: 'BTC and LTC wallet',
      title_check_wallet: 'Check a BTC/LTC wallet phrase',
      wallet_about: 'A new separate wallet for Bitcoin and Litecoin. The phrase is standard (BIP39) and works with Electrum and Sparrow. It is not a vault owner phrase: never mix them. The app does not keep the phrase or write it to a file.',
      lbl_btc: 'Bitcoin address (BTC)', lbl_ltc: 'Litecoin address (LTC)',
      wallet_addr_hint: 'The address can be shown to others to receive coins; the phrase stays only on your paper.',
      verify_ok_wallet: 'Your copy is verified. The phrase exists only on your paper. Before real money: send a small amount to the address and make sure the phrase from paper restores this same address in Electrum (BTC) or Electrum-LTC.',
      wallet_check_hint: 'Enter the phrase from paper. If it is valid, addresses appear below: they must match the ones shown at creation.',
      lbl_addr_n: 'Address {n}',
      title_import_utxo: 'Sign in to your BTC/LTC wallet',
      import_utxo_hint: 'Enter your wallet phrase (12, 15, 18, 21 or 24 words) — from Trust, Exodus, Ledger, Trezor, BlueWallet, Sparrow and other BIP-39 wallets. The app keeps the key encrypted in the system keyring; the phrase is never written to disk. Electrum phrases (own format) do not work.',
      utxo_found: 'The first addresses of your wallet of every kind. If you recognise your address, the phrase is right. The app finds the balance of every kind by itself.',
      utxo_replaces: 'The app already has a BTC/LTC wallet (fingerprint {a}). Signing in will replace it — the app will ask for confirmation.',
      lbl_wallet_fp: 'Wallet fingerprint', btn_login: 'Sign in',
      len_15: '15 words', len_18: '18 words', len_21: '21 words',
      paste_len_any: 'Words pasted: {k}. A phrase is 12, 15, 18, 21 or 24 words',
      title_restore_all: 'Restore your wallet from one phrase',
      restore_all_hint: 'One phrase (12, 15, 18, 21 or 24 words) restores your Ethereum Owner wallet (path m/44\'/60\'/0\'/0/0, as in MetaMask) and your Bitcoin and Litecoin wallet. The vault Main and Recovery keys are not restored from it — each has its own phrase. The phrase is never written to disk; keys are stored encrypted in the system keyring.',
      lbl_eth_owner: 'Owner wallet (Ethereum)',
      restore_replaces: 'Restoring replaces wallets already in the app: {a}. The app will ask for confirmation.',
      title_vault_owner: 'New vault — phrase 1 of 2: vault phrase',
      title_vault_revault: 'New vault — phrase 2 of 2: revault phrase',
      vault_owner_about: 'The vault phrase gives the withdrawal keys (main and pult). The app keeps it encrypted to withdraw with buttons; the paper copy is for when the app or computer is lost.',
      vault_revault_about: 'The revault phrase is the vault emergency key. The app does NOT keep it. Write it down and keep it separately from the first phrase, ideally elsewhere: if both end up in one pair of hands, the vault is pointless.',
      lbl_vault_addr: 'Vault address',
    },
    zh: {
      key_owner: '所有者钱包', key_main: '日常密钥', key_recovery: '备用密钥',
      title_create_eth: '新的以太坊密钥：{name}',
      title_create_utxo: 'UTXO 保险库所有者助记词（BTC、LTC）',
      title_import: '恢复密钥：{name}',
      title_check: '检查 UTXO 保险库助记词',
      title_vault_revault_enter: '从 FORTRESS 提款所需的 revault 助记词',
      vault_revault_enter_hint: 'FORTRESS 级保险库：普通提款需用纸上的应急 revault 助记词确认。请按顺序输入单词。助记词不会被保存：它只用于签署监控程序授权，随后即被清除。',
      st_revault_wrong: '助记词有效，但不是此保险库的 revault 助记词', st_revault_ok: '这是此保险库的 revault 助记词', btn_sign_revault: '确认提款',
      warn_write: '请按顺序把这些词抄在纸上。助记词只显示一次。不要拍照，不要保存在笔记中，也不要发送给任何人：谁知道助记词，谁就拥有密钥。',
      utxo_about: '这是 BTC/LTC 保险库的所有者助记词：vault_new 和 vault_withdraw 命令需要它。应用不保存它。',
      lbl_address: '密钥地址', lbl_fp: '助记词指纹',
      fp_hint: '8 个字符，可在不泄露助记词的情况下识别它。请写在助记词旁边。它不是秘密。',
      btn_written: '我已抄写——核对抄写',
      verify_hint: '核对抄写：请从纸上输入这些序号的词。错误的词会标红。',
      word_n: '第{n}个', btn_check: '核对', btn_again: '再次显示助记词',
      verify_wrong: '与助记词不符：{n}。请检查抄写。',
      verify_ok_utxo: '抄写已核对。助记词只在您的纸上——应用不保存它。',
      save_hint: '可以通过文件（--mnemonic-file）把助记词交给 vault_new。文件是明文：创建保险库后请立即删除。纸张和隐藏输入更安全。',
      btn_save: '保存到文件', saved: '已保存：{p}。创建保险库后请删除该文件。', btn_done: '完成',
      import_hint: '按顺序输入单词，或把整句助记词粘贴到第一个框。',
      legend: '绿色——词在词表中，黄色——尚未输完，红色——没有这个词。',
      len_12: '12 个词', len_24: '24 个词',
      replaces: '密钥“{name}”已存在：{a}。恢复将替换它——应用会请求确认。',
      st_count: '已填写 {k}/{n}', st_bad: '词表中没有这个词：{n}', st_partial: '请补全单词：{n}',
      st_cs_bad: '所有词都在词表中，但校验和不符：有拼写错误或顺序错误',
      st_ok: '助记词有效：所有词都在词表中，校验和一致', st_checking: '正在检查…',
      paste_len: '粘贴了 {k} 个词。助记词应为 12 或 24 个词', paste_len_fixed: '粘贴了 {k} 个词，需要 {n} 个',
      btn_restore: '恢复', btn_cancel: '取消', err: '错误：{m}',
      title_create_wallet: 'BTC 和 LTC 钱包',
      title_check_wallet: '检查 BTC/LTC 钱包助记词',
      wallet_about: '用于比特币和莱特币的新独立钱包。助记词为标准格式（BIP39），可用于 Electrum 和 Sparrow。这不是保险库所有者助记词，切勿混用。应用不保存助记词，也不写入文件。',
      lbl_btc: '比特币地址（BTC）', lbl_ltc: '莱特币地址（LTC）',
      wallet_addr_hint: '地址可以展示给他人用于收款；助记词只留在您的纸上。',
      verify_ok_wallet: '抄写已核对。助记词只在您的纸上。存入真实资金之前：先向该地址转一小笔，并确认纸上的助记词在 Electrum（BTC）或 Electrum-LTC 中恢复出同一个地址。',
      wallet_check_hint: '输入纸上的助记词。若有效，下方会显示地址：应与创建时显示的一致。',
      lbl_addr_n: '地址 {n}',
      title_import_utxo: '登录您的 BTC/LTC 钱包',
      import_utxo_hint: '输入您钱包的助记词（12、15、18、21 或 24 个词）——来自 Trust、Exodus、Ledger、Trezor、BlueWallet、Sparrow 等 BIP-39 钱包。应用把密钥加密保存在系统密钥环中；助记词不会写入磁盘。Electrum 助记词（其自有格式）不适用。',
      utxo_found: '您钱包各类型的第一个地址。认出自己的地址，说明助记词正确。各类型的余额由应用自动查找。',
      utxo_replaces: '应用中已有 BTC/LTC 钱包（指纹 {a}）。登录将替换它——应用会请求确认。',
      lbl_wallet_fp: '钱包指纹', btn_login: '登录',
      len_15: '15 个词', len_18: '18 个词', len_21: '21 个词',
      paste_len_any: '已粘贴 {k} 个词。助记词为 12、15、18、21 或 24 个词',
      title_restore_all: '用一个助记词恢复钱包',
      restore_all_hint: '一个助记词（12、15、18、21 或 24 个词）可恢复以太坊所有者钱包（路径 m/44\'/60\'/0\'/0/0，与 MetaMask 相同）以及比特币和莱特币钱包。保险库的日常密钥（Main）和备用密钥（Recovery）不会由它恢复——它们各有自己的助记词。助记词不会写入磁盘；密钥加密保存在系统密钥环中。',
      lbl_eth_owner: '所有者钱包（以太坊）',
      restore_replaces: '恢复将替换应用中已有的钱包：{a}。应用会请求确认。',
      title_vault_owner: '新保险库——助记词 1/2：保险库助记词',
      title_vault_revault: '新保险库——助记词 2/2：revault 助记词',
      vault_owner_about: '保险库助记词生成提款密钥（main 和 pult）。应用加密保存它，以便用按钮提款；纸质副本用于应用或电脑丢失时。',
      vault_revault_about: 'revault 助记词是保险库的紧急密钥。应用不保存它。请抄写并与第一个助记词分开存放，最好放在别处：如果两者落入同一人之手，保险库就失去意义。',
      lbl_vault_addr: '保险库地址',
    },
  };

  function tr(lang, key, vars) {
    const table = TEXT[lang] || TEXT.ru;
    const s = table[key] !== undefined ? table[key] : TEXT.ru[key];
    if (s === undefined) return key;
    return s.replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? String(vars[k]) : ''));
  }
  // «№3, №7» на языке окна
  const nums = (lang, arr) => arr.map(n => tr(lang, 'word_n', { n })).join(', ');
  const keyName = (lang, walletId) => tr(lang, { owner: 'key_owner', main: 'key_main', recovery: 'key_recovery' }[walletId] || 'key_main');

  return { wordState, parsePaste, summary, TEXT, tr, nums, keyName, norm };
});
