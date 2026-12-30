// C-01: доказательство на живом regtest.
//
// Проверяется не «в коде нет прямого пути», а «узел не принимает ни одной
// произвольной траты VAULT UTXO у атакующего с main+pult».
// Каждое утверждение — ответ узла, а не наше мнение о коде.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { buildVaultState, buildUnvaultState, NUMS } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultTransition, buildUnvaultSpend, TxError } = require('../../src/vault/covenant/transitions.js');
const { parseTx, parseLeaf } = require('../../src/vault/tx_parser/parse.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

// Сеть выбирается снаружи: тот же attack suite гоняется и на Bitcoin, и на
// Litecoin. Никаких отдельных «литкоиновых» проверок — проверки те же самые.
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const LEVEL  = process.env.AV_LEVEL || 'TEST_FAST';
const net = NETWORKS[NETKEY];
if (!net || !net.rpc) throw new Error(`у сети ${NETKEY} не задан rpc`);

// Адрес узла: AV_RPC_URL важнее карточки — его задаёт scripts/with_regtest.sh от
// выбранного порта. Без этого тест шёл на порт из карточки и при параллельном
// прогоне разговаривал с ЧУЖИМ узлом (найдено в раунде 7).
const RPC = process.env.AV_RPC_URL || net.rpc, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(w ? RPC + 'wallet/av' : RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json();
  if (j.error) throw new Error(`${m}: ${j.error.message}`);
  return j.result;
}

// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const say = (good, label, detail = '') => {
  good ? ok++ : fail++;
  console.log(`${good ? 'OK  ' : 'FAIL'} ${label}`);
  if (detail) console.log(`       ${detail}`);
};
// Единственный источник истины по приёму транзакции — ответ узла.
async function expectNode(label, raw, expect, why = '') {
  let r;
  try { [r] = await rpc('testmempoolaccept', [[raw]]); }
  catch (e) { return say(expect === 'reject', label, `узел: ${e.message}`); }
  const got = r.allowed ? 'accept' : 'reject';
  say(got === expect, label,
    `ожидали ${expect === 'accept' ? 'ПРИНЯТА' : 'ОТВЕРГНУТА'}, узел ответил ${r.allowed ? 'ПРИНЯТА' : 'ОТВЕРГНУТА'}` +
    (r['reject-reason'] ? `  причина: ${r['reject-reason']}` : '') + (why ? `\n       ${why}` : ''));
}

// Litecoin Core 0.21.4 отдаёт scriptPubKey.addresses[] — поле address появилось
// в Bitcoin Core 22. Читаем оба варианта, иначе тест «работает» только на BTC.
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;

const mkKey = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

// Попытка атакующего: он строит СВОЁ дерево с нужным ему листом и предъявляет
// его как свидетель к реальному выходу сейфа. Так выглядит любая попытка
// «дописать себе путь» задним числом.
function forgedSpend({ realScript, realAmount, utxo, leafOps, signers, toScript, sendAmount, sequence = 0xfffffffd }) {
  const leaf = btc.Script.encode(leafOps);
  const fake = btc.p2tr(NUMS, [{ script: leaf, leafVersion: 0xc0 }], net, true);
  const cb = btc.TaprootControlBlock.encode(fake.tapLeafScript[0][0]);
  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
                witnessUtxo: { script: realScript, amount: realAmount }, sequence });
  tx.addOutput({ script: toScript, amount: sendAmount });
  const msg = tx.preimageWitnessV1(0, [realScript], btc.SigHash.DEFAULT, [realAmount], undefined, leaf, 0xc0);
  const sigs = signers.map(s => schnorr.sign(msg, s.priv, randomBytes(32)));
  tx.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cb] });
  return hex.encode(tx.extract());
}

