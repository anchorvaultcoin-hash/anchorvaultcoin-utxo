// Копия сейфов на телефоне (mobile/vault_bridge.js, «ядро копии»): шифрование ключом из
// сида кошелька, отказ чужой фразе и испорченному файлу, восстановление без перезаписи
// своего и без подложенных путей. Ядро берётся из моста как есть.
'use strict';
require('../finish.js');
const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(ROOT, 'mobile', 'dist', 'vault_mobile.js')))
  require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'mobile', 'build.js')], { stdio: 'pipe' });
const AVM = require('../../mobile/test/node_env.js');
const FS = AVM.memfs;

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };

const src = fs.readFileSync(path.join(ROOT, 'mobile', 'vault_bridge.js'), 'utf8');
const a = src.indexOf('// ── ядро копии'), b = src.indexOf('// ── конец ядра копии ──');
const core = new Function('btoa', 'atob', src.slice(a, b) + '\nreturn { bkKey, bkCollect, bkEncode, bkDecode, bkMerge, BK_MAGIC, BK_DIR };')(btoa, atob);
const subtle = webcrypto.subtle, rnd = (n) => webcrypto.getRandomValues(new Uint8Array(n));
const backend = { isEncryptionAvailable: () => true, encryptString: (s) => new TextEncoder().encode('p:' + s),
  decryptString: (x) => { const s = new TextDecoder().decode(x); if (!s.startsWith('p:')) throw new Error('bad'); return s.slice(2); } };
