// ВЫВОД АДРЕСОВ — ПРОТИВ УЗЛА, И ТРАТА С РАЗНЫХ ИНДЕКСОВ.
//
// Адрес — это место, куда ложатся деньги. Ошибись вывод хоть на одном индексе,
// и монета ляжет туда, откуда её не потратить: не украдут, но и не достанешь.
// Проверять это на согласии с собой бессмысленно, поэтому вторая сторона —
// сам узел: ему отдаётся ПУБЛИЧНЫЙ ключ счёта, и он выводит адреса сам.
//
// Две части:
//   1. сотня адресов обеих ветвей (получение и сдача) сверяется с deriveaddresses;
//   2. монеты кладутся на РАЗНЫЕ индексы и сметаются одним переводом — так
//      проверяется, что подпись верна не только для первого адреса.
//
// Запуск: ./scripts/with_regtest.sh test/differential/derive_addresses.regtest.js

require('../finish.js');
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync } = require('@scure/bip39');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { hex: hexCodec } = require('@scure/base');
const hexEnc = (b) => hexCodec.encode(b);
const { walletFromMnemonic, satsToBtc } = require('../../src/vault/wallet/embedded.js');

const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${process.env.AV_REGTEST_PORT || 18443}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const COIN = 1;                                   // coinType тестовых сетей

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

const M = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal will';
const N = 50;

(async () => {
  const w = walletFromMnemonic({ mnemonic: M, netKey: NETKEY });
  // Публичный ключ счёта в тестовой версии — именно его понимает узел.
  const acct = HDKey.fromMasterSeed(mnemonicToSeedSync(M), { private: 0x04358394, public: 0x043587cf })
    .derive(`m/86'/${COIN}'/0'`);
  const tpub = acct.publicExtendedKey;

  console.log('══ 1. сотня адресов: наш вывод против вывода узла ══\n');
  // Litecoin Core (ветка 0.21) знает taproot в консенсусе, но НЕ знает
  // дескрипторы tr(...): getdescriptorinfo отвечает «не та функция дескриптора».
  // Раньше тест на этом просто падал с сырой ошибкой — и поскольку скрипт
  // test:derive:ltc не входил ни в один поток, никто этого не видел.
  // Молча пропускать проверку нельзя: именно на Litecoin в этом раунде нашлась
  // самая опасная ошибка. Поэтому там, где узел не умеет tr(), сверка идёт на
  // уровне АДРЕСОВ: узел подтверждает каждый адрес и отдаёт его scriptPubKey,
  // а мы сверяем скрипт с тем, который вывели сами. Чего такая сверка НЕ даёт —
  // сказано вслух, а не спрятано.
  let trSupported = true;
  try { await node('getdescriptorinfo', [`tr(${tpub}/0/*)`]); }
  catch (e) { if (/not a valid descriptor function|не та функция/i.test(e.message)) trSupported = false; else throw e; }

  if (trSupported) {
    for (const [chain, name] of [[0, 'получение'], [1, 'сдача']]) {
      const info = await node('getdescriptorinfo', [`tr(${tpub}/${chain}/*)`]);
      const theirs = await node('deriveaddresses', [info.descriptor, [0, N - 1]]);
      const ours = [];
      for (let i = 0; i < N; i++) ours.push(chain === 0 ? w.receiveAddress(i) : w.changeAddress(i));
      const mismatch = ours.map((a, i) => (a === theirs[i] ? null : `${i}: ${a} против ${theirs[i]}`)).filter(Boolean);
      say(mismatch.length === 0, `ветвь «${name}»: ${N} адресов совпали с узлом до символа`, mismatch.slice(0, 3).join('; '));
    }
  } else {
    console.log('   узел не знает дескрипторы tr(...) — сверка идёт по АДРЕСАМ и их скриптам');
    console.log('   ЧЕГО ЭТА СВЕРКА НЕ ДАЁТ: вывод адресов из xpub узлом не перепроверяется,');
    console.log('   потому что этот узел не умеет выводить адреса по taproot-дескриптору.\n');
    const { OutScript, Address } = require('@scure/btc-signer');
    const card = NETWORKS[NETKEY];
    for (const [chain, name] of [[0, 'получение'], [1, 'сдача']]) {
      const bad = [];
      for (let i = 0; i < N; i++) {
        const a = chain === 0 ? w.receiveAddress(i) : w.changeAddress(i);
        const v = await node('validateaddress', [a]);
        if (!v || v.isvalid !== true) { bad.push(`${i}: узел считает адрес негодным`); continue; }
        if (v.address !== a) { bad.push(`${i}: узел вернул другой адрес ${v.address}`); continue; }
        // Скрипт, который узел вывел из адреса, обязан совпасть с нашим.
        const mineScript = hexEnc(OutScript.encode(Address(card).decode(a)));
        if (String(v.scriptPubKey).toLowerCase() !== mineScript) bad.push(`${i}: скрипт ${v.scriptPubKey} против нашего ${mineScript}`);
      }
      say(bad.length === 0, `ветвь «${name}»: ${N} адресов узел признал годными, и скрипт сошёлся`, bad.slice(0, 3).join('; '));
    }
  }

  console.log('\n══ 2. монеты на РАЗНЫХ индексах тратятся, а не застревают ══\n');
  const dest = await node('getnewaddress', [], true);
  const idxs = [0, 1, 7, 23, 49];
  for (const i of idxs) await node('sendtoaddress', [w.receiveAddress(i), 0.05], true);
  await node('generatetoaddress', [1, dest], true);

  const scan = await w.scan((m, p) => node(m, p), { count: 60 });
  say(scan.utxos.length >= idxs.length, `узел видит монеты на всех ${idxs.length} индексах`, `${scan.utxos.length} монет, всего ${satsToBtc(scan.total)}`);
  const seen = new Set(scan.utxos.map(u => u.index));
  say(idxs.every(i => seen.has(i)), 'каждая монета найдена именно на своём индексе', [...seen].sort((a, b) => a - b).join(','));

  // Сметаем всё одним переводом: подпись обязана быть верной для КАЖДОГО входа.
  const p = await w.prepareSend({ rpc: (m, pr) => node(m, pr), toAddress: dest, amount: '0', sendAll: true, feeRate: 4, count: 60 });
  say(p.inputs.length >= idxs.length, 'в перевод вошли монеты со всех индексов', `${p.inputs.length} входов`);
  const txid = await node('sendrawtransaction', [p.raw]);
  say(txid === p.txid, 'сеть ПРИНЯЛА перевод, подписанный ключами разных индексов', txid.slice(0, 16) + '…');
  await node('generatetoaddress', [1, dest], true);
  const after = await w.scan((m, pr) => node(m, pr), { count: 60 });
  say(after.total === 0n, 'после сметания на адресах кошелька не осталось ничего', `${satsToBtc(after.total)}`);

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
