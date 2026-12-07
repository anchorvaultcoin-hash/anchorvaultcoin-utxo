const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { buildUnvaultState, scriptNum, NUMS } = require(R + '/src/vault/covenant/covenant.js');
const { descriptorFor, withChecksum } = require(R + '/src/vault/covenant/descriptor.js');

const NET = process.env.AV_NETKEY || 'ltc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = []) {
  const r = await fetch(`http://127.0.0.1:${PORT}/`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const keys = { main: K(), pult: K(), revault: K(), recovery: K() };
const N = 20, P = 40, LV = 0xc0, S = btc.Script.encode;

(async () => {
  console.log('сеть:', NET);
  const U = buildUnvaultState({ mainPub: keys.main.pub, pultPub: keys.pult.pub,
                                revaultPub: keys.revault.pub, netKey: NET, level: 'TEST_FAST' });
  console.log('\n── Дескриптор ТЕКУЩЕЙ конструкции в этой сети ──');
  const cur = descriptorFor(U);
  try { await rpc('getdescriptorinfo', [cur]); console.log('  Core принял: ДА');
        console.log('  адрес из Core совпал:', (await rpc('deriveaddresses', [cur]))[0] === U.p.address); }
  catch (e) { console.log('  Core ОТКЛОНИЛ:', e.message.slice(-60)); }

  console.log('\n── Размер траты: текущая конструкция против предложенной ──');
  const leavesNew = {
    A:  S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.main.pub, 'CHECKSIGVERIFY', keys.pult.pub, 'CHECKSIG']),
    B:  S([keys.revault.pub, 'CHECKSIGVERIFY', keys.recovery.pub, 'CHECKSIG']),
    C1: S([scriptNum(P), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.recovery.pub, 'CHECKSIGVERIFY', keys.main.pub, 'CHECKSIG']),
    C2: S([scriptNum(P), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.recovery.pub, 'CHECKSIGVERIFY', keys.pult.pub, 'CHECKSIG']),
  };
  const payNew = btc.p2tr(NUMS, Object.values(leavesNew).map(script => ({ script, leafVersion: LV })), net, true);
  const cbNew = n => { const e = payNew.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leavesNew[n])); return btc.TaprootControlBlock.encode(e[0]); };
  const cbCur = n => { const e = U.p.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(U.scripts[n])); return btc.TaprootControlBlock.encode(e[0]); };

  const vsizeOf = (payScript, leafScript, cb, nsigs, seq) => {
    const amt = 40_000_000n;
    const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    tx.addInput({ txid: hex.decode('11'.repeat(32)), index: 0, witnessUtxo: { script: payScript, amount: amt }, sequence: seq });
    tx.addOutput({ script: btc.p2tr(K().pub, undefined, net, true).script, amount: amt - 4000n });
    const msg = tx.preimageWitnessV1(0, [payScript], btc.SigHash.DEFAULT, [amt], undefined, leafScript, LV);
    const sigs = Array.from({ length: nsigs }, () => schnorr.sign(msg, K().priv, randomBytes(32)));
    tx.updateInput(0, { finalScriptWitness: [...sigs, leafScript, cb] });
    return tx.vsize;
  };
  const rows = [
    ['обычный вывод (лист A)', vsizeOf(U.p.script, U.scripts.leafA, cbCur('leafA'), 2, N),
                               vsizeOf(payNew.script, leavesNew.A, cbNew('A'), 2, N)],
    ['отмена CANCEL (лист B)', vsizeOf(U.p.script, U.scripts.leafB, cbCur('leafB'), 1, 0xfffffffd),
                               vsizeOf(payNew.script, leavesNew.B, cbNew('B'), 2, 0xfffffffd)],
    ['восстановление (лист C)', vsizeOf(U.p.script, U.scripts.leafC, cbCur('leafC'), 1, P),
                                vsizeOf(payNew.script, leavesNew.C1, cbNew('C1'), 2, P)],
  ];
  console.log('  путь                       текущая   предложенная   разница');
  for (const [n, a, b] of rows)
    console.log(`  ${n.padEnd(26)} ${String(a).padStart(4)} вБ   ${String(b).padStart(4)} вБ      ${b - a >= 0 ? '+' : ''}${b - a} вБ`);
  console.log('  листьев в дереве:          ', Object.keys(U.scripts).length, '                ', Object.keys(leavesNew).length);
  console.log('  ключей в схеме:             3 (main,pult,revault)  4 (+recovery)');
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
