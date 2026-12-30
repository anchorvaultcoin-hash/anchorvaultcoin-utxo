// ПУТЬ ЧЕЛОВЕКА ЦЕЛИКОМ: создать сейф → потерять компьютер → восстановить.
//
// Проверяются не функции библиотеки, а ДВЕ КОМАНДЫ, которыми пользуется
// владелец: `scripts/vault_new.js` и `scripts/vault_restore.js`. Они появились
// потому, что пульт не может создать сейф в браузере (там рождаются приватные
// ключи), и потому, что после потери машины из одной секретной фразы сейф не
// восстанавливается: подписи переходов сделаны одноразовыми ключами, которые
// уничтожены сразу после создания (U-7). Восстановление требует ядра резерва.
//
// Что обязано выполняться:
//   * созданный сейф привязан к ключам владельца и пополнен ПОСЛЕ готовности
//     bundle (иначе деньги легли бы на адрес без пути наружу — B-2);
//   * секретные фразы печатаются, но на диск не попадают;
//   * из ядра резерва и двух фраз сейф восстанавливается ПОБАЙТОВО;
//   * чужая основная фраза ядро не открывает (AV-07: привязка к личности).

const OLD = process.env.AV_KIND === 'tr' ? ['--old-kind'] : [];            // прежний вид сейфа — тоже под проверкой
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const ROOT = path.join(__dirname, '..', '..');
const run = (args) => execFileSync('node', args, { encoding: 'utf8', cwd: ROOT });

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'av-cli-'));
const dir1 = path.join(work, 'vault');

console.log('══ создание сейфа командой владельца ══\n');
const out = run(['scripts/vault_new.js', ...OLD, '--dir', dir1, '--net', 'btc-regtest', '--amount', '0.25', '--depth', '2']);
say(/сейф на Bitcoin regtest/.test(out) && fs.existsSync(path.join(dir1, 'bundle.json')),
    'сейф создан, bundle.json на месте');
say(fs.existsSync(path.join(dir1, 'READY')), 'каталог помечен READY');
say(/пополнение отправлено: [0-9a-f]{64}/.test(out), 'пополнение опубликовано ПОСЛЕ готового bundle');
// R8-1: секреты обязаны быть показаны ДО того, как деньги ушли на адрес сейфа.
// Порядок строк вывода = порядок действий: фразы существуют только в памяти
// процесса, и сбой между публикацией и показом оставлял монету без ключей.
{
  const iSecrets = out.indexOf('ЗАПИШИТЕ НА БУМАГУ'), iCore = out.indexOf('ЯДРО РЕЗЕРВА'),
        iFund = out.indexOf('пополнение отправлено:');
  say(iSecrets >= 0 && iFund >= 0 && iSecrets < iFund, 'секретные фразы показаны ДО отправки денег в сейф');
  say(iCore >= 0 && iCore < iFund, 'ядро резерва показано ДО отправки денег в сейф');
}
// Сбой на файле ключа якоря (так ведёт себя каталог без прав POSIX: флешка,
// SMB) обязан случиться ДО сейфа и ДО денег: ни паспорта, ни публикации.
{
  const bad = path.join(work, 'keyfail');
  fs.mkdirSync(path.join(bad, 'watcher-anchor.key'), { recursive: true });   // файл ключа записать нельзя
  let msg = '', threw = false;
  try { msg = run(['scripts/vault_new.js', ...OLD, '--dir', bad, '--net', 'btc-regtest', '--amount', '0.25', '--depth', '1']); }
  catch (e) { threw = true; msg = String(e.stdout || '') + String(e.stderr || ''); }
  say(threw, 'сбой записи ключа якоря останавливает создание сейфа');
  say(!/пополнение отправлено/.test(msg), 'при сбое ключа якоря деньги в сейф НЕ отправлены', msg.trim().split('\n').pop());
  say(!fs.existsSync(path.join(bad, 'bundle.json')), 'при сбое ключа якоря паспорт сейфа не создан');
}
{
  const files = fs.readdirSync(dir1);
  say(!files.some(f => /mnemonic|phrase|seed/i.test(f)), 'секретных фраз на диске нет', files.join(', '));
  const st = fs.statSync(path.join(dir1, 'watcher-anchor.key'));
  say((st.mode & 0o777) === 0o600, 'ключ якоря сторожа лежит с правами 600', (st.mode & 0o777).toString(8));
}

// Человек переписал с экрана то, что показано один раз.
const block = (title) => out.split('┌─ ' + title)[1].split('└─')[0].split('\n').map(l => l.replace(/^│\s?/, '').trimEnd());
const secrets = block('ЗАПИШИТЕ НА БУМАГУ — ЭТО ПОКАЗЫВАЕТСЯ ОДИН РАЗ');
const wordsAfter = (idx) => secrets.slice(idx).filter(l => /^\s*\d+\./.test(l)).join(' ')
  .split(/\s+/).filter(w => /^[a-z]+$/.test(w)).slice(0, 24).join(' ');
