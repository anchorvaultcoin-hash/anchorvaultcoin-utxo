// ВАРИАНТ П1 — «чистый предподпис»: универсального spend-права нет ни у кого.
//
//   VAULT_i   = tr(NUMS, pk(auth_i))                        auth_i эфемерный
//   UNVAULT_i = tr(NUMS, { Leaf A , Leaf B })
//       Leaf A: <N> CSV VERIFY main CHECKSIGVERIFY pult CHECKSIG   живой обычный путь
//       Leaf B: cancel_i CHECKSIG                                  cancel_i эфемерный
//
// Предподписано на каждом уровне i = 0..K и только это:
//   T_i  VAULT_i   -> UNVAULT_i      nSeq=RBF     (ключ auth_i)
//   C_i  UNVAULT_i -> VAULT_{i+1}    nSeq=RBF     (ключ cancel_i)   немедленная отмена
//   C_K  UNVAULT_K -> COLD           nSeq=RBF     терминал = эвакуация, а не подарок
//   R_i  UNVAULT_i -> COLD           nSeq=P       отложенная эвакуация без единого ключа
//
// После setup все эфемерные ключи затираются.
const R = process.env.AV_ROOT;
const btc = require(R + '/node_modules/@scure/btc-signer');
const { hex } = require(R + '/node_modules/@scure/base');
const { schnorr } = require(R + '/node_modules/@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
const { NUMS, scriptNum } = require(R + '/src/vault/covenant/covenant.js');
const { withChecksum } = require(R + '/src/vault/covenant/descriptor.js');

const NET = process.env.AV_NETKEY || 'btc-regtest', net = NETWORKS[NET];
const PORT = NET.startsWith('ltc') ? 19443 : 18443;
const N = 20, P = 40, DEPTH = 2, LV = 0xc0, RBF = 0xfffffffd;
const FEE = 4000n;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/' + w : ''), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'av', method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const accept = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
                              return r.allowed ? 'ПРИНЯТА' : r['reject-reason']; };
const push = async raw => rpc('sendrawtransaction', [raw]);
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')], 'av');
const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
const S = btc.Script.encode;
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };

const main = K(), pult = K(), cold = K();
const coldAddr = btc.p2tr(cold.pub, undefined, net, true).address;

const leafA = S([scriptNum(N), 'CHECKSEQUENCEVERIFY', 'VERIFY', main.pub, 'CHECKSIGVERIFY', pult.pub, 'CHECKSIG']);
const vaultOf = authPub => { const leaf = S([authPub, 'CHECKSIG']);
  return { leaf, pay: btc.p2tr(NUMS, [{ script: leaf, leafVersion: LV }], net, true) }; };
const unvaultOf = cancelPub => { const leafB = S([cancelPub, 'CHECKSIG']);
  const pay = btc.p2tr(NUMS, [{ script: leafA, leafVersion: LV }, { script: leafB, leafVersion: LV }], net, true);
  return { leafB, pay }; };
const cbFor = (pay, leaf) => btc.TaprootControlBlock.encode(
  pay.tapLeafScript.find(x => hex.encode(x[1].slice(0, -1)) === hex.encode(leaf))[0]);

// Одна трата одного листа: собрать, подписать перечисленными ключами, вернуть байты.
function spend({ pay, leaf, utxo, toScript, seq, privs, fee = FEE }) {
  const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  t.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
               witnessUtxo: { script: pay.script, amount: utxo.amount }, sequence: seq });
  t.addOutput({ script: toScript, amount: utxo.amount - fee });
  const msg = t.preimageWitnessV1(0, [pay.script], btc.SigHash.DEFAULT, [utxo.amount], undefined, leaf, LV);
  const sigs = privs.map(p => schnorr.sign(msg, p, randomBytes(32)));
  t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, cbFor(pay, leaf)] });
  return { raw: hex.encode(t.extract()), txid: t.id, amount: utxo.amount - fee };
}

