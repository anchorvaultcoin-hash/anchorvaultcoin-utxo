// Crash consistency (§8) и cold restore (§14) на живом regtest.
// Проверяется поведение при падении в каждой точке цикла и то, что
// восстановление из одного лишь bundle исполняется узлом.

require('../finish.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { withSetupSigner, spawnSetupSigner } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault, VaultInvalid, BUNDLE, READY, checksumOf } =
  require('../../src/vault/covenant/lifecycle.js');
const { buildUnvaultSpend, prepareUnvaultTransition } = require('../../src/vault/covenant/transitions.js');
const { buildUnvaultState, buildVaultState } = require('../../src/vault/covenant/covenant.js');
const { generateRevaultKey, DOMAIN, DomainError } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = 'btc-regtest', LEVEL = 'TEST_FAST';
const net = NETWORKS[NETKEY];
const RPC = `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(w ? RPC + 'wallet/av' : RPC, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const mkKey = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

// Строит и подписывает пополнение, НЕ публикуя его.
const makeFunder = (btcAmount = 1.0) => async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: btcAmount }]]);
  const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
  const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const dec = await rpc('decoderawtransaction', [signed.hex]);
  const vout = dec.vout.findIndex(o => o.scriptPubKey.address === address);
  return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
};

// Ожидаем именно VaultInvalid с конкретным кодом — не «какую-нибудь ошибку».
function expectInvalid(label, fn, code) {
  try { fn(); say(false, label, 'ошибки не было, а должна была быть'); }
  catch (e) {
    say(e instanceof VaultInvalid && e.code === code, label,
        `ожидали код ${code}, получили ${e.name}/${e.code || '—'}: ${e.message}`);
  }
}

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `av-${tag}-`));

(async () => {
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const common = { netKey: NETKEY, level: LEVEL, mainPub: main.pub, pultPub: pult.pub,
                   revault, mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 }, anchorPub: ANCHOR_KEY.pub };

  console.log('══ Штатный цикл ══\n');
  const dir1 = tmp('ok');
  const created = await withSetupSigner(s => createVault({ ...common, dir: dir1, signer: s, fund: makeFunder(1.0) }));
  say(fs.existsSync(path.join(dir1, BUNDLE)) && fs.existsSync(path.join(dir1, READY)),
      'bundle записан и отмечен READY', `${dir1}`);
  const loaded = loadVault(dir1);
  say(loaded.vault.p.address === created.vault.p.address, 'загрузка с диска даёт тот же VAULT',
      loaded.vault.p.address);
  say(!fs.existsSync(path.join(dir1, 'bundle.json.tmp')), 'временный файл не остался на диске');

  console.log('\n══ Падения в каждой точке цикла ══\n');
  for (const [crashAt, expectCode, label] of [
    ['before_write', 'NO_BUNDLE', 'падение ДО записи bundle'],
    ['during_write', 'NO_BUNDLE', 'падение ВО ВРЕМЯ записи'],
    ['after_write_before_ready', 'NOT_READY', 'падение ПОСЛЕ записи, до READY'],
  ]) {
    const d = tmp(crashAt);
    let thrown = null;
    try { await withSetupSigner(s => createVault({ ...common, dir: d, signer: s, fund: makeFunder(0.5), crashAt })); }
    catch (e) { thrown = e; }
    say(thrown instanceof VaultInvalid, `${label}: создание прервано`, thrown ? thrown.code : 'не прервалось');
    expectInvalid(`${label}: сейф считается INVALID, депозит запрещён`, () => loadVault(d), expectCode);
    if (crashAt === 'during_write') {
      say(fs.existsSync(path.join(d, 'bundle.json.tmp')) && !fs.existsSync(path.join(d, BUNDLE)),
          'частичная запись осталась только во временном файле',
          'основной bundle не создан — автоматического «дочинивания» нет');
    }
  }

  console.log('\n══ Повреждения bundle ══\n');
  const clone = (tag) => { const d = tmp(tag); fs.copyFileSync(path.join(dir1, BUNDLE), path.join(d, BUNDLE));
                           fs.copyFileSync(path.join(dir1, READY), path.join(d, READY)); return d; };

  const dCorrupt = clone('corrupt');
  {
    const b = JSON.parse(fs.readFileSync(path.join(dCorrupt, BUNDLE), 'utf8'));
    b.N = b.N + 1;                                   // подмена без пересчёта суммы
    fs.writeFileSync(path.join(dCorrupt, BUNDLE), JSON.stringify(b));
    expectInvalid('подмена N без пересчёта контрольной суммы', () => loadVault(dCorrupt), 'CHECKSUM');
  }

  const dResign = clone('resign');
  {
    const b = JSON.parse(fs.readFileSync(path.join(dResign, BUNDLE), 'utf8'));
    b.N = b.N + 1;
    const { checksum, ...rest } = b;                 // атакующий пересчитал сумму
    const fixed = { ...rest, checksum: checksumOf(rest) };
    fs.writeFileSync(path.join(dResign, BUNDLE), JSON.stringify(fixed));
    fs.writeFileSync(path.join(dResign, READY), JSON.stringify({ checksum: fixed.checksum }));
    expectInvalid('подмена N С пересчётом суммы — ловится сверкой со скриптами',
                  () => loadVault(dResign), 'TIMELOCK_MISMATCH');
  }

  const dTrunc = clone('trunc');
  {
    const p = path.join(dTrunc, BUNDLE);
    const t = fs.readFileSync(p, 'utf8');
    fs.writeFileSync(p, t.slice(0, Math.floor(t.length * 0.6)));
    expectInvalid('обрезанный bundle', () => loadVault(dTrunc), 'BUNDLE_CORRUPT');
  }

  const dNoBundle = clone('nobundle');
  fs.unlinkSync(path.join(dNoBundle, BUNDLE));
  expectInvalid('bundle удалён, READY остался', () => loadVault(dNoBundle), 'NO_BUNDLE');

  const dSwap = clone('swap');
  {
    const b = JSON.parse(fs.readFileSync(path.join(dSwap, BUNDLE), 'utf8'));
    // Чужая предподписанная транзакция вместо своей.
    const other = await withSetupSigner(async s => {
      const d2 = tmp('other');
      return createVault({ ...common, dir: d2, signer: s, fund: makeFunder(0.7) });
    });
    b.presigned.unvault.raw = other.transition.raw;
    const { checksum, ...rest } = b;
    const fixed = { ...rest, checksum: checksumOf(rest) };
    fs.writeFileSync(path.join(dSwap, BUNDLE), JSON.stringify(fixed));
    fs.writeFileSync(path.join(dSwap, READY), JSON.stringify({ checksum: fixed.checksum }));
    expectInvalid('подменённая предподписанная транзакция', () => loadVault(dSwap), 'OUTPOINT_MISMATCH');
  }

  console.log('\n══ Cold restore: восстановление из одного bundle ══\n');
  // Сценарий B по §14: setup-процесс уже завершён, эфемерного ключа нет нигде.
  const userAddr = await rpc('getnewaddress', [], true);
  await rpc('sendrawtransaction', [created.bundle.funding.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  say(true, 'пополнение опубликовано после уничтожения эфемерного ключа');

  // Свежее окружение: только каталог с bundle и резервная копия ключа main.
  const cold = tmp('cold');
  fs.copyFileSync(path.join(dir1, BUNDLE), path.join(cold, BUNDLE));
  fs.copyFileSync(path.join(dir1, READY), path.join(cold, READY));
  const restored = loadVault(cold);
  say(restored.state === 'READY', 'bundle восстановлен в чистом каталоге', restored.unvault.p.address);

  const [acc] = await rpc('testmempoolaccept', [[restored.bundle.presigned.unvault.raw]]);
  say(!!acc.allowed, 'предподписанный переход из восстановленного bundle принимается узлом',
      acc['reject-reason'] || 'принят');
  await rpc('sendrawtransaction', [restored.bundle.presigned.unvault.raw]);
  await rpc('generatetoaddress', [restored.bundle.P, userAddr], true);

  // Восстановление по Leaf C: только main, ПУЛЬТ утерян.
  const unvaultUtxo = { txid: restored.bundle.presigned.unvault.txid, vout: 0,
                        amount: BigInt(restored.bundle.presigned.unvault.carried),
                        confirmations: restored.bundle.P };
  const rescue = buildUnvaultSpend({ unvaultState: restored.unvault, path: 'deviceLoss',
    utxo: unvaultUtxo, toAddress: userAddr, sendAmount: 'all', feeSats: 1000n,
    keys: { main }, network: net });
  const txid = await rpc('sendrawtransaction', [rescue.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  const conf = await rpc('getrawtransaction', [txid, true]);
  say(conf.confirmations >= 1, 'средства выведены из восстановленного сейфа и подтверждены узлом',
      `txid ${txid}, подтверждений ${conf.confirmations}`);

  console.log('\n══ Изолированный setup-signer ══\n');
  // AV-R2-01: подписант не принимает сырой sighash — только описание перехода,
  // транзакцию и sighash он строит сам.
  const revaultProbe = generateRevaultKey();
  const s2 = await spawnSetupSigner();
  const TPL = (utxo) => ({ netKey: NETKEY, level: LEVEL,
    mainPub: hex.encode(main.pub), pultPub: hex.encode(pult.pub), revaultPub: hex.encode(revaultProbe.pub),
    anchorPub: hex.encode(ANCHOR_KEY.pub), utxo, feeSats: '3000' });
  const utxoProbe = { txid: 'ab'.repeat(32), vout: 0, amount: '20000000' };
  const ans = await s2.signTransition(TPL(utxoProbe));
  say(schnorr.verify(hex.decode(ans.sig), hex.decode(ans.sighash), hex.decode(s2.pub)),
      'подпись из дочернего процесса валидна и под ЕГО же sighash');
  {
    // Повторяем построение независимо — подписант обязан прийти к тому же sighash.
    const Vp = buildVaultState({ unvaultAuthPub: hex.decode(s2.pub), netKey: NETKEY });
    const Up = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revaultProbe.pub,
                                   netKey: NETKEY, level: LEVEL, anchorPub: ANCHOR_KEY.pub });
    const pr = prepareUnvaultTransition({ vaultState: Vp, unvaultState: Up,
      utxo: { txid: utxoProbe.txid, vout: 0, amount: 20_000_000n }, feeSats: 3000n });
    say(hex.encode(pr.sighash) === ans.sighash && Vp.p.address === ans.vault && Up.p.address === ans.unvault,
        'AV-R2-01: подписант построил ИМЕННО переход VAULT(его ключ) → UNVAULT(эти ключи)');
  }
  const term = await s2.terminate();
  say(term.exitCode === 0, 'процесс подписанта завершился', `код выхода ${term.exitCode}`);
  let deadErr = null;
  try { await s2.signTransition(TPL(utxoProbe)); } catch (e) { deadErr = e; }
  say(deadErr && deadErr.code === 'DEAD', 'после завершения подписать больше нечем',
      'приватный ключ не покидал дочерний процесс ни разу');
  {
    // Главное: произвольную трату VAULT подписант не подпишет — такого запроса нет.
    const s3 = await spawnSetupSigner();
    say(typeof s3.sign !== 'function', 'AV-R2-01: у подписанта больше нет метода «подпиши эти 32 байта»');
    let rawErr = null;
    try { await new Promise((res, rej) => { s3.pending.set(999, { resolve: res, reject: rej });
      s3.child.send({ type: 'sign', id: 999, sighash: hex.encode(randomBytes(32)) }); }); } catch (e) { rawErr = e; }
    say(rawErr && /неизвестная команда/.test(rawErr.message), 'AV-R2-01: сырой sighash дочерний процесс отвергает', rawErr && rawErr.message);
    const okAfter = await s3.signTransition(TPL(utxoProbe));
    say(okAfter.sig.length === 128, 'после отказа ключ цел — штатная подпись выдаётся');
    await s3.terminate();
  }

  console.log('\n══ Защита bundle и домен revault ══\n');
  let overwrite = null;
  try {
    await withSetupSigner(s3 => createVault({ ...common, dir: dir1, signer: s3, fund: makeFunder(0.3) }));
  } catch (e) { overwrite = e; }
  say(overwrite instanceof VaultInvalid && overwrite.code === 'BUNDLE_EXISTS',
      'повторное создание в каталоге с готовым bundle запрещено',
      overwrite ? `${overwrite.code}` : 'создание прошло — bundle был бы затёрт');
  say(loadVault(dir1).bundle.checksum === created.bundle.checksum,
      'прежний bundle не пострадал после отказа');

  // R4-03 (раунд 4): у сверки expectedKeys (AV-R2-02) был тест только на
  // ОТСУТСТВИЕ revault. Атаку же останавливает НЕСОВПАДЕНИЕ: подложенный bundle
  // несёт ПУБЛИЧНЫЕ main/pult владельца и свой revault (PoC — watcher.regtest,
  // R4-01). Эта ветка не проверялась ни тестом, ни мутантом.
  const ownKeys = { main: hex.encode(main.pub), pult: hex.encode(pult.pub), revault: hex.encode(revault.pub) };
  say(loadVault(dir1, { expectedKeys: ownKeys }).bound === true, 'R4-03: под своими тремя ключами — bound');
  let foreignRv = null;
  try { loadVault(dir1, { expectedKeys: { ...ownKeys, revault: hex.encode(generateRevaultKey().pub) } }); } catch (e) { foreignRv = e; }
  say(foreignRv instanceof VaultInvalid && foreignRv.code === 'NOT_OWNER',
      'R4-03: main/pult свои, revault чужой — NOT_OWNER', foreignRv && foreignRv.code);

  let domainErr = null;
  try {
    // Худший случай: атакующий снял метку пути и поставил «правильный» домен.
    // Поймать это может только фактическая сверка с деревом вывода.
    const { path: _hidden, ...fake } = deriveAuthKey(phrase, NETKEY, { index: 2 });
    await withSetupSigner(s4 => createVault({ ...common, dir: tmp('dom'), signer: s4,
      fund: makeFunder(0.3), revault: { ...fake, domain: DOMAIN.ISOLATED } }));
  } catch (e) { domainErr = e; }
  say(domainErr instanceof DomainError && domainErr.code === 'DERIVED_FROM_SEED',
      'сейф не собирается с revault-ключом, выводимым из фразы',
      domainErr ? `${domainErr.name}/${domainErr.code}` : 'собрался — правило домена не работает');

  // U-5 (REPORT_23): пополнение, сигналящее RBF, отвергается ещё до записи bundle.
  console.log('\n══ U-5: пополнение с RBF-сигналом ══\n');
  {
    const rbfFunder = async (address) => {
      const raw = await rpc('createrawtransaction', [[], [{ [address]: 0.1 }]]);
      const funded = await rpc('fundrawtransaction', [raw, { replaceable: true }], true);
      const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
      const dec = await rpc('decoderawtransaction', [signed.hex]);
      const vout = dec.vout.findIndex(o => o.scriptPubKey.address === address);
      return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
    };
    let err = null;
    try { await withSetupSigner(s => createVault({ ...common, dir: tmp('rbf'), signer: s, fund: rbfFunder })); }
    catch (e) { err = e; }
    say(err instanceof VaultInvalid && err.code === 'FUNDING_REPLACEABLE',
        'U-5: пополнение с RBF-сигналом отвергнуто — bumpfee не сможет сменить txid под предподписью',
        err ? `${err.code}` : 'ошибки не было');
  }

  // U-7 (REPORT_23): эфемерный ключ подписывает ровно один раз.
  // P-12 (предфинальный проход): `domainVerified` в bundle — это ЗАЯВЛЕНИЕ setup-а.
  // Сейф, собранный БЕЗ объявленных фраз (mnemonics: []), проходит проверку домена
  // вакуумно: сверять не с чем. Но revault в нём может быть выведен из фразы
  // владельца — тогда одна украденная фраза отдаёт и сейф, и «холодный» ключ.
  // loadVault с фразами обязан поймать это независимым пересчётом, а не верить полю.
  console.log('\n══ P-12: заявление domainVerified против пересчёта ══\n');
  {
    const { path: _p, ...derived } = deriveAuthKey(phrase, NETKEY, { index: 7 });
    const dirP = tmp('domainclaim');
    await withSetupSigner(s => createVault({ ...common, mnemonics: [], dir: dirP, signer: s,
      fund: makeFunder(0.2), revault: { ...derived, domain: DOMAIN.ISOLATED, keepPriv: true } }));
    const v0 = loadVault(dirP);
    say(v0.domainVerified === false, 'P-12: без фраз проверка не выполнена — domainVerified: false', `claim=${v0.domainClaim}`);
    let caught = null;
    try { loadVault(dirP, { mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 8 } }); } catch (e) { caught = e; }
    say(caught && caught.code === 'DOMAIN_CLAIM_FALSE',
        'P-12: с основной фразой ложная изоляция revault поймана', caught ? caught.code : 'НЕ ПОЙМАНА');
    // Контроль: честный сейф с фразами — пересчёт проходит, и это именно ПРОВЕРКА,
    // а не заявление. У этого сейфа revault от generateRevaultKey (без своей
    // фразы), поэтому сам bundle честно НЕ заявляет domainVerified — и разница
    // между «заявлено» и «проверено» видна прямо в полях: в этом и суть P-12.
    const vOk = loadVault(dir1, { mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 } });
    say(vOk.domainVerified === true && vOk.domainClaim === false,
        'P-12: честный сейф: пересчёт прошёл (проверено), заявления в bundle нет',
        `claim=${vOk.domainClaim}, проверено=${vOk.domainVerified}`);
    // И с запасной фразой из своей фразы заявление тоже есть, и оно сходится.
    {
      const { revaultFromMnemonic, generateRevaultMnemonic } = require('../../src/vault/keys/domains.js');
      const rvPhrase = generateRevaultMnemonic();
      const rv = Object.assign(revaultFromMnemonic(rvPhrase), { keepPriv: true });
      const dirQ = tmp('claimtrue');
      await withSetupSigner(s => createVault({ ...common, dir: dirQ, signer: s, fund: makeFunder(0.2), revault: rv }));
      const vq = loadVault(dirQ, { mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 } });
      say(vq.domainClaim === true && vq.domainVerified === true,
          'P-12: revault из своей фразы — заявление есть И пересчёт сходится',
          `claim=${vq.domainClaim}, проверено=${vq.domainVerified}`);
    }
  }

  console.log('\n══ U-7: одна подпись на эфемерный ключ ══\n');
  await withSetupSigner(async (s) => {
    const rv = generateRevaultKey();
    const tpl = (txid) => ({ netKey: NETKEY, level: LEVEL, mainPub: hex.encode(main.pub), pultPub: hex.encode(pult.pub),
      revaultPub: hex.encode(rv.pub), anchorPub: hex.encode(ANCHOR_KEY.pub),
      utxo: { txid, vout: 0, amount: '20000000' }, feeSats: '3000' });
    const a1 = await s.signTransition(tpl('ab'.repeat(32)));
    say(typeof a1.sig === 'string' && a1.sig.length === 128, 'первая подпись выдана');
    let err = null;
    try { await s.signTransition(tpl('cd'.repeat(32))); } catch (e) { err = e; }
    say(!!err && /уничтожен|одна подпись/.test(err.message), 'U-7: вторая подпись тем же ключом невозможна — ключ стёрт после первой', err ? err.message : 'подпись выдана!');
  });

  // U-14 (REPORT_23): два createVault в один каталог — второй получает DIR_BUSY, на диске bundle первого.
  console.log('\n══ U-14: гонка двух createVault ══\n');
  {
    const dirR = tmp('race');
    const slowFund = (tag) => async (address) => { await new Promise(r => setTimeout(r, 300)); return { txid: tag.repeat(32), vout: 0, amount: 50_000_000n, raw: null }; };
    const r2 = await Promise.allSettled([
      withSetupSigner(s => createVault({ ...common, revault: Object.assign(generateRevaultKey(), { keepPriv: true }), dir: dirR, signer: s, fund: slowFund('aa') })),
      withSetupSigner(s => createVault({ ...common, revault: Object.assign(generateRevaultKey(), { keepPriv: true }), dir: dirR, signer: s, fund: slowFund('bb') })),
    ]);
    const codes = r2.map(x => x.status === 'fulfilled' ? 'OK' : x.reason.code);
    say(codes.filter(c => c === 'OK').length === 1 && codes.includes('DIR_BUSY'), 'U-14: один создал, второй получил DIR_BUSY', codes.join(','));
    const winner = r2.find(x => x.status === 'fulfilled').value;
    say(JSON.parse(fs.readFileSync(path.join(dirR, BUNDLE))).funding.txid === winner.bundle.funding.txid, 'U-14: на диске bundle именно победителя');
    say(!fs.existsSync(path.join(dirR, 'LOCK')), 'U-14: замок снят после завершения');
  }

  // R-1 (REPORT_24, перепроверка U-14): замок убитого процесса не должен держать каталог навсегда;
  // замок ЖИВОГО процесса — должен.
  console.log('\n══ R-1: мёртвый и живой замок ══\n');
  {
    const { spawnSync } = require('child_process');
    const deadPid = spawnSync('true').pid;                    // процесс уже завершился
    const mk = () => Object.assign(generateRevaultKey(), { keepPriv: true });
    const dirD = tmp('deadlock');
    fs.writeFileSync(path.join(dirD, 'LOCK'), `${deadPid}\n0`);
    const vD = await withSetupSigner(s => createVault({ ...common, revault: mk(), dir: dirD, signer: s, fund: makeFunder(0.1) }));
    say(vD.bundle && !fs.existsSync(path.join(dirD, 'LOCK')), 'R-1: замок мёртвого pid перехвачен, сейф создан, замок снят');
    const dirG = tmp('garbagelock');
    fs.writeFileSync(path.join(dirG, 'LOCK'), 'мусор');
    const vG = await withSetupSigner(s => createVault({ ...common, revault: mk(), dir: dirG, signer: s, fund: makeFunder(0.1) }));
    say(!!vG.bundle, 'R-1: замок без pid считается мёртвым');
    const dirL = tmp('livelock');
    fs.writeFileSync(path.join(dirL, 'LOCK'), `${process.pid}\n0`);     // мы сами живы
    let eL = null;
    try { await withSetupSigner(s => createVault({ ...common, revault: mk(), dir: dirL, signer: s, fund: makeFunder(0.1) })); } catch (e) { eL = e; }
    say(eL instanceof VaultInvalid && eL.code === 'DIR_BUSY', 'R-1: замок живого процесса по-прежнему держит каталог', eL ? `${eL.code}: ${eL.message}` : 'создан!');
    say(fs.existsSync(path.join(dirL, 'LOCK')), 'R-1: чужой живой замок не тронут');
  }

  // U-17 (REPORT_23): после предподписания цепочки revault.priv стёрт из памяти.
  console.log('\n══ U-17: revault в холод после setup ══\n');
  {
    const cold = generateRevaultKey();                        // без keepPriv
    const dirC = tmp('cold');
    await withSetupSigner(async () => {});                    // прогрев
    const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
    await withSetupSigners(2, ss => createVault({ ...common, revault: cold, dir: dirC, signers: ss, chainDepth: 1, fund: makeFunder(0.2) }));
    say(cold.priv === null && cold.spent === true, 'U-17: revault.priv обнулён после записи bundle', `spent=${cold.spent}`);
    say(loadVault(dirC).state === 'READY', 'bundle при этом валиден: отмены подписаны до стирания');
    // R-2: если createVault упал ПОСЛЕ подписания, ключ обязан остаться — иначе повторить нечем.
    const cold2 = generateRevaultKey();
    let crashed = null;
    try { await withSetupSigners(2, ss => createVault({ ...common, revault: cold2, dir: tmp('cold2'), signers: ss, chainDepth: 1, fund: makeFunder(0.2), crashAt: 'before_write' })); }
    catch (e) { crashed = e; }
    say(crashed && crashed.code === 'CRASH_BEFORE_WRITE' && cold2.priv !== null && !cold2.spent,
        'R-2: сбой после подписания, но до записи — revault.priv НЕ стёрт, можно повторить', `priv=${cold2.priv ? 'есть' : 'нет'}`);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
