// PoC 6. Утверждение 3 (P > N везде), метаданные якоря, порог пыли в слое депозита,
// и что происходит при обрыве пересоздания сейфа.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'), path = require('path');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { covenantLevels } = require(R + '/src/vault/covenant/timelocks.js');
const { dustThresholdFor } = require(R + '/src/vault/covenant/transitions.js');
const { createVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { withSetupSigners, spawnSetupSigner } = require(R + '/src/vault/signer/setup_signer.js');
const { parseTx } = require(R + '/src/vault/tx_parser/parse.js');

const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

console.log('=== Утверждение 3: P строго больше N во всех сетях и на всех уровнях ===');
let bad = 0;
for (const netKey of Object.keys(NETWORKS)) {
  let table; try { table = covenantLevels(netKey); }
  catch (e) { console.log(`  ${netKey.padEnd(12)} сейф не собирается: ${e.message.split('.')[0]}`); continue; }
  const rows = Object.entries(table).map(([lvl, v]) => {
    if (!(v.P > v.N)) bad++;
    return `${lvl}=${v.N}/${v.P}`;
  });
  console.log(`  ${netKey.padEnd(12)} ${rows.join('  ')}`);
}
console.log('  нарушений P > N:', bad);

console.log('\n=== Слой депозита: порог пыли ===');
const trScript = btc.p2tr(K().pub, undefined, NETWORKS['ltc-regtest'], true).script;
console.log('  порог пыли P2TR в btc-regtest:', dustThresholdFor(trScript, 'btc-regtest').toString());
console.log('  порог пыли P2TR в ltc-regtest:', dustThresholdFor(trScript, 'ltc-regtest').toString());
console.log('  константа в fundFromDeposit :', 330, '(одна на все сети)');

(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const fakeFund = amount => async () => ({ txid: 'ab'.repeat(32), vout: 0, amount, raw: null });

  console.log('\n=== Метаданные якоря в bundle ===');
  const dirA = '/tmp/av/vault3'; fs.rmSync(dirA, { recursive: true, force: true });
  const A = await withSetupSigners(3, signers => createVault({
    dir: dirA, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub, pultPub: pult.pub,
    revault, signers, fund: fakeFund(50_000_000n), feeSats: 3000n, cancelFee: 3000n, chainDepth: 2 }));
  const t = parseTx(A.bundle.presigned.unvault.raw, [50_000_000n]);
  console.log('  в bundle записано  anchor =', A.bundle.presigned.unvault.anchor);
  console.log('  выходов в транзакции перехода:', t.outputs.length,
              '| второй выход =', t.outputs[1] ? t.outputs[1].amount.toString() + ' сат (якорь)' : 'нет');
  console.log('  сумма выходов + комиссия =', (t.outSum + t.fee).toString(), '| вход =', '50000000');

  console.log('\n=== Обрыв пересоздания сейфа (force: true) ===');
  const dirB = '/tmp/av/vault4'; fs.rmSync(dirB, { recursive: true, force: true });
  const s1 = await spawnSetupSigner();
  await createVault({ dir: dirB, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub,
    pultPub: pult.pub, revault, signer: s1, fund: fakeFund(10_000_000n), feeSats: 3000n });
  await s1.terminate();
  console.log('  сейф №1 создан, bundle на диске:', fs.existsSync(path.join(dirB, 'bundle.json')));
  const s2 = await spawnSetupSigner();
  try {
    await createVault({ dir: dirB, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub,
      pultPub: pult.pub, revault, signer: s2, force: true,
      fund: async () => { throw new Error('узел недоступен / оператор прервал операцию'); }, feeSats: 3000n });
  } catch (e) { console.log('  пересоздание прервано на шаге fund():', e.message); }
  await s2.terminate();
  console.log('  bundle прежнего сейфа на диске:', fs.existsSync(path.join(dirB, 'bundle.json')));
  console.log('  READY прежнего сейфа на диске :', fs.existsSync(path.join(dirB, 'READY')));
  process.exit(0);
})().catch(e => { console.error('СБОЙ PoC:', e); process.exit(1); });
