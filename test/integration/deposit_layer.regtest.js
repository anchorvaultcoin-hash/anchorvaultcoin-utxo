// Отдельный слой адресов депозита (решение по итогам §7).
//
// Доказывается ровно то, чего бриф хотел от §6, но другим способом:
// ОДИН публикуемый адрес принимает много депозитов, и каждый депозит
// оказывается в СВОЁМ свежем сейфе со своим эфемерным ключом.
// BIP-352 при этом не изменён ни на байт — он живёт отдельным слоем.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'); const path = require('path'); const os = require('os');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const sp = require('../../src/bip352/silent_payments.js');
const { silentDepositLayer, derivedDepositLayer, fundFromDeposit } =
  require('../../src/vault/deposit/deposit_layer.js');
const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault, auditVaultUtxos } = require('../../src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
// Адрес узла: AV_RPC_URL важнее карточки — его задаёт scripts/with_regtest.sh от
// выбранного порта. Без этого тест шёл на порт из карточки и при параллельном
// прогоне разговаривал с ЧУЖИМ узлом (найдено в раунде 7).
const RPC = process.env.AV_RPC_URL || net.rpc, AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(w ? RPC + 'wallet/av' : RPC, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const addrOf = spk => spk.address || (spk.addresses && spk.addresses[0]) || null;
const tmpdir = t => fs.mkdtempSync(path.join(os.tmpdir(), `av-${t}-`));

// Плательщик со своим P2WPKH-выходом: нужен приватный ключ входа.
async function payer(userAddr) {
  const priv = Uint8Array.from(randomBytes(32));
  const pub = secp256k1.getPublicKey(priv, true);
  const pay = btc.p2wpkh(pub, net);
  const txid = await rpc('sendtoaddress', [pay.address, 1.0], true);
  await rpc('generatetoaddress', [1, userAddr], true);
  const dec = await rpc('getrawtransaction', [txid, true]);
  const vout = dec.vout.findIndex(o => addrOf(o.scriptPubKey) === pay.address);
  return { priv, pub, pay, txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)) };
}

// Платёж на silent payment адрес: выход считает сам плательщик по BIP-352.
async function payToSilent(input, spAddress, userAddr) {
  const vin = [{ txid: input.txid, vout: input.vout, scriptSig: '', txinwitness: '',
                 prevout: { scriptPubKey: { hex: hex.encode(input.pay.script) } },
                 private_key: hex.encode(input.priv) }];
  const made = sp.createOutputs({ vin, recipients: [spAddress] });
  const outScript = btc.OutScript.encode({ type: 'tr', pubkey: hex.decode(made.outputs[0]) });
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(input.txid), index: input.vout,
                witnessUtxo: { script: input.pay.script, amount: input.amount }, sequence: 0xfffffffd });
  tx.addOutput({ script: outScript, amount: input.amount - 1000n });
  tx.signIdx(input.priv, 0); tx.finalize();
  const txid = await rpc('sendrawtransaction', [hex.encode(tx.extract())]);
  await rpc('generatetoaddress', [1, userAddr], true);
  return txid;
}

// Транзакция в виде, пригодном для сканирования: входы с prevout, выходы P2TR.
async function txForScan(txid) {
  const dec = await rpc('getrawtransaction', [txid, true]);
  const vin = [];
  for (const v of dec.vin) {
    const prev = await rpc('getrawtransaction', [v.txid, true]);
    vin.push({ txid: v.txid, vout: v.vout, scriptSig: v.scriptSig, txinwitness: v.txinwitness,
               prevout: { scriptPubKey: { hex: prev.vout[v.vout].scriptPubKey.hex } } });
  }
  const outputs = dec.vout.filter(o => o.scriptPubKey.hex.startsWith('5120'))
                          .map(o => o.scriptPubKey.hex.slice(4));
  return { vin, outputs, dec };
}