// ─────────────────── setup: строим всю цепочку и уничтожаем ключи ───────────────────
function buildChain(auths, cancels, fundingUtxo) {
  const levels = [];
  let vault = vaultOf(auths[0].pub), utxo = fundingUtxo;
  for (let i = 0; i <= DEPTH; i++) {
    const unv = unvaultOf(cancels[i].pub);
    const T = spend({ pay: vault.pay, leaf: vault.leaf, utxo, toScript: unv.pay.script,
                      seq: RBF, privs: [auths[i].priv] });
    const uUtxo = { txid: T.txid, vout: 0, amount: T.amount };
    const nextVault = i < DEPTH ? vaultOf(auths[i + 1].pub) : null;
    const toCold = btc.OutScript.encode(btc.Address(net).decode(coldAddr));
    const C = spend({ pay: unv.pay, leaf: unv.leafB, utxo: uUtxo, seq: RBF,
                      privs: [cancels[i].priv], toScript: nextVault ? nextVault.pay.script : toCold });
    const Rec = spend({ pay: unv.pay, leaf: unv.leafB, utxo: uUtxo, seq: P,
                        privs: [cancels[i].priv], toScript: toCold });
    levels.push({ i, vault, unv, T, C, R: Rec, uUtxo, terminal: !nextVault });
    if (nextVault) { vault = nextVault; utxo = { txid: C.txid, vout: 0, amount: C.amount }; }
  }
  for (const k of [...auths, ...cancels]) k.priv.fill(0);          // ключи уничтожены
  return levels;
}

async function fundAddr(addr, amountBtc) {
  const txid = await rpc('sendtoaddress', [addr, amountBtc], 'av');
  await mine(1);
  const d = await rpc('getrawtransaction', [txid, true]);
  const spk = hex.encode(btc.OutScript.encode(btc.Address(net).decode(addr)));
  const vo = d.vout.find(o => o.scriptPubKey.hex === spk);
  return { txid, vout: vo.n, amount: BigInt(Math.round(vo.value * 1e8)) };
}

async function newVaultChain(amountBtc) {
  const auths = Array.from({ length: DEPTH + 1 }, K);
  const cancels = Array.from({ length: DEPTH + 1 }, K);
  const utxo = await fundAddr(vaultOf(auths[0].pub).pay.address, amountBtc);
  return { levels: buildChain(auths, cancels, utxo), funding: utxo };
}

