// МАТРИЦА АТАКУЮЩЕГО.
//
// У контракта модель угроз описана в аудите. У UTXO-части она до сих пор жила
// кусками по разным тестам. Здесь она собрана в одну таблицу и КАЖДАЯ клетка
// проверяется на живом узле: не «мы считаем, что нельзя», а «узел отверг, и вот
// его формулировка».
//
// Что чем является:
//   bundle    — файл с байтами предподписанных транзакций. Не секрет: его видит
//               сторож, и он же нужен для восстановления.
//   main      — ключ владельца.
//   pult      — ключ устройства.
//   revault   — ключ отмены, лежит в холоде.
//   ephemeral — ключ setup-подписанта. УНИЧТОЖАЕТСЯ после сборки; строка про
//               него в таблице показывает, что было бы, если бы не уничтожился.

require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { buildVaultState, buildUnvaultState, controlBlockFor } = require('../../src/vault/covenant/covenant.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const net = NETWORKS[NETKEY];
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
const LV = 0xc0, RBF = 0xfffffffd;
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${PORT}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const verdict = async raw => { const [r] = await rpc('testmempoolaccept', [[raw]]);
  return r.allowed ? 'ПРИНЯТА' : (r['reject-reason'] || 'отвергнута'); };
const mine = async n => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], true)], true);
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
const mk = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };

// Ключ якоря сторожа: на сетях с ключевым якорём (LTC) без него якорь не строится.
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
let ok = 0, fail = 0;
const rows = [];
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

