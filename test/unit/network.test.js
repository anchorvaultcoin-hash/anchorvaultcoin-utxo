// Проверки разделения сетей и правил обращения с ключами.
require('../finish.js');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { NETWORKS, levelsFor, blocksForDays, requireFullSupport, capabilityOf, releasedMainnets } = require('../../src/vault/network_rules/networks.js');
const { deriveAuthKey, generateBurnKey, validateKeySet } = require('../../src/vault/keys/keys.js');
const { buildVault } = require('../../src/vault/policy/vault.js');

let ok=0, bad=0;
const t=(good,label,detail='')=>{good?ok++:bad++;console.log(`${good?'OK  ':'FAIL'} ${label}`);if(detail)console.log(`       ${detail}`)};
const fails=(label,fn,code)=>{try{fn();t(false,label,'ошибки не было, а должна была быть');}
  catch(e){t(e.code===code||e.message.includes(code),label,`${e.code||''} ${e.message}`);}};
const H=b=>hex.encode(b);

const M1='abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const M2='legal winner thank year wave sausage worth useful legal winner thank yellow';

console.log('── таймлоки в сутках, а не в блоках ──');
const LB=levelsFor('btc-mainnet'), LL=levelsFor('ltc-mainnet');
t(LB.VAULT.N===432 && LL.VAULT.N===1728,
  'VAULT: 3 суток = 432 блока в BTC и 1728 в LTC',
  `BTC N=${LB.VAULT.N} M=${LB.VAULT.M}   LTC N=${LL.VAULT.N} M=${LL.VAULT.M}`);
t(LL.VAULT.N/LB.VAULT.N===4, 'у LTC блоки вчетверо быстрее — блоков вчетверо больше',
  'если бы поставили одинаковые числа, в LTC защита была бы вчетверо короче обещанной');
fails('слишком длинный таймлок не влезает в CSV', ()=>blocksForDays(NETWORKS['ltc-mainnet'],200), 'лимит CSV');

console.log('\n── разделение сетей ──');
const kBTC=deriveAuthKey(M1,'btc-mainnet'), kLTC=deriveAuthKey(M1,'ltc-mainnet');
t(H(kBTC.pub)!==H(kLTC.pub), 'одна фраза даёт разные ключи в BTC и LTC',
  `${kBTC.path} против ${kLTC.path}`);

const mk=(m,n,o)=>deriveAuthKey(m,n,o);
const burn=generateBurnKey();
const vBTC=buildVault({mainPub:mk(M1,'btc-mainnet').pub,pultPub:mk(M2,'btc-mainnet').pub,
  recoveryPub:mk(M2,'btc-mainnet',{index:1}).pub,burnPub:burn.pub,level:'VAULT',
  network:NETWORKS['btc-mainnet'],netKey:'btc-mainnet'});
const vLTC=buildVault({mainPub:mk(M1,'ltc-mainnet').pub,pultPub:mk(M2,'ltc-mainnet').pub,
  recoveryPub:mk(M2,'ltc-mainnet',{index:1}).pub,burnPub:burn.pub,level:'VAULT',
  network:NETWORKS['ltc-mainnet'],netKey:'ltc-mainnet',levels:LL});
t(vBTC.p.address.startsWith('bc1p') && vLTC.p.address.startsWith('ltc1p'),
  'адреса сейфов имеют разные префиксы', `${vBTC.p.address.slice(0,20)}…  /  ${vLTC.p.address.slice(0,20)}…`);

const decodesIn=(addr,net)=>{try{btc.Address(net).decode(addr);return true}catch{return false}};
t(!decodesIn(vBTC.p.address, NETWORKS['ltc-mainnet']), 'BTC-адрес не разбирается как LTC');
t(!decodesIn(vLTC.p.address, NETWORKS['btc-mainnet']), 'LTC-адрес не разбирается как BTC');

// Скрипт обязан нести именно ТОТ таймлок, что посчитан для своей сети.
// Здесь ловится ошибка «одинаковые числа блоков во всех сетях».
const csvIn = script => { const n=script[0]; let v=0;
  for(let i=n;i>=1;i--) v=(v<<8)|script[i]; return v; };
t(csvIn(vBTC.scripts.leafSolo)===LB.VAULT.N && csvIn(vLTC.scripts.leafSolo)===LL.VAULT.N,
  'в скрипт зашит таймлок своей сети, а не чужой',
  `BTC ${csvIn(vBTC.scripts.leafSolo)} блоков, LTC ${csvIn(vLTC.scripts.leafSolo)} блоков`);
t(vBTC.p.address!==vLTC.p.address,'адреса сейфов различаются');

