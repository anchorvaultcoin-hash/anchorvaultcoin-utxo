// PoC 3. Живой узел. Утверждения 1, 2, 6.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { buildVaultState, buildUnvaultState, NUMS } = require(R + '/src/vault/covenant/covenant.js');
const { buildUnvaultSpend } = require(R + '/src/vault/covenant/transitions.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { spawnSetupSigner } = require(R + '/src/vault/signer/setup_signer.js');
const { parseTx, parseLeaf } = require(R + '/src/vault/tx_parser/parse.js');
const fs = require('fs');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(method, params = [], wallet = null) {
  const r = await fetch('http://127.0.0.1:18443/' + (wallet ? 'wallet/' + wallet : ''), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const send = async raw => { try { return { ok: true, txid: await rpc('sendrawtransaction', [raw]) }; }
                            catch (e) { return { ok: false, err: e.message }; } };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const signer = await spawnSetupSigner();

  // Пополнение строится кошельком узла, но НЕ публикуется — как требует createVault.
  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.5 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d  = await rpc('decoderawtransaction', [sr.hex]);
    const v  = d.vout.find(o => o.scriptPubKey.address === address);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };

  const dir = '/tmp/av/vault1';
  fs.rmSync(dir, { recursive: true, force: true });
  const V = await createVault({ dir, netKey: NET, level: 'TEST_FAST',
    mainPub: main.pub, pultPub: pult.pub, revault, signer, fund, feeSats: 3000n });
  await signer.terminate();                       // эфемерный ключ уничтожен
  const vault = V.vault, U = V.unvault, total = BigInt(V.funding.amount);
  console.log('VAULT   ', vault.p.address);
  console.log('UNVAULT ', U.p.address, ` N=${U.N} P=${U.P}`);

  await send(V.funding.raw); await mine(1);
  console.log('пополнение подтверждено:', V.funding.txid + ':' + V.funding.vout, total.toString(), 'сат\n');

  // ── Утверждение 1: из VAULT нельзя построить произвольную трату по main+pult ──
  console.log('=== Утверждение 1: произвольная трата из VAULT по main+pult ===');
  console.log('листьев в дереве VAULT:', Object.keys(vault.scripts).length,
              '| ключ единственного листа:', parseLeaf(vault.scripts.leafU).keys[0].slice(0, 16) + '…');
  console.log('ключ main в дереве VAULT:', hex.encode(vault.p.script).includes(hex.encode(main.pub)) ? 'ЕСТЬ' : 'отсутствует');
  const attacker = btc.p2tr(K().pub, undefined, net, true).script;
  const mk = () => { const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(V.funding.txid), index: V.funding.vout,
                 witnessUtxo: { script: vault.p.script, amount: total }, sequence: 0xfffffffd });
    t.addOutput({ script: attacker, amount: total - 5000n }); return t; };

  // (а) key path — внутренний ключ NUMS
  let t1 = mk();
  t1.updateInput(0, { finalScriptWitness: [schnorr.sign(
    t1.preimageWitnessV1(0, [vault.p.script], btc.SigHash.DEFAULT, [total]), K().priv, randomBytes(32))] });
  console.log('  (а) key path случайным ключом      ->', (await send(hex.encode(t1.extract()))).err);

  // (б) script path: подсовываем свой лист main+pult с валидными подписями
  const fakeLeaf = btc.Script.encode([main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
  const fakeTree = btc.p2tr(NUMS, [{ script: fakeLeaf, leafVersion: 0xc0 }], net, true);
  const cbFake = btc.TaprootControlBlock.encode(fakeTree.tapLeafScript[0][0]);
  let t2 = mk();
  const m2 = t2.preimageWitnessV1(0, [vault.p.script], btc.SigHash.DEFAULT, [total], undefined, fakeLeaf, 0xc0);
  t2.updateInput(0, { finalScriptWitness: [schnorr.sign(m2, pult.priv, randomBytes(32)),
                                           schnorr.sign(m2, main.priv, randomBytes(32)), fakeLeaf, cbFake] });
  console.log('  (б) script path листом main+pult   ->', (await send(hex.encode(t2.extract()))).err);

  // ── Переход в UNVAULT ──
  const tr = parseTx(V.transition.raw, [total]);
  console.log('\nnSequence перехода:', '0x' + tr.inputs[0].sequence.toString(16),
              '| CSV в байтах leafU:', parseLeaf(vault.scripts.leafU).csv);
  const st = await send(V.transition.raw);
  console.log('переход опубликован:', st.ok ? st.txid : st.err);
  await mine(1);
  const uUtxo = { txid: V.transition.txid, vout: 0, amount: BigInt(V.transition.carried) };
  console.log('UNVAULT UTXO:', uUtxo.txid + ':0', uUtxo.amount.toString(), 'сат, подтверждений 1');

  // ── Утверждение 2: окно. Обычный вывод ещё нельзя, отмену уже можно ──
  console.log('\n=== Утверждение 2: окно отмены (подтверждений 1, N=' + U.N + ') ===');
  const dest = btc.p2tr(K().pub, undefined, net, true).address;
  const normal = buildUnvaultSpend({ unvaultState: U, path: 'normal',
    utxo: { ...uUtxo, confirmations: U.N },      // ЛОЖЬ построителю: проверяем сеть, а не его
    toAddress: dest, sendAmount: 'all', feeSats: 3000n, keys: { main, pult }, network: net });
  const pn = parseTx(normal.raw, [uUtxo.amount]);
  console.log('  normal:  nSequence =', pn.inputs[0].sequence, '| CSV в байтах leafA =', parseLeaf(U.scripts.leafA).csv);
  console.log('  normal -> узел:', (await send(normal.raw)).err || 'ПРИНЯТА (окна нет!)');

  const cancel = buildUnvaultSpend({ unvaultState: U, path: 'cancel',
    utxo: { ...uUtxo, confirmations: 1 }, toAddress: dest, sendAmount: 'all',
    feeSats: 3000n, keys: { revault }, network: net });
  const pc = parseTx(cancel.raw, [uUtxo.amount]);
  console.log('  cancel:  nSequence = 0x' + pc.inputs[0].sequence.toString(16),
              '| CSV в байтах leafB =', parseLeaf(U.scripts.leafB).csv);
  const cr = await send(cancel.raw);
  console.log('  cancel -> узел:', cr.ok ? 'ПРИНЯТА, txid ' + cr.txid : cr.err);
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e); process.exit(1); });