(async () => {
  console.log(`══ SETUP: ${net.name} (${NETKEY}), уровень ${LEVEL} ══\n`);

  // Долгоживущие ключи. По условию теста ОБА в руках атакующего.
  const main = mkKey(), pult = mkKey();
  // Отдельный домен доверия: hardware/watchtower. Не выводится из seed.
  const revault = mkKey();
  // Эфемерный ключ авторизации перехода. Живёт только внутри setup.
  let ephemeral = mkKey();

  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: LEVEL, anchorPub: ANCHOR_KEY.pub });
  const V = buildVaultState({ unvaultAuthPub: ephemeral.pub, netKey: NETKEY });

  console.log(`VAULT   ${V.p.address}`);
  console.log(`UNVAULT ${U.p.address}   N=${U.N} блоков, P=${U.P} блоков\n`);

  // Дерево VAULT содержит РОВНО один лист, и это лист эфемерного ключа.
  const vaultLeaves = Object.keys(V.scripts);
  say(vaultLeaves.length === 1 && parseLeaf(V.scripts.leafU).keys[0] === hex.encode(ephemeral.pub),
      'у VAULT ровно один лист, и это <unvault_auth> CHECKSIG',
      `листьев: ${vaultLeaves.length}; прямого пути main+pult в дереве нет`);

  // ── Шаг 1. Пополнение строим, но НЕ публикуем ──
  const userAddr = await rpc('getnewaddress', [], true);
  const rawFund = await rpc('createrawtransaction', [[], [{ [V.p.address]: 1.0 }]]);
  const funded = await rpc('fundrawtransaction', [rawFund], true);
  const signedFund = await rpc('signrawtransactionwithwallet', [funded.hex], true);
  const decFund = await rpc('decoderawtransaction', [signedFund.hex]);
  const vout = decFund.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
  const vaultUtxo = { txid: decFund.txid, vout, amount: BigInt(Math.round(decFund.vout[vout].value * 1e8)) };
  say(true, 'пополнение подписано, но НЕ отправлено', `будущий VAULT UTXO: ${vaultUtxo.txid}:${vout}`);

  // ── Шаг 2. Предподписываем единственный разрешённый переход ──
  const unvaultTx = buildUnvaultTransition({ vaultState: V, unvaultState: U, utxo: vaultUtxo,
                                             feeSats: 1000n, ephemeralPriv: ephemeral.priv });
  say(true, 'UNVAULT-переход предподписан', `перенос ${unvaultTx.carried} сат, комиссия ${unvaultTx.fee}, якорь ${unvaultTx.anchor}`);

  // Контрольный экземпляр для Model B: подписан ДО уничтожения ключа.
  const modelB = buildUnvaultTransition({ vaultState: V, unvaultState: U, utxo: vaultUtxo,
                                          feeSats: 2000n, ephemeralPriv: ephemeral.priv });

  // ── Шаг 3. Эфемерный ключ выводится из домена доверия ──
  const ephemeralPubCopy = ephemeral.pub;
  ephemeral.priv.fill(0); ephemeral = null;
  say(true, 'эфемерный ключ уничтожен',
      'с этого момента множество валидных трат VAULT UTXO зафиксировано');

  // ── Шаг 4. Только теперь публикуем пополнение ──
  await rpc('sendrawtransaction', [signedFund.hex]);
  await rpc('generatetoaddress', [1, userAddr], true);
  say(true, 'пополнение подтверждено', `сейф пополнен на ${Number(vaultUtxo.amount) / 1e8} BTC`);

  console.log('\n══ MODEL A: атакующий владеет main + pult ══\n');

  const attackerAddr = await rpc('getnewaddress', [], true);
  const attackerScript = btc.OutScript.encode(btc.Address(net).decode(attackerAddr));
  const stealAmount = vaultUtxo.amount - 1000n;

  await expectNode('прямая кража main+pult из VAULT',
    forgedSpend({ realScript: V.p.script, realAmount: vaultUtxo.amount, utxo: vaultUtxo,
      leafOps: [main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG'],
      signers: [main, pult], toScript: attackerScript, sendAmount: stealAmount }),
    'reject', 'лист, которого нет в дереве, не проходит проверку control block');

  await expectNode('кража одним main из VAULT',
    forgedSpend({ realScript: V.p.script, realAmount: vaultUtxo.amount, utxo: vaultUtxo,
      leafOps: [main.pub, 'CHECKSIG'], signers: [main], toScript: attackerScript, sendAmount: stealAmount }),
    'reject');

  await expectNode('кража одним pult из VAULT',
    forgedSpend({ realScript: V.p.script, realAmount: vaultUtxo.amount, utxo: vaultUtxo,
      leafOps: [pult.pub, 'CHECKSIG'], signers: [pult], toScript: attackerScript, sendAmount: stealAmount }),
    'reject');

  // Подмена получателя в уже подписанном переходе: подпись коммитится к выходам.
  const tampered = (() => {
    const t = btc.Transaction.fromRaw(hex.decode(unvaultTx.raw), { allowUnknownOutputs: true });
    const raw = hex.decode(unvaultTx.raw);
    // грубая подмена: пересобираем транзакцию с другим выходом, свидетель оставляем старый
    const t2 = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    const i0 = t.getInput(0);
    t2.addInput({ txid: i0.txid, index: i0.index,
                  witnessUtxo: { script: V.p.script, amount: vaultUtxo.amount }, sequence: i0.sequence });
    t2.addOutput({ script: attackerScript, amount: unvaultTx.carried });
    t2.updateInput(0, { finalScriptWitness: i0.finalScriptWitness });
    return hex.encode(t2.extract());
  })();
  await expectNode('подмена получателя в предподписанном UNVAULT',
    tampered, 'reject', 'подпись коммитится к выходам — изменить их нельзя');

  // Попытка потратить key path. Внутренний ключ — NUMS, приватного ключа к нему
  // не существует ни у кого, поэтому подпись заведомо не сойдётся.
  const keyPathTry = (() => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(vaultUtxo.txid), index: vaultUtxo.vout,
                 witnessUtxo: { script: V.p.script, amount: vaultUtxo.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: attackerScript, amount: stealAmount });
    const msg = t.preimageWitnessV1(0, [V.p.script], btc.SigHash.DEFAULT, [vaultUtxo.amount]);
    t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, main.priv, randomBytes(32))] });
    return hex.encode(t.extract());
  })();
  await expectNode('трата по key path (внутренний ключ NUMS)', keyPathTry, 'reject',
    'к NUMS приватного ключа не знает никто — key path непотратим по построению');

  // Настоящий лист, настоящий control block, но подпись НЕ того ключа.
  const wrongSigner = (() => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(vaultUtxo.txid), index: vaultUtxo.vout,
                 witnessUtxo: { script: V.p.script, amount: vaultUtxo.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: attackerScript, amount: stealAmount });
    const leaf = V.scripts.leafU;
    const cb = btc.TaprootControlBlock.encode(V.p.tapLeafScript[0][0]);
    const msg = t.preimageWitnessV1(0, [V.p.script], btc.SigHash.DEFAULT, [vaultUtxo.amount], undefined, leaf, 0xc0);
    t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, main.priv, randomBytes(32)), leaf, cb] });
    return hex.encode(t.extract());
  })();
  await expectNode('настоящий лист VAULT, но подпись main вместо эфемерного ключа',
    wrongSigner, 'reject', 'дерево верное — не хватает именно того ключа, которого больше нет');

  await expectNode('единственный разрешённый переход — предподписанный UNVAULT',
    unvaultTx.raw, 'accept',
    'атакующий может ОПУБЛИКОВАТЬ его, но не может построить другой');

  console.log('\n══ MODEL B: граница модели (setup скомпрометирован) ══\n');
  await expectNode('второй, ДРУГОЙ переход, подписанный до уничтожения ключа, тоже валиден',
    modelB.raw, 'accept',
    'ИМЕННО ЭТО и есть граница Model B: пока эфемерный ключ жив, в setup-домене\n' +
    '       подписывается ЛЮБОЙ переход, и узел его принимает. Никакой защиты здесь нет.\n' +
    '       Гарантия Model A возникает не от кода, а от того, что ключ ушёл из домена\n' +
    '       доверия. JavaScript-затирание буфера этого НЕ гарантирует — нужен\n' +
    '       изолированный процесс или аппаратная граница.');
  say(modelB.raw !== unvaultTx.raw, 'два разных валидных перехода на один и тот же VAULT UTXO',
    'подтверждает: в Model B множество трат не зафиксировано');

  // ── Публикуем переход ──
  await rpc('sendrawtransaction', [unvaultTx.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  const unvaultUtxo = { txid: unvaultTx.txid, vout: 0, amount: unvaultTx.carried };
  say(true, 'UNVAULT опубликован и подтверждён', `${unvaultUtxo.txid}:0 на ${unvaultUtxo.amount} сат`);

  console.log('\n══ UNVAULT: окно реакции ══\n');

  const spend = (path, keys, conf, feeSats = 1000n, dest = attackerAddr) =>
    buildUnvaultSpend({ unvaultState: U, path, utxo: { ...unvaultUtxo, confirmations: conf },
                        toAddress: dest, sendAmount: 'all', feeSats, keys, network: net });

  // conf передаём завышенным намеренно: проверяем отказ УЗЛА, а не наш предполёт.
  const normalEarly = spend('normal', { main, pult }, U.N);
  const lossEarly   = spend('deviceLoss', { main }, U.P);
  const cancelNow   = spend('cancel', { revault }, 0, 1000n, userAddr);

  await expectNode(`normal (Leaf A) при 1 подтверждении из ${U.N}`, normalEarly.raw, 'reject');
  await expectNode(`deviceLoss (Leaf C) при 1 подтверждении из ${U.P}`, lossEarly.raw, 'reject');
  await expectNode('CANCEL (Leaf B) доступен НЕМЕДЛЕННО', cancelNow.raw, 'accept',
    'вот оно окно реакции: у атакующего трата ещё невалидна, у владельца CANCEL уже валиден');

  // Предполётная проверка построителя — отдельное утверждение.
  let preflight = null;
  try { spend('normal', { main, pult }, 1); } catch (e) { preflight = e; }
  say(preflight instanceof TxError && preflight.code === 'IMMATURE',
      'построитель сам отказывает до подписи при нехватке подтверждений',
      preflight ? `${preflight.code}: ${preflight.message}` : 'отказа не было');

  // ── Догоняем N ──
  await rpc('generatetoaddress', [U.N - 1, userAddr], true);
  await expectNode(`normal (Leaf A) после ${U.N} подтверждений`, spend('normal', { main, pult }, U.N).raw, 'accept');
  await expectNode(`deviceLoss (Leaf C) всё ещё рано (нужно ${U.P})`, spend('deviceLoss', { main }, U.P).raw, 'reject',
    'P > N подтверждено узлом: путь «только main» ждёт заметно дольше');
  await expectNode('CANCEL всё ещё доступен', spend('cancel', { revault }, 0, 1000n, userAddr).raw, 'accept');

  // ── Догоняем P ──
  await rpc('generatetoaddress', [U.P - U.N, userAddr], true);
  await expectNode(`deviceLoss (Leaf C) после ${U.P} подтверждений`, spend('deviceLoss', { main }, U.P).raw, 'accept',
    'ПУЛЬТ потерян — владелец забирает средства одним main');
  await expectNode('CANCEL доступен и здесь, весь период P',
    spend('cancel', { revault }, 0, 1000n, userAddr).raw, 'accept');

  console.log('\n══ CANCEL против кражи ══\n');
  const theft = spend('deviceLoss', { main }, U.P);
  const cancel = spend('cancel', { revault }, 0, 1200n, userAddr);
  await rpc('sendrawtransaction', [cancel.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  say(true, 'владелец опубликовал CANCEL и он подтверждён', `${cancel.txid}`);
  await expectNode('после CANCEL трата атакующего невозможна', theft.raw, 'reject',
    'вход уже потрачен — гонки нет, потому что у владельца было окно в P блоков');

  console.log('\n══ Артефактные проверки (§11) ══\n');
  const pUn = parseTx(unvaultTx.raw, [vaultUtxo.amount]);
  say(pUn.version === 2, 'версия транзакции перехода = 2', `версия ${pUn.version}`);
  say(pUn.fee === unvaultTx.fee, 'комиссия сходится по суммам входов и выходов',
      `по байтам ${pUn.fee}, заявлено ${unvaultTx.fee}`);
  const pNorm = parseTx(spend('normal', { main, pult }, U.N).raw, [unvaultUtxo.amount]);
  const csvA = parseLeaf(U.scripts.leafA).csv;
  say(pNorm.inputs[0].sequence === csvA, 'nSequence равен CSV, прочитанному ИЗ БАЙТОВ скрипта',
      `в скрипте ${csvA}, в транзакции ${pNorm.inputs[0].sequence}`);
  const pCancel = parseTx(cancel.raw, [unvaultUtxo.amount]);
  say((pCancel.inputs[0].sequence & 0x80000000) !== 0, 'у CANCEL относительный таймлок отключён (бит 31)',
      `sequence 0x${pCancel.inputs[0].sequence.toString(16)}`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