console.log('\n── правила обращения с ключами ──');
const good={main:mk(M1,'btc-mainnet'),recovery:mk(M2,'btc-mainnet'),pult:mk(M2,'btc-mainnet',{index:5}),burn:generateBurnKey()};
t(validateKeySet(good)===true,'корректный набор ключей принимается');

fails('main и recovery — один и тот же ключ',
  ()=>validateKeySet({...good,recovery:good.main}), 'DUPLICATE_KEY');
fails('burn выведен из фразы, а не случаен',
  ()=>validateKeySet({...good,burn:mk(M1,'btc-mainnet',{index:9})}), 'BURN_NOT_EPHEMERAL');
fails('ключ не передан',
  ()=>validateKeySet({...good,pult:undefined}), 'MISSING_KEY');

console.log('\n── сборщик сейфа тоже проверяет ключи ──');
fails('сейф с одинаковыми main и recovery не собирается',
  ()=>buildVault({mainPub:good.main.pub,pultPub:good.pult.pub,recoveryPub:good.main.pub,
    burnPub:good.burn.pub,level:'VAULT',network:NETWORKS['btc-mainnet'],netKey:'btc-mainnet'}), 'совпадают');
fails('сейф с несуществующим уровнем не собирается',
  ()=>buildVault({mainPub:good.main.pub,pultPub:good.pult.pub,recoveryPub:good.recovery.pub,
    burnPub:good.burn.pub,level:'BUNKER',network:NETWORKS['btc-mainnet'],netKey:'btc-mainnet'}), 'уровень');

console.log('\n── карточка сети решает, какая схема доступна ──');
t(requireFullSupport('btc-mainnet').ticker==='BTC','BTC проходит проверку на полную схему');
t(requireFullSupport('ltc-mainnet').ticker==='LTC','LTC проходит проверку на полную схему');
fails('BCH отклонён: скрипт виден целиком',   ()=>requireFullSupport('bch-mainnet'),  'reduced');
fails('Dash отклонён: ковкость txid не закрыта',()=>requireFullSupport('dash-mainnet'), 'weak');
fails('DOGE отклонён: нет относительных таймлоков',()=>requireFullSupport('doge-mainnet'),'minimal');

// Попытка обойти проверку, подсунув карточку сети напрямую в сборщик.
fails('сейф не собирается для отклонённой сети даже в обход проверки',
  ()=>buildVault({mainPub:good.main.pub,pultPub:good.pult.pub,recoveryPub:good.recovery.pub,
    burnPub:good.burn.pub,level:'VAULT',network:NETWORKS['doge-mainnet'],netKey:'doge-mainnet'}),
  'отклонена');

// Уровень считается из возможностей, а не проставляется вручную.
// РАНЬШЕ здесь в таблицу дописывалась поддельная карточка с support:'full'.
// После заморозки таблицы (исправление B-5 по аудиту REPORT_15) дописать её
// нельзя вовсе — это СТРОГО СИЛЬНЕЕ прежней проверки. Проверяем оба свойства.
const spoof={...NETWORKS['doge-mainnet'],support:'full'};
try{NETWORKS['doge-spoof']=spoof;}catch(e){}
t(NETWORKS['doge-spoof']===undefined,
  'таблицу сетей нельзя дописать поддельной карточкой (заморожена)');

// Независимый пересчёт уровня ТОЛЬКО из supports: поле support не участвует.
// Оракул написан здесь заново, а не взят из кода — совпадение что-то значит.
const tierFrom=s=>(!s.cltv&&!s.csv)?'none'
  :!s.csv?'minimal'
  :(!s.taproot&&!s.malleabilityFixed)?'weak'
  :!s.taproot?'reduced':'full';
for(const nk of Object.keys(NETWORKS))
  t(capabilityOf(nk).tier===tierFrom(NETWORKS[nk].supports),
    `${nk}: уровень выведен из supports, а не из поля support`,
    `вычислено ${capabilityOf(nk).tier}, в карточке support=${NETWORKS[nk].support}`);

// Находка B-13: ярлык support обязан совпадать с вычисленным уровнем, иначе
// интерфейс покажет монету безопаснее, чем она есть.
for(const nk of Object.keys(NETWORKS))
  t(NETWORKS[nk].support===capabilityOf(nk).tier,
    `${nk}: ярлык support совпадает с вычисленным уровнем`,
    `ярлык ${NETWORKS[nk].support}, вычислено ${capabilityOf(nk).tier}`);

