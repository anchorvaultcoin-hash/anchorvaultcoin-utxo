// R-4 (REPORT_24): каждый bundle, который модуль КОГДА-ЛИБО записал на живой
// сети, обязан грузиться, экспортироваться в ядро и восстанавливаться из него
// побайтово — любой версией кода после него. Иначе обновление ПУЛЬТа делает
// сейф с живыми деньгами нечитаемым. Артефакты репетиций — и есть этот архив.
//
// Добавляя новый формат — добавь сюда его артефакт. Удалять из списка нельзя.

require('../finish.js');
const fs = require('fs'), path = require('path');
const { verifyBundle, loadVault, assertDepositAllowed } = require('../../src/vault/covenant/lifecycle.js');
const { exportCore, encodeCore, decodeCore, restoreBundle } = require('../../src/vault/recovery/core.js');

const ARCHIVE = [
  { file: 'docs/signet_rehearsal/bundle.json', note: 'Bitcoin signet, 2026-09-14, якорь P2A (до U-8)', anchorKind: 'p2a' },
  { file: 'docs/ltc_testnet4_rehearsal/bundle.json', note: 'Litecoin testnet4, 2026-09-15, ключевой якорь', anchorKind: 'p2wsh-key' },
];

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

(async () => {
  for (const a of ARCHIVE) {
    const b = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', a.file), 'utf8'));
    console.log(`── ${a.note} ──`);
    try { verifyBundle(b); say(true, 'грузится текущей версией'); } catch (e) { say(false, 'грузится текущей версией', `${e.code}: ${e.message}`); continue; }
    // loadVault — через временный каталог с READY (в архиве docs/ лежит только bundle).
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-legacy-'));
    fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(b));
    fs.writeFileSync(path.join(dir, 'READY'), JSON.stringify({ readyAt: 'archive', checksum: b.checksum }));
    const v = loadVault(dir, { expectedKeys: { main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault } });
    say(v.state === 'READY' && v.bound, 'loadVault с ключами владельца — READY и bound');
    const core = exportCore(b);
    say(core.ak === a.anchorKind, `ядро несёт вид якоря ${a.anchorKind}`, `ak=${core.ak}`);
    const restored = await restoreBundle(decodeCore(encodeCore(core)));
    const same = restored.presigned.chain.levels.every((L, i) => {
      const O = b.presigned.chain.levels[i];
      return L.transition.raw === O.transition.raw && (O.cancel ? L.cancel.raw === O.cancel.raw : !L.cancel);
    });
    say(same, 'восстановлен из ядра побайтово (переходы и отмены)');
    say(restored.presigned.unvault.raw === b.presigned.unvault.raw, 'переход уровня 0 совпадает');

    // P-09 (предфинальный проход): `assertDepositAllowed` называет себя
    // «единственной разрешённой точкой приёма депозита», но её не вызывал НИКТО —
    // ни production, ни тесты; на неё ссылалась только таблица инвариантов в
    // docs/STATE_MACHINE.md. Защита, которую никто не вызывает и не проверяет, —
    // это комментарий. Здесь она проверяется на архивном сейфе.
    const mine = { main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault };
    const okDep = assertDepositAllowed(dir, { expectedKeys: mine });
    say(okDep.bound === true && okDep.state === 'READY', 'P-09: с ключами владельца приём депозита разрешён');
    let unbound = null;
    try { assertDepositAllowed(dir); } catch (e) { unbound = e; }
    say(unbound && unbound.code === 'UNBOUND', 'P-09: без ключей владельца — UNBOUND', unbound && unbound.code);
    let stranger = null;
    try { assertDepositAllowed(dir, { expectedKeys: { ...mine, revault: 'aa'.repeat(32) } }); } catch (e) { stranger = e; }
    say(stranger && stranger.code === 'NOT_OWNER', 'P-09: с чужим revault — NOT_OWNER', stranger && stranger.code);
  }
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
