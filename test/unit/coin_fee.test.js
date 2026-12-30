// КОМИССИЯ ПРОЕКТА В МОНЕТЕ (режим coin) — пока ANCR не торгуется.
//
// Комиссия 0,5 % от суммы сейфа уходит отдельным выходом ТОЙ ЖЕ транзакции
// быстрого вывода на адрес проекта. Здесь проверяется: адрес проекта обязан
// принадлежать сети, сумма округляется вверх и не бывает пылью, сборщик вывода
// кладёт выход куда надо и сводит баланс, а локальный документ политики (тестовая
// лазейка) работает ТОЛЬКО на regtest.

require('../finish.js');
const fs = require('fs'), os = require('os'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { randomBytes } = require('crypto');
const A = require('../../src/vault/fee_control/ancr_fee.js');
const { buildUnvaultState } = require('../../src/vault/covenant/covenant.js');
const { buildUnvaultSpend, dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
const { parseTx } = require('../../src/vault/tx_parser/parse.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
const { generateRevaultKey } = require('../../src/vault/keys/domains.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = async (fn) => { try { await fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };
const K = () => { const priv = Uint8Array.from(randomBytes(32)); return { priv, pub: schnorr.getPublicKey(priv) }; };

const NET = 'btc-regtest', net = NETWORKS[NET];
const projectKey = K();
const PROJECT = btc.p2wpkh(require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(projectKey.priv, true), net).address;
const policy = (o = {}) => ({ [NET]: { ...A.FEE_POLICY[NET], mode: 'coin', coinFeeAddress: PROJECT, ...o } });
const vaultOf = (sats) => ({ netKey: NET, funding: { txid: 'ab'.repeat(32), vout: 0, amount: String(sats) } });

(async () => {
  console.log('══ политика «комиссия в монете» ══\n');
  const p = A.policyFor(NET, policy());
  say(p && p.mode === 'coin' && p.coinFeeAddress === PROJECT && /^[0-9a-f]+$/.test(p.coinFeeScript), 'режим coin с адресом проекта принят');
  say(A.policyFor(NET, policy({ coinFeeAddress: PROJECT.toUpperCase() })).coinFeeAddress === PROJECT, 'адрес заглавными (из QR) приводится к строчному');
  const signetAddr = btc.p2wpkh(require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(projectKey.priv, true), NETWORKS['btc-signet']).address;
  say(await codeOf(() => A.policyFor(NET, policy({ coinFeeAddress: signetAddr }))) === 'BAD_COIN_FEE_ADDRESS', 'адрес другой сети (signet в regtest) отвергнут: комиссия ушла бы в пустоту');
  say(await codeOf(() => A.policyFor(NET, policy({ coinFeeAddress: 'не адрес' }))) === 'BAD_COIN_FEE_ADDRESS', 'мусор вместо адреса отвергнут');
  say(await codeOf(() => A.policyFor(NET, policy({ feeBps: 0 }))) === 'FEE_POLICY_INCOMPLETE', 'включить комиссию в монете со ставкой 0 нельзя');
  say(await codeOf(() => A.policyFor(NET, policy({ feeBps: 51 }))) === 'FEE_POLICY_INCOMPLETE', 'ставку выше потолка 0,5 % политика не принимает');
  say(await codeOf(() => A.policyFor(NET, policy({ mode: 'x' }))) === 'FEE_POLICY_INCOMPLETE', 'неизвестный режим отвергнут');
  say(A.policyFor(NET, policy({ mode: 'off' })) === null, 'режим off — комиссии нет');

  console.log('\n══ сколько ══\n');
  const dust = dustThresholdFor(hex.decode(p.coinFeeScript), NET);
  say(A.coinFeeForVault(vaultOf(1_000_000), p).amount === 5000n, 'сейф 0.01 BTC → 5 000 сат (0,5 %)');
  say(A.coinFeeForVault(vaultOf(100_000), p).amount === 500n, 'сейф 0.001 BTC → 500 сат');
  say(A.coinFeeForVault(vaultOf(100_001), p).amount === 501n, 'округление вверх: проект не недополучает на долю сатоши');
  say(A.coinFeeForVault(vaultOf(10_000), p).amount === dust, `комиссия меньше порога пыли поднимается до него (${dust} сат), иначе сеть отвергла бы весь вывод`);
  say(await codeOf(() => A.coinFeeForVault({ netKey: NET, funding: { amount: '0' } }, p)) === 'BAD_BUNDLE', 'сейф без суммы — комиссия не считается');
  const d = await A.assertFastWithdrawPaid({ bundle: vaultOf(1_000_000), path: 'normal', txHash: null, ethRpc: null, policy: policy() });
  say(d.required && d.mode === 'coin' && d.output.amount === 5000n && d.output.address === PROJECT, 'решение для быстрого вывода: добавить выход 5 000 сат на адрес проекта');
  const slow = await A.assertFastWithdrawPaid({ bundle: vaultOf(1_000_000), path: 'deviceLoss', txHash: null, ethRpc: null, policy: policy() });
  say(slow.required === false, 'медленный вывод бесплатен и в режиме «в монете»');

  console.log('\n══ сборщик вывода с комиссией проекта ══\n');
  const main = K(), pult = K(), revault = Object.assign(generateRevaultKey(), { keepPriv: true });
  const U = buildUnvaultState({ mainPub: main.pub, pultPub: pult.pub, revaultPub: revault.pub, netKey: NET, level: 'TEST_FAST' });
  const utxo = { txid: 'cd'.repeat(32), vout: 0, amount: 1_000_000n, confirmations: U.N };
  const dest = btc.p2tr(K().pub, undefined, net, true).address;
  const pf = { script: p.coinFeeScript, amount: 5000n };
  const build = (o = {}) => buildUnvaultSpend({ unvaultState: U, path: 'normal', utxo, toAddress: dest, sendAmount: 'all', feeSats: 1500n,
                                                keys: { main, pult }, network: net, projectFee: pf, ...o });
  const s = build();
  const t = parseTx(s.raw, [utxo.amount]);
  say(t.outputs.length === 2 && t.outputs[1].script === p.coinFeeScript && t.outputs[1].amount === 5000n,
      'второй выход — ровно комиссия проекта на его адрес');
  say(t.outputs[0].amount === 1_000_000n - 1500n - 5000n && t.fee === 1500n, 'получателю — всё минус комиссия сети и комиссия проекта; баланс сходится');
  say(s.projectFee === 5000n, 'сборщик сообщает сумму комиссии проекта');
  const plain = parseTx(build({ projectFee: null }).raw, [utxo.amount]);
  say(plain.outputs.length === 1 && plain.outputs[0].amount === 1_000_000n - 1500n, 'без комиссии проекта вывод прежний: один выход');
  say(await codeOf(() => build({ projectFee: { script: hex.encode(U.p.script), amount: 5000n } })) === 'BAD_PROJECT_FEE',
      'комиссия на адрес UNVAULT отвергнута: деньги остались бы под таймлоком');
  say(await codeOf(() => build({ projectFee: { script: p.coinFeeScript, amount: dust - 1n } })) === 'DUST_PROJECT_FEE', 'комиссия ниже порога пыли отвергнута');
  say(await codeOf(() => build({ projectFee: { script: p.coinFeeScript, amount: 0n } })) === 'BAD_PROJECT_FEE', 'нулевая комиссия отвергнута');
  say(await codeOf(() => build({ sendAmount: 1_000_000n - 1500n })) === 'INSUFFICIENT', 'названная сумма без места под комиссию проекта — «не хватает», а не тихий вычет');

  console.log('\n══ команда вывода сверяет выход комиссии по байтам ══\n');
  {
    // Сборщик кладёт выход правильно, поэтому последний рубеж в команде на
    // живом прогоне не срабатывает. Он закреплён по тексту команды: без него
    // подменённый сборщик или зависимость могли бы подложить «комиссию» на чужой
    // адрес, а человек подтвердил бы её как комиссию проекта.
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'vault_withdraw.js'), 'utf8');
    say(src.includes('p.outputs[1].script === projectFee.script && p.outputs[1].amount === projectFee.amount'),
        'vault_withdraw: выход комиссии сверяется и по адресу, и по сумме');
    say(/p\.outputs\.length !== expected/.test(src) && /const expected = projectFee \? 2 : 1;/.test(src),
        'vault_withdraw: лишний выход в транзакции вывода — отказ');
    const iFee = src.indexOf('const feeOk'), iConfirm = src.indexOf("await confirm('Всё верно?')"), iPub = src.indexOf("await publish(rpc, spend.raw");
    say(iFee > 0 && iFee < iConfirm && iConfirm < iPub, 'vault_withdraw: сверка байтов стоит до вопроса человеку и до отправки');
  }

  console.log('\n══ адрес комиссии из окружения — только regtest ══\n');
  // Тестовая лазейка для живого узла. На публичных сетях она обязана молчать,
  // иначе любой, кто задаст переменную, включил бы комиссию на боевой сети.
  process.env.AV_REGTEST_COIN_FEE_ADDRESS = PROJECT;
  const rp = A.policyFor(NET, A.codePolicy(NET));
  say(rp && rp.mode === 'coin' && rp.coinFeeAddress === PROJECT, 'на regtest адрес из окружения включает комиссию в монете');
  say(await codeOf(() => A.policyFor('btc-signet', A.codePolicy('btc-signet')).coinFeeAddress) === 'прошло'
      && A.policyFor('btc-signet', A.codePolicy('btc-signet')).coinFeeAddress === A.FEE_POLICY['btc-signet'].coinFeeAddress,
      'на signet переменная окружения не читается — адрес комиссии остаётся тем, что в коде');
  say(['btc-mainnet', 'ltc-mainnet'].every(k => A.policyFor(k, A.codePolicy(k)).coinFeeAddress === A.FEE_POLICY[k].coinFeeAddress && A.FEE_POLICY[k].coinFeeAddress !== PROJECT)
      && A.policyFor('ltc-testnet4', A.codePolicy('ltc-testnet4')) === null,
      'на боевых и тестовых сетях переменная окружения не читается — адрес только из кода');
  delete process.env.AV_REGTEST_COIN_FEE_ADDRESS;
  say(A.policyFor(NET, A.codePolicy(NET)) === null, 'без переменной на regtest действует таблица из кода — выключено');

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(x => { console.error(x); process.exit(2); });
