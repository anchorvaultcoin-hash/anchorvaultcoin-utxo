// Хранилище ключей Ethereum настольного пульта.
//
// Ключ шифрует не этот модуль, а бэкенд, который ему передают: в приложении —
// Electron safeStorage (на Ubuntu ключ шифрования лежит в связке ключей GNOME),
// в тестах — подделка. Так модуль проверяется обычным node, без electron.
//
// Файл <dir>/wallets.json:
//   { "version": 1, "wallets": [ { "walletId", "address", "key": base64 } ] }
// Массив, а не объект по walletId: имя «__proto__» проходит по разрешённым
// символам, и в объекте оно стало бы прототипом, а не записью.
//
// Правила, нарушение которых стоит ключей:
//   * шифрования нет или оно фиктивное (basic_text) — ключ НЕ сохраняется;
//   * запись атомарная: временный файл + fsync + rename, иначе обрыв питания
//     посреди записи оставляет пустой файл, и пропадают ВСЕ ключи сразу;
//   * битый файл — громкая ошибка, а не пустой список: «ключей нет» толкнуло
//     бы человека создать новый ключ поверх файла, где старые ещё можно спасти.

'use strict';
const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[a-z0-9_-]{1,32}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const FILE = 'wallets.json';

const NO_KEYRING = 'связка ключей системы недоступна — ключ лёг бы на диск почти открытым';

class WalletStoreError extends Error {
  constructor(code, msg) { super(msg); this.name = 'WalletStoreError'; this.code = code; }
}

function checkId(walletId) {
  if (typeof walletId !== 'string' || !ID_RE.test(walletId))
    throw new WalletStoreError('BAD_ID',
      'недопустимое имя ключа: только строчные латинские буквы, цифры, «_» и «-», от 1 до 32 символов');
  return walletId;
}

