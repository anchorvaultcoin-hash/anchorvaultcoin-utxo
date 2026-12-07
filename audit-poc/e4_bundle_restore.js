// ВОССТАНОВЛЕНИЕ BUNDLE ИЗ ЯДРА. Проверка принципа, не готовая реализация.
//
// Замер e3 показал: невосстановимая часть bundle — только подписи. Здесь
// проверяется, что это правда: bundle пересобирается из открытых параметров
// плюс сохранённые подписи, и результат сверяется БАЙТ В БАЙТ с оригиналом.
//
// Проверяются два варианта резерва:
//   ПОЛНЫЙ  — сохранены все подписи, приватные ключи при восстановлении не нужны;
//   МИНИМУМ — сохранены только подписи уничтоженных setup-ключей, отмены
//             переподписываются ключом revault (он у владельца и так есть).
//
// Запуск: ./scripts/with_regtest.sh audit-poc/e4_bundle_restore.js

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { buildPresignedChain } = require('../src/vault/covenant/chain.js');
const { buildVaultState, buildUnvaultState, controlBlockFor } = require('../src/vault/covenant/covenant.js');
const { sequenceForLeaf } = require('../src/vault/covenant/transitions.js');
const { generateRevaultKey } = require('../src/vault/keys/domains.js');
const { NETWORKS } = require('../src/vault/network_rules/networks.js');
const { deriveAuthKey } = require('../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest', DEPTH = 2, FEE = 1000n, CFEE = 1200n;
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${NETKEY.startsWith('ltc')?19443:18443}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const addrOf = s => s.address || (s.addresses && s.addresses[0]);
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const sigOf = raw => { const t = btc.RawTx.decode(hex.decode(raw)); return t.witnesses[0][0]; };
const swapSig = (raw, sig) => { const t = btc.RawTx.decode(hex.decode(raw));
  t.witnesses[0][0] = sig; return hex.encode(btc.RawTx.encode(t)); };

(async () => {
  console.log('восстановление предподписанной цепочки из ядра резерва\n');
  const phrase = generateMnemonic(wordlist, 256);
  const mainPub = deriveAuthKey(phrase, NETKEY, { index: 0 }).pub;
  const pultPub = deriveAuthKey(phrase, NETKEY, { index: 1 }).pub;
  const revault = generateRevaultKey();
  const U = buildUnvaultState({ mainPub, pultPub, revaultPub: revault.pub, netKey: NETKEY, level: 'TEST_FAST' });

  // ── Оригинал ──
  const orig = await withSetupSigners(DEPTH + 1, async ss => {
    const V0 = buildVaultState({ unvaultAuthPub: hex.decode(ss[0].pub), netKey: NETKEY });
    const t = await rpc('sendtoaddress', [V0.p.address, 0.5], true);
    const d = await rpc('getrawtransaction', [t, true]);
    const v = d.vout.findIndex(o => addrOf(o.scriptPubKey) === V0.p.address);
    const funding = { txid: t, vout: v, amount: BigInt(Math.round(d.vout[v].value * 1e8)) };
    const chain = await buildPresignedChain({ vaultState0: V0, unvaultState: U, funding,
      signers: ss, revaultKey: revault, netKey: NETKEY,
      transitionFee: FEE, cancelFee: CFEE, depth: DEPTH });
    return { pubs: ss.map(s => s.pub), funding, chain };
  });
  say(orig.chain.levels.length === DEPTH + 1, `оригинал построен: уровней ${orig.chain.levels.length}`);

  // ── Ядро резерва ──
  const core = {
    v: 1, net: NETKEY, level: 'TEST_FAST', depth: DEPTH,
    fees: { transition: String(FEE), cancel: String(CFEE) },
    keys: { main: hex.encode(mainPub), pult: hex.encode(pultPub), revault: hex.encode(revault.pub) },
    authPubs: orig.pubs,                                   // открытые ключи setup-подписантов
    funding: { txid: orig.funding.txid, vout: orig.funding.vout, amount: String(orig.funding.amount) },
    transitionSigs: orig.chain.levels.map(L => hex.encode(sigOf(L.transition.raw))),
    cancelSigs: orig.chain.levels.map(L => L.cancel ? hex.encode(sigOf(L.cancel.raw)) : null),
  };
  const coreBytes = Buffer.from(JSON.stringify(core)).length;
  const minCore = { ...core, cancelSigs: undefined };
  console.log(`\nядро ПОЛНОЕ: ${coreBytes} байт; ядро МИНИМУМ (без подписей отмен): ` +
              `${Buffer.from(JSON.stringify(minCore)).length} байт\n`);

  // ── Восстановление: приватных ключей setup нет и быть не может ──
  async function restore({ withCancelSigs }) {
    const replay = core.authPubs.map((pub, i) => ({ pub, sign: async () => core.transitionSigs[i] }));
    const V0 = buildVaultState({ unvaultAuthPub: hex.decode(core.authPubs[0]), netKey: core.net });
    const chain = await buildPresignedChain({
      vaultState0: V0, unvaultState: U,
      funding: { ...core.funding, amount: BigInt(core.funding.amount) },
      signers: replay, revaultKey: revault, netKey: core.net,
      transitionFee: BigInt(core.fees.transition), cancelFee: BigInt(core.fees.cancel), depth: core.depth });
    if (withCancelSigs)
      for (let i = 0; i < chain.levels.length; i++)
        if (chain.levels[i].cancel && core.cancelSigs[i])
          chain.levels[i].cancel.raw = swapSig(chain.levels[i].cancel.raw, hex.decode(core.cancelSigs[i]));
    return chain;
  }

  // Отдельный ВОССТАНОВИТЕЛЬ, которому приватные ключи не нужны вовсе.
  // Штатный сборщик их требует и справедливо отказывает чужому ключу
  // («подписант не соответствует ключу в скрипте листа»), поэтому отмена
  // здесь собирается напрямую: те же вход, выход, nSequence — и СОХРАНЁННАЯ
  // подпись вместо новой. Это и есть прототип будущего восстановления.
  function rebuildCancel({ fromTxid, inAmount, toAddress, feeSats, sigHex }) {
    const outScript = btc.OutScript.encode(btc.Address(NETWORKS[core.net]).decode(toAddress));
    const send = inAmount - feeSats;
    const t = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    t.addInput({ txid: hex.decode(fromTxid), index: 0,
                 witnessUtxo: { script: U.p.script, amount: inAmount },
                 sequence: sequenceForLeaf(U, 'leafB') });
    t.addOutput({ script: outScript, amount: send });
    t.updateInput(0, { finalScriptWitness: [hex.decode(sigHex), U.scripts.leafB, controlBlockFor(U, 'leafB')] });
    return hex.encode(t.extract());
  }

  console.log('── вариант ПОЛНЫЙ: восстановление БЕЗ приватных ключей ──');
  const full = await restore({ withCancelSigs: true });
  {
    // Отмены пересобираются восстановителем, а не сборщиком: ключей нет вообще.
    let bad2 = [];
    for (let i = 0; i < orig.chain.levels.length; i++) {
      const a = orig.chain.levels[i];
      if (!a.cancel) continue;
      const raw = rebuildCancel({ fromTxid: a.transition.txid, inAmount: BigInt(a.transition.carried),
        toAddress: a.cancel.to, feeSats: BigInt(core.fees.cancel), sigHex: core.cancelSigs[i] });
      if (raw !== a.cancel.raw) bad2.push(`уровень ${i}: отмена не совпала`);
    }
    say(bad2.length === 0, 'отмены пересобраны восстановителем БЕЗ приватных ключей — байт в байт',
        bad2.join('; '));
  }
  let diff = [];
  for (let i = 0; i < orig.chain.levels.length; i++) {
    const a = orig.chain.levels[i], b = full.levels[i];
    if (a.transition.raw !== b.transition.raw) diff.push(`уровень ${i}: переход не совпал`);
    if (!!a.cancel !== !!b.cancel) diff.push(`уровень ${i}: наличие отмены не совпало`);
    if (a.cancel && a.cancel.raw !== b.cancel.raw) diff.push(`уровень ${i}: отмена не совпала`);
  }
  say(diff.length === 0, 'та же цепочка через штатный сборщик совпала байт в байт (контроль)',
      diff.join('; '));

  console.log('\n── вариант МИНИМУМ: отмены переподписаны ключом revault ──');
  const min = await restore({ withCancelSigs: false });
  let d2 = [], txidOkAll = true;
  for (let i = 0; i < orig.chain.levels.length; i++) {
    const a = orig.chain.levels[i], b = min.levels[i];
    if (a.transition.raw !== b.transition.raw) d2.push(`уровень ${i}: переход не совпал`);
    if (a.cancel && a.cancel.txid !== b.cancel.txid) txidOkAll = false;
  }
  say(d2.length === 0, 'переходы совпали байт в байт', d2.join('; '));
  say(txidOkAll, 'у переподписанных отмен ТОТ ЖЕ txid — цепочка не рвётся',
      'подпись в txid не входит; связь уровня с уровнем сохраняется');

  // ── Узел как арбитр: восстановленное реально исполняется ──
  console.log('\n── узел проверяет восстановленное ──');
  const [chk] = await rpc('testmempoolaccept', [[full.levels[0].transition.raw]]);
  say(!!chk.allowed, 'восстановленный переход нулевого уровня принят узлом',
      chk.allowed ? '' : chk['reject-reason']);
  const [chk2] = await rpc('testmempoolaccept', [[min.levels[0].transition.raw]]);
  say(!!chk2.allowed, 'то же для варианта МИНИМУМ');

  console.log('\n── вывод ──');
  console.log('  Резервировать надо не файл, а ядро. Проверено на цепочке глубины ' + DEPTH + ':');
  console.log(`  ПОЛНЫЙ вариант (${coreBytes} байт) восстанавливает цепочку побайтово`);
  console.log('  БЕЗ ЕДИНОГО приватного ключа — годится и для стороннего наблюдателя.');
  console.log('  Штатный сборщик для этого не годится: он справедливо требует ключ,');
  console.log('  соответствующий листу. Нужен отдельный восстановитель — его прототип здесь.');
  console.log(`  МИНИМУМ (${Buffer.from(JSON.stringify(minCore)).length} байт) требует ключ revault,`);
  console.log('  который у владельца и так есть, и даёт цепочку с теми же txid.');
  console.log('  ЭТО ПРОВЕРКА ПРИНЦИПА. Формат резерва, его версия и совместимость —');
  console.log('  отдельная работа; здесь доказано, что она осмысленна.');

  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