// Решение по выпуску (REPORT_22, вопрос 4). Боевая сеть входит в выпуск только
// при полном уровне И пакетном релее: без него разгон отмены — гонка (F2).
console.log('\n── выпуск ──');
const rel=releasedMainnets();
t(rel.length===2 && rel.includes('btc-mainnet') && rel.includes('ltc-mainnet'), 'в выпуске Bitcoin и Litecoin', rel.join(','));
t(NETWORKS['ltc-mainnet'].release==='v1', 'Litecoin в выпуске после репетиции на testnet4');
for(const nk of Object.keys(NETWORKS)){
  const c=NETWORKS[nk];
  t(['v1','deferred','test','rejected'].includes(c.release), `${nk}: поле release заполнено`, String(c.release));
  // Правило выпуска: main + full, и либо пакетный релей у узла (BTC),
  // либо ключевой якорь + пол ставки предподписей (LTC, RELAY_RBF_DECISION).
  if(c.release==='v1')
    t(c.chain==='main' && capabilityOf(nk).tier==='full' &&
      (c.supports.packageRelay===true || (c.anchor==='p2wsh-key' && c.presignMinFeeRate>0)),
      `${nk}: выпуск = main + full + (пакетный релей | ключевой якорь + пол ставки)`);
  if(c.chain!=='main') t(c.release==='test', `${nk}: не-main сеть помечена test`);
  if(capabilityOf(nk).tier!=='full') t(c.release==='rejected', `${nk}: ниже full — только rejected`);
}
t(!rel.some(nk=>NETWORKS[nk].supports.packageRelay===false && NETWORKS[nk].anchor!=='p2wsh-key'),
  'сеть без пакетного релея попадает в выпуск только с ключевым якорём');

