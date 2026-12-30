// НАСТОЛЬНЫЙ ПУЛЬТ: хранилище ключей Ethereum (desktop/lib/wallet_store.js).
//
// Бэкенд шифрования — подделка с тем же интерфейсом, что у Electron
// safeStorage. Проверяется то, что стоит ключей:
//   * ключ на диске не лежит открытым текстом, файл 0600;
//   * без настоящей связки ключей (basic_text, нет шифрования) ключ не пишется;
//   * запись атомарная: сбой посреди записи не портит файл и не оставляет хвостов;
//   * битый файл — громкая ошибка, и поверх него ничего не пишется;
//   * имя ключа — только [a-z0-9_-]{1,32}.

const fs = require('fs');
const os = require('os');
const path = require('path');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

const { createWalletStore, NO_KEYRING } = require('../../desktop/lib/wallet_store.js');

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-store-'));
let n = 0;
const freshDir = () => path.join(TMP, `s${++n}`);

// Подделка safeStorage: «шифрование» — XOR с маской и префикс, как у Chromium (v11)
function fakeBackend(over = {}) {
  const mask = 0x5a;
  return Object.assign({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.concat([Buffer.from('v11'), Buffer.from(Buffer.from(s, 'utf8').map(b => b ^ mask))]),
    decryptString: (b) => {
      if (b.subarray(0, 3).toString() !== 'v11') throw new Error('чужой формат');
      return Buffer.from(b.subarray(3).map(x => x ^ mask)).toString('utf8');
    },
  }, over);
}

const A1 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const K1 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const A2 = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const K2 = '0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727';
const mode = (p) => fs.statSync(p).mode & 0o777;
const leftovers = (dir) => fs.readdirSync(dir).filter(f => f !== 'wallets.json' && f !== 'wallets.json.bak');

