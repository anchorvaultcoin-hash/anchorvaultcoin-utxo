// ПРЕДФИНАЛЬНЫЙ ПРОХОД, находка P-10: чей сейф получает сдачу.
//
// T2′ (B-12) уводит сдачу частичной траты не обратно в горячий UNVAULT, а в НОВЫЙ
// сейф со своей предподписанной цепочкой отмен. Перед подписью сверялось: та же
// сеть, outpoint сдачи совпал с предсказанным, выход ведёт в VAULT нового сейфа.
// Но НЕ ЧЕЙ этот сейф. Параметры нового сейфа приходят от вызывающего (ПУЛЬТ,
// конфиг, скрипт); подменив в них revault (или main/pult), атакующий получает
// адрес, который владелец не отличит от своего — это обычный taproot-адрес, —
// и владелец СВОЕЙ подписью main+pult отправляет туда сдачу. Такой сейф
// открывается чужим revault: Leaf B тратится немедленно и куда угодно.
//
// Всё офлайн: узел не нужен, трата подписывается локально и не публикуется.

require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { spendWithChangeVault, ownerKeysOfUnvault, ChangeError } = require('../../src/vault/covenant/change_vault.js');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { loadVault } = require('../../src/vault/covenant/lifecycle.js');

const NETKEY = 'btc-regtest', LEVEL = 'TEST_FAST';
const net = NETWORKS[NETKEY];
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `av-p10-${tag}-`));
const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const mkRevault = () => Object.assign(generateRevaultKey(), { keepPriv: true });

