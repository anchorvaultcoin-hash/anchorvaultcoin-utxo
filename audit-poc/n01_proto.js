// N-01. ПРОТОТИП предложенной конструкции. Код проекта не изменяется:
// здесь собственные листья, собранные из примитивов репозитория.
//
//   Leaf A : <N> CSV VERIFY  main CHECKSIGVERIFY  pult CHECKSIG
//   Leaf B : revault CHECKSIGVERIFY  recovery CHECKSIG           (без CSV)
//   Leaf C : <P> CSV VERIFY  recovery + (main ИЛИ pult)
//            кодируется ДВУМЯ листьями C1/C2 — см. отчёт о выборе кодировки.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { scriptNum, NUMS } = require(R + '/src/vault/covenant/covenant.js');
const { withChecksum } = require(R + '/src/vault/covenant/descriptor.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, P = 40, LV = 0xc0;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

const keys = { main: K(), pult: K(), revault: K(), recovery: K() };
const S = btc.Script.encode;
const leaves = {
  A:  S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.main.pub, 'CHECKSIGVERIFY', keys.pult.pub, 'CHECKSIG']),
  B:  S([keys.revault.pub, 'CHECKSIGVERIFY', keys.recovery.pub, 'CHECKSIG']),
  C1: S([scriptNum(P), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.recovery.pub, 'CHECKSIGVERIFY', keys.main.pub, 'CHECKSIG']),
  C2: S([scriptNum(P), 'CHECKSEQUENCEVERIFY', 'VERIFY', keys.recovery.pub, 'CHECKSIGVERIFY', keys.pult.pub, 'CHECKSIG']),
};
// Порядок проверки в скрипте (первый = потребляется первым = верх стека).
const ORDER = { A: ['main', 'pult'], B: ['revault', 'recovery'], C1: ['recovery', 'main'], C2: ['recovery', 'pult'] };
const SEQ = { A: N, B: 0xfffffffd, C1: P, C2: P };

const tree = Object.values(leaves).map(script => ({ script, leafVersion: LV }));
const pay = btc.p2tr(NUMS, tree, net, true);
const cbOf = name => {
  const e = pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaves[name]));
  return btc.TaprootControlBlock.encode(e[0]);
};
const depthOf = name => pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaves[name]))[0].merklePath.length;

let utxo = null, dest = null;
// signerNames — кто РЕАЛЬНО подписывает каждую позицию скрипта (проверка требований 1-8).
function build(leaf, signerNames, toAddr = dest, amount = null) {
  const amt = amount || utxo.amount;
  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
                witnessUtxo: { script: pay.script, amount: amt }, sequence: SEQ[leaf] });
  tx.addOutput({ script: btc.OutScript.encode(btc.Address(net).decode(toAddr)), amount: amt - 4000n });
  const msg = tx.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [amt], undefined, leaves[leaf], LV);
  const sigs = signerNames.map(n => schnorr.sign(msg, keys[n].priv, randomBytes(32)));
  tx.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaves[leaf], cbOf(leaf)] });
  return hex.encode(tx.extract());
}
const check = async (label, leaf, signerNames, want) => {
  const [r] = await rpc('testmempoolaccept', [[build(leaf, signerNames)]]);
  const got = r.allowed ? 'ПРИНЯТА' : r['reject-reason'];
  const pass = want === 'ok' ? r.allowed : !r.allowed;
  console.log(`  ${pass ? 'OK  ' : 'ПРОВАЛ'} ${label.padEnd(46)} ${got}`);
  return r.allowed;
};

