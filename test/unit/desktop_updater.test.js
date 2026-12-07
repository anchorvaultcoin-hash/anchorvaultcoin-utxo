// НАСТОЛЬНЫЙ ПУЛЬТ: обновление по кнопке (desktop/lib/updater.js).
//
// Сеть подделана: «GitHub» отдаёт то, что задаёт тест. Проверяется, что
// обновление предлагается ТОЛЬКО по списку, подписанному ключом выпуска, только
// более новой версии, а скачанный файл без совпадения sha256 не остаётся на диске.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const U = require('../../desktop/lib/updater.js');
// Ключи и подписи — встроенным crypto: тест идёт и под Node 22, и под Node 18
// из Electron 28 (ELECTRON_RUN_AS_NODE=1), где ES-модули @noble через require не грузятся.

let ok = 0, fail = 0;
const { tr, total } = require('./desktop_update_i18n.js');   // AV_TEST_LANG=en — подписи по-английски
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${tr(l)}`); if (d) console.log(`       ${d}`); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { k: privateKey, p: Uint8Array.from(publicKey.export({ format: 'der', type: 'spki' }).subarray(12)),
           seed: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16) };
};
const sign = (bytes, k) => crypto.sign(null, Buffer.from(bytes), k.k).toString('hex') + '\n';
const NODE18 = Number(process.versions.node.split('.')[0]) < 20;
const BASE = 'https://example.invalid/dl/';

// Подделка fetch: карта «имя файла → байты»; запоминает вызовы и их параметры.
function fakeFetch(files, calls = []) {
  return async (url, opts) => {
    calls.push({ url, opts });
    const name = decodeURIComponent(url.slice(BASE.length));
    if (!(name in files)) return { ok: false, status: 404, headers: { get: () => null } };
    const b = Buffer.from(files[name]);
    return {
      ok: true, status: 200, headers: { get: (h) => (h === 'content-length' ? String(b.length) : null) },
      arrayBuffer: async () => b,
      body: (async function* () { for (let i = 0; i < b.length; i += 1000) yield b.subarray(i, i + 1000); })(),
    };
  };
}
function release(ver, k, extra = {}) {
  const deb = Buffer.from('deb ' + ver + ' '.repeat(5000));
  const app = Buffer.from('appimage ' + ver);
  const sums = Buffer.from(`${sha(deb)}  anchorvaultcoin-utxo_${ver}_amd64.deb\n${sha(app)}  AnchorVaultCoin-UTXO-${ver}.AppImage\n`);
  return Object.assign({ SHA256SUMS: sums, 'SHA256SUMS.sig': sign(sums, k), [`anchorvaultcoin-utxo_${ver}_amd64.deb`]: deb, [`AnchorVaultCoin-UTXO-${ver}.AppImage`]: app }, extra);
}
async function throwsCode(fn, code) { try { await fn(); return 'не бросило'; } catch (e) { return e.code === code ? true : (e.code || e.message); } }

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-upd-'));
  try {
    const K = key(), OTHER = key();
    const chk = (files, extra = {}) => U.checkForUpdate(Object.assign({ fetch: fakeFetch(files), pubkey: K.p, currentVersion: '1.3.0', kind: 'deb', base: BASE }, extra));

    console.log(tr('══ 1. ключ выпуска и вид установки ══\n'));
    say(U.readPubkey(path.join(tmp, 'нет.txt')) === null, 'нет файла ключа → null (обновления выключены)');
    const pf = path.join(tmp, 'pub.txt');
    fs.writeFileSync(pf, '# ключ выпуска\n' + Buffer.from(K.p).toString('hex') + '\n');
    say(Buffer.from(U.readPubkey(pf)).equals(Buffer.from(K.p)), 'ключ читается, строки с # пропускаются');
    fs.writeFileSync(pf, 'zz'.repeat(32));
    say(await throwsCode(() => U.readPubkey(pf), 'BAD_PUBKEY') === true, 'испорченный файл ключа → отказ');
    const dk = (o) => U.detectKind(Object.assign({ platform: 'linux', env: {}, execPath: '/opt/AnchorVaultCoin-UTXO/anchorvaultcoin-utxo', isPackaged: true }, o));
    say(dk({}) === 'deb', 'установка из .deb (/opt) → deb');
    say(dk({ isPackaged: false }) === null, 'запуск из исходников → проверки нет');
    const AI = { APPIMAGE: '/home/u/AnchorVaultCoin-UTXO-1.3.1.AppImage', APPDIR: '/tmp/.mount_avAbc' };
    const rp = (p) => p;
    say(dk({ env: AI, execPath: '/tmp/.mount_avAbc/anchorvaultcoin-utxo', realpath: rp }) === 'appimage', 'запуск из AppImage (APPDIR — наш образ) → appimage');
    say(dk({ env: AI, execPath: '/opt/AnchorVaultCoin-UTXO/anchorvaultcoin-utxo', realpath: rp }) === 'deb', 'APPIMAGE досталась от другой программы, а запущен .deb → deb, чужой файл не трогаем');
    say(dk({ env: { APPIMAGE: AI.APPIMAGE }, execPath: '/tmp/.mount_avAbc/anchorvaultcoin-utxo', realpath: rp }) === null, 'APPIMAGE без APPDIR → не AppImage');
    say(dk({ env: { APPIMAGE: 'rel/x.AppImage', APPDIR: '/tmp/.mount_avAbc' }, execPath: '/tmp/.mount_avAbc/anchorvaultcoin-utxo', realpath: rp }) === null, 'APPIMAGE — не абсолютный путь → проверки нет');
    say(dk({ execPath: '/home/u/app/anchorvaultcoin-utxo' }) === null, 'не из /opt → проверки нет');
    const WENV = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };
    const WIN = 'C:\\Users\\u\\AppData\\Local\\Programs\\AnchorVaultCoin-UTXO\\AnchorVaultCoin-UTXO.exe';
    const UNINST = 'C:\\Users\\u\\AppData\\Local\\Programs\\AnchorVaultCoin-UTXO\\Uninstall AnchorVaultCoin-UTXO.exe';
    say(dk({ platform: 'win32', env: WENV, execPath: WIN, exists: (p) => p === UNINST }) === 'win' && U.winScope(WIN, WENV) === 'user', 'Windows, установка «для себя» (LocalAppData\\Programs) → win, без UAC');
    const PF = 'C:\\Program Files\\AnchorVaultCoin-UTXO\\AnchorVaultCoin-UTXO.exe';
    say(dk({ platform: 'win32', env: WENV, execPath: PF, exists: () => true }) === 'win-zip' && U.winScope(PF, WENV) === 'machine', 'Windows, установка «для всех» (Program Files) → только сообщить (тихий установщик с правами администратора не запускаем)');
    say(dk({ platform: 'win32', env: WENV, execPath: 'D:\\Shared\\AnchorVaultCoin-UTXO\\AnchorVaultCoin-UTXO.exe', exists: () => true }) === 'win-zip', 'Windows, нестандартная папка (могут писать другие) → только сообщить');
    say(dk({ platform: 'win32', env: WENV, execPath: 'C:\\Program Filesx\\AnchorVaultCoin-UTXO\\AnchorVaultCoin-UTXO.exe', exists: () => true }) === 'win-zip', 'похожая на Program Files папка (Program Filesx) не считается стандартной');
    say(dk({ platform: 'win32', env: WENV, execPath: 'D:\\portable\\AnchorVaultCoin-UTXO.exe', exists: () => false }) === 'win-zip', 'Windows без деинсталлятора → win-zip (только сообщить)');
    say(dk({ platform: 'win32', env: WENV, execPath: 'C:\\x\\electron.exe', exists: () => true }) === null, 'Windows, чужой exe → проверки нет');
    const MAC = '/Applications/AnchorVaultCoin-UTXO.app/Contents/MacOS/AnchorVaultCoin-UTXO';
    say(dk({ platform: 'darwin', execPath: MAC, arch: 'arm64' }) === 'mac-arm64' && dk({ platform: 'darwin', execPath: MAC, arch: 'x64' }) === 'mac-x64', 'macOS → mac-arm64 / mac-x64 по процессору');
    say(dk({ platform: 'darwin', execPath: '/usr/local/bin/x', arch: 'arm64' }) === null, 'macOS не из .app → проверки нет');
    say(U.cmpVer('1.3.10', '1.3.9') === 1 && U.cmpVer('1.3.0', '1.3.0') === 0 && U.cmpVer('1.2.9', '1.3.0') === -1, 'сравнение версий числами, не строками');

    console.log(tr('\n══ 2. проверка подписанного списка ══\n'));
    const calls = [];
    const u = await U.checkForUpdate({ fetch: fakeFetch(release('1.3.1', K), calls), pubkey: K.p, currentVersion: '1.3.0', kind: 'deb', base: BASE });
    say(u && u.version === '1.3.1' && u.name === 'anchorvaultcoin-utxo_1.3.1_amd64.deb', 'подписанная версия новее → предлагается', JSON.stringify(u && { v: u.version, n: u.name }));
    say(u && u.url === BASE + 'anchorvaultcoin-utxo_1.3.1_amd64.deb' && /^[0-9a-f]{64}$/.test(u.hash), 'адрес и sha256 — из подписанного списка');
    say(calls.length === 2 && calls.every(c => c.opts && c.opts.redirect === 'error'), 'перенаправления запрещены (redirect: error)');
    say(await chk(release('1.3.0', K)) === null, 'та же версия → ничего не предлагается');
    say(await chk(release('1.2.9', K)) === null, 'старая подписанная версия → отката нет');
    say(await throwsCode(() => chk(release('1.3.1', OTHER)), 'BAD_SIG') === true, 'список подписан чужим ключом → отвергнут');
    const r1 = release('1.3.1', K);
    const fakeDeb = Buffer.from('злой deb');
    r1.SHA256SUMS = Buffer.from(String(r1.SHA256SUMS).replace(/^[0-9a-f]{64}/, sha(fakeDeb)));
    say(await throwsCode(() => chk(r1), 'BAD_SIG') === true, 'в подписанном списке подменена сумма → отвергнут');
    const r2 = release('1.3.1', K); delete r2['SHA256SUMS.sig'];
    say(await throwsCode(() => chk(r2), 'HTTP') === true, 'подписи нет → отвергнут');
    const r3 = release('1.3.1', K); r3['SHA256SUMS.sig'] = 'ab'.repeat(63) + 'zz\n';
    say(await throwsCode(() => chk(r3), 'BAD_SIG') === true, 'подпись не hex → отвергнут');
    const mixed = Buffer.from(`${'a'.repeat(64)}  anchorvaultcoin-utxo_1.3.1_amd64.deb\n${'b'.repeat(64)}  AnchorVaultCoin-UTXO-1.3.0.AppImage\n`);
    const um = await chk({ SHA256SUMS: mixed, 'SHA256SUMS.sig': sign(mixed, K) });
    say(um && um.version === '1.3.1' && um.hash === 'a'.repeat(64), 'deb 1.3.1 рядом с AppImage 1.3.0 → для deb предлагается 1.3.1');
    say(await chk({ SHA256SUMS: mixed, 'SHA256SUMS.sig': sign(mixed, K) }, { currentVersion: '1.3.1' }) === null, 'у кого уже 1.3.1 → ничего');
    const evil = Buffer.from(`${'a'.repeat(64)}  ../anchorvaultcoin-utxo_1.3.1_amd64.deb\n`);
    say(await throwsCode(() => chk({ SHA256SUMS: evil, 'SHA256SUMS.sig': sign(evil, K) }), 'BAD_SUMS') === true, 'имя с «../» в подписанном списке → отвергнут');
    const big = Buffer.alloc(70 * 1024, 0x61);
    say(await throwsCode(() => chk({ SHA256SUMS: big, 'SHA256SUMS.sig': sign(big, K) }), 'TOO_BIG') === true, 'огромный список → отказ до проверки');
    const noDeb = Buffer.from(`${'a'.repeat(64)}  AnchorVaultCoin-UTXO-1.3.1.AppImage\n`);
    say(await chk({ SHA256SUMS: noDeb, 'SHA256SUMS.sig': sign(noDeb, K) }) === null, 'в выпуске нет файла для этого вида установки → ничего');
    const two = Buffer.from(`${'a'.repeat(64)}  anchorvaultcoin-utxo_1.3.1_amd64.deb\n${'b'.repeat(64)}  anchorvaultcoin-utxo_1.3.4_amd64.deb\n${'c'.repeat(64)}  anchorvaultcoin-utxo_1.3.2_amd64.deb\n`);
    const ut = await chk({ SHA256SUMS: two, 'SHA256SUMS.sig': sign(two, K) }, { currentVersion: '1.3.1' });
    say(ut && ut.version === '1.3.4' && ut.hash === 'b'.repeat(64), 'два .deb в списке → берётся самый новый, а не первый');
    const c0 = [];
    say(await U.checkForUpdate({ fetch: fakeFetch(release('1.3.1', K), c0), pubkey: null, currentVersion: '1.3.0', kind: 'deb', base: BASE }) === null && c0.length === 0, 'нет ключа выпуска → в сеть не ходит');

    console.log(tr('\n══ 3. скачивание и сверка файла ══\n'));
    const files = release('1.3.1', K);
    const dir = path.join(tmp, 'updates');
    let prog = 0;
    const p = await U.downloadVerified({ fetch: fakeFetch(files), update: u, dir, onProgress: (x) => { prog = x; } });
    say(fs.existsSync(p) && sha(fs.readFileSync(p)) === u.hash, 'файл скачан, sha256 совпадает с подписанным');
    say(path.basename(p) === u.name && !fs.existsSync(p + '.part'), 'имя — из списка, временного .part не осталось');
    say((fs.statSync(path.dirname(p)).mode & 0o077) === 0, 'папка скачивания закрыта от других пользователей (700)');
    say(prog === 1, 'ход скачивания доходит до 100%');
    say(U.hashFile(p) === u.hash, 'повторная сверка перед установкой');
    const tampered = Object.assign({}, files, { [u.name]: Buffer.from('подменённый файл') });
    say(await throwsCode(() => U.downloadVerified({ fetch: fakeFetch(tampered), update: u, dir }), 'BAD_HASH') === true, 'файл подменён на GitHub → установка отменена');
    say(fs.readdirSync(dir).filter(n => n.startsWith('u-')).length === 0, 'подменённый файл удалён с диска');
    // Медленная, но идущая загрузка: дольше idleMs в сумме, но без пауз дольше idleMs.
    const slow = async (url, opts) => {
      const b = Buffer.from(files[u.name]);
      return { ok: true, status: 200, headers: { get: (h) => (h === 'content-length' ? String(b.length) : null) },
        body: (async function* () { for (let i = 0; i < b.length; i += 700) { await new Promise(r => setTimeout(r, 40)); if (opts.signal.aborted) throw new Error('aborted'); yield b.subarray(i, i + 700); } })() };
    };
    const t0 = Date.now();
    const ps = await U.downloadVerified({ fetch: slow, update: u, dir, idleMs: 150, hardMs: 60_000 }).catch(e => e);
    say(typeof ps === 'string' && sha(fs.readFileSync(ps)) === u.hash && Date.now() - t0 > 150, 'медленная, но идущая загрузка доходит до конца (обрыв — по простою, не по общему времени)', typeof ps === 'string' ? '' : String(ps && ps.code));
    const stall = async (url, opts) => ({ ok: true, status: 200, headers: { get: () => null },
      body: (async function* () { yield Buffer.from('x'); await new Promise((r) => { const t = setTimeout(r, 5000); opts.signal.addEventListener('abort', () => { clearTimeout(t); r(); }); }); if (opts.signal.aborted) throw new Error('aborted'); yield Buffer.from('y'); })() });
    say(await throwsCode(() => U.downloadVerified({ fetch: stall, update: u, dir, idleMs: 100, hardMs: 60_000 }), 'STALL') === true, 'зависшая загрузка обрывается по простою');
    say(fs.readdirSync(dir).filter(n => n.startsWith('u-')).length <= 1, 'старые попытки удаляются перед новой — в папке не больше одной');
    fs.mkdirSync(path.join(dir, 'u-old'), { recursive: true }); fs.writeFileSync(path.join(dir, 'u-old', 'x.part'), 'x');
    U.cleanDir(dir);
    say(fs.readdirSync(dir).filter(n => n.startsWith('u-')).length === 0, 'cleanDir убирает обрывки прошлых попыток');
    const gone = Object.assign({}, files); delete gone[u.name];
    say(await throwsCode(() => U.downloadVerified({ fetch: fakeFetch(gone), update: u, dir }), 'HTTP') === true && fs.readdirSync(dir).filter(n => n.startsWith('u-')).length === 0, 'файла нет → ошибка, мусора не осталось');

    console.log(tr('\n══ 4. согласие со скриптами подписи (Node 20+) ══\n'));
    if (NODE18) {
      console.log(tr('     (под Node 18 из Electron scripts/release_*.js не грузятся — эти проверки идут в прогоне под Node 22)'));
    } else {
      const RV = require('../../scripts/release_verify.js');
      const pub = RV.readPubkeyFile(path.join(__dirname, '..', '..', 'docs', 'RELEASE_PUBKEY.txt'));
      say(pub && Buffer.from(pub).equals(Buffer.from(U.readPubkey(path.join(__dirname, '..', '..', 'docs', 'RELEASE_PUBKEY.txt')))), 'опубликованный ключ — точка Ed25519 (noble) и его же читает приложение');
      const RS = require('../../scripts/release_sign.js');
      const sd = path.join(tmp, 'sign'); fs.mkdirSync(sd);
      const a = Buffer.from('a'), b = Buffer.from('b');
      fs.writeFileSync(path.join(sd, 'anchorvaultcoin-utxo_1.3.1_amd64.deb'), a);
      fs.writeFileSync(path.join(sd, 'anchorvaultcoin-utxo_1.3.2_amd64.deb'), b);
      fs.writeFileSync(path.join(sd, 'SHA256SUMS'), `${sha(a)}  anchorvaultcoin-utxo_1.3.1_amd64.deb\n${sha(b)}  anchorvaultcoin-utxo_1.3.2_amd64.deb\n`);
      const kf = path.join(tmp, 'k.key'); fs.writeFileSync(kf, K.seed.toString('hex') + '\n', { mode: 0o600 });
      let code = null; try { RS.sign(kf, path.join(sd, 'SHA256SUMS'), path.join(tmp, 'нет-ключа.txt')); } catch (e) { code = e.code; }
      say(code === 'DUP_KIND' && !fs.existsSync(path.join(sd, 'SHA256SUMS.sig')), 'release_sign не подписывает список с двумя .deb');
      fs.unlinkSync(path.join(sd, 'anchorvaultcoin-utxo_1.3.1_amd64.deb'));
      fs.writeFileSync(path.join(sd, 'SHA256SUMS'), `${sha(b)}  anchorvaultcoin-utxo_1.3.2_amd64.deb\n`);
      RS.sign(kf, path.join(sd, 'SHA256SUMS'), path.join(tmp, 'нет-ключа.txt'));
      const files2 = { SHA256SUMS: fs.readFileSync(path.join(sd, 'SHA256SUMS')), 'SHA256SUMS.sig': fs.readFileSync(path.join(sd, 'SHA256SUMS.sig'), 'utf8') };
      const viaScript = await chk(files2, { currentVersion: '1.3.1' });
      say(viaScript && viaScript.version === '1.3.2', 'подпись, сделанная release_sign.js, принимается приложением');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(total(ok, fail) || `\nИТОГ: ${ok} прошло, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})();