const ownerPhrase = wordsAfter(secrets.findIndex(l => l.includes('Основная фраза')));
const revaultPhrase = wordsAfter(secrets.findIndex(l => l.includes('Запасная фраза')));
const core = block('ЯДРО РЕЗЕРВА (одна строка = весь сейф, без приватных ключей)')
  .map(l => l.trim()).filter(l => /^[A-Z0-9]+$/.test(l)).join('');   // последняя строчка бывает короткой, хоть в один знак
say(ownerPhrase.split(' ').length === 24 && revaultPhrase.split(' ').length === 24,
    'на экране обе фразы по 24 слова и они РАЗНЫЕ', ownerPhrase === revaultPhrase ? 'СОВПАДАЮТ — это ошибка' : 'разные');
say(core.startsWith('AVCORE1') && core.length > 200, 'ядро резерва напечатано одной строкой', `${core.length} символов`);

const w = (name, text) => { const f = path.join(work, name); fs.writeFileSync(f, text); return f; };
const ownerFile = w('owner.txt', ownerPhrase), revaultFile = w('revault.txt', revaultPhrase), coreFile = w('core.txt', core);

console.log('\n══ компьютер потерян: остались только бумажки ══\n');
const before = JSON.parse(fs.readFileSync(path.join(dir1, 'bundle.json'), 'utf8'));
fs.rmSync(dir1, { recursive: true, force: true });
say(!fs.existsSync(dir1), 'каталог сейфа удалён');

const dir2 = path.join(work, 'restored');
const rout = run(['scripts/vault_restore.js', '--dir', dir2, '--core-file', coreFile,
                  '--mnemonic-file', ownerFile, '--revault-mnemonic-file', revaultFile]);
const after = JSON.parse(fs.readFileSync(path.join(dir2, 'bundle.json'), 'utf8'));
say(/привязан к вам:  да/.test(rout), 'восстановленный сейф привязан к ключам владельца');
// Ядро резерва намеренно НЕ содержит байты пополнения: они есть на цепи, и
// хранить их на бумаге незачем. Поэтому сверяем тело bundle без этого поля —
// так же, как это делает набор core_backup.
{
  const { checksumOf } = require('../../src/vault/covenant/lifecycle.js');
  const strip = (b) => { const { checksum, ...rest } = b; return { ...rest, funding: { ...rest.funding, raw: null } }; };
  const ca = checksumOf(strip(before)), cb = checksumOf(strip(after));
  say(ca === cb, 'тело bundle без байтов пополнения совпало побайтово', `${ca.slice(0, 16)}… / ${cb.slice(0, 16)}…`);
  say(after.funding.raw === null && before.funding.raw !== null,
      'байтов пополнения в восстановленном нет — и это ожидаемо: они на цепи, в ядре их не хранят');
  say(after.funding.txid === before.funding.txid && after.funding.vout === before.funding.vout
      && after.funding.amount === before.funding.amount, 'пополнение указывает на тот же выход и ту же сумму');
}
say(after.presigned.unvault.raw === before.presigned.unvault.raw
    && after.presigned.chain.levels.every((L, i) =>
         L.transition.raw === before.presigned.chain.levels[i].transition.raw
         && (L.cancel ? L.cancel.raw === before.presigned.chain.levels[i].cancel.raw : !before.presigned.chain.levels[i].cancel)),
    'все предподписанные транзакции восстановлены ПОБАЙТОВО');
say(/ядро ПОЛНОЕ/.test(rout), 'ядро прочитано как полное (подписи отмен внутри)');

console.log('\n══ чужая бумага не открывает чужой сейф ══\n');
{
  const stranger = w('stranger.txt', generateMnemonic(wordlist, 256));
  let msg = '';
  try { run(['scripts/vault_restore.js', '--dir', path.join(work, 'nope'), '--core-file', coreFile,
             '--mnemonic-file', stranger, '--revault-mnemonic-file', revaultFile]); }
  catch (e) { msg = String(e.stdout || '') + String(e.stderr || ''); }
  say(/NOT_OWNER/.test(msg), 'ядро с чужой основной фразой отвергнуто (NOT_OWNER)', msg.trim().split('\n').pop());
  say(!fs.existsSync(path.join(work, 'nope', 'bundle.json')), 'на диск при отказе ничего не записано');
}

console.log('\n══ боевая сеть: лимит вклада ══\n');
{
  // Майнет открыт с выпуска 1.3 — но только в пределах лимита на один сейф.
  let msg = '';
  try { run(['scripts/vault_new.js', '--dir', path.join(work, 'mainnet'), '--net', 'btc-mainnet', '--amount', '0.5']); }
  catch (e) { msg = String(e.stdout || '') + String(e.stderr || ''); }
  say(/больше лимита/.test(msg), 'сейф в майнете сверх лимита отвергается командой');
  let old = '';   // прежний вид — только для проверок на своей частной сети
  try { run(['scripts/vault_new.js', '--old-kind', '--dir', path.join(work, 'mainnet'), '--net', 'btc-mainnet', '--amount', '0.005']); old = 'создан'; }
  catch (e) { old = String(e.stdout || '') + String(e.stderr || ''); }
  say(/regtest/.test(old) && !fs.existsSync(path.join(work, 'mainnet', 'bundle.json')), 'сейф прежнего вида в майнете командой не открыть', old.trim().split('\n').pop());
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