const store = (dir) => AVM.createWalletStore({ dir, backend, platform: 'android', fileName: 'vault_keys.json',
  addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
const hex = (s) => '0x' + Buffer.from(s).toString('hex');
const ID = '0123456789abcdef', ID2 = 'fedcba9876543210';
const ADDR = 'tb1pexampleexampleexampleexampleexampleexample';
const SEED_A = '0x' + 'ab'.repeat(64), SEED_B = '0x' + 'cd'.repeat(64);

(async () => {
  console.log('══ папка сейфов в копии = папка сервиса сейфов ══\n');
  const m = src.match(/dir: ROOT \+ '\/([a-z-]+)', keyStore: vaultKeys/);
  say(m && core.BK_DIR === m[1] + '/', `копия берёт папку «${core.BK_DIR}», сервис сейфов пишет в «${m && m[1]}/»`);
  const V = core.BK_DIR;

  console.log('\n══ копия: сбор и шифрование ══\n');
  const R1 = '/bk1';
  FS.mkdirSync(R1 + '/' + V + 'btc-signet/' + ID, { recursive: true });
  FS.writeFileSync(R1 + '/' + V + 'btc-signet/' + ID + '/bundle.json', JSON.stringify({ marker: 'PASSPORT-SECRET-MARKER' }));
  FS.writeFileSync(R1 + '/' + V + 'btc-signet/' + ID + '/meta.json', '{"id":"' + ID + '"}');
  FS.writeFileSync(R1 + '/utxo_wallet.json', '{"seed":"не должен попасть в копию"}');
  store(R1).put('v' + ID, ADDR, hex(JSON.stringify({ p: 'main phrase words', n: 'btc-signet' })));
  const files = core.bkCollect(FS, R1);
  say(files['vault_keys.json'] && files[V + 'btc-signet/' + ID + '/bundle.json'] && !files['utxo_wallet.json'],
    'в копию идут ключи и файлы сейфов, сид кошелька — нет', Object.keys(files).join(', '));
  const text = await core.bkEncode(files, SEED_A, subtle, rnd, '2026-12-08T15:00:00Z');
  say(text.startsWith(core.BK_MAGIC + '.') && !text.includes('PASSPORT') && !Buffer.from(text.split('.')[2], 'base64').toString('latin1').includes('PASSPORT'),
    'копия зашифрована: открытого текста в файле нет');
  const text2 = await core.bkEncode(files, SEED_A, subtle, rnd, '2026-12-08T15:00:00Z');
  say(text2 !== text, 'каждая копия со своим IV — два файла не совпадают');

  console.log('\n══ отказы ══\n');
  let e1 = null; try { await core.bkDecode(text, SEED_B, subtle); } catch (e) { e1 = e; }
  say(e1 && e1.message === 'WRONG_PHRASE', 'чужая фраза кошелька — отказ', e1 && e1.message);
  const p = text.split('.'); const ct = Buffer.from(p[2], 'base64'); ct[5] ^= 1;
  let e2 = null; try { await core.bkDecode(`${p[0]}.${p[1]}.${ct.toString('base64')}`, SEED_A, subtle); } catch (e) { e2 = e; }
  say(e2 && e2.message === 'WRONG_PHRASE', 'испорченный файл — отказ (GCM)', e2 && e2.message);
  let e3 = null; try { await core.bkDecode('просто текст', SEED_A, subtle); } catch (e) { e3 = e; }
  say(e3 && e3.message === 'BAD_BACKUP', 'не файл копии — отказ', e3 && e3.message);
  let e4 = null; try { await core.bkKey('0x1234', subtle); } catch (e) { e4 = e; }
  say(e4 && e4.message === 'NO_WALLET', 'без сида кошелька ключа копии нет', e4 && e4.message);

  console.log('\n══ восстановление ══\n');
  const o = await core.bkDecode(text, SEED_A, subtle);
  say(o.at === '2026-12-08T15:00:00Z' && Object.keys(o.files).length === Object.keys(files).length, 'своя фраза открывает копию');
  const R2 = '/bk2';                                         // «переустановленное» приложение: свой сейф ID2 уже есть
  FS.mkdirSync(R2 + '/' + V + 'btc-signet/' + ID2, { recursive: true });
  FS.writeFileSync(R2 + '/' + V + 'btc-signet/' + ID2 + '/bundle.json', '{"mine":true}');
  store(R2).put('v' + ID2, ADDR, hex('{"p":"other"}'));
  const live = store(R2);
  const added = core.bkMerge(o, FS, R2, live, store);
  say(added === 1 && FS.existsSync(R2 + '/' + V + 'btc-signet/' + ID + '/bundle.json'), `сейф из копии вернулся (добавлено ${added})`);
  say(store(R2).getKey('v' + ID) === store(R1).getKey('v' + ID), 'ключи сейфа совпадают с исходными');
  say(store(R2).getKey('v' + ID2) === hex('{"p":"other"}') && FS.readFileSync(R2 + '/' + V + 'btc-signet/' + ID2 + '/bundle.json', 'utf8') === '{"mine":true}',
    'свой сейф, бывший в приложении, не тронут');
  FS.writeFileSync(R2 + '/' + V + 'btc-signet/' + ID + '/meta.json', '{"changed":true}');
  const again = core.bkMerge(o, FS, R2, store(R2), store);
  say(again === 0 && FS.readFileSync(R2 + '/' + V + 'btc-signet/' + ID + '/meta.json', 'utf8') === '{"changed":true}', 'повторное восстановление ничего не перезаписывает');
  say(!FS.existsSync(R2 + '/.restore'), 'временная папка убрана');

  console.log('\n══ испорченный сейф ══\n');
  { const at = (r, id, f) => r + '/' + V + 'btc-signet/' + id + '/' + f, read = (r, id, f) => FS.readFileSync(at(r, id, f), 'utf8'), good = read(R1, ID, 'bundle.json');
    FS.writeFileSync(at(R2, ID, 'bundle.json'), '{"mar');
    FS.rmSync(at(R2, ID, 'meta.json'), { force: true }); FS.mkdirSync(at(R2, ID, 'meta.json'), { recursive: true });       // на месте файла — папка
    say(core.bkMerge(o, FS, R2, store(R2), store) === 0 && read(R2, ID, 'bundle.json') === '{"mar', 'если сейф не назван испорченным, его файлы не трогаются');
    const n = core.bkMerge(o, FS, R2, store(R2), store, new Set([ID]));
    say(n === 1 && read(R2, ID, 'bundle.json') === good && read(R2, ID, 'meta.json') === '{"id":"' + ID + '"}', `испорченные файлы заменены из копии, сейф посчитан один раз (${n})`);
    say(read(R2, ID2, 'bundle.json') === '{"mine":true}', 'соседний сейф не тронут');
    const other = { v: 1, at: 'x', files: { [V + 'btc-signet/' + ID2 + '/bundle.json']: Buffer.from('{"чужое":1}').toString('base64') } };
    say(core.bkMerge(other, FS, R2, store(R2), store, new Set([ID])) === 0 && read(R2, ID2, 'bundle.json') === '{"mine":true}', 'копия не подменяет исправный сейф, даже если рядом есть испорченный');
    say(/bkMerge\(o, FS, ROOT, s\.vaultKeys, makeStore, new Set\(s\.vault\.damaged\(\)\)\)/.test(src), 'мост передаёт список испорченных сейфов из сервиса'); }

  console.log('\n══ подложенные пути ══\n');
  const evil = { v: 1, at: 'x', files: { [V + '../../etc/x']: 'QQ==', 'utxo_wallet.json': 'QQ==', [V + 'btc-signet/zz/bundle.json']: 'QQ==', [V + 'btc-signet/' + ID2 + '/../../k']: 'QQ==', [V + 'btc-signet/' + ID2 + '/..']: 'QQ==' } };
  core.bkMerge(evil, FS, R2, store(R2), store);
  say(!FS.existsSync('/etc/x') && !FS.existsSync(R2 + '/utxo_wallet.json') && !FS.existsSync(R2 + '/' + V + 'btc-signet/zz/bundle.json') && !FS.existsSync(R2 + '/k'),
    'пути вне папки сейфов и чужие файлы из копии не пишутся');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
