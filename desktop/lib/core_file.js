// ФАЙЛ СО СТРОКОЙ ВОССТАНОВЛЕНИЯ — то, что человек хранит вне приложения и чем возвращает сейф.
//
// Сейф BTC/LTC держится на заранее подписанных транзакциях, а ключи, которыми они подписаны, уничтожены. Фразы их
// не заменят: пропало устройство — нужна ещё эта строка. Поэтому приложение отдаёт её ДО отправки денег, а файл сам
// объясняет, что это и как им пользоваться: читать его человек будет через годы и на другом устройстве.
'use strict';

const LANGS = ['ru', 'en', 'zh'];
const SITE = 'https://anchorvaultcoin.com';
const MAX_TEXT = 200_000, LONGEST = 20_000;       // длиннее строка восстановления не бывает (src/vault/recovery/core.js)

const WORDS = {
  ru: ({ coin, address, level, tail }) => [
    'AnchorVaultCoin: строка восстановления сейфа',
    '',
    `Монета: ${coin}`,
    `Уровень: ${level}`,
    `Адрес сейфа: …${address}`,
    `Проверочные знаки: ${tail}`,
    '',
    'ЗАЧЕМ ОНА',
    'Если компьютер или телефон пропадёт, эта строка и основная фраза вернут сейф на новом устройстве.',
    'Без неё не помогут и обе фразы.',
    '',
    'КАК ВЕРНУТЬ СЕЙФ',
    '1. Поставьте приложение AnchorVaultCoin. Сайт проекта:',
    `   ${SITE}`,
    '2. Откройте в нём сейфы этой монеты и нажмите «Восстановить сейф».',
    '3. Выберите этот файл и введите основную фразу с бумаги.',
    '',
    'ЧТО ВАЖНО ЗНАТЬ',
    'Строка запечатана: открыть её может только фраза этого сейфа с бумаги. Без фразы она никому ничего не даёт.',
    'Поэтому файл можно держать в почте, в облаке или на флешке. Главное, чтобы он не пропал вместе с устройством.',
    'Фразы в этот файл не записывайте и рядом с ним не храните.',
    '',
    'СТРОКА ВОССТАНОВЛЕНИЯ (одна длинная строка до конца файла)',
  ],
  en: ({ coin, address, level, tail }) => [
    'AnchorVaultCoin: vault recovery string',
    '',
    `Coin: ${coin}`,
    `Level: ${level}`,
    `Vault address: …${address}`,
    `Check characters: ${tail}`,
    '',
    'WHAT IT IS FOR',
    'If the computer or phone is gone, this string and the main phrase bring the vault back on a new device.',
    'Without it even both phrases will not help.',
    '',
    'HOW TO BRING THE VAULT BACK',
    '1. Install the AnchorVaultCoin app. Project site:',
    `   ${SITE}`,
    '2. Open the vaults of this coin in it and press “Restore a vault”.',
    '3. Choose this file and enter the main phrase from paper.',
    '',
    'GOOD TO KNOW',
    'The string is sealed: only a phrase of this vault from paper opens it. Without a phrase it is useless to anyone.',
    'So you may keep the file in your mail, in a cloud or on a flash drive. What matters is that it is not lost together with the device.',
    'Do not write the phrases into this file or keep them next to it.',
    '',
    'RECOVERY STRING (one long line to the end of the file)',
  ],
  zh: ({ coin, address, level, tail }) => [
    'AnchorVaultCoin：保险库恢复字符串',
    '',
    `币种：${coin}`,
    `级别：${level}`,
    `保险库地址：…${address}`,
    `核对字符：${tail}`,
    '',
    '用途',
    '如果电脑或手机丢失，凭此字符串和主助记词可在新设备上恢复保险库。',
    '没有它，即使有两组助记词也无法恢复。',
    '',
    '如何恢复保险库',
    '1. 安装 AnchorVaultCoin 应用。项目网站：',
    `   ${SITE}`,
    '2. 在应用中打开该币种的保险库，点“恢复保险库”。',
    '3. 选择此文件，并输入纸上的主助记词。',
    '',
    '须知',
    '此字符串已加密封存：只有纸上该保险库的助记词才能打开。没有助记词，它对任何人都毫无用处。',
    '因此可以把此文件保存在邮箱、云盘或 U 盘中。关键是不要让它随设备一起丢失。',
    '不要把助记词写入此文件，也不要与它放在一起。',
    '',
    '恢复字符串（一整行，直到文件末尾）',
  ],
};

// Адрес — только последние знаки: чужому человеку файл не должен показать, сколько денег в сейфе.
// Строка — последней и одной строкой: так её не разорвёт копирование «до конца». Проверочные знаки (последние четыре)
// телефон просит ввести: человек видит их, только открыв отправленный файл.
const TAIL = 4;
function coreFile({ core, address, coin, ticker, level, lang }) {
  const l = LANGS.includes(lang) ? lang : 'en', clean = (x, n) => String(x).replace(/[^A-Za-z0-9]/g, '').slice(-n), tail = core.slice(-TAIL);
  return { name: `AnchorVaultCoin-${clean(ticker, 8)}-${clean(address, 8)}.txt`, tail,
    text: WORDS[l]({ coin, address: clean(address, 8), level, tail }).concat('', core).join('\n') + '\n' };
}

// Найти строку в том, что дал человек: сам файл, письмо с ним, кусок переписки. Почта и мессенджеры рвут длинную строку
// переносами, поэтому куски склеиваются, пока не сойдётся её контрольная сумма. → { core } или { core: null, seen }.
function coreFrom(text, decode) {
  const s = String(text === null || text === undefined ? '' : text).slice(0, MAX_TEXT).replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '');
  let seen = false;
  for (const { index } of s.matchAll(/avcore1/gi)) {
    let acc = '';
    for (const bit of s.slice(index).split(/[\s>]+/)) {        // «>» — значок ответа в письме
      const m = /^[0-9a-z]+/i.exec(bit); if (!m) break;
      acc += m[0].toUpperCase();
      if (acc.length > 60) seen = true;                      // короче — просто упоминание строки в тексте
      if (acc.length > LONGEST) break;
      try { return { core: decode(acc), seen: true }; } catch { /* ещё не вся */ }
      if (m[0].length !== bit.length) break;
    }
  }
  return { core: null, seen };
}

module.exports = { coreFile, coreFrom, MAX_TEXT };