(async () => {
  console.log(`сеть ${NET} | N=${N} P=${P} глубина K=${DEPTH} | холодный адрес ${coldAddr.slice(0, 20)}…\n`);

  // ═══ Требования 1 и 2 ═══
  console.log('═══ Требования 1 и 2: произвольную отмену создать нечем ═══');
  const A = await newVaultChain(0.5);
  const L0 = A.levels[0];
  console.log(`  дерево UNVAULT: Leaf A (main+pult, CSV ${N}) и Leaf B (эфемерный ключ отмены)`);
  await push(L0.T.raw); await mine(1);
  const other = btc.OutScript.encode(btc.Address(net).decode(
    btc.p2tr(K().pub, undefined, net, true).address));
  for (const [who, priv] of [['main', main.priv], ['pult', pult.priv], ['случайный ключ', K().priv]])
    say((await accept(spend({ pay: L0.unv.pay, leaf: L0.unv.leafB, utxo: L0.uUtxo,
          toScript: other, seq: RBF, privs: [priv] }).raw)).includes('Invalid Schnorr'),
        `${who} пытается подписать отмену на свой адрес`, 'Invalid Schnorr signature');
  const tampered = btc.RawTx.decode(hex.decode(L0.C.raw));
  tampered.outputs[0].script = other;
  say((await accept(hex.encode(btc.RawTx.encode(tampered)))).includes('Invalid Schnorr'),
      'подмена получателя в предподписанной отмене', 'Invalid Schnorr signature');
  say((await accept(L0.C.raw)) === 'ПРИНЯТА', 'сама предподписанная отмена принимается узлом');

  // ═══ Требование 3 + исчерпание ═══
  console.log('\n═══ Требование 3: компрометация main+pult ═══');
  console.log('  атакующий владеет main+pult и байтами bundle; владелец только публикует байты');
  let round = 0, drained = 0n;
  for (const L of A.levels) {
    round++;
    if (L.i > 0) { await push(L.T.raw); await mine(1); }
    drained += FEE * 2n;                    // комиссии T и C платит САМ СЕЙФ
    const leafATry = spend({ pay: L.unv.pay, leaf: leafA, utxo: L.uUtxo, toScript: other,
                             seq: N, privs: [main.priv, pult.priv] });
    const r = await accept(leafATry.raw);
    say(r === 'non-BIP68-final', `раунд ${round}: атакующий пробует Leaf A сразу`, r);
    const c = await accept(L.C.raw);
    say(c === 'ПРИНЯТА', `раунд ${round}: владелец публикует предподписанную отмену`,
        L.terminal ? 'ТЕРМИНАЛ → холодный адрес' : 'средства в сейф следующего уровня');
    await push(L.C.raw); await mine(1);
  }
  const swept = await rpc('scantxoutset', ['start', [{ desc: `addr(${coldAddr})` }]]);
  say(swept.unspents.length === 1, 'после исчерпания цепочки средства на холодном адресе',
      `${swept.total_amount}; атакующий не получил ничего, но выжег ${drained} сат комиссий ИЗ СЕЙФА`);

  // ═══ Требования 4 и 5 ═══
  console.log('\n═══ Требования 4 и 5: потеряны main и/или pult ═══');
  const B = await newVaultChain(0.3);
  const M0 = B.levels[0];
  console.log('  владелец не имеет НИ ОДНОГО ключа — только байты из bundle');
  await push(M0.T.raw); await mine(1);
  say((await accept(M0.R.raw)) === 'non-BIP68-final',
      `отложенная эвакуация до истечения P=${P}`, 'non-BIP68-final');
  const lowered = btc.RawTx.decode(hex.decode(M0.R.raw));
  lowered.inputs[0].sequence = RBF;
  say((await accept(hex.encode(btc.RawTx.encode(lowered)))).includes('Invalid Schnorr'),
      'попытка понизить задержку без ключа', 'Invalid Schnorr signature');
  await mine(P - 1);
  say((await accept(M0.R.raw)) === 'ПРИНЯТА', `отложенная эвакуация после P=${P}`,
      'ключи не использовались ни разу');
  await push(M0.R.raw); await mine(1);
  const swept2 = await rpc('scantxoutset', ['start', [{ desc: `addr(${coldAddr})` }]]);
  say(swept2.unspents.length === 2, 'средства второго сейфа тоже на холодном адресе',
      `итого ${swept2.total_amount}`);

  // ═══ Граница конструкции: сторож не успел ═══
  console.log('\n═══ Где конструкция ломается: сторож не опубликовал отмену за N блоков ═══');
  const Cv = await newVaultChain(0.2);
  const X0 = Cv.levels[0];
  await push(X0.T.raw); await mine(1);
  const thief = btc.OutScript.encode(btc.Address(net).decode(btc.p2tr(K().pub, undefined, net, true).address));
  const grab = () => spend({ pay: X0.unv.pay, leaf: leafA, utxo: X0.uUtxo, toScript: thief,
                             seq: N, privs: [main.priv, pult.priv] });
  say((await accept(grab().raw)) === 'non-BIP68-final', `при 1 подтверждении атакующий ждёт`, 'окно = N блоков');
  await mine(N - 1);
  const r = await accept(grab().raw);
  say(r === 'ПРИНЯТА', `при ${N} подтверждениях атакующий забирает средства`,
      'окно закрылось — предподписанная отмена уже не поможет');
  await push(grab().raw); await mine(1);
  const dead = await accept(X0.C.raw);
  say(dead !== 'ПРИНЯТА', 'предподписанная отмена этого уровня мертва', `ответ узла: ${dead}`);

  // ═══ Требование 8: стандартный дескриптор ═══
  console.log('\n═══ Требование 8: стандартные Taproot/Miniscript ═══');
  const desc = withChecksum(`tr(${hex.encode(NUMS)},{and_v(v:older(${N}),and_v(v:pk(${hex.encode(main.pub)}),`
    + `pk(${hex.encode(pult.pub)}))),pk(${hex.encode(btc.Script.decode(B.levels[0].unv.leafB)[0])})})`);
  try {
    const info = await rpc('getdescriptorinfo', [desc]);
    const addr = (await rpc('deriveaddresses', [desc]))[0];
    say(addr === B.levels[0].unv.pay.address, 'Core принял дескриптор и вывел тот же адрес',
        `checksum ok=${!!info.checksum}`);
  } catch (e) { say(false, 'Core отклонил дескриптор', e.message.slice(-52)); }

  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('СБОЙ:', e.message); process.exit(1); });