(async () => {
  console.log(`сеть ${NET} | N=${N} P=${P} | листьев ${Object.keys(leaves).length}`);
  console.log('глубины в дереве:', Object.keys(leaves).map(n => `${n}=${depthOf(n)}`).join(' '));
  console.log('адрес конструкции:', pay.address, '\n');
  dest = btc.p2tr(K().pub, undefined, net, true).address;
  const txid = await rpc('sendtoaddress', [pay.address, 0.4], 'av');
  await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const spk = hex.encode(pay.script);
  const vo = d.vout.find(o => o.scriptPubKey.hex === spk);
  utxo = { txid, vout: vo.n, amount: BigInt(Math.round(vo.value * 1e8)) };
  console.log('пополнено:', utxo.amount.toString(), 'сат, подтверждений 1\n');

  console.log('── Требования 1-4: одиночный ключ не тратит (подтверждений 1) ──');
  await check('1. main один (лист A)',        'A',  ['main', 'main'], 'fail');
  await check('2. pult один (лист A)',        'A',  ['pult', 'pult'], 'fail');
  await check('3. recovery один (лист B)',    'B',  ['recovery', 'recovery'], 'fail');
  await check('4. revault один (лист B)',     'B',  ['revault', 'revault'], 'fail');
  await check('   recovery один (лист C1)',   'C1', ['recovery', 'recovery'], 'fail');

  console.log('\n── Требования 5-6, 9: доступ на первом подтверждении ──');
  await check('5. main+pult пробуют лист C1', 'C1', ['main', 'pult'], 'fail');
  await check('5. main+pult пробуют лист C2', 'C2', ['pult', 'pult'], 'fail');
  await check('6+9. revault+recovery -> CANCEL сразу', 'B', ['revault', 'recovery'], 'ok');
  await check('10. main+pult -> обычный вывод (ждёт N)', 'A', ['main', 'pult'], 'fail');
  await check('7. main+recovery -> recovery (ждёт P)', 'C1', ['recovery', 'main'], 'fail');
  await check('8. pult+recovery -> recovery (ждёт P)', 'C2', ['recovery', 'pult'], 'fail');

  console.log(`\n── После ${N} подтверждений (N достигнут, P — нет) ──`);
  await mine(N - 1);
  await check('10. main+pult -> обычный вывод', 'A', ['main', 'pult'], 'ok');
  await check('11. main+recovery -> recovery (P>N, рано)', 'C1', ['recovery', 'main'], 'fail');
  await check('6. revault+recovery -> CANCEL всё ещё можно', 'B', ['revault', 'recovery'], 'ok');

  console.log(`\n── После ${P} подтверждений ──`);
  await mine(P - N);
  await check('7. main+recovery -> recovery', 'C1', ['recovery', 'main'], 'ok');
  await check('8. pult+recovery -> recovery', 'C2', ['recovery', 'pult'], 'ok');
  await check('12. revault+recovery -> CANCEL после компрометации main+pult', 'B', ['revault', 'recovery'], 'ok');

  console.log('\n── Повтор требований 1-5 на ЗРЕЛОМ выходе: таймлок больше не маскирует причину ──');
  await check('1. main один (лист A)',        'A',  ['main', 'main'], 'fail');
  await check('2. pult один (лист A)',        'A',  ['pult', 'pult'], 'fail');
  await check('3. recovery один (лист C1)',   'C1', ['recovery', 'recovery'], 'fail');
  await check('4. revault один (лист B)',     'B',  ['revault', 'revault'], 'fail');
  await check('5. main+pult -> лист C1',      'C1', ['main', 'pult'], 'fail');
  await check('5. main+pult -> лист C2',      'C2', ['main', 'pult'], 'fail');
  await check('   main+pult -> лист B (CANCEL)', 'B', ['main', 'pult'], 'fail');
  await check('   revault+recovery -> лист A', 'A', ['revault', 'recovery'], 'fail');

  console.log('\n── Требование 14: подмена получателя в подписанной отмене ──');
  const cancelRaw = build('B', ['revault', 'recovery']);
  const [a1] = await rpc('testmempoolaccept', [[cancelRaw]]);
  console.log('  отмена как подписана:', a1.allowed ? 'ПРИНЯТА' : a1['reject-reason']);
  const raw = btc.RawTx.decode(hex.decode(cancelRaw));
  raw.outputs[0].script = btc.p2tr(K().pub, undefined, net, true).script;
  const [a2] = await rpc('testmempoolaccept', [[hex.encode(btc.RawTx.encode(raw))]]);
  console.log('  та же отмена, получатель подменён:', a2.allowed ? 'ПРИНЯТА — плохо' : a2['reject-reason']);
  const free = build('B', ['revault', 'recovery'], btc.p2tr(K().pub, undefined, net, true).address);
  const [a3] = await rpc('testmempoolaccept', [[free]]);
  console.log('  живая пара revault+recovery на ЛЮБОЙ адрес:', a3.allowed ? 'ПРИНЯТА (получатель не ограничен скриптом)' : a3['reject-reason']);

  console.log('\n── Требование 15: стандартный дескриптор и Core ──');
  const pk = n => hex.encode(keys[n].pub);
  const expr = { A: `and_v(v:older(${N}),and_v(v:pk(${pk('main')}),pk(${pk('pult')})))`,
                 B: `and_v(v:pk(${pk('revault')}),pk(${pk('recovery')}))`,
                 C1: `and_v(v:older(${P}),and_v(v:pk(${pk('recovery')}),pk(${pk('main')})))`,
                 C2: `and_v(v:older(${P}),and_v(v:pk(${pk('recovery')}),pk(${pk('pult')})))` };
  const desc = withChecksum(`tr(${hex.encode(NUMS)},{{${expr.A},${expr.B}},{${expr.C1},${expr.C2}}})`);
  try {
    const info = await rpc('getdescriptorinfo', [desc]);
    const addr = (await rpc('deriveaddresses', [desc]))[0];
    console.log('  дескриптор принят Core:', !!info.checksum, '| адрес совпал с построенным:', addr === pay.address);
    if (addr !== pay.address) console.log('    Core:', addr, '\n    наш :', pay.address);
  } catch (e) { console.log('  Core ОТКЛОНИЛ дескриптор:', e.message); }
  console.log('  дескриптор:', desc.slice(0, 100) + '…');

  console.log('\n── Итоговая публикация обычного вывода ──');
  const t = await rpc('sendrawtransaction', [build('A', ['main', 'pult'])]);
  console.log('  main+pult при', P, 'подтверждениях -> опубликована', t.slice(0, 20) + '…');
  process.exit(0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