// Тот же модуль хранит и сид кошелька BTC/LTC — отдельным файлом и со своими
// форматами записи (fileName, addressRe, keyRe); правила шифрования и записи общие.
function createWalletStore({ dir, backend, fs = fsDefault, platform = process.platform,
                             fileName = FILE, addressRe = ADDR_RE, keyRe = KEY_RE,
                             addressHint = 'адрес должен быть 0x и 40 hex-символов',
                             keyHint = 'приватный ключ должен быть 0x и 64 hex-символа', keep = false } = {}) {
  if (!dir) throw new WalletStoreError('NO_DIR', 'не задан каталог хранилища');
  if (!/^[a-z0-9_.-]{1,64}\.json$/.test(fileName)) throw new WalletStoreError('BAD_FILE', 'недопустимое имя файла хранилища');
  const file = path.join(dir, fileName);

  // Проверка бэкенда — перед каждым шифрованием и расшифровкой, а не один раз
  // при старте: связку ключей можно закрыть, пока приложение работает.
  function assertEncryption() {
    let available = false;
    try { available = !!(backend && backend.isEncryptionAvailable()); } catch (_) { available = false; }
    if (!available)
      throw new WalletStoreError('NO_ENCRYPTION', `Шифрование недоступно: ${NO_KEYRING}. ` +
        (platform === 'linux' ? 'Откройте сеанс с разблокированной связкой ключей (GNOME Keyring / KWallet) и повторите.'
                              : 'Войдите в систему под своей учётной записью (не гостем) и повторите.'));
    // На Linux без распознанной связки ключей Chromium «шифрует» постоянным
    // паролем, зашитым в сам Chromium (бэкенд basic_text). Такой файл
    // расшифрует любой, кто его скопировал. До события ready бэкенд — unknown.
    // Только Linux: на Windows шифрует DPAPI, на macOS — Связка ключей, и
    // «слабого» бэкенда там нет (а вопрос о бэкенде там не имеет смысла).
    if (platform === 'linux' && typeof backend.getSelectedStorageBackend === 'function') {
      const b = backend.getSelectedStorageBackend();
      if (b === 'basic_text' || b === 'unknown')
        throw new WalletStoreError('WEAK_BACKEND', `Ключ не сохранён: ${NO_KEYRING} (бэкенд «${b}»). ` +
          'Установите и разблокируйте gnome-keyring (или KWallet) либо запустите приложение с ' +
          '--password-store=gnome-libsecret.');
    }
  }

  // Запасная копия рядом: пишется при каждом сохранении тем же содержимым. Один испорченный байт
  // основного файла лишал бы сторожа всех сейфов сразу — тогда читается копия. Нет и её — громкая ошибка.
  const spare = path.join(dir, `${fileName}.bak`);
  let paired = false;                                // в этом запуске файл и копия уже сверены
  // keep — в файл пишет только это приложение (компьютер: запущено одно). Прочитанные записи остаются в памяти
  // в том же зашифрованном виде. Файл с копией стёрли или испортили — они записываются заново: иначе сторож
  // молча «забыл» бы все сейфы, а человек увидел бы пустой список. Чужая запись не отбрасывается: её мог
  // вернуть человек из своей копии.
  let known = null, mended = false;
  function load() {
    if (!keep || !known) { const d = readPair(); if (keep) known = d; return d; }
    let disk = null;
    try { disk = readPair(); } catch (_) { disk = null; }
    const at = new Map((disk ? disk.wallets : []).map((w) => [w.walletId, w]));
    if (disk && known.wallets.every((w) => { const x = at.get(w.walletId); return x && x.key === w.key && x.address === w.address; })) return (known = disk);
    const mine = new Set(known.wallets.map((w) => w.walletId));
    known = { version: 1, wallets: [...known.wallets, ...[...at.values()].filter((w) => !mine.has(w.walletId))] };
    mended = true; paired = false;
    try { save(known); } catch (_) { /* диск отказал — ключи пока в памяти, запись повторится */ }
    return known;
  }
  function readPair() {
    let data = null;
    try { data = loadFrom(file); }
    catch (e) {
      if (!(e instanceof WalletStoreError) || !['CORRUPT', 'READ_FAILED'].includes(e.code) || !fs.existsSync(spare)) throw e;
      try { data = loadFrom(spare); } catch (_) { throw e; }
      paired = false;
    }
    if (!data.wallets.length && !fs.existsSync(file) && fs.existsSync(spare)) { data = loadFrom(spare); paired = false; }
    // Хранилище прежней версии копии не имеет, а испорченный файл лежал бы испорченным до следующего
    // сохранения: пара восстанавливается при чтении. Не вышло — не беда, повторится в другой раз.
    if (!paired && data.wallets.length) {
      const text = JSON.stringify(data), same = (f) => { try { return JSON.stringify(loadFrom(f)) === text; } catch (_) { return false; } };
      try { for (const f of [file, spare]) if (!same(f)) saveTo(f, data); paired = true; } catch (_) { /* только чтение */ }
    }
    return data;
  }
  function loadFrom(from) {
    let raw;
    try { raw = fs.readFileSync(from, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') return { version: 1, wallets: [] };
      throw new WalletStoreError('READ_FAILED', `не удалось прочитать ${file}: ${e.message}`);
    }
    const corrupt = (why) => new WalletStoreError('CORRUPT',
      `файл ключей ${file} повреждён (${why}). Ключи из него не прочитать. Не удаляйте и не ` +
      'перезаписывайте его: сделайте копию и восстановите ключи по секретным фразам.');
    let data;
    try { data = JSON.parse(raw); } catch (_) { throw corrupt('это не JSON'); }
    if (!data || data.version !== 1 || !Array.isArray(data.wallets)) throw corrupt('неизвестный формат');
    const seen = new Set();
    for (const w of data.wallets) {
      if (!w || typeof w !== 'object' || typeof w.walletId !== 'string' || !ID_RE.test(w.walletId) ||
          typeof w.address !== 'string' || !addressRe.test(w.address) ||
          typeof w.key !== 'string' || !B64_RE.test(w.key))
        throw corrupt('запись ключа не по формату');
      if (seen.has(w.walletId)) throw corrupt(`ключ «${w.walletId}» записан дважды`);
      seen.add(w.walletId);
    }
    return data;
  }

  function save(data) {
    saveTo(file, data);
    if (keep) known = data;
    // Копия обязана совпадать с основным файлом: стёртый ключ не должен пережить удаление в ней.
    try { saveTo(spare, data); } catch (_) { try { fs.unlinkSync(spare); } catch (_2) { /* её и не было */ } }
  }
  function saveTo(target, data) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${fileName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      // Запись до конца: writeSync вправе записать меньше, чем просили, и не бросить ошибку.
      const buf = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8');
      for (let off = 0; off < buf.length;) {
        const n = fs.writeSync(fd, buf, off, buf.length - off);
        if (!(n > 0)) throw new Error('запись остановилась на середине');
        off += n;
      }
      // umask может только убрать биты, но не добавить; ставим 0600 явно
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = null;
      fs.renameSync(tmp, target);
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* уже закрыт */ } }
      try { fs.unlinkSync(tmp); } catch (_) { /* не создан */ }
      throw new WalletStoreError('WRITE_FAILED', `не удалось записать ${target}: ${e.message}`);
    }
    // fsync каталога: без него rename может не пережить обрыв питания
    try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } }
    catch (_) { /* не на всех ФС каталог открывается на чтение */ }
  }

  return {
    file,
    // Файл ключей был испорчен или стёрт и восстановлен из памяти — сказать об этом один раз.
    takeMended() { const m = mended; mended = false; return m; },

    list() {
      return load().wallets.map(w => ({ walletId: w.walletId, address: w.address }));
    },

    has(walletId) {
      checkId(walletId);
      return load().wallets.some(w => w.walletId === walletId);
    },

    getKey(walletId) {
      checkId(walletId);
      const w = load().wallets.find(x => x.walletId === walletId);
      if (!w) throw new WalletStoreError('NOT_FOUND', `ключ «${walletId}» не найден`);
      assertEncryption();
      let key;
      try { key = backend.decryptString(Buffer.from(w.key, 'base64')); }
      catch (e) {
        throw new WalletStoreError('DECRYPT_FAILED', `не удалось расшифровать ключ «${walletId}»: ${e.message}. ` +
          'Связка ключей могла смениться (новая учётная запись, переустановка системы) — ' +
          'восстановите ключ по секретной фразе.');
      }
      if (!keyRe.test(key)) throw new WalletStoreError('DECRYPT_FAILED', `ключ «${walletId}» расшифрован в неверный вид`);
      return key;
    },

    put(walletId, address, privateKey) {
      checkId(walletId);
      if (typeof address !== 'string' || !addressRe.test(address))
        throw new WalletStoreError('BAD_ADDRESS', addressHint);
      if (typeof privateKey !== 'string' || !keyRe.test(privateKey))
        throw new WalletStoreError('BAD_KEY', keyHint);
      assertEncryption();
      const enc = backend.encryptString(privateKey);
      // Пробная расшифровка до записи: сломанный бэкенд обнаруживается сейчас,
      // а не в момент подписи, когда фраза уже может быть выброшена.
      if (backend.decryptString(enc) !== privateKey)
        throw new WalletStoreError('ENCRYPT_FAILED', 'шифрование не прошло проверку — ключ не сохранён');
      const data = { version: 1, wallets: [...load().wallets] };      // своя копия: запись может не удаться
      const rec = { walletId, address, key: Buffer.from(enc).toString('base64') };
      const i = data.wallets.findIndex(w => w.walletId === walletId);
      if (i >= 0) data.wallets[i] = rec; else data.wallets.push(rec);
      save(data);
    },

    remove(walletId) {
      checkId(walletId);
      const data = load();
      const next = data.wallets.filter(w => w.walletId !== walletId);
      if (next.length === data.wallets.length) return false;
      save({ version: 1, wallets: next });
      return true;
    },
  };
}

module.exports = { createWalletStore, WalletStoreError, ID_RE, NO_KEYRING };
