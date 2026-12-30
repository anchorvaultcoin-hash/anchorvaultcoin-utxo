// НЫНЕШНИЙ ВИД СЕЙФА (P2WSH) НА НАСТОЯЩЕМ УЗЛЕ — Bitcoin Core и Litecoin Core. Решает узел, а не наш код:
//   * адреса и описания сейфа узел считает сам и получает то же;
//   * чужие траты — не тем ключом, раньше срока, не своим путём — узел отвергает, даже если собрать их в обход наших проверок;
//   * кража на каждом уровне: сторож отменяет сам, с доплатой и без; на последнем деньги забирает запасная фраза;
//   * свой вывод, медленный вывод по одной основной фразе, восстановление из строки — полной и короткой;
//   * без нашей программы: чистый кошелёк Bitcoin Core по одному описанию проходит все три пути.
require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const S = require('../../src/vault/covenant/spend.js');
const K = require('../../src/vault/covenant/kinds.js');
const LC = require('../../src/vault/covenant/lifecycle.js');
const Co = require('../../src/vault/recovery/core.js');
const W = require('../../src/vault/watcher/watcher.js');
const { withChecksum, descriptorFor } = require('../../src/vault/covenant/descriptor.js');
const { buildUnvaultSpend } = require('../../src/vault/covenant/transitions.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { person, makeWsh, COIN } = require('../new_vault.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', LTC = NETKEY.startsWith('ltc'), LEVEL = 'TEST_FAST', DEPTH = 2;
const net = NETWORKS[NETKEY], PORT = Number(process.env.AV_REGTEST_PORT) || (LTC ? 19443 : 18443), AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0, ok = 0, fail = 0;
async function rpc(m, p = [], w = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}/${w ? `wallet/${w}` : ''}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}
const say = (g, name, more = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${name}${more && !g ? `\n       ${more}` : ''}`); };
const mine = async (n) => rpc('generatetoaddress', [n, await rpc('getnewaddress', [], 'av')]);
const addrOf = (spk) => spk.address || (spk.addresses && spk.addresses[0]) || null;    // Litecoin Core 0.21 отдаёт addresses[]
const sat = (v) => BigInt(Math.round(v * 1e8));
const AMOUNT = LTC ? 1 : 0.3, FEE = COIN[LTC ? 'ltc' : 'btc'].cancelFee;
const funder = async (address) => {
  const raw = await rpc('createrawtransaction', [[], [{ [address]: AMOUNT }]]);
  const signed = await rpc('signrawtransactionwithwallet', [(await rpc('fundrawtransaction', [raw, { replaceable: false }], 'av')).hex], 'av');
  const dec = await rpc('decoderawtransaction', [signed.hex]), vout = dec.vout.findIndex((o) => addrOf(o.scriptPubKey) === address);
  return { txid: dec.txid, vout, amount: sat(dec.vout[vout].value), raw: signed.hex };
};
// Сейф с деньгами в сети: { bundle, who, V, Us, levels }
async function vaultWithMoney(who = person(NETKEY, DEPTH)) {
  const x = await makeWsh({ netKey: NETKEY, level: LEVEL, depth: DEPTH, who, fund: funder });
  await rpc('sendrawtransaction', [x.V.funding.raw]); await mine(1);
  return { ...x, Us: LC.loadVault(x.dir, { expectedKeys: who.expected }).unvaults, levels: x.bundle.presigned.chain.levels };
}
const verdict = async (raw) => { const [t] = await rpc('testmempoolaccept', [[raw]]); return t.allowed ? 'принято' : String(t['reject-reason'] || t['package-error']); };
const confirmations = async (txid, vout = 0) => { const o = await rpc('gettxout', [txid, vout, true]); return o ? o.confirmations : null; };
const row = (r, state) => r.report.find((q) => q.state === state) || {};
const note = (x, i, ks = x.who.keys[i]) => { const { txid, vout } = x.levels[i].from;
  return { [W.noteKey(txid, vout)]: W.authorizeUnvault({ netKey: NETKEY, txid, vout, mainPriv: ks.main.priv, pultPriv: ks.pult.priv }) }; };

// Трата в обход всех наших проверок: что подписано, кем и какой путь — решает нападающий.
function craft(U, p, coin, privs, { seq = S.sequenceOf(U, p), pubs = null, branch = null, to = null } = {}) {
  const tx = new btc.Transaction({ allowUnknownOutputs: true, version: 2 });
  tx.addInput({ txid: coin.txid, index: coin.vout, sequence: seq, witnessUtxo: { script: U.p.script, amount: coin.amount } });
  tx.addOutput({ script: to || btc.p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(3), true)).script, amount: coin.amount - 20000n });
  const h = S.sighashOf(tx, 0, U, p, coin.amount), w = S.witnessOf(U, p, privs.map((k) => S.signHash(U, h, k)));
  if (pubs) w[1] = pubs;
  if (branch) w.splice(-1 - branch.length, branch.length, ...branch);
  tx.updateInput(0, { finalScriptWitness: w });
  return hex.encode(tx.toBytes(true, true));
}

(async () => {
  const info = await rpc('getnetworkinfo');
  console.log(`узел ${info.subversion}, сеть ${NETKEY}\n`);
  const x = await vaultWithMoney(), { Us, levels: lv, who } = x, U = Us[0], coin = { txid: lv[0].transition.txid, vout: 0, amount: BigInt(lv[0].transition.carried) };
  const [k0, k1] = who.keys, thief = person(NETKEY, 0).keys[0];

  console.log('── узел считает адреса сам ──');
  for (const [i, L] of lv.entries()) {
    // Скрипт вывода узел разбирает сам; скрипт хранения — одна подпись, его адрес узел выводит по описанию wsh(pk(…)).
    const seg = (await rpc('decodescript', [L.unvault.ws])).segwit || {};
    say(addrOf(seg) === L.unvault.address && seg.hex === L.unvault.script, `уровень ${i}, адрес вывода: узел получил тот же из скрипта`, JSON.stringify(seg).slice(0, 200));
    const list = [['хранения', descriptorFor(K.vaultOf('wsh', L.vault.authPub, NETKEY)), L.vault.address]];
    if (!LTC) list.push(['вывода', descriptorFor(Us[i]), L.unvault.address]);          // Litecoin Core 0.21 таких описаний не знает
    for (const [what, st, address] of list) {
      const got = await rpc('getdescriptorinfo', [st]);
      say(got.descriptor === st && got.issolvable && (await rpc('deriveaddresses', [st]))[0] === address, `уровень ${i}, описание ${what}: узел принимает его и выводит тот же адрес`, got.descriptor);
    }
  }
  say(LTC || (await rpc('deriveaddresses', [x.bundle.unvault.descriptor]))[0] === lv[0].unvault.address, 'описание из паспорта, с происхождением ключей, даёт тот же адрес');

  console.log('── кража на каждом уровне: сторож ──');
  let r = await W.watchOnce({ rpc, bundle: x.bundle, ownerKeys: who.expected });
  say(r.report[0].state === 'IDLE' && r.report.length === 1, 'деньги в сейфе — сторож молчит', JSON.stringify(r.report));
  // Доплата сторожа: монета на его ключе.
  const feePriv = new Uint8Array(32).fill(8), feeAddr = btc.p2wpkh(secp256k1.getPublicKey(feePriv, true), net).address;
  for (const i of [0, 1]) {
    await rpc('sendrawtransaction', [lv[i].transition.raw]);
    let feeSource = null;
    if (i === 1) {                                                    // второй раз — с доплатой за отмену
      const ftx = await rpc('sendtoaddress', [feeAddr, LTC ? 0.01 : 0.001], 'av'); await mine(1);
      const dec = await rpc('decoderawtransaction', [(await rpc('gettransaction', [ftx], 'av')).hex]), vout = dec.vout.findIndex((o) => addrOf(o.scriptPubKey) === feeAddr);
      feeSource = { txid: ftx, vout, amount: sat(dec.vout[vout].value), priv: feePriv, anchorPriv: x.anchorPriv };
    }
    r = await W.watchOnce({ rpc, bundle: x.bundle, ownerKeys: who.expected, feeSource, bumpFeeSats: LTC ? 100000n : 20000n });
    const q = row(r, 'UNVAULTED');
    say(q.level === i && q.authorized === false && /cancel/.test(q.action) && q.cancelTxid === lv[i].cancel.txid, `уровень ${i}: чужой вывод замечен, отмена отправлена`, JSON.stringify(q));
    if (feeSource) say(!!q.bumpTxid && !!(await rpc('getmempoolentry', [q.bumpTxid])), `уровень ${i}: доплата за отмену принята узлом`, JSON.stringify(q));
    await mine(1);
    say(await confirmations(lv[i].cancel.txid) === 1, `уровень ${i}: отмена в блоке, деньги на следующем уровне`);
    // Отмена показала сети ключи уровня i. На следующем они ничего не открывают.
  }
  await rpc('sendrawtransaction', [lv[2].transition.raw]); await mine(1);
  r = await W.watchOnce({ rpc, bundle: x.bundle, ownerKeys: who.expected });
  say(/ALERT/.test(row(r, 'UNVAULTED').action), 'последний уровень: отмен больше нет — сторож бьёт тревогу', JSON.stringify(row(r, 'UNVAULTED')));
  const last = { txid: lv[2].transition.txid, vout: 0, amount: BigInt(lv[2].transition.carried), confirmations: 1 }, home = await rpc('getnewaddress', [], 'av');
  for (const [name, priv] of [['уровня 0', k0.revault.priv], ['уровня 1', k1.revault.priv]])
    say(/Script|script|mandatory/.test(await verdict(craft(Us[2], 'cancel', last, [priv], { pubs: secp256k1.getPublicKey(priv, true) }))), `раскрытый запасной ключ ${name} на последнем уровне узел не принимает`);
  const saved = buildUnvaultSpend({ unvaultState: Us[2], path: 'cancel', utxo: last, toAddress: home, sendAmount: 'all', feeSats: FEE, keys: { revault: who.keys[2].revault }, network: net });
  await rpc('sendrawtransaction', [saved.raw]); await mine(1);
  say(await confirmations(saved.txid) === 1, 'а ключ этого уровня из запасной фразы забирает деньги сразу, без ожидания');

  console.log('── что узел отвергает ──');
  const y = await vaultWithMoney(who), Y = y.Us[0], money = { txid: y.levels[0].transition.txid, vout: 0, amount: BigInt(y.levels[0].transition.carried) };
  await rpc('sendrawtransaction', [y.levels[0].transition.raw]); await mine(1);
  const both = [k0.main.priv, k0.pult.priv], T = (p, privs, o) => craft(Y, p, money, privs, o), pub = (k) => secp256k1.getPublicKey(k.priv, true);
  const no = async (name, raw, why) => { const v = await verdict(raw); say(why.test(v), `${name} — отказ`, v); };
  const SCRIPT = /mandatory-script-verify-flag|mempool-script-verify-flag|non-mandatory-script/, EARLY = /non-BIP68-final/;
  await no('обычный вывод раньше срока', T('normal', both), EARLY);
  await no('медленный вывод раньше срока', T('deviceLoss', [k0.late.priv]), EARLY);
  await no('срок занижен в самой транзакции', T('normal', both, { seq: 1 }), SCRIPT);
  await no('срок отключён', T('normal', both, { seq: 0xfffffffd }), SCRIPT);
  await mine(Y.N - 1);
  say(await verdict(T('normal', both)) === 'принято', `обычный вывод ровно через ${Y.N} блоков узел принимает`);
  await no('одна основная подпись вместо двух', T('normal', [k0.main.priv, k0.main.priv]), SCRIPT);
  await no('один ключ пульта вместо двух', T('normal', [k0.pult.priv, k0.pult.priv]), SCRIPT);
  await no('подписи поменяны местами', T('normal', [k0.pult.priv, k0.main.priv]), SCRIPT);
  await no('ключи следующего уровня', T('normal', [k1.main.priv, k1.pult.priv]), SCRIPT);
  await no('ключи вора', T('normal', [thief.main.priv, thief.pult.priv]), SCRIPT);
  await no('отмена ключом вора', T('cancel', [thief.revault.priv], { pubs: pub(thief.revault) }), SCRIPT);
  await no('отмена ключом вора под открытым ключом хозяина', T('cancel', [thief.revault.priv]), SCRIPT);
  await no('отмена основным ключом', T('cancel', [k0.main.priv], { pubs: pub(k0.main) }), SCRIPT);
  await no('отмена ключом late', T('cancel', [k0.late.priv], { pubs: pub(k0.late) }), SCRIPT);
  await no('выбор пути записан двойкой', T('cancel', [k0.revault.priv], { branch: [Uint8Array.from([2])] }), SCRIPT);
  await no('медленный вывод раньше своего срока', T('deviceLoss', [k0.late.priv]), EARLY);
  await no('медленный вывод со сроком обычного', T('deviceLoss', [k0.late.priv], { seq: Y.N }), SCRIPT);
  await mine(Y.P - Y.N);
  await no('медленный вывод ключом main', T('deviceLoss', [k0.main.priv], { pubs: pub(k0.main) }), SCRIPT);
  await no('медленный вывод ключом пульта', T('deviceLoss', [k0.pult.priv], { pubs: pub(k0.pult) }), SCRIPT);
  const slow = buildUnvaultSpend({ unvaultState: Y, path: 'deviceLoss', utxo: { ...money, confirmations: Y.P }, toAddress: home, sendAmount: 'all', feeSats: FEE, keys: k0, network: net });
  await rpc('sendrawtransaction', [slow.raw]); await mine(1);
  say(await confirmations(slow.txid) === 1, `медленный вывод по одной основной фразе — через ${Y.P} блоков, без ключа пульта`);

  console.log('── свой вывод и строка восстановления ──');
  const z = await vaultWithMoney(who), full = Co.encodeCore(Co.exportCore(z.bundle)), min = Co.encodeCore(Co.exportCore(z.bundle, { minimal: true }));
  const again = async (text, revaultKey) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wsh-back-')); await Co.restoreVault({ dir, core: Co.decodeCore(text), revaultKey, expectedKeys: who.expected }); return { dir, ...LC.loadVault(dir, { expectedKeys: who.expected }) }; };
  const A = await again(full), B = await again(min, who.keys.map((k) => k.revault));
  say(await verdict(A.bundle.presigned.chain.levels[0].transition.raw) === 'принято' && A.bundle.vault.address === z.bundle.vault.address, 'сейф, собранный из полной строки: переход принимает узел');
  await rpc('sendrawtransaction', [B.bundle.presigned.chain.levels[0].transition.raw]); await mine(1);
  say(await verdict(B.bundle.presigned.chain.levels[0].cancel.raw) === 'принято', 'сейф из короткой строки: переход и заново подписанная отмена годятся сети');
  r = await W.watchOnce({ rpc, bundle: B.bundle, ownerKeys: who.expected, notes: note(z, 0) });
  say(row(r, 'UNVAULTED').action === 'owner-unvault', 'свой вывод с разрешением сторож не трогает', JSON.stringify(row(r, 'UNVAULTED')));
  await mine(U.N - 1);
  const c = { txid: z.levels[0].transition.txid, vout: 0, amount: BigInt(z.levels[0].transition.carried), confirmations: U.N };
  const spend = buildUnvaultSpend({ unvaultState: B.unvaults[0], path: 'normal', utxo: c, toAddress: home, sendAmount: 'all', feeSats: FEE, keys: k0, network: net });
  await rpc('sendrawtransaction', [spend.raw]); await mine(1);
  say(await confirmations(spend.txid) === 1, 'и завершается двумя ключами после ожидания');

  if (!LTC) {
    console.log('── без нашей программы: один Bitcoin Core ──');
    const wif = (priv) => btc.WIF(net).encode(priv);
    for (const [p, names, wait] of [['cancel', ['revault'], 1], ['normal', ['main', 'pult'], U.N], ['deviceLoss', ['late'], U.P]]) {
      const v = await vaultWithMoney(), ks = v.who.keys[0], set = v.who.sets[0], u = v.Us[0];
      let body = v.bundle.unvault.descriptor.split('#')[0].replace(/\[[^\]]+\]/g, '');
      for (const n of names) body = body.replace(set[n], wif(ks[n].priv));
      const desc = withChecksum(body), w = `cold-${p}-${Date.now()}`;
      await rpc('createwallet', [w, false, true, '', false, true, false]);
      const [imp] = await rpc('importdescriptors', [[{ desc, timestamp: 'now', active: false, internal: false }]], w);
      await rpc('sendrawtransaction', [v.levels[0].transition.raw]); await mine(wait);
      const [mineToo] = await rpc('listunspent', [0, 9999999, [u.p.address]], w);
      const made = await rpc('walletcreatefundedpsbt', [[{ txid: mineToo.txid, vout: mineToo.vout, sequence: S.sequenceOf(u, p) }], [{ [home]: Number(mineToo.amount) - 0.001 }], 0,
        { fee_rate: 5, changeAddress: home }], w);
      const done = await rpc('walletprocesspsbt', [made.psbt], w), fin = await rpc('finalizepsbt', [done.psbt]);
      let txid = null; try { txid = await rpc('sendrawtransaction', [fin.hex]); await mine(1); } catch (e) { txid = e.message; }
      say(imp.success && fin.complete && await confirmations(txid) === 1, `${p}: чистый кошелёк Core по описанию и своим ключам забрал деньги`, `${JSON.stringify(imp)} ${txid}`);
      v.done();
    }
  }
  for (const v of [x, y, z]) v.done();
  for (const v of [A, B]) fs.rmSync(v.dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e.stack || e.message); process.exit(1); });