try {
  console.log('══ 1. запись, чтение, права ══\n');
  {
    const dir = freshDir();
    const st = createWalletStore({ dir, backend: fakeBackend() });
    say(st.list().length === 0 && !st.has('main'), 'нет файла — пустое хранилище, не ошибка');
    st.put('main', A1, K1);
    st.put('recovery', A2, K2);
    say(JSON.stringify(st.list()) === JSON.stringify([{ walletId: 'main', address: A1 }, { walletId: 'recovery', address: A2 }]),
        'list() — имена и адреса в порядке добавления, без ключей');
    say(st.has('main') && st.has('recovery') && !st.has('other'), 'has()');
    say(st.getKey('main') === K1 && st.getKey('recovery') === K2, 'getKey() возвращает исходный ключ');
    say(mode(st.file) === 0o600, 'wallets.json — права 0600', mode(st.file).toString(8));
    say(mode(dir) === 0o700, 'каталог создан с правами 0700', mode(dir).toString(8));
    const raw = fs.readFileSync(st.file, 'utf8');
    say(!raw.includes(K1.slice(2)) && !raw.includes(K2.slice(2)), 'приватных ключей в файле открытым текстом нет');
    say(leftovers(dir).length === 0, 'временных файлов не осталось', leftovers(dir).join(', '));

    st.put('main', A2, K2);
    say(st.getKey('main') === K2 && st.list().length === 2, 'put() поверх — замена записи, а не дубль');
    say(mode(st.file) === 0o600, 'после перезаписи права всё ещё 0600');

    // Новый экземпляр на том же каталоге видит то же (данные в файле, не в памяти)
    const st2 = createWalletStore({ dir, backend: fakeBackend() });
    say(st2.getKey('recovery') === K2, 'другой экземпляр читает те же ключи');
  }

  console.log('\n══ 2. удаление ══\n');
  {
    const st = createWalletStore({ dir: freshDir(), backend: fakeBackend() });
    st.put('main', A1, K1); st.put('recovery', A2, K2);
    say(st.remove('main') === true && !st.has('main') && st.has('recovery'), 'remove() убирает только свою запись');
    say(st.remove('main') === false, 'повторное удаление — false, без ошибки');
    const e = throws(() => st.getKey('main'));
    say(!!e && e.code === 'NOT_FOUND', 'ключ удалённого — NOT_FOUND');
    say(mode(st.file) === 0o600, 'после удаления права 0600');
  }

  console.log('\n══ 3. без настоящей связки ключей ключ не пишется ══\n');
  {
    for (const [label, over] of [
      ['бэкенд basic_text (Linux без связки ключей)', { getSelectedStorageBackend: () => 'basic_text' }],
      ['бэкенд unknown (до события ready)', { getSelectedStorageBackend: () => 'unknown' }],
      ['шифрование недоступно', { isEncryptionAvailable: () => false }],
      ['isEncryptionAvailable бросает', { isEncryptionAvailable: () => { throw new Error('x'); } }],
    ]) {
      const dir = freshDir();
      const st = createWalletStore({ dir, backend: fakeBackend(over), platform: 'linux' });
      const e = throws(() => st.put('main', A1, K1));
      say(!!e && e.message.includes(NO_KEYRING), `${label}: отказ с понятной причиной`, e && e.message);
      say(!fs.existsSync(path.join(dir, 'wallets.json')), `${label}: файл не создан`);
    }
    // Windows (DPAPI) и macOS (Связка ключей): вопроса о «слабом» бэкенде нет —
    // ключ сохраняется, даже если Electron ответил бы «unknown».
    for (const platform of ['win32', 'darwin']) {
      const st = createWalletStore({ dir: freshDir(), backend: fakeBackend({ getSelectedStorageBackend: () => 'unknown' }), platform });
      say(!throws(() => st.put('main', A1, K1)) && st.getKey('main') === K1, `${platform}: ключ сохраняется и читается`);
      const off = createWalletStore({ dir: freshDir(), backend: fakeBackend({ isEncryptionAvailable: () => false }), platform });
      const e = throws(() => off.put('main', A1, K1));
      say(!!e && e.code === 'NO_ENCRYPTION' && !/GNOME/.test(e.message), `${platform}: без шифрования — отказ, подсказка не про Linux`, e && e.message);
    }
    const e0 = throws(() => createWalletStore({ dir: freshDir(), backend: null }).put('main', A1, K1));
    say(!!e0 && e0.code === 'NO_ENCRYPTION', 'бэкенда нет вовсе — отказ');

    // Ключ записан при живой связке; потом связка закрылась — не расшифровываем
    const dir = freshDir();
    createWalletStore({ dir, backend: fakeBackend() }).put('main', A1, K1);
    const off = createWalletStore({ dir, backend: fakeBackend({ isEncryptionAvailable: () => false }) });
    say(off.list().length === 1, 'список адресов виден и без связки ключей');
    const e = throws(() => off.getKey('main'));
    say(!!e && e.code === 'NO_ENCRYPTION', 'getKey без связки — отказ, а не мусор', e && e.message);

    // Бэкенд, который «шифрует», но не расшифровывает обратно
    const d2 = freshDir();
    const liar = createWalletStore({ dir: d2, backend: fakeBackend({ decryptString: () => 'нечто другое' }) });
    const e2 = throws(() => liar.put('main', A1, K1));
    say(!!e2 && e2.code === 'ENCRYPT_FAILED' && !fs.existsSync(path.join(d2, 'wallets.json')),
        'сломанное шифрование замечено до записи — файл не создан');
    // Связка сменилась: расшифровка падает → понятная причина
    const d3 = freshDir();
    createWalletStore({ dir: d3, backend: fakeBackend() }).put('main', A1, K1);
    const other = createWalletStore({ dir: d3, backend: fakeBackend({ decryptString: () => { throw new Error('bad key'); } }) });
    const e3 = throws(() => other.getKey('main'));
    say(!!e3 && e3.code === 'DECRYPT_FAILED' && /фраз/.test(e3.message), 'другая связка ключей — DECRYPT_FAILED с подсказкой про фразу');
  }

  console.log('\n══ 4. атомарность записи ══\n');
  {
    for (const [label, failOn] of [['сбой rename', 'renameSync'], ['сбой записи', 'writeSync'], ['сбой fsync', 'fsyncSync']]) {
      const dir = freshDir();
      createWalletStore({ dir, backend: fakeBackend() }).put('main', A1, K1);
      const before = fs.readFileSync(path.join(dir, 'wallets.json'));
      let armed = true;
      const flaky = new Proxy(fs, {
        get(t, k) {
          if (k === failOn) return (...a) => { if (armed) { armed = false; throw Object.assign(new Error('EIO имитация'), { code: 'EIO' }); } return t[k](...a); };
          return t[k];
        },
      });
      const st = createWalletStore({ dir, backend: fakeBackend(), fs: flaky });
      const e = throws(() => st.put('recovery', A2, K2));
      say(!!e && e.code === 'WRITE_FAILED', `${label}: ошибка наружу`, e && e.message);
      say(Buffer.compare(before, fs.readFileSync(path.join(dir, 'wallets.json'))) === 0, `${label}: прежний файл цел`);
      say(leftovers(dir).length === 0, `${label}: временных хвостов нет`, leftovers(dir).join(', '));
    }
  }

  console.log('\n══ 5. битый файл — громкая ошибка ══\n');
  {
    const cases = [
      ['не JSON', 'не json {'],
      ['пустой файл', ''],
      ['чужая версия', JSON.stringify({ version: 2, wallets: [] })],
      ['запись без ключа', JSON.stringify({ version: 1, wallets: [{ walletId: 'main', address: A1 }] })],
      ['плохой адрес', JSON.stringify({ version: 1, wallets: [{ walletId: 'main', address: '0x12', key: 'AAAA' }] })],
      ['имя дважды', JSON.stringify({ version: 1, wallets: [{ walletId: 'main', address: A1, key: 'AAAA' }, { walletId: 'main', address: A2, key: 'AAAA' }] })],
    ];
    for (const [label, body] of cases) {
      const dir = freshDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'wallets.json'), body);
      const st = createWalletStore({ dir, backend: fakeBackend() });
      const e = throws(() => st.list());
      say(!!e && e.code === 'CORRUPT' && /повреждён/.test(e.message), `${label}: list() — CORRUPT с объяснением`);
      const e2 = throws(() => st.put('recovery', A2, K2));
      say(!!e2 && fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8') === body, `${label}: put() не перезаписал файл`);
    }
  }

  console.log('\n══ 6. имя ключа ══\n');
  {
    const st = createWalletStore({ dir: freshDir(), backend: fakeBackend() });
    for (const bad of ['', 'Main', 'a'.repeat(33), '../x', 'a/b', 'a b', 'ключ', 'main\n', null, 42, {}]) {
      const e = throws(() => st.put(bad, A1, K1));
      const e2 = throws(() => st.has(bad));
      say(!!e && e.code === 'BAD_ID' && !!e2 && e2.code === 'BAD_ID', `отказ: ${JSON.stringify(bad)}`);
    }
    st.put('a'.repeat(32), A1, K1); st.put('key_2-b', A2, K2);
    say(st.has('a'.repeat(32)) && st.has('key_2-b'), 'допустимые: 32 символа, «_», «-», цифры');
    st.put('__proto__', A1, K1);
    say(({}).address === undefined && st.getKey('__proto__') === K1 && st.list().length === 3,
        '«__proto__» — обычная запись, прототип объектов не тронут');
    say(throws(() => st.put('main', '0x123', K1)).code === 'BAD_ADDRESS', 'неверный адрес отвергнут');
    say(throws(() => st.put('main', A1, 'ac09')).code === 'BAD_KEY', 'неверный ключ отвергнут');
  }

  console.log('\n══ 7. файл стёрли или подменили, пока приложение открыто ══\n');
  {
    const F = 'wallets.json', B = 'wallets.json.bak';
    const start = (over = {}) => {
      const dir = freshDir(), st = createWalletStore({ dir, backend: fakeBackend(), keep: true, ...over });
      st.put('va', A1, K1); st.put('vb', A2, K2);
      return { dir, st, f: path.join(dir, F), b: path.join(dir, B) };
    };
    const names = (st) => st.list().map((w) => w.walletId).sort().join();
    // Глазами следующего запуска: новое хранилище без памяти читает только диск.
    const next = (dir) => createWalletStore({ dir, backend: fakeBackend(), keep: true });
    const garbage = (f) => fs.writeFileSync(f, 'мусор');
    const cases = [
      ['оба файла стёрты', (x) => { fs.unlinkSync(x.f); fs.unlinkSync(x.b); }],
      ['оба файла испорчены', (x) => { garbage(x.f); garbage(x.b); }],
      ['подложен пустой список', (x) => { for (const f of [x.f, x.b]) fs.writeFileSync(f, JSON.stringify({ version: 1, wallets: [] })); }],
      ['одна запись выкинута из обоих файлов', (x) => { const d = JSON.parse(fs.readFileSync(x.f, 'utf8')); d.wallets.pop(); for (const f of [x.f, x.b]) fs.writeFileSync(f, JSON.stringify(d)); }],
      ['ключ одной записи подменён', (x) => { const d = JSON.parse(fs.readFileSync(x.f, 'utf8')); d.wallets[0].key = d.wallets[1].key; for (const f of [x.f, x.b]) fs.writeFileSync(f, JSON.stringify(d)); }],
      ['каталог удалён целиком', (x) => fs.rmSync(x.dir, { recursive: true, force: true })],
    ];
    for (const [label, hurt] of cases) {
      const x = start(); x.st.takeMended(); hurt(x);
      const same = names(x.st) === 'va,vb' && x.st.getKey('va') === K1 && x.st.getKey('vb') === K2;
      const told = x.st.takeMended(), again = x.st.takeMended(), n = next(x.dir);
      say(same && names(n) === 'va,vb' && n.getKey('va') === K1 && told === true && again === false,
        `${label}: ключи на месте, файл записан заново, сказано об этом один раз`, `${names(x.st)} | после запуска ${names(n)} | ${told}/${again}`);
    }
    { const x = start(); x.st.takeMended(); fs.unlinkSync(x.b);
      say(names(x.st) === 'va,vb' && x.st.takeMended() === false && names(next(x.dir)) === 'va,vb', 'пропала только запасная копия — это не тревога'); }
    { // Человек вернул файл из своей копии: там есть запись, которой в памяти нет.
      const x = start(), o = start(); o.st.put('old', A1, K2);
      const d = JSON.parse(fs.readFileSync(o.f, 'utf8')); d.wallets = d.wallets.filter((w) => w.walletId === 'old');
      for (const f of [x.f, x.b]) fs.writeFileSync(f, JSON.stringify(d));
      say(names(x.st) === 'old,va,vb' && x.st.getKey('old') === K2 && names(next(x.dir)) === 'old,va,vb', 'чужая запись не выбрасывается: её мог вернуть человек из своей копии'); }
    { const x = start(); x.st.remove('va');
      say(names(x.st) === 'vb' && names(next(x.dir)) === 'vb' && x.st.takeMended() === false && !fs.readFileSync(x.b, 'utf8').includes('"va"'), 'удалённый самим человеком ключ из памяти не возвращается'); }
    { // Диск отказал: ключи живут в памяти, а запись повторяется, как только он ожил.
      let sick = false; const real = fs;
      const ffs = Object.assign(Object.create(real), { openSync: (...a) => { if (sick && a[1] === 'wx') throw new Error('ENOSPC'); return real.openSync(...a); } });
      const x = start({ fs: ffs }); fs.unlinkSync(x.f); fs.unlinkSync(x.b); sick = true;
      const held = names(x.st) === 'va,vb' && !fs.existsSync(x.f); sick = false;
      say(held && names(x.st) === 'va,vb' && names(next(x.dir)) === 'va,vb', 'диск отказал — ключи в памяти, запись повторена, когда он ожил'); }
    { const x = start(); const e = throws(() => createWalletStore({ dir: x.dir, backend: fakeBackend(), keep: true, fs: Object.assign(Object.create(fs), { openSync: () => { throw new Error('ENOSPC'); } }) }).put('vc', A1, K1));
      say(!!e && e.code === 'WRITE_FAILED' && names(next(x.dir)) === 'va,vb', 'новый ключ не записался — честная ошибка, прежние целы'); }
    { const dir = freshDir(), st = createWalletStore({ dir, backend: fakeBackend() }); st.put('va', A1, K1); fs.unlinkSync(path.join(dir, F)); fs.unlinkSync(path.join(dir, B));
      say(st.list().length === 0, 'без keep (телефон, мост) поведение прежнее: читается только диск'); }
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
