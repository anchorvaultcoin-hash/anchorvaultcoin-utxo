// Сторож без ключей на живом узле (src/vault/watcher/watcher.js).
//
//   * навязанный переход (разрешения нет) → сторож публикует предподписанную отмену;
//   * второй экземпляр, пришедший следом, видит «уже опубликовано» и не падает;
//   * после отмены цепочка живёт дальше: следующий уровень IDLE;
//   * законный переход (разрешение подписано main) → сторож бездействует,
//     владелец доводит вывод до конца;
//   * разрешение на ДРУГОЙ outpoint или чужим ключом не принимается;
//   * терминальный уровень без отмены → ALERT, а не молчание;
//   * битый bundle сторож не берёт в работу.

require('../finish.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const btc = require('@scure/btc-signer');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault, VaultInvalid } = require('../../src/vault/covenant/lifecycle.js');
const { buildUnvaultSpend } = require('../../src/vault/covenant/transitions.js');
const { watchOnce, authorizeUnvault, verifyUnvaultNote, noteKey } = require('../../src/vault/watcher/watcher.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', LEVEL = 'TEST_FAST', DEPTH = 1;
const net = NETWORKS[NETKEY];
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)]);
// Litecoin Core 0.21 отдаёт addresses[], Bitcoin Core — address.
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), `av-watch-${tag}-`));
const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };
const makeFunder = (amt = 0.3) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
  const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};
const row = (r, i) => r.report.find(x => x.level === i);