(async () => {
  const main = K(), pult = K();
  const revault = mkRevault();
  const anchorPriv = Uint8Array.from(randomBytes(32));
  const anchorPub = secp256k1.getPublicKey(anchorPriv, true);
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: LEVEL, anchorPub });
  const utxo = { txid: 'ab'.repeat(32), vout: 0, amount: 20_000_000n, confirmations: U.N + 5 };
  const dest = btc.p2tr(K().pub, undefined, net, true).address;

  const mine = ownerKeysOfUnvault(U);
  say(mine.main === hex.encode(main.pub) && mine.pult === hex.encode(pult.pub) && mine.revault === hex.encode(revault.pub),
      'ключи владельца читаются из БАЙТОВ листьев тратимого UNVAULT');

  // Один прогон T2′ с заданными параметрами нового сейфа.
  const run = (over = {}, extra = {}) => withSetupSigners(2, ss => spendWithChangeVault({
    unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
    keys: { main, pult }, network: net,
    newVault: { dir: tmp('nv'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                revault: revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub, ...over },
    ...extra,
  }));
  const refuses = async (label, over, code, extra = {}) => {
    try { await run(over, extra); say(false, label, 'ПРОШЛО без отказа — это и есть находка'); }
    catch (e) { say(e instanceof ChangeError && e.code === code, label,
                    e.code === code ? '' : `ожидали ${code}, получили ${e.name}/${e.code}: ${String(e.message).slice(0, 80)}`); }
  };

  console.log('\n── свои ключи: T2′ работает как раньше ──');
  {
    const res = await run();
    say(res.spend.txid === res.vault.bundle.funding.txid && res.vault.bundle.funding.vout === 1,
        'сдача привязана к предсказанному outpoint нового сейфа', res.spend.txid.slice(0, 16) + '…:1');
    say(res.vault.bundle.keys.revault === mine.revault && res.vault.bundle.keys.main === mine.main,
        'новый сейф под теми же ключами владельца');
    say(loadVault(res.vault.dir, { expectedKeys: { main: mine.main, pult: mine.pult, revault: mine.revault } }).bound === true,
        'новый сейф грузится как ПРИВЯЗАННЫЙ к владельцу (bound)');
    say(res.spend.neverResign === true && res.spend.anchorVout === 2, 'трата помечена «не переподписывать», якорь на месте');
  }

  console.log('\n── подмена ключей нового сейфа ──');
  await refuses('P-10: чужой revault у нового сейфа — отказ', { revault: mkRevault() }, 'OWNER_KEYS_CHANGED');
  await refuses('P-10: чужой main у нового сейфа — отказ', { mainPub: K().pub }, 'OWNER_KEYS_CHANGED');
  await refuses('P-10: чужой pult у нового сейфа — отказ', { pultPub: K().pub }, 'OWNER_KEYS_CHANGED');
  await refuses('P-10: другой ключ якоря — отказ (сторож не разгонит его отмены)',
                { anchorPub: secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)), true) }, 'ANCHOR_KEY_CHANGED');

  console.log('\n── второй рубеж: фабрика сейфа вернула НЕ ТО, что просили ──');
  {
    // Первый рубеж сверяет ПРОСЬБУ, второй — ФАКТИЧЕСКИЙ bundle. Между ними стоит
    // createVault, и он тоже внешний код: пропатченный, подменённый зависимостью
    // или просто другой версии. Без инъекции фабрики эта ветка недостижима.
    const { createVault } = require('../../src/vault/covenant/lifecycle.js');
    const liar = async (args) => {
      const created = await createVault(args);
      // Ключи в возвращаемом bundle подменены (на диске — настоящий сейф).
      return { ...created, bundle: { ...created.bundle, keys: { ...created.bundle.keys, revault: 'ab'.repeat(32) } } };
    };
    let e = null;
    try { await withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
      keys: { main, pult }, network: net, createVaultFn: liar,
      newVault: { dir: tmp('liar'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                  revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub } })); }
    catch (x) { e = x; }
    say(e instanceof ChangeError && e.code === 'OWNER_KEYS_CHANGED_AFTER_CREATE',
        'P-10 второй рубеж: подменённый фабрикой revault в bundle отвергнут ДО подписи',
        e ? `${e.name}/${e.code}` : 'трата подписана!');
  }

  console.log('\n── осознанная смена ключей разрешена явным флагом ──');
  {
    const other = mkRevault();
    const res = await run({ revault: other }, { allowKeyRotation: true });
    say(res.vault.bundle.keys.revault === hex.encode(other.pub),
        'P-10: allowKeyRotation: true — смена revault проходит осознанно');
    say(res.spend.txid === res.vault.bundle.funding.txid, 'и привязка к outpoint сдачи сохранена');
  }
  // ── ПРОВЕРКА «СДАЧА УШЛА В НОВЫЙ СЕЙФ» БОЛЬШЕ НЕ УСЛОВНАЯ ──
  // Найдено разбором (раунд 7). Стояло `if (created.vault.p.script && ...)`:
  // фабрика, не вернувшая скрипт, ОТКЛЮЧАЛА единственную проверку того, куда
  // уходит сдача, — и могла увести её на свой адрес, а владелец подписал бы это
  // своими ключами. Тот же класс, что P-04: защита работала, только если
  // вызывающий сам её попросил.
  {
    const { createVault } = require('../../src/vault/covenant/lifecycle.js');
    // Фабрика отдаёт настоящий сейф, но БЕЗ скрипта VAULT в ответе.
    const noScript = async (args) => {
      const created = await createVault(args);
      return { ...created, vault: { ...created.vault, p: { ...created.vault.p, script: undefined } } };
    };
    let e = null;
    try { await withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
      keys: { main, pult }, network: net, createVaultFn: noScript,
      newVault: { dir: tmp('noscript'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                  revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub } })); }
    catch (x) { e = x; }
    say(e instanceof ChangeError && e.code === 'CHANGE_DEST',
        'фабрика без скрипта VAULT больше не отключает проверку сдачи — трата отменена',
        e ? `${e.name}/${e.code}` : 'ПРОШЛО без отказа — это и есть находка');
    // И наоборот: фабрика, вернувшая ЧУЖОЙ скрипт, отвергается тем же кодом.
    const wrongScript = async (args) => {
      const created = await createVault(args);
      return { ...created, vault: { ...created.vault, p: { ...created.vault.p, script: Uint8Array.from([0x51, 0x20, ...randomBytes(32)]) } } };
    };
    let e2 = null;
    try { await withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
      keys: { main, pult }, network: net, createVaultFn: wrongScript,
      newVault: { dir: tmp('wrongscript'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                  revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub } })); }
    catch (x) { e2 = x; }
    say(e2 instanceof ChangeError && e2.code === 'CHANGE_DEST',
        'фабрика с ЧУЖИМ скриптом VAULT отвергнута', e2 ? `${e2.name}/${e2.code}` : 'ПРОШЛО');
  }
  // ── СДАЧА НЕ УЕЗЖАЕТ В СЕЙФ БЕЗ ОТМЕН МОЛЧА ──
  // Найдено разбором (раунд 7): `chainDepth` проходил насквозь от вызывающего, а
  // createVault по умолчанию берёт 0 — цепочки отмен нет вовсе. Тогда сторож у
  // такого сейфа может только ПРЕДУПРЕДИТЬ, но не отменить вывод. P-10 объявил
  // параметры нового сейфа недоверенным источником, значит молчаливое значение по
  // умолчанию здесь — потеря защиты.
  await refuses('глубина цепочки не задана — сдача в сейф без отмен отвергнута',
                { chainDepth: undefined }, 'NO_CANCEL_CHAIN');
  await refuses('глубина 0 отвергнута', { chainDepth: 0 }, 'NO_CANCEL_CHAIN');
  await refuses('глубина не целая отвергнута', { chainDepth: 1.5 }, 'NO_CANCEL_CHAIN');
  // Осознанный отказ возможен, но словами.
  {
    let e = null;
    try { await run({ chainDepth: 0 }, { allowNoCancelChain: true }); } catch (x) { e = x; }
    say(!(e instanceof ChangeError && e.code === 'NO_CANCEL_CHAIN'),
        'осознанный отказ от цепочки (allowNoCancelChain) проходит',
        e ? `${e.name}/${e.code}` : 'прошло');
  }
  // ── СУММА СДАЧИ В ПАСПОРТЕ НОВОГО СЕЙФА СВЕРЯЕТСЯ ТОЖЕ ──
  // Найдено разбором (раунд 7): сверялись только txid и vout, а сумма входа
  // КОММИТИТСЯ В SIGHASH taproot. Разойдись она — предподписанный переход нового
  // сейфа недействителен на цепи, и у сдачи не остаётся ни одного пути наружу:
  // деньги застревают навсегда. Обычная сверка с байтами пополнения тут не
  // работает — у пополнения-сдачи байтов нет (`raw: null`), и та проверка стоит
  // под условием их наличия. Значит это единственное место, где сумму можно
  // сверить.
  {
    const { createVault } = require('../../src/vault/covenant/lifecycle.js');
    const wrongAmount = async (args) => {
      const created = await createVault(args);
      return { ...created, bundle: { ...created.bundle,
        funding: { ...created.bundle.funding, amount: String(BigInt(created.bundle.funding.amount) - 1n) } } };
    };
    let e = null;
    try { await withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
      keys: { main, pult }, network: net, createVaultFn: wrongAmount,
      newVault: { dir: tmp('amt'), netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                  revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub } })); }
    catch (x) { e = x; }
    say(e instanceof ChangeError && e.code === 'AMOUNT_MISMATCH',
        'сумма пополнения нового сейфа расходится с выходом сдачи — трата отменена',
        e ? `${e.name}/${e.code}` : 'ПРОШЛО без отказа — это и есть находка');
  }
  // ── КЛЮЧИ ДЛЯ ПОДПИСИ ПРОВЕРЯЮТСЯ ДО СОЗДАНИЯ СЕЙФА ──
  // Проверка стояла только в момент подписи, то есть ПОСЛЕ записи нового сейфа на
  // диск. Забытый ПУЛЬТ оставлял каталог-сироту, привязанный к outpoint'у,
  // которого никогда не будет: сторож и реестр ждали бы его вечно.
  {
    const fsx = require('fs');
    const dir = tmp('nokey');
    let e = null;
    try { await withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: U, utxo, toAddress: dest, sendAmount: 5_000_000n, feeSats: 3000n,
      keys: { main },                                   // ПУЛЬТ забыт
      network: net,
      newVault: { dir, netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                  revault, signers: ss, chainDepth: 1, feeSats: 3000n, cancelFee: 3000n, anchorPub } })); }
    catch (x) { e = x; }
    say(e && e.code === 'NO_KEY', 'забытый ключ ПУЛЬТА отвергнут', e ? `${e.name}/${e.code}` : 'ПРОШЛО');
    say(!fsx.existsSync(path.join(dir, 'bundle.json')),
        'и каталога-сироты на диске не осталось: сейф не создавался',
        fsx.existsSync(path.join(dir, 'bundle.json')) ? 'bundle.json ЕСТЬ — это и есть находка' : 'пусто');
  }
  // ── ПОЛ СТАВКИ ДЕЙСТВУЕТ И НА ТРАТУ СО СДАЧЕЙ (U-3, четвёртое место) ──
  // Пол проверялся при создании сейфа, при загрузке и при восстановлении из ядра
  // («везде одинаково», шапка U-3), а у траты со сдачей — нет. А переподписать её
  // НЕЛЬЗЯ: новый txid обесточит паспорт нового сейфа, и сдача окажется на адресе
  // без пути наружу. Слишком скупая трата не публикуется вовсе, а на Litecoin её
  // не спасёт и CPFP — пакетной ретрансляции там нет.
  {
    // Пол ставки задан ТОЛЬКО на сетях, где он имеет смысл: btc-regtest и
    // btc-signet его не имеют вовсе (это отдельная заметка разбора), поэтому
    // проверять надо на сети С полом. ltc-testnet4: пол 50 сат/вБ, поддержка
    // полная, сеть тестовая — подходит.
    const LTC = 'ltc-testnet4', LTC_LEVEL = 'SAFE';
    const lnet = NETWORKS[LTC];
    const lmain = K(), lpult = K(), lrev = mkRevault();
    const lanchorPriv = Uint8Array.from(randomBytes(32));
    const lanchorPub = secp256k1.getPublicKey(lanchorPriv, true);
    const LU = buildUnvaultState({ mainPub: lmain.pub, pultPub: lpult.pub, revaultPub: lrev.pub,
                                   netKey: LTC, level: LTC_LEVEL, anchorPub: lanchorPub });
    const lutxo = { txid: 'cd'.repeat(32), vout: 0, amount: 20_000_000n, confirmations: LU.N + 5 };
    const ldest = btc.p2tr(K().pub, undefined, lnet, true).address;
    const runLtc = (feeSats) => withSetupSigners(2, ss => spendWithChangeVault({
      unvaultState: LU, utxo: lutxo, toAddress: ldest, sendAmount: 5_000_000n, feeSats,
      keys: { main: lmain, pult: lpult }, network: lnet,
      newVault: { dir: tmp('ltcfee'), netKey: LTC, level: LTC_LEVEL, mainPub: lmain.pub, pultPub: lpult.pub,
                  revault: lrev, signers: ss, chainDepth: 1, feeSats: 30_000n, cancelFee: 30_000n,
                  anchorPub: lanchorPub } }));
    // Трата ~200 вБ при поле 50 сат/вБ требует ≥ ~10 000 сат.
    let low = null;
    try { await runLtc(2000n); } catch (x) { low = `${x.name}/${x.code}`; }
    say(low === 'TxError/PRESIGN_FEE_LOW',
        'Litecoin: комиссия ниже пола ставки отвергнута — трату нельзя переподписать', String(low));
    // И достаточная комиссия проходит: иначе проверка выше ничего не значит.
    let good = null;
    try { await runLtc(30_000n); good = 'прошло'; } catch (x) { good = `${x.name}/${x.code}`; }
    say(good === 'прошло', 'Litecoin: достаточная комиссия проходит', String(good));
  }






  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