// ── R8-6: узел обязан быть в той сети, которую назвали ──────────────────────
// Хэши нулевых блоков взяты У САМИХ УЗЛОВ (bitcoind и litecoind этого проекта,
// запуск без сети, getblockhash 0), а не из памяти: ошибка в одном знаке здесь
// означала бы либо вечный отказ, либо сверку с несуществующей сетью.
const { assertNodeNetwork } = require('../../src/vault/network_rules/networks.js');
const GENESIS = {
  'btc-mainnet':  '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  'btc-signet':   '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
  'btc-regtest':  '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  'ltc-mainnet':  '12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2',
  'ltc-testnet4': '4966625a4b2851d9fdee139e56211a0d88575f59ed816ff5e6a63deb4e3e29a0',
  'ltc-regtest':  '530827f38f93b43ed12af0b3ad25a288dc02ed74d6d7857862df51fc56c416f9',
};
(async () => {
  for (const [nk, g] of Object.entries(GENESIS))
    t(NETWORKS[nk].genesis === g, `${nk}: хэш нулевого блока в карточке тот, что отдаёт узел`);
  t(new Set(Object.values(GENESIS)).size === 6, 'у всех шести сетей нулевые блоки разные — сеть называется однозначно');
  for (const nk of Object.keys(NETWORKS))
    if (capabilityOf(nk).tier === 'full') t(/^[0-9a-f]{64}$/.test(NETWORKS[nk].genesis || ''), `${nk}: у поддерживаемой сети хэш нулевого блока записан`);
  const nodeOf = (nk) => async (m) => { if (m === 'getblockhash') return GENESIS[nk]; throw new Error('нет такого метода'); };
  const codeOf = async (fn) => { try { await fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-signet'), 'btc-signet')) === 'прошло', 'узел в названной сети — проверка проходит');
  // Главное: тестовое имя сети при БОЕВОМ узле. На этом держится запрет майнета и лимит вклада.
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-mainnet'), 'btc-regtest')) === 'NODE_NETWORK_MISMATCH',
    'боевой узел под именем тестовой сети отвергнут');
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-mainnet'), 'btc-signet')) === 'NODE_NETWORK_MISMATCH',
    'боевой узел под именем signet отвергнут');
  // Имя цепи «main» у Bitcoin и Litecoin одинаковое — различает их только нулевой блок.
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-mainnet'), 'ltc-mainnet')) === 'NODE_NETWORK_MISMATCH',
    'узел Bitcoin под именем Litecoin отвергнут, хотя цепь у обоих называется main');
  t(await codeOf(() => assertNodeNetwork(nodeOf('ltc-regtest'), 'btc-regtest')) === 'NODE_NETWORK_MISMATCH',
    'regtest Litecoin под именем regtest Bitcoin отвергнут');
  t(await codeOf(() => assertNodeNetwork(async () => { throw new Error('узел лежит'); }, 'btc-signet')) === 'NODE_FAILED',
    'узел не ответил — это отказ, а не «сеть подходит»');
  t(await codeOf(() => assertNodeNetwork(async () => null, 'btc-signet')) === 'NODE_NETWORK_MISMATCH', 'пустой ответ узла — отказ');
  t(await codeOf(() => assertNodeNetwork(async () => GENESIS['btc-signet'].toUpperCase(), 'btc-signet')) === 'прошло', 'регистр хэша не важен');
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-signet'), 'нет-такой-сети')) === 'UNKNOWN_NETWORK', 'неизвестная сеть отвергнута');
  t(await codeOf(() => assertNodeNetwork(nodeOf('btc-mainnet'), 'bch-mainnet')) === 'NO_GENESIS',
    'сеть без записанного нулевого блока сверить не с чем — отказ, а не молчаливое «подходит»');

  // ── выпуск в боевую сеть и лимит вклада ────────────────────────────────────
  const { MAINNET_RELEASE, assertMainnetOpen, assertVaultAmount } = require('../../src/vault/network_rules/networks.js');
  const sync = (fn) => { try { fn(); return 'прошло'; } catch (e) { return e.code || e.message; } };
  // Сегодняшнее состояние (18.11.2026, решение Creator): основная сеть ОТКРЫТА —
  // сейфы с лимитом вклада и отправка из кошелька приложения. Эти проверки
  // обязаны упасть, если таблицу поменяют, — и тогда их меняют осознанно, вместе с ней.
  for (const nk of ['btc-mainnet', 'ltc-mainnet'])
    for (const feat of ['vault', 'wallet'])
      t(sync(() => assertMainnetOpen(nk, feat)) === 'прошло', `${nk}: открыто «${feat}»`);
  t(sync(() => assertMainnetOpen('btc-mainnet', 'deposit')) === 'MAINNET_BLOCKED', 'не названная в таблице возможность остаётся закрытой');
  for (const nk of ['bch-mainnet', 'dash-mainnet', 'doge-mainnet'])
    t(sync(() => assertMainnetOpen(nk, 'vault')) === 'MAINNET_BLOCKED', `${nk}: записи о выпуске нет — закрыто`);
  for (const nk of ['btc-regtest', 'btc-signet', 'ltc-testnet4', 'ltc-regtest'])
    t(sync(() => assertMainnetOpen(nk, 'vault')) === 'прошло', `${nk}: тестовая сеть открыта всегда`);
  t(sync(() => assertMainnetOpen('нет-такой', 'vault')) === 'UNKNOWN_NETWORK', 'неизвестная сеть — отказ, а не «не боевая, значит можно»');
  t(Object.isFrozen(MAINNET_RELEASE) && Object.isFrozen(MAINNET_RELEASE['btc-mainnet']), 'таблица выпуска заморожена: изнутри процесса её не открыть');
  t(sync(() => { 'use strict'; MAINNET_RELEASE['btc-mainnet'].vaultCapSats = 10n ** 15n; }) !== 'прошло' && MAINNET_RELEASE['btc-mainnet'].vaultCapSats === 1000000n,
    'поднять лимит присваиванием изнутри процесса нельзя');
  t(sync(() => { 'use strict'; MAINNET_RELEASE['doge-mainnet'] = { vault: true }; }) !== 'прошло' && !MAINNET_RELEASE['doge-mainnet'],
    'открыть другую сеть присваиванием нельзя');
  // Открывается ТОЛЬКО названная возможность и только значением true.
  const opened = { 'btc-mainnet': { vault: true, vaultMinSats: 100000n, vaultCapSats: 1000000n } };
  t(sync(() => assertMainnetOpen('btc-mainnet', 'vault', opened)) === 'прошло', 'с открытой записью сейфы в боевой сети разрешены');
  t(sync(() => assertMainnetOpen('btc-mainnet', 'wallet', opened)) === 'MAINNET_BLOCKED', 'открыт сейф — кошелёк остаётся закрытым: возможности открываются поимённо');
  t(sync(() => assertMainnetOpen('btc-mainnet', 'vault', { 'btc-mainnet': { vault: 1 } })) === 'MAINNET_BLOCKED', 'открывает только true, а не «что-то похожее на да»');
  t(sync(() => assertMainnetOpen('ltc-mainnet', 'vault', opened)) === 'MAINNET_BLOCKED', 'открытый Bitcoin не открывает Litecoin');
  // Лимит вклада: границы включительно, и он действует даже при закрытом выпуске.
  const R = MAINNET_RELEASE['btc-mainnet'];
  t(R.vaultMinSats === 100000n && R.vaultCapSats === 1000000n, 'лимит вклада Bitcoin: от 0.001 до 0.01 BTC на один сейф');
  t(sync(() => assertVaultAmount('btc-mainnet', R.vaultCapSats)) === 'прошло', 'сумма ровно в лимит проходит');
  t(sync(() => assertVaultAmount('btc-mainnet', R.vaultCapSats + 1n)) === 'VAULT_CAP', 'на один сатоши больше лимита — отказ');
  t(sync(() => assertVaultAmount('btc-mainnet', R.vaultMinSats)) === 'прошло', 'наименьшая сумма проходит');
  t(sync(() => assertVaultAmount('btc-mainnet', R.vaultMinSats - 1n)) === 'VAULT_TOO_SMALL', 'на один сатоши меньше наименьшей — отказ');
  t(sync(() => assertVaultAmount('btc-mainnet', 100_000_000n)) === 'VAULT_CAP', 'целый биткоин в один сейф не кладётся');
  t(sync(() => assertVaultAmount('doge-mainnet', 500000n)) === 'NO_VAULT_LIMIT', 'боевая сеть без записанного лимита сейф не получает: «не задан» не значит «без лимита»');
  const RL = MAINNET_RELEASE['ltc-mainnet'];
  t(RL.vaultMinSats === 10000000n && RL.vaultCapSats === 1000000000n, 'лимит вклада Litecoin: от 0.1 до 10 LTC на один сейф');
  t(sync(() => assertVaultAmount('ltc-mainnet', RL.vaultCapSats + 1n)) === 'VAULT_CAP' && sync(() => assertVaultAmount('ltc-mainnet', RL.vaultMinSats - 1n)) === 'VAULT_TOO_SMALL',
    'Litecoin: за пределами лимита — отказ');
  t(sync(() => assertVaultAmount('btc-mainnet', 500000n, { 'btc-mainnet': { vault: true } })) === 'NO_VAULT_LIMIT',
    'сеть открыта, а лимит в записи забыт — сейф не создаётся: открыть сеть без лимита нельзя');
  t(sync(() => assertVaultAmount('btc-regtest', 5_000_000_000n)) === 'прошло', 'на тестовой сети лимита нет');
  t(sync(() => assertVaultAmount('нет-такой', 1n)) === 'UNKNOWN_NETWORK', 'неизвестная сеть — отказ');

  // Лимит держит САМ createVault, а не только команда: правило, стоящее у одного
  // вызывающего, держится до первого второго. Проверяется без узла, на боевых
  // параметрах сети; пополнение — макет (построено, но не отправлено).
  {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { createVault } = require('../../src/vault/covenant/lifecycle.js');
    const { withSetupSigners } = require('../../src/vault/signer/setup_signer.js');
    const { generateRevaultKey } = require('../../src/vault/keys/domains.js');
    const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
    const { randomBytes } = require('crypto');
    const K = () => { const p = Uint8Array.from(randomBytes(32)); return { priv: p, pub: schnorr.getPublicKey(p) }; };
    const tryCreate = async (amount) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-cap-'));
      const main = K(), pult = K();
      try {
        const V = await withSetupSigners(2, ss => createVault({ dir, netKey: 'btc-mainnet', level: 'SAFE', mainPub: main.pub, pultPub: pult.pub,
          revault: Object.assign(generateRevaultKey(), { keepPriv: true }), signers: ss, chainDepth: 1,
          anchorPub: secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)), true),
          fund: async () => ({ txid: 'ab'.repeat(32), vout: 0, amount, raw: null }) }));
        return { code: 'создан', ready: fs.existsSync(path.join(dir, 'READY')), amount: V.bundle.funding.amount };
      } catch (e) { return { code: e.code || e.message, ready: fs.existsSync(path.join(dir, 'READY')), bundle: fs.existsSync(path.join(dir, 'bundle.json')) }; }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };
    const over = await tryCreate(R.vaultCapSats + 1n);
    t(over.code === 'VAULT_CAP' && !over.ready && !over.bundle, 'createVault: сумма выше лимита — сейф НЕ создаётся, на диске ничего нет (' + over.code + ')');
    const under = await tryCreate(R.vaultMinSats - 1n);
    t(under.code === 'VAULT_TOO_SMALL' && !under.ready, 'createVault: сумма ниже наименьшей — сейф не создаётся (' + under.code + ')');
    const exact = await tryCreate(R.vaultCapSats);
    t(exact.code === 'создан' && exact.ready, 'createVault: сумма ровно в лимит — сейф создаётся на боевых параметрах (' + exact.code + ')');
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(bad?1:0);
})().catch(e => { console.error(e); process.exit(2); });