(async () => {
  console.log(`сторож без ключей, сеть ${NETKEY}, глубина ${DEPTH}\n`);
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  // Раунд 4 (R4-01): ownerKeys теперь требует revault — публичных main/pult
  // недостаточно, чтобы доказать происхождение bundle (тот же класс, что AV-R2-02).
  const OWNER = { main: require('@scure/base').hex.encode(main.pub), pult: require('@scure/base').hex.encode(pult.pub),
                  revault: require('@scure/base').hex.encode(revault.pub) };
  const common = { netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub, revault,
                   mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 }, anchorPub: ANCHOR_KEY.pub };
  const mk = async (tag, amt) => withSetupSigners(DEPTH + 1, ss =>
    createVault({ ...common, dir: tmp(tag), signers: ss, chainDepth: DEPTH, fund: makeFunder(amt), feeSats: 3000n, cancelFee: 3000n }));

  console.log('══ Сценарий 1: переход опубликовал АТАКУЮЩИЙ ══\n');
  const A = await mk('attack', 0.3);
  const bA = A.bundle;
  let r = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(r.verdict === 'NO_EVIDENCE' && r.report.some(x => x.action === 'ALERT_NO_EVIDENCE'),
      'U-2: до пополнения сторож не говорит «всё пройдено», а поднимает ALERT_NO_EVIDENCE', JSON.stringify(r.report));
  await rpc('sendrawtransaction', [A.funding.raw]); await mine(1);
  r = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(row(r, 0).state === 'IDLE' && row(r, 0).action === 'none', 'VAULT пополнен, переход не опубликован — IDLE');

  const L0 = bA.presigned.chain.levels[0];
  await rpc('sendrawtransaction', [L0.transition.raw]);       // атакующий: у него есть bundle, ключей нет
  r = await watchOnce({ rpc, bundle: bA, notes: {}, dryRun: true });
  say(row(r, 0).state === 'UNVAULTED' && row(r, 0).action === 'would-cancel' && row(r, 0).authorized === false,
      'переход в мемпуле, разрешения нет — сторож решает отменить (dryRun)');
  r = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(row(r, 0).action === 'cancel-published' && row(r, 0).cancelTxid === L0.cancel.txid,
      'сторож опубликовал предподписанную отмену, ключей у него нет', row(r, 0).cancelTxid);
  // Гонка двух экземпляров: второй прочитал узел ДО того, как отмена первого
  // попала в мемпул (снимок «UNVAULTED» подменён), а публикует — ПОСЛЕ.
  const staleRpc = (m, p) => (m === 'gettxout' && p[0] === L0.transition.txid) ? Promise.resolve({ confirmations: 0, value: 0.1 }) : rpc(m, p);
  const r2 = await watchOnce({ rpc: staleRpc, bundle: bA, notes: {} });
  // Раньше здесь ожидалась строка `cancel-already-published`: второй экземпляр
  // верил слову ОДНОГО узла «отмена уже в мемпуле» и публикацию пропускал.
  // Подавлять публикацию по неподтверждаемому слову одного узла нельзя — так
  // один лгущий или затмённый RPC снимал единственную защиту сейфа (P-11), —
  // поэтому теперь второй экземпляр отправляет отмену ещё раз. Узел принимает
  // повтор ТОЙ ЖЕ транзакции идемпотентно и возвращает тот же txid: ни ошибки,
  // ни второй отмены. Проверяется именно это, а не название действия.
  say(['cancel-published', 'cancel-already-published'].includes(row(r2, 0).action)
      && row(r2, 0).cancelTxid === L0.cancel.txid,
      'второй экземпляр в гонке не падает и второй отмены не создаёт — идемпотентность',
      `${row(r2, 0).action}, txid тот же: ${row(r2, 0).cancelTxid === L0.cancel.txid}`);
  // И в мемпуле по-прежнему РОВНО одна транзакция, тратящая вход отмены.
  {
    const pool = await rpc('getrawmempool', []);
    say(pool.filter(t => t === L0.cancel.txid).length === 1,
        'в мемпуле ровно одна отмена, а не две', `отмен в мемпуле: ${pool.filter(t => t === L0.cancel.txid).length}`);
  }
  const r3 = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(row(r3, 0).state === 'PASSED', 'без гонки второй экземпляр видит отмену в мемпуле: уровень пройден');
  await mine(1);
  r = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(row(r, 0).state === 'PASSED' && row(r, 1) && row(r, 1).state === 'IDLE',
      'после отмены уровень 0 пройден, уровень 1 IDLE — цепочка жива', JSON.stringify(r.report));

  console.log('\n══ Сценарий 2: переход опубликовал ВЛАДЕЛЕЦ ══\n');
  const B = await mk('owner', 0.2);
  const bB = B.bundle;
  await rpc('sendrawtransaction', [B.funding.raw]); await mine(1);
  const note = authorizeUnvault({ netKey: NETKEY, txid: bB.funding.txid, vout: bB.funding.vout, mainPriv: main.priv, pultPriv: pult.priv });
  const notes = { [note.outpoint]: note };
  const M0 = bB.presigned.chain.levels[0];
  await rpc('sendrawtransaction', [M0.transition.raw]);
  r = await watchOnce({ rpc, bundle: bB, notes });
  say(row(r, 0).state === 'UNVAULTED' && row(r, 0).authorized === true && row(r, 0).action === 'owner-unvault',
      'разрешение подписано main+pult — сторож бездействует');
  await mine(Number(B.unvault.N));
  const spend = buildUnvaultSpend({ unvaultState: B.unvault, path: 'normal',
    utxo: { txid: M0.transition.txid, vout: 0, amount: BigInt(M0.transition.carried), confirmations: Number(B.unvault.N) },
    toAddress: btc.p2tr(K().pub, undefined, net, true).address, sendAmount: 'all', feeSats: 3000n,
    keys: { main, pult }, network: net });
  const [acc] = await rpc('testmempoolaccept', [[spend.raw]]);
  say(!!acc.allowed, 'владелец довёл вывод до конца, сторож не помешал');

  console.log('\n══ разрешения (U-1: одного main мало) ══\n');
  const KEYS = { main: bB.keys.main, pult: bB.keys.pult, revault: bB.keys.revault };
  const f = bB.funding;
  say(!verifyUnvaultNote(note, M0.transition.txid, 0, KEYS, NETKEY), 'разрешение на другой outpoint не принимается');
  let onlyMainErr = null;
  try { authorizeUnvault({ netKey: NETKEY, txid: f.txid, vout: f.vout, mainPriv: main.priv }); } catch (e) { onlyMainErr = e; }
  say(onlyMainErr && onlyMainErr.code === 'SECOND_KEY_REQUIRED', 'U-1: разрешение одним main не собирается', onlyMainErr && onlyMainErr.code);
  say(!verifyUnvaultNote({ outpoint: note.outpoint, sigMain: note.sigMain }, f.txid, f.vout, KEYS, NETKEY),
      'U-1: разрешение с одной подписью main (собранное в обход) не принимается — украденный main не глушит сторожа');
  const withRevault = authorizeUnvault({ netKey: NETKEY, txid: f.txid, vout: f.vout, mainPriv: main.priv, revaultPriv: revault.priv });
  say(verifyUnvaultNote(withRevault, f.txid, f.vout, KEYS, NETKEY), 'main + revault принимается (владелец потерял ПУЛЬТ)');
  const forged = authorizeUnvault({ netKey: NETKEY, txid: f.txid, vout: f.vout, mainPriv: K().priv, pultPriv: K().priv });
  say(!verifyUnvaultNote(forged, f.txid, f.vout, KEYS, NETKEY), 'разрешение чужими ключами не принимается');
  // Переворачиваем бит, а не пишем нули: каждая 256-я подпись сама кончается на 00, и «порча» её не меняла бы.
  const spoil = (sig) => sig.slice(0, -2) + (parseInt(sig.slice(-2), 16) ^ 1).toString(16).padStart(2, '0');
  say(!verifyUnvaultNote({ ...note, sigMain: spoil(note.sigMain) }, f.txid, f.vout, KEYS, NETKEY), 'испорченная подпись main не принимается');
  say(!verifyUnvaultNote({ ...note, sigPult: spoil(note.sigPult) }, f.txid, f.vout, KEYS, NETKEY), 'испорченная подпись pult не принимается');
  say(!verifyUnvaultNote(null, f.txid, f.vout, KEYS, NETKEY), 'отсутствие разрешения = нет разрешения');
  const other = NETKEY.startsWith('ltc') ? 'btc-regtest' : 'ltc-regtest';
  say(!verifyUnvaultNote(note, f.txid, f.vout, KEYS, other), 'U-6: разрешение для одной сети не принимается в другой');
  say(!verifyUnvaultNote({ ...note, outpoint: `${M0.transition.txid}:0` }, f.txid, f.vout, KEYS, NETKEY),
      'верная подпись с чужой меткой outpoint не принимается');
  await rpc('sendrawtransaction', [spend.raw]); await mine(1);

  console.log('\n══ Сценарий 3: терминальный уровень ══\n');
  // Сейф A: уровень 0 отменён, средства в VAULT₁. Атакующий публикует T₁ —
  // отмены на последнем уровне нет, сторож обязан кричать, а не молчать.
  const L1 = bA.presigned.chain.levels[1];
  await rpc('sendrawtransaction', [L1.transition.raw]);
  r = await watchOnce({ rpc, bundle: bA, notes: {} });
  say(row(r, 0).state === 'PASSED' && row(r, 1).state === 'UNVAULTED' && row(r, 1).action === 'ALERT_TERMINAL',
      'на терминальном уровне без отмены сторож поднимает ALERT', JSON.stringify(r.report));

  console.log('\n══ Сценарий 4: скупая отмена + разгон CPFP одним пакетом ══\n');
  // Комиссия отмены нарочно у пола: ровно тот случай, когда сеть подорожала
  // после setup. Без разгона такая отмена может не войти в блок внутри окна N.
  const C = await withSetupSigners(DEPTH + 1, ss =>
    createVault({ ...common, dir: tmp('cheap'), signers: ss, chainDepth: DEPTH, fund: makeFunder(0.25), feeSats: 3000n, cancelFee: 400n }));
  const bC = C.bundle, C0 = bC.presigned.chain.levels[0];
  say(C0.cancel.anchorVout === 1 && BigInt(C0.cancel.anchor) > 0n, 'у предподписанной отмены есть якорный выход',
      `якорь ${C0.cancel.anchor} сат, выход №${C0.cancel.anchorVout}`);
  // UTXO сторожа на комиссию — P2WPKH, ключ не имеет отношения к сейфу.
  const feePriv = Uint8Array.from(randomBytes(32));
  const feePay = btc.p2wpkh(secp256k1.getPublicKey(feePriv, true), net);
  const feeUtxo = async () => {
    const ftx = await rpc('sendtoaddress', [feePay.address, 0.01], true);
    const fdec = await rpc('getrawtransaction', [ftx, true]);
    const fvout = fdec.vout.findIndex(o => addrOf(o.scriptPubKey) === feePay.address);
    return { txid: ftx, vout: fvout, amount: BigInt(Math.round(fdec.vout[fvout].value * 1e8)), priv: feePriv, anchorPriv: ANCHOR_KEY.priv };
  };
  await rpc('sendrawtransaction', [C.funding.raw]);                  // сначала пополнение, потом кошелёк
  const feeSource = await feeUtxo(), feeSource2 = await feeUtxo();   // у каждого экземпляра свой UTXO
  await mine(1);

  await rpc('sendrawtransaction', [C0.transition.raw]);      // атакующий
  r = await watchOnce({ rpc, bundle: bC, notes: {}, feeSource, bumpFeeSats: 30_000n, ownerKeys: OWNER });
  say(row(r, 0).action === 'cancel-published' && !!row(r, 0).bumpTxid,
      'сторож опубликовал отмену вместе с разгоном', `package=${row(r, 0).package}, ребёнок ${String(row(r, 0).bumpTxid).slice(0, 12)}…`);
  const me = await rpc('getmempoolentry', [C0.cancel.txid]);
  const own = Number(me.fees.base) * 1e8 / me.vsize, pkg = Number(me.fees.descendant) * 1e8 / me.descendantsize;
  say(pkg > own * 5, 'ставка пакета отмены выросла — её и учитывает майнер', `${own.toFixed(2)} → ${pkg.toFixed(2)} сат/вБ`);
  const staleC = (m, p) => (m === 'gettxout' && p[0] === C0.transition.txid) ? Promise.resolve({ confirmations: 0, value: 0.1 }) : rpc(m, p);
  r = await watchOnce({ rpc: staleC, bundle: bC, notes: {}, feeSource: feeSource2, bumpFeeSats: 30_000n, ownerKeys: OWNER });
  // Та же перемена ожидания, что выше: важно не название действия, а что
  // конфликт якоря (его уже занял НАШ первый ребёнок) не превращается в ошибку и
  // второго ребёнка не появляется.
  say(['cancel-published', 'cancel-already-published'].includes(row(r, 0).action) && row(r, 0).bumpTxid === null,
      'второй экземпляр: отмена уже есть, якорь занят нашим ребёнком — конфликт не ошибка',
      `${row(r, 0).action}, ребёнок ${row(r, 0).bumpTxid}`);
  await mine(1);
  const cconf = (await rpc('getrawtransaction', [C0.cancel.txid, true])).confirmations;
  say(cconf === 1, 'скупая отмена вошла в блок благодаря разгону');
  r = await watchOnce({ rpc, bundle: bC, notes: {} });
  say(row(r, 0).state === 'PASSED' && row(r, 1).state === 'IDLE', 'средства в VAULT уровня 1');

  console.log('\n══ Сценарий 5: истощение сторожа (U-11) ══\n');
  // Атакующий запускает переходы ТРЁХ сейфов разом; у сторожа UTXO на комиссию
  // хватает на один разгон. Ожидание: все три ОТМЕНЫ опубликованы, разгон —
  // у одного; сбой разгона — строка в отчёте, не исключение.
  await mine(1);                                                     // чистый мемпул кошелька
  const vaults = [];
  for (let i = 0; i < 3; i++) {
    const v = await withSetupSigners(DEPTH + 1, ss =>
      createVault({ ...common, dir: tmp(`ex${i}`), signers: ss, chainDepth: DEPTH, fund: makeFunder(0.1), feeSats: 3000n, cancelFee: 3000n }));
    await rpc('sendrawtransaction', [v.funding.raw]); await mine(1);  // кошелёк не должен строить поверх своей же незакрытой транзакции
    vaults.push(v);
  }
  const onlyOne = await feeUtxo();
  await mine(1);
  for (const v of vaults) await rpc('sendrawtransaction', [v.bundle.presigned.chain.levels[0].transition.raw]);
  const { rotatingFeeSource } = require('../../src/vault/watcher/watcher.js');
  let handed = 0;
  // 1-й разгон — нормальный UTXO; 2-й — UTXO, которого не хватит (buildBump бросит BUMP_DUST);
  // 3-й — ничего. Все три случая обязаны кончиться опубликованной отменой.
  const dustSource = { ...onlyOne, amount: 1000n };
  const src = rotatingFeeSource(async () => [onlyOne, dustSource, null][handed++] ?? null, { anchorPriv: ANCHOR_KEY.priv });
  const reports = [];
  for (const v of vaults) reports.push(await watchOnce({ rpc, bundle: v.bundle, notes: {}, feeSource: src, bumpFeeSats: 30_000n, ownerKeys: OWNER }));
  const rows = reports.map(r => row(r, 0));
  say(rows.every(x => x.action === 'cancel-published'), 'U-11: все три отмены опубликованы, хотя комиссии хватило на один разгон',
      rows.map(x => `${x.action}/${x.bumpTxid ? 'bump' : (x.bumpError || 'no-bump')}`).join(', '));
  say(rows.filter(x => x.bumpTxid).length === 1 && rows.filter(x => x.bumpError).length === 2 && rows.some(x => /пыль/.test(x.bumpError || '')),
      'U-11: разгон у одного; у двух — ошибка в отчёте (в т.ч. BUMP_DUST), не исключение');
  const inMp = await Promise.all(vaults.map(v => rpc('getmempoolentry', [v.bundle.presigned.chain.levels[0].cancel.txid]).then(() => true, () => false)));
  say(inMp.every(Boolean), 'все три отмены в мемпуле узла');

  console.log('\n══ Сценарий 6: украденный ПУЛЬТ (main+pult) и режим requireRevault (U-16) ══\n');
  const T = await mk('theft', 0.15);
  const bT = T.bundle;
  await rpc('sendrawtransaction', [T.funding.raw]); await mine(1);
  // Атакующий: оба ключа из украденной фразы → валидное разрешение main+pult.
  const stolenNote = authorizeUnvault({ netKey: NETKEY, txid: bT.funding.txid, vout: bT.funding.vout, mainPriv: main.priv, pultPriv: pult.priv });
  await rpc('sendrawtransaction', [bT.presigned.chain.levels[0].transition.raw]);
  r = await watchOnce({ rpc, bundle: bT, notes: { [stolenNote.outpoint]: stolenNote } });
  say(row(r, 0).action === 'owner-unvault' && row(r, 0).notify === true,
      'U-16: в обычном режиме сторож молчит (это граница модели), но помечает переход как событие для уведомления');
  r = await watchOnce({ rpc, bundle: bT, notes: { [stolenNote.outpoint]: stolenNote }, requireRevault: true, dryRun: true });
  say(row(r, 0).action === 'would-cancel' && row(r, 0).authorized === false,
      'U-16: в режиме requireRevault разрешение main+pult без revault не засчитывается — сторож отменяет', row(r, 0).note);
  const coldNote = authorizeUnvault({ netKey: NETKEY, txid: bT.funding.txid, vout: bT.funding.vout, mainPriv: main.priv, revaultPriv: revault.priv });
  r = await watchOnce({ rpc, bundle: bT, notes: { [coldNote.outpoint]: coldNote }, requireRevault: true, dryRun: true });
  say(row(r, 0).action === 'owner-unvault', 'U-16: с подписью revault разрешение принимается и в строгом режиме');

  console.log('\n══ A-3: узел врёт или недоступен ══\n');
  {
    const lying = async (m, p) => m === 'gettxout' ? 'oops' : rpc(m, p);
    const rL = await watchOnce({ rpc: lying, bundle: bA, notes: {} });
    say(rL.verdict === 'BAD_NODE_REPLY' && rL.report[0].action === 'ALERT_BAD_NODE_REPLY', 'A-3: мусор в gettxout — ALERT, отмена НЕ публикуется');
    const down = async (m, p) => { if (m === 'gettxout') throw new Error('ECONNREFUSED'); return rpc(m, p); };
    const rD = await watchOnce({ rpc: down, bundle: bA, notes: {} });
    say(rD.verdict === 'NODE_DOWN', 'A-3: узел недоступен — статус в отчёте, демон не падает');
  }

  console.log('\n══ R-3: чужой bundle в каталоге сторожа ══\n');
  {
    const stranger = { main: require('@scure/base').hex.encode(K().pub), pult: OWNER.pult, revault: OWNER.revault };
    let e1 = null; try { await watchOnce({ rpc, bundle: bA, notes: {}, ownerKeys: stranger }); } catch (e) { e1 = e; }
    say(e1 && e1.code === 'NOT_OWNER', 'R-3: bundle не под ключами владельца сторож не обслуживает', e1 && e1.code);
    let e2 = null; try { await watchOnce({ rpc, bundle: bA, notes: {}, feeSource: onlyOne, bumpFeeSats: 30_000n }); } catch (e) { e2 = e; }
    say(e2 && e2.code === 'OWNER_REQUIRED', 'R-3: разгон за счёт UTXO сторожа без привязки к владельцу запрещён', e2 && e2.code);
  }

  console.log('\n══ R4-01 (раунд 4): чужой bundle под ПУБЛИЧНЫМИ ключами владельца ══\n');
  {
    // Приватные main/pult атакующему не нужны: переход подписывает эфемерный
    // setup-signer, отмену — ЕГО revault, а публичные main/pult владельца он
    // берёт из его же bundle. До фикса R-3 сверял только main/pult, поэтому
    // такой bundle сторож считал своим и жёг UTXO владельца на разгон отмен
    // ЧУЖОГО сейфа — ровно то, от чего R-3 должен защищать.
    const foreign = Object.assign(generateRevaultKey(), { keepPriv: true });
    const X = await withSetupSigners(DEPTH + 1, ss =>
      createVault({ ...common, revault: foreign, dir: tmp('foreign'), signers: ss, chainDepth: DEPTH,
                    fund: makeFunder(0.2), feeSats: 3000n, cancelFee: 3000n }));
    say(X.bundle.keys.main === OWNER.main && X.bundle.keys.pult === OWNER.pult && X.bundle.keys.revault !== OWNER.revault,
        'R4-01: чужой bundle собран с публичными main/pult владельца и своим revault');
    let e3 = null; try { await watchOnce({ rpc, bundle: X.bundle, notes: {}, ownerKeys: OWNER }); } catch (e) { e3 = e; }
    say(e3 && e3.code === 'NOT_OWNER', 'R4-01: сторож отвергает его как чужой (до фикса — обслуживал)', e3 && e3.code);
    let e4 = null;
    try { await watchOnce({ rpc, bundle: bA, notes: {}, ownerKeys: { main: OWNER.main, pult: OWNER.pult } }); } catch (e) { e4 = e; }
    say(e4 && e4.code === 'OWNER_REQUIRED', 'R4-01: ownerKeys без revault не принимаются вовсе', e4 && e4.code);
  }

  console.log('\n══ AV-05: узел без пакетов / отмена отвергнута ══\n');
  {
    const P = await mk('pkg', 0.2); const bP = P.bundle;
    await rpc('sendrawtransaction', [P.funding.raw]); await mine(1);
    await rpc('sendrawtransaction', [bP.presigned.chain.levels[0].transition.raw]);   // атакующий
    const feeP = await feeUtxo();
    // Узел «старый»: submitpackage не знает, голую отмену отвергает по порогу мемпула.
    const oldNode = async (m, p) => {
      if (m === 'help' && p[0] === 'submitpackage') return 'help: unknown command: submitpackage';
      if (m === 'sendrawtransaction' && p[0] === bP.presigned.chain.levels[0].cancel.raw) throw new Error('min relay fee not met');
      return rpc(m, p);
    };
    // R4-08 (раунд 4): проверка обязана быть ОСОЗНАННОЙ ПО СЕТИ. Litecoin не
    // ретранслирует пакеты вовсе (docs/RELAY_RBF_DECISION.md), поэтому там
    // requirePackageRelay невыполним по самой сети, а не по версии узла —
    // и отказ другой. До раунда 4 этот тест был написан только под BTC, и
    // `npm run test:watcher:ltc` (он входит в preflight) был красным.
    const PKG = require('../../src/vault/network_rules/networks.js').NETWORKS[NETKEY].supports.packageRelay;
    let eR = null; try { await watchOnce({ rpc: oldNode, bundle: bP, notes: {}, feeSource: feeP, bumpFeeSats: 30_000n, ownerKeys: OWNER, requirePackageRelay: true }); } catch (e) { eR = e; }
    say(eR && eR.code === (PKG ? 'NODE_NO_PACKAGE_RELAY' : 'NETWORK_NO_PACKAGE_RELAY'),
        PKG ? 'AV-05: requirePackageRelay — узел без submitpackage отвергается при настройке'
            : 'R4-08: requirePackageRelay в сети без пакетной ретрансляции отвергается при настройке', eR && eR.code);
    const rF = await watchOnce({ rpc: oldNode, bundle: bP, notes: {}, feeSource: feeP, bumpFeeSats: 30_000n, ownerKeys: OWNER });
    say(rF.verdict === 'PUBLISH_FAILED' && row(rF, 0).action === 'ALERT_PUBLISH_FAILED' && /min relay fee/.test(row(rF, 0).error),
        'AV-05: отмена отвергнута узлом — вердикт в отчёте, демон не падает', JSON.stringify(rF.report));
    if (PKG) say(rF.warnings.some(w => w.code === 'NODE_NO_PACKAGE_RELAY'), 'AV-05: предупреждение «узел без пакетов» в отчёте');
    else say(!rF.warnings.some(w => w.code === 'NODE_NO_PACKAGE_RELAY'),
             'R4-08: в сети без пакетов предупреждения о версии узла нет — там не в узле дело', JSON.stringify(rF.warnings));
    const rOk = await watchOnce({ rpc, bundle: bP, notes: {}, feeSource: feeP, bumpFeeSats: 30_000n, ownerKeys: OWNER });
    say(row(rOk, 0).action === 'cancel-published' && rOk.warnings.length === 0, 'AV-05: на настоящем узле отмена уходит, предупреждений нет', JSON.stringify(rOk.report));
  }

  console.log('\n══ AV-03: кворум узлов против eclipse ══\n');
  {
    const inMempool = async txid => { try { await rpc('getmempoolentry', [txid]); return true; } catch { return false; } };
    const E = await mk('eclipse', 0.2); const bE = E.bundle; const L0E = bE.presigned.chain.levels[0];
    await rpc('sendrawtransaction', [E.funding.raw]); await mine(1);
    await rpc('sendrawtransaction', [L0E.transition.raw]);                                // атакующий
    // Лживый узел: «переход не публиковался, VAULT на месте» — по форме безупречно (A-3 не ловит).
    const vaultOut = await rpc('gettxout', [bE.funding.txid, bE.funding.vout, true]);      // null: уже потрачен переходом
    const liar = async (m, p) => {
      if (m === 'gettxout' && p[0] === L0E.transition.txid) return null;
      if (m === 'gettxout' && p[0] === bE.funding.txid) return { confirmations: 1, value: 0.2 };
      if (m === 'sendrawtransaction' || m === 'submitpackage') throw new Error('bad-txns-inputs-missingorspent');
      return rpc(m, p);
    };
    say(vaultOut === null, 'VAULT-выход на честном узле уже потрачен переходом');
    const r1 = await watchOnce({ rpc: liar, bundle: bE, notes: {}, dryRun: true });
    say(row(r1, 0).state === 'IDLE', 'AV-03: с ОДНИМ лживым узлом сторож видит IDLE и молчит — так было', JSON.stringify(r1.report));
    const r2 = await watchOnce({ rpcs: [liar, rpc], bundle: bE, notes: {} });
    say(row(r2, 0).state === 'UNVAULTED' && row(r2, 0).action === 'cancel-published',
        'AV-03: кворум {лжец, честный} — переход виден, отмена опубликована', JSON.stringify(r2.report));
    say(r2.warnings.some(w => w.code === 'NODES_DISAGREE') && Array.isArray(row(r2, 0).disagree),
        'AV-03: расхождение узлов — предупреждение в отчёте', JSON.stringify(r2.warnings));
    say(await inMempool(L0E.cancel.txid), 'отмена в мемпуле честного узла');
    // Лжец наоборот: «переход есть», а честный — «нет». Попытка отмены безвредна: честный узел её отверг.
    const F = await mk('liar2', 0.2); const bF = F.bundle; const L0F = bF.presigned.chain.levels[0];
    await rpc('sendrawtransaction', [F.funding.raw]); await mine(1);
    const liar2 = async (m, p) => {
      if (m === 'gettxout' && p[0] === L0F.transition.txid) return { confirmations: 0, value: 0.2 };
      if (m === 'sendrawtransaction' || m === 'submitpackage') return L0F.cancel.txid;
      return rpc(m, p);
    };
    const r3 = await watchOnce({ rpcs: [rpc, liar2], bundle: bF, notes: {} });
    say(row(r3, 0).state === 'UNVAULTED' && r3.warnings.some(w => w.code === 'NODES_DISAGREE'),
        'AV-03: лжец «переход есть» — сторож пробует отмену (безвредно) и сообщает о расхождении', JSON.stringify(r3.report));
    // AV-R2-06 (второе мнение, раунд 2): liar2 подделывает sendrawtransaction на
    // несуществующий переход — до фикса fanoutRpc принимал её ложный ответ как
    // «опубликовано» (честный узел параллельно отверг ту же транзакцию, но это
    // никак не проверялось). Теперь независимое подтверждение не набирается —
    // статус ALERT_PUBLISH_UNCONFIRMED, а не cancel-published.
    say(row(r3, 0).action === 'ALERT_PUBLISH_UNCONFIRMED' && row(r3, 0).confirm.confirmed === 0,
        'AV-R2-06: ложный успех одного узла не засчитывается как публикация без независимого подтверждения',
        JSON.stringify(row(r3, 0)));
    say(!(await inMempool(L0F.cancel.txid)) && (await rpc('gettxout', [bF.funding.txid, bF.funding.vout, true])) !== null,
        'AV-03: на честном узле ничего не изменилось — VAULT цел, отмены в мемпуле нет');
    // Все узлы недоступны — NODE_DOWN; один из двух — предупреждение, решение по оставшемуся.
    const down = async () => { throw new Error('ECONNREFUSED'); };
    const r4 = await watchOnce({ rpcs: [down, down], bundle: bF, notes: {} });
    say(r4.verdict === 'NODE_DOWN', 'AV-03: все узлы недоступны — NODE_DOWN');
    const r5 = await watchOnce({ rpcs: [down, rpc], bundle: bF, notes: {} });
    say(row(r5, 0).state === 'IDLE' && r5.warnings.some(w => w.code === 'NODE_PARTIAL'), 'AV-03: один узел недоступен — решение по оставшемуся, предупреждение в отчёте');
  }

  console.log('\n══ битый bundle ══\n');
  try { await watchOnce({ rpc, bundle: { ...bA, checksum: '00' } }); say(false, 'битый bundle принят в работу'); }
  catch (e) { say(e instanceof VaultInvalid && (e.code === 'CHECKSUM' || e.code === 'BUNDLE_SCHEMA'), 'битый bundle сторож не берёт в работу', `${e.code}`); }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
