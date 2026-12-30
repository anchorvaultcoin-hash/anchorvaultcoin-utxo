// N-04: адрес VAULT одноразовый.
//
// Тест доказывает ДВЕ вещи:
//   1. опасность реальна — второй депозит на тот же адрес потратить нельзя ничем;
//   2. она обнаруживается — аудит находит посторонний выход и говорит об этом прямо.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'); const path = require('path'); const os = require('os');
const { withSetupSigner } = require('../../src/vault/signer/setup_signer.js');
const { createVault, loadVault, auditVaultUtxos, depositAddress, VaultInvalid } =
  require('../../src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();

const NETKEY = 'btc-regtest', net = NETWORKS[NETKEY];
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
async function expectNode(label, raw, expect, why = '') {
  let r; try { [r] = await rpc('testmempoolaccept', [[raw]]); }
  catch (e) { return say(expect === 'reject', label, `узел: ${e.message}`); }
  const got = r.allowed ? 'accept' : 'reject';
  say(got === expect, label, `узел: ${r.allowed ? 'ПРИНЯТА' : 'ОТВЕРГНУТА'}` +
      (r['reject-reason'] ? `  причина: ${r['reject-reason']}` : '') + (why ? `\n       ${why}` : ''));
}

(async () => {
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 });
  const pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-oneshot-'));

  const makeFunder = amt => async (address) => {
    const raw = await rpc('createrawtransaction', [[], [{ [address]: amt }]]);
    const funded = await rpc('fundrawtransaction', [raw, { replaceable: false }], true);
    const signed = await rpc('signrawtransactionwithwallet', [funded.hex], true);
    const dec = await rpc('decoderawtransaction', [signed.hex]);
    const vout = dec.vout.findIndex(o => o.scriptPubKey.address === address);
    return { txid: dec.txid, vout, amount: BigInt(Math.round(dec.vout[vout].value * 1e8)), raw: signed.hex };
  };

  const created = await withSetupSigner(s => createVault({ anchorPub: ANCHOR_KEY.pub,
    dir, netKey: NETKEY, level: 'TEST_FAST', mainPub: main.pub, pultPub: pult.pub,
    revault, mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 3 },
    signer: s, fund: makeFunder(1.0) }));

  const addr = created.vault.p.address;
  const userAddr = await rpc('getnewaddress', [], true);
  await rpc('sendrawtransaction', [created.bundle.funding.raw]);
  await rpc('generatetoaddress', [1, userAddr], true);
  say(true, 'сейф создан и пополнен штатно', addr);

  // Аудит до ошибки: всё чисто.
  const scan1 = await rpc('scantxoutset', ['start', [{ desc: `addr(${addr})` }]]);
  const utxos1 = scan1.unspents.map(u => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) }));
  const a1 = auditVaultUtxos(dir, utxos1);
  say(a1.safe && a1.expected.length === 1, 'аудит: один ожидаемый выход, посторонних нет');

  // Запрос адреса для повторного депозита должен быть отказан.
  const { hex } = require('@scure/base');
  const mine_keys = { main: hex.encode(main.pub), pult: hex.encode(pult.pub), revault: hex.encode(revault.pub) };
  let consumed = null;
  try { depositAddress(dir, { expectedKeys: mine_keys }); } catch (e) { consumed = e; }
  say(consumed instanceof VaultInvalid && consumed.code === 'ADDRESS_CONSUMED',
      'повторно выдать адрес для депозита нельзя', consumed ? consumed.code : 'адрес был выдан');
  // U-15: без сверки с ключами владельца адрес не выдаётся; чужие ключи — отказ NOT_OWNER.
  let unbound = null; try { depositAddress(dir); } catch (e) { unbound = e; }
  say(unbound && unbound.code === 'UNBOUND', 'U-15: адрес без expectedKeys не выдаётся', unbound && unbound.code);
  const { schnorr } = require('@noble/curves/secp256k1.js');
  const stranger = { main: hex.encode(schnorr.getPublicKey(Uint8Array.from(require('crypto').randomBytes(32)))), pult: mine_keys.pult, revault: mine_keys.revault };
  let notOwner = null; try { loadVault(dir, { expectedKeys: stranger }); } catch (e) { notOwner = e; }
  say(notOwner && notOwner.code === 'NOT_OWNER', 'U-15: bundle под чужими ключами отвергается как чужой сейф', notOwner && notOwner.code);
  say(loadVault(dir, { expectedKeys: mine_keys }).bound === true, 'U-15: под своими ключами — bound');
  // AV-R2-02: expectedKeys без revault — тоже NOT_OWNER, публичных main/pult
  // недостаточно, чтобы доказать происхождение bundle.
  let noRevault = null;
  try { loadVault(dir, { expectedKeys: { main: mine_keys.main, pult: mine_keys.pult } }); } catch (e) { noRevault = e; }
  say(noRevault && noRevault.code === 'NOT_OWNER', 'AV-R2-02: expectedKeys без revault отвергается', noRevault && noRevault.code);

  console.log('\n══ Что будет, если пользователь всё-таки пришлёт второй раз ══\n');
  const second = await rpc('sendtoaddress', [addr, 0.4], true);
  await rpc('generatetoaddress', [1, userAddr], true);
  const scan2 = await rpc('scantxoutset', ['start', [{ desc: `addr(${addr})` }]]);
  const utxos2 = scan2.unspents.map(u => ({ txid: u.txid, vout: u.vout, amount: BigInt(Math.round(u.amount * 1e8)) }));
  const a2 = auditVaultUtxos(dir, utxos2);
  say(!a2.safe && a2.orphans.length === 1, 'аудит нашёл посторонний выход', a2.warning);

  // Доказываем, что этот выход не тратится НИЧЕМ.
  const orphan = a2.orphans[0];
  const V = created.vault;
  const attackerScript = btc.OutScript.encode(btc.Address(net).decode(userAddr));
  const mkTry = (label, signer, useLeaf) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(orphan.txid), index: orphan.vout,
                 witnessUtxo: { script: V.p.script, amount: orphan.amount }, sequence: 0xfffffffd });
    t.addOutput({ script: attackerScript, amount: orphan.amount - 1000n });
    if (useLeaf) {
      const leaf = V.scripts.leafU;
      const cb = btc.TaprootControlBlock.encode(V.p.tapLeafScript[0][0]);
      const msg = t.preimageWitnessV1(0, [V.p.script], btc.SigHash.DEFAULT, [orphan.amount], undefined, leaf, 0xc0);
      t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, signer, randomBytes(32)), leaf, cb] });
    } else {
      const msg = t.preimageWitnessV1(0, [V.p.script], btc.SigHash.DEFAULT, [orphan.amount]);
      t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, signer, randomBytes(32))] });
    }
    return hex.encode(t.extract());
  };
  await expectNode('попытка потратить сироту ключом main (лист VAULT)', mkTry('main', main.priv, true), 'reject');
  await expectNode('попытка ключом pult', mkTry('pult', pult.priv, true), 'reject');
  await expectNode('попытка ключом revault', mkTry('revault', revault.priv, true), 'reject');
  await expectNode('попытка через key path', mkTry('keypath', main.priv, false), 'reject',
    'эфемерного ключа больше нет, key path непотратим — эти средства потеряны навсегда');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  console.log('ВЫВОД: адрес VAULT обязан быть одноразовым на уровне интерфейса.');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
