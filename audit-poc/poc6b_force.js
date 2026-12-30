// Регрессия к находке B-2: обрыв пересоздания не уничтожает прежний сейф.
const R = process.env.AV_ROOT;
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const fs = require('fs'), path = require('path');
const { createVault, loadVault } = require(R + '/src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require(R + '/src/vault/keys/domains.js');
const { spawnSetupSigner } = require(R + '/src/vault/signer/setup_signer.js');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };
(async () => {
  const main = K(), pult = K(), revault = generateRevaultKey();
  const dir = '/tmp/av/vault_force'; fs.rmSync(dir, { recursive: true, force: true });
  const fund = amount => async () => ({ txid: 'ab'.repeat(32), vout: 0, amount, raw: null });
  const s1 = await spawnSetupSigner();
  const v1 = await createVault({ dir, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub,
    pultPub: pult.pub, revault, signer: s1, fund: fund(10_000_000n), feeSats: 3000n });
  await s1.terminate();
  const raw1 = fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8');
  say(loadVault(dir).state === 'READY', 'сейф №1 создан и READY');

  for (const [label, crash] of [['fund() падает', null], ['падение до записи', 'before_write']]) {
    const s2 = await spawnSetupSigner();
    try {
      await createVault({ dir, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub,
        pultPub: pult.pub, revault, signer: s2, force: true, crashAt: crash,
        fund: crash ? fund(9_000_000n) : async () => { throw new Error('узел недоступен'); }, feeSats: 3000n });
    } catch (e) { console.log(`    пересоздание прервано (${label}): ${e.message.slice(0, 46)}`); }
    await s2.terminate();
    say(fs.existsSync(path.join(dir, 'bundle.json')), `после «${label}» bundle прежнего сейфа на месте`);
    say(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8') === raw1, `  и он не изменён ни на байт`);
    let st = 'ОТСУТСТВУЕТ'; try { st = loadVault(dir).state; } catch (e) { st = e.code; }
    say(st === 'READY', `  сейф по-прежнему пригоден`, `состояние: ${st}`);
  }
  const s3 = await spawnSetupSigner();
  const v2 = await createVault({ dir, netKey: 'btc-regtest', level: 'TEST_FAST', mainPub: main.pub,
    pultPub: pult.pub, revault, signer: s3, force: true, fund: fund(8_000_000n), feeSats: 3000n });
  await s3.terminate();
  say(loadVault(dir).state === 'READY' && v2.vault.p.address !== v1.vault.p.address,
      'успешное пересоздание по-прежнему работает и даёт НОВЫЙ сейф');
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