(async () => {
  const userAddr = await rpc('getnewaddress', [], true);
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const common = { netKey: NETKEY, level: 'TEST_FAST', mainPub: main.pub, pultPub: pult.pub,
                   revault, mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 2 }, anchorPub: ANCHOR_KEY.pub };

  // Слой адресов: один статический адрес, публикуемый навсегда.
  // P-14: сырые ключи — осознанный режим, признаётся явно.
  const layer = silentDepositLayer({ scanPriv: hex.encode(randomBytes(32)),
                                     spendPriv: hex.encode(randomBytes(32)), netKey: NETKEY,
                                     allowUnverifiedKeys: true });
  console.log(`публикуемый адрес депозита (не меняется никогда):\n  ${layer.address}\n`);

  const vaults = [];
  for (const nth of [1, 2]) {
    console.log(`══ Депозит №${nth} на ТОТ ЖЕ адрес ══\n`);
    const p = await payer(userAddr);
    const payTxid = await payToSilent(p, layer.address, userAddr);
    const scanned = await txForScan(payTxid);
    const found = layer.scanTx(scanned);
    say(found.length === 1, `депозит №${nth} обнаружен сканированием`,
        `выход ${hex.encode(found[0].pub).slice(0, 24)}…`);

    // КОНТРАКТ API (мутант M20). Наружу отдаётся приватный ключ найденного
    // выхода. schnorr правит чётность сам, поэтому подпись сойдётся в любом
    // случае — но ключ уходит в ПУЛЬТ и может попасть в стороннюю библиотеку,
    // которая чётность НЕ правит. Значит, отдавать надо канонический вид:
    // тот, у которого точка имеет чётный Y. Это свойство самого значения,
    // а не побочный эффект подписи, и проверять его надо отдельно.
    const dPoint = secp256k1.Point.fromBytes(secp256k1.getPublicKey(found[0].priv, true));
    say(dPoint.hasEvenY(), `депозит №${nth}: отданный приватный ключ в каноническом виде (чётный Y)`,
        'иначе сторонний подписант key path дал бы неверную подпись');
    say(hex.encode(schnorr.getPublicKey(found[0].priv)) === hex.encode(found[0].pub),
        `депозит №${nth}: ключ соответствует найденному выходу`);

    const dec = await rpc('getrawtransaction', [payTxid, true]);
    const vout = dec.vout.findIndex(o => o.scriptPubKey.hex === hex.encode(found[0].script));
    const deposit = { txid: payTxid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)),
                      script: found[0].script, priv: found[0].priv };

    // ЧЕСТНО: пока средства здесь, они под ОДНИМ ключом — сейфа ещё нет.
    say(hex.encode(deposit.script).startsWith('5120'),
        `депозит №${nth} лежит под одним ключом — это ещё НЕ сейф`,
        `держатель: ${layer.custodyKey.holder}`);

    // Замечание 6. Показываем риск, а не описываем его: пока депозит не
    // переведён, компрометация ключа слоя = кража. Ожидаемый результат — ДА.
    if (nth === 1) {
      const thiefAddr = await rpc('getnewaddress', [], true);
      const t = new btc.Transaction({ allowUnknownOutputs: true });
      t.addInput({ txid: hex.decode(deposit.txid), index: deposit.vout,
                   witnessUtxo: { script: deposit.script, amount: deposit.amount }, sequence: 0xfffffffd });
      t.addOutputAddress(thiefAddr, deposit.amount - 1000n, net);
      const msg = t.preimageWitnessV1(0, [deposit.script], btc.SigHash.DEFAULT, [deposit.amount]);
      t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, deposit.priv, randomBytes(32))] });
      const [steal] = await rpc('testmempoolaccept', [[hex.encode(t.extract())]]);
      say(!!steal.allowed,
          'РИСК ПОДТВЕРЖДЁН: непереведённый депозит крадётся одним ключом слоя',
          'ожидаемый результат ДА. Сейф здесь ещё не защищает — он начинается\n' +
          '       с перевода. Сузить окно можно автопереводом при первом подтверждении,\n' +
          '       устранить нельзя: outpoint будущего депозита заранее не существует.');
    }

    // Свежий сейф; перевод депозита в него — это и есть его пополнение.
    const dir = tmpdir(`dep${nth}`);
    const created = await withSetupSigners(2, ss => createVault({
      ...common, dir, signers: ss, chainDepth: 1,
      fund: fundFromDeposit({ deposit, netKey: NETKEY, feeSats: 1000n }) }));

    await rpc('sendrawtransaction', [created.bundle.funding.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);
    const scan = await rpc('scantxoutset', ['start', [{ desc: `addr(${created.vault.p.address})` }]]);
    say(scan.unspents.length === 1, `депозит №${nth} помещён в свежий сейф`,
        `${created.vault.p.address} ← ${scan.unspents[0] ? scan.unspents[0].amount : '—'} BTC`);

    const audit = auditVaultUtxos(dir, scan.unspents.map(u =>
      ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) })));
    say(audit.safe && audit.expected.length === 1, `сейф №${nth}: аудит чист`, 'посторонних выходов нет');
    say(loadVault(dir).state === 'READY', `сейф №${nth}: bundle READY, цепочка отмен проверена`);
    vaults.push(created.vault.p.address);
  }

  console.log('══ Итог по слою адресов ══\n');
  say(vaults[0] !== vaults[1], 'два депозита на ОДИН адрес легли в РАЗНЫЕ сейфы',
      `${vaults[0].slice(0, 22)}…\n       ${vaults[1].slice(0, 22)}…`);

  // Альтернативный слой без BIP-352: просто свежий адрес на каждый депозит.
  const depositPhrase = generateMnemonic(wordlist, 256);
  const dl = derivedDepositLayer({ mnemonic: depositPhrase, netKey: NETKEY, vaultMnemonics: [phrase] });
  say(dl.addressAt(0) !== dl.addressAt(1), 'детерминированный слой выдаёт разные адреса',
      `#0 ${dl.addressAt(0).slice(0, 22)}…  #1 ${dl.addressAt(1).slice(0, 22)}…`);

  let shared = null;
  try { derivedDepositLayer({ mnemonic: phrase, netKey: NETKEY, vaultMnemonics: [phrase] }); }
  catch (e) { shared = e; }
  say(shared && shared.code === 'SHARED_SEED',
      'слой депозита нельзя завести на фразе ключей сейфа',
      shared ? shared.code : 'слой собрался — общий секрет прошёл бы незамеченным');

  // ── РЕГРЕССИЯ B-1 (мутант M17) ──────────────────────────────────────────
  // Раньше проверялось только то, что слой ВЫДАЁТ разные адреса. Сам вход в
  // сейф с такого адреса не проверялся ни разу — а именно там жила находка
  // B-1: выход BIP-86 подписывался нетвикнутым ключом, и перевод в сейф не
  // проходил. Мутационный прогон это и показал: убрать тапвик можно было, и
  // весь набор оставался зелёным.
  console.log('\n══ Вход в сейф с адреса BIP-86 (регрессия B-1) ══\n');
  {
    const d0 = dl.at(0);
    const dTxid = await rpc('sendtoaddress', [d0.address, 0.4], true);
    await rpc('generatetoaddress', [1, userAddr], true);
    const dDec = await rpc('getrawtransaction', [dTxid, true]);
    const dVout = dDec.vout.findIndex(o => addrOf(o.scriptPubKey) === d0.address);
    say(dVout >= 0, 'депозит пришёл на адрес BIP-86 слоя', `${d0.address.slice(0, 24)}… путь ${d0.path}`);
    const deposit = { txid: dTxid, vout: dVout, script: d0.script, priv: d0.priv,
                      amount: BigInt(Math.round(dDec.vout[dVout].value * 1e8)) };

    const dir = tmpdir('dep-bip86');
    const created = await withSetupSigners(2, ss => createVault({
      ...common, dir, signers: ss, chainDepth: 1,
      fund: fundFromDeposit({ deposit, netKey: NETKEY, feeSats: 1000n }) }));
    // Узел — независимый арбитр: если бы тапвик не применялся, подпись бы не
    // сошлась и транзакция сюда не прошла бы вовсе.
    const [chk] = await rpc('testmempoolaccept', [[created.bundle.funding.raw]]);
    say(!!chk.allowed, 'перевод депозита BIP-86 в сейф принят узлом',
        chk.allowed ? 'подпись сошлась: тапвик BIP-341 применён' : (chk['reject-reason'] || ''));
    await rpc('sendrawtransaction', [created.bundle.funding.raw]);
    await rpc('generatetoaddress', [1, userAddr], true);
    const sc = await rpc('scantxoutset', ['start', [{ desc: `addr(${created.vault.p.address})` }]]);
    say(sc.unspents.length === 1, 'средства с адреса BIP-86 лежат в сейфе',
        `${created.vault.p.address.slice(0, 24)}… ← ${sc.unspents[0] ? sc.unspents[0].amount : '—'}`);
    say(loadVault(dir).state === 'READY', 'bundle этого сейфа READY');
  }

  console.log('\n  BIP-352 не изменён ни на байт: он работает как отдельный слой адресов.');
  console.log('  Сейф остаётся одноразовым по построению — это свойство предподписанного');
  console.log('  перехода, а не формата адреса.');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