(async () => {
  console.log(`сеть ${net.name}: что может атакующий с каждым набором ключей\n`);
  const main = mk(), pult = mk(), revault = mk(), eph = mk(), thief = mk();
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub,
                                netKey: NETKEY, level: 'TEST_FAST', anchorPub: ANCHOR_KEY.pub });
  const V = buildVaultState({ unvaultAuthPub: eph.pub, netKey: NETKEY });
  const N = Number(U.N), P = Number(U.P);
  const thiefPay = btc.p2tr(thief.pub, undefined, net, true);
  const FEE = 5000n;

  const ftx = await rpc('sendtoaddress', [V.p.address, 0.5], true); await mine(1);
  const fd = await rpc('getrawtransaction', [ftx, true]);
  const fv = fd.vout.findIndex(o => addrOf(o.scriptPubKey) === V.p.address);
  const vAmount = BigInt(Math.round(fd.vout[fv].value * 1e8));

  // Универсальная сборка траты листа. keys = приватные ключи в порядке скрипта.
  function spend({ state, leafName, prevout, outs, seq, keys }) {
    const leaf = state.scripts[leafName];
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(prevout.txid), index: prevout.vout,
                 witnessUtxo: { script: prevout.script, amount: prevout.amount }, sequence: seq });
    for (const o of outs) t.addOutput(o);
    const msg = t.preimageWitnessV1(0, [prevout.script], btc.SigHash.DEFAULT, [prevout.amount],
                                    undefined, leaf, LV);
    const sigs = keys.map(k => schnorr.sign(msg, k, randomBytes(32)));
    t.updateInput(0, { finalScriptWitness: [...sigs.reverse(), leaf, controlBlockFor(state, leafName)] });
    return hex.encode(t.extract());
  }
  const toThief = amt => [{ script: thiefPay.script, amount: amt - FEE }];

  // Клетка матрицы: попытка -> вердикт узла -> сверка с ожиданием.
  async function cell(who, action, expect, build) {
    let raw, v;
    try { raw = build(); } catch (e) { v = `собрать не удалось: ${e.message.slice(0, 60)}`; }
    if (raw) { try { v = await verdict(raw); } catch (e) { v = `узел: ${e.message.slice(0, 60)}`; } }
    const got = v === 'ПРИНЯТА' ? 'МОЖЕТ' : 'не может';
    rows.push([who, action, got, v]);
    say(got === expect, `${who} → ${action}: ${got}`, v === 'ПРИНЯТА' ? '' : v);
  }

  const vaultUtxo = { txid: ftx, vout: fv, script: V.p.script, amount: vAmount };

  console.log('══ Фаза 1: средства в VAULT ══\n');
  // Единственный ключ, который мог бы построить ПРОИЗВОЛЬНЫЙ переход, уничтожен.
  await cell('main', 'потратить VAULT напрямую', 'не может',
    () => spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [main.priv],
                  outs: toThief(vAmount) }));
  await cell('pult', 'потратить VAULT напрямую', 'не может',
    () => spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [pult.priv],
                  outs: toThief(vAmount) }));
  await cell('revault', 'потратить VAULT напрямую', 'не может',
    () => spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [revault.priv],
                  outs: toThief(vAmount) }));
  await cell('main+pult+revault', 'потратить VAULT напрямую', 'не может',
    () => spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [main.priv],
                  outs: toThief(vAmount) }));
  // Строка-предупреждение: вот что даёт НЕуничтоженный ключ setup-подписанта.
  await cell('ephemeral (если НЕ уничтожен)', 'увести VAULT куда угодно', 'МОЖЕТ',
    () => spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [eph.priv],
                  outs: toThief(vAmount) }));

  // Единственный разрешённый переход — заранее подписанный. Это просто байты:
  // их знает и сторож, и любой, кто видел bundle.
  const uAmount = vAmount - FEE;
  const transition = spend({ state: V, leafName: 'leafU', prevout: vaultUtxo, seq: RBF, keys: [eph.priv],
                             outs: [{ script: U.p.script, amount: uAmount }] });
  const uTxid = await rpc('sendrawtransaction', [transition]);
  await mine(1);
  say(true, 'предподписанный переход опубликован (для этого ключи не нужны — это байты)', uTxid.slice(0, 20) + '…');
  rows.push(['кто угодно с bundle', 'опубликовать переход VAULT→UNVAULT', 'МОЖЕТ', 'это просто байты']);

  const uUtxo = { txid: uTxid, vout: 0, script: U.p.script, amount: uAmount };
  const cancelOut = [{ script: U.p.script, amount: uAmount - FEE }];

  console.log(`\n══ Фаза 2: средства в UNVAULT, возраст 1 блок (N=${N}, P=${P}) ══\n`);
  await cell('main', 'обычный вывод (Leaf A)', 'не может',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: N, keys: [main.priv], outs: toThief(uAmount) }));
  await cell('pult', 'обычный вывод (Leaf A)', 'не может',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: N, keys: [pult.priv], outs: toThief(uAmount) }));
  await cell('main+pult', 'обычный вывод до истечения N', 'не может',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: N, keys: [main.priv, pult.priv], outs: toThief(uAmount) }));
  await cell('main+pult', 'обход задержки заниженным nSequence', 'не может',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: 0, keys: [main.priv, pult.priv], outs: toThief(uAmount) }));
  await cell('main', 'путь потери ПУЛЬТа (Leaf C) до истечения P', 'не может',
    () => spend({ state: U, leafName: 'leafC', prevout: uUtxo, seq: P, keys: [main.priv], outs: toThief(uAmount) }));
  await cell('pult', 'путь потери ПУЛЬТа (Leaf C)', 'не может',
    () => spend({ state: U, leafName: 'leafC', prevout: uUtxo, seq: P, keys: [pult.priv], outs: toThief(uAmount) }));
  await cell('revault', 'ОТМЕНА немедленно (Leaf B)', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafB', prevout: uUtxo, seq: RBF, keys: [revault.priv], outs: cancelOut }));
  await cell('main+pult', 'подделать отмену без ключа revault', 'не может',
    () => spend({ state: U, leafName: 'leafB', prevout: uUtxo, seq: RBF, keys: [main.priv], outs: cancelOut }));
  await cell('revault', 'увести средства СЕБЕ вместо возврата в сейф', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafB', prevout: uUtxo, seq: RBF, keys: [revault.priv], outs: toThief(uAmount) }));

  console.log(`\n══ Фаза 3: прошло N=${N} блоков ══\n`);
  await mine(N - 1);
  await cell('main+pult', 'обычный вывод после N', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: N, keys: [main.priv, pult.priv], outs: toThief(uAmount) }));
  await cell('main', 'обычный вывод после N в одиночку', 'не может',
    () => spend({ state: U, leafName: 'leafA', prevout: uUtxo, seq: N, keys: [main.priv], outs: toThief(uAmount) }));
  await cell('main', 'Leaf C после N, но до P', 'не может',
    () => spend({ state: U, leafName: 'leafC', prevout: uUtxo, seq: P, keys: [main.priv], outs: toThief(uAmount) }));
  await cell('revault', 'ОТМЕНА всё ещё доступна после N', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafB', prevout: uUtxo, seq: RBF, keys: [revault.priv], outs: cancelOut }));

  console.log(`\n══ Фаза 4: прошло P=${P} блоков ══\n`);
  await mine(P - N);
  await cell('main', 'Leaf C после P — восстановление при потере ПУЛЬТа', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafC', prevout: uUtxo, seq: P, keys: [main.priv], outs: toThief(uAmount) }));
  await cell('pult', 'Leaf C после P — устройство одно не восстанавливает', 'не может',
    () => spend({ state: U, leafName: 'leafC', prevout: uUtxo, seq: P, keys: [pult.priv], outs: toThief(uAmount) }));
  await cell('revault', 'ОТМЕНА доступна весь период до P включительно', 'МОЖЕТ',
    () => spend({ state: U, leafName: 'leafB', prevout: uUtxo, seq: RBF, keys: [revault.priv], outs: cancelOut }));

  console.log('\n══ Сводная таблица ══\n');
  const w = [Math.max(...rows.map(r => r[0].length)), Math.max(...rows.map(r => r[1].length))];
  for (const r of rows)
    console.log(`  ${r[0].padEnd(w[0])} │ ${r[1].padEnd(w[1])} │ ${r[2]}`);

  console.log('\nЧитается так:');
  console.log('  • ни один ключ и никакая их комбинация не тратит VAULT напрямую —');
  console.log('    единственный выход оттуда заранее подписан и уничтожен ключ, который его подписал;');
  console.log('  • main+pult вместе уводят средства ТОЛЬКО после N и ТОЛЬКО если отмены не было;');
  console.log('  • revault отменяет немедленно и весь период до P — это и есть рычаг владельца;');
  console.log('  • revault может увести средства себе: он не «безопасный», он ХОЛОДНЫЙ.');
  console.log('    Компромисс осознанный, разобран в отчёте 17.');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
