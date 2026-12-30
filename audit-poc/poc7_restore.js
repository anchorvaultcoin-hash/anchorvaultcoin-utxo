// PoC 7. Утверждения 8 (восстановление через Core), 11 (одноразовый адрес), 2 (зрелый вывод).
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { createVault, depositAddress, auditVaultUtxos } = require(R + '/src/vault/covenant/lifecycle.js');
const { buildUnvaultSpend } = require(R + '/src/vault/covenant/transitions.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { spawnSetupSigner } = require(R + '/src/vault/signer/setup_signer.js');

const NET = 'btc-regtest', net = NETWORKS[NET];
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch('http://127.0.0.1:18443/' + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const send = async raw => { try { return { ok: true, txid: await rpc('sendrawtransaction', [raw]) }; }
                            catch (e) { return { ok: false, err: e.message }; } };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault5'; fs.rmSync(dir, { recursive: true, force: true });
  const fund = async (address) => {
    const r0 = await rpc('createrawtransaction', [[], [{ [address]: 0.3 }]]);
    const fr = await rpc('fundrawtransaction', [r0, { fee_rate: 10, replaceable: false }], 'av');
    const sr = await rpc('signrawtransactionwithwallet', [fr.hex], 'av');
    const d = await rpc('decoderawtransaction', [sr.hex]);
    const v = d.vout.find(o => o.scriptPubKey.address === address);
    return { txid: d.txid, vout: v.n, amount: BigInt(Math.round(v.value * 1e8)), raw: sr.hex };
  };
  const signer = await spawnSetupSigner();
  const V = await createVault({ dir, netKey: NET, level: 'TEST_FAST', mainPub: main.pub,
    pultPub: pult.pub, revault, signer, fund, feeSats: 3000n });
  await signer.terminate();
  const U = V.unvault;
  await send(V.funding.raw); await mine(1);

  console.log('=== Утверждение 8: дескриптор понимает штатный Bitcoin Core ===');
  for (const [name, d] of [['VAULT', V.bundle.vault.descriptor], ['UNVAULT', V.bundle.unvault.descriptor]]) {
    const info = await rpc('getdescriptorinfo', [d]);
    const addr = (await rpc('deriveaddresses', [d]))[0];
    const mine_ = name === 'VAULT' ? V.bundle.vault.address : V.bundle.unvault.address;
    console.log(`  ${name}: Core принял дескриптор, checksum ok=${info.checksum === d.split('#')[1]},`,
                `адрес совпал=${addr === mine_}, ключи для подписи=${info.hasprivatekeys}`);
    console.log('    ' + d);
  }
  await rpc('createwallet', ['watch', true, true, '', false, true]);
  const imp = await rpc('importdescriptors', [[{ desc: V.bundle.vault.descriptor, timestamp: 'now', internal: false }]], 'watch');
  console.log('  импорт в watch-only кошелёк Core:', imp[0].success);
  const seen = await rpc('listunspent', [0, 9999999, [V.bundle.vault.address]], 'watch');
  console.log('  Core видит средства сейфа:', seen.length, 'выход(а),',
              seen.length ? seen[0].amount + ' BTC' : '');
  console.log('  Core может ПОДПИСАТЬ по этому дескриптору: нет (в дескрипторе только публичные ключи)');

  console.log('\n=== Утверждение 11: адрес одноразовый, посторонние приходы видны ===');
  try { depositAddress(dir); console.log('  выдан повторный адрес — плохо'); }
  catch (e) { console.log('  повторная выдача адреса:', e.code); }
  const strayTxid = await rpc('sendtoaddress', [V.bundle.vault.address, 0.05], 'av');
  await mine(1);
  const utxos = (await rpc('listunspent', [0, 9999999, [V.bundle.vault.address]], 'watch'))
    .map(u => ({ txid: u.txid, vout: u.vout, amount: u.amount }));
  const audit = auditVaultUtxos(dir, utxos);
  console.log('  выходов на адресе:', utxos.length, '| ожидаемых:', audit.expected.length,
              '| сирот:', audit.orphans.length, '| safe =', audit.safe);
  const stray = audit.orphans[0];
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(stray.txid), index: stray.vout,
               witnessUtxo: { script: V.vault.p.script, amount: BigInt(Math.round(stray.amount * 1e8)) }, sequence: 0xfffffffd });
  t.addOutput({ script: btc.p2tr(K().pub, undefined, net, true).script, amount: BigInt(Math.round(stray.amount * 1e8)) - 3000n });
  const leafU = V.vault.scripts.leafU;
  const cb = btc.TaprootControlBlock.encode(V.vault.p.tapLeafScript[0][0]);
  const msg = t.preimageWitnessV1(0, [V.vault.p.script], btc.SigHash.DEFAULT,
                                  [BigInt(Math.round(stray.amount * 1e8))], undefined, leafU, 0xc0);
  t.updateInput(0, { finalScriptWitness: [schnorr.sign(msg, K().priv, randomBytes(32)), leafU, cb] });
  console.log('  попытка потратить сироту (ключ leafU уничтожен) ->',
              (await send(hex.encode(t.extract()))).err.split(',')[0]);

  console.log('\n=== Утверждение 2, вторая половина: зрелый обычный вывод ===');
  await send(V.transition.raw); await mine(Number(U.N));
  const utxo = { txid: V.transition.txid, vout: 0, amount: BigInt(V.transition.carried), confirmations: Number(U.N) };
  const spend = buildUnvaultSpend({ unvaultState: U, path: 'normal', utxo,
    toAddress: btc.p2tr(K().pub, undefined, net, true).address, sendAmount: 'all',
    feeSats: 3000n, keys: { main, pult }, network: net });
  const r = await send(spend.raw);
  console.log(`  main+pult при ${U.N} подтверждениях ->`, r.ok ? 'ПРИНЯТА ' + r.txid : r.err);
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e); process.exit(1); });
