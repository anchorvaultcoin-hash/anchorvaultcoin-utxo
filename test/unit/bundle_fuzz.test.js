// A-2 (REPORT_24): повреждённый bundle с пересчитанной контрольной суммой обязан
// давать VaultInvalid (или родственный код), никогда — необработанное исключение
// и никогда — «принят». Сторож на таком файле не падает.
require('../finish.js');
const R=require('path').join(__dirname,'..','..');
const { verifyBundle, checksumOf, createVault } = require(R+'/src/vault/covenant/lifecycle.js');
const { withSetupSigners } = require(R+'/src/vault/signer/setup_signer.js');
const { generateRevaultKey } = require(R+'/src/vault/keys/domains.js');
const { schnorr, secp256k1 } = require(R+'/node_modules/@noble/curves/secp256k1.js'); const { randomBytes } = require('crypto');
const fs=require('fs'),os=require('os'),path=require('path');
const { makeWsh } = require('../new_vault.js');
const K=()=>{const p=Uint8Array.from(randomBytes(32));return {priv:p,pub:schnorr.getPublicKey(p)}};
(async()=>{
  const main=K(),pult=K(); const A=secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)),true);
  const V=await withSetupSigners(2, ss=>createVault({ dir:fs.mkdtempSync(path.join(os.tmpdir(),'av-fz-')), netKey:'btc-regtest', level:'TEST_FAST', mainPub:main.pub, pultPub:pult.pub, revault:Object.assign(generateRevaultKey(),{keepPriv:true}), signers:ss, chainDepth:1, fund:async a=>({txid:'ab'.repeat(32),vout:0,amount:50_000_000n,raw:null}), anchorPub:A }));
  const N = await makeWsh({ depth: 1 });
  let total = 0, crash = 0;
  // Одна и та же порча — для обоих видов сейфа: прежнего (Taproot) и нынешнего (P2WSH).
  for (const [kind, b] of [['прежний', V.bundle], ['нынешний', N.bundle]]) {
  console.log(`── ${kind} вид сейфа ──`);
  const reseal = x => { const { checksum, ...rest } = x; return { ...rest, checksum: checksumOf(rest) }; };
  const cases = {
    'amount = "1e5"': x=>{x.funding.amount='1e5'}, 'amount = "-100"': x=>{x.funding.amount='-100'}, 'amount = null': x=>{x.funding.amount=null},
    'amount = 1.5': x=>{x.funding.amount=1.5}, 'vout = "0"': x=>{x.funding.vout='0'}, 'vout = -1': x=>{x.funding.vout=-1},
    'level = "__proto__"': x=>{x.level='__proto__'}, 'level = "constructor"': x=>{x.level='constructor'},
    'netKey = "__proto__"': x=>{x.netKey='__proto__'}, 'netKey = "constructor"': x=>{x.netKey='constructor'}, 'netKey = "toString"': x=>{x.netKey='toString'},
    'keys.main = 123': x=>{x.keys.main=123}, 'keys.main нечётный hex': x=>{x.keys.main=x.keys.main.slice(1)}, 'keys.anchor = 123': x=>{x.keys.anchor=123},
    'raw не hex': x=>{x.presigned.unvault.raw='zz'+x.presigned.unvault.raw.slice(2)}, 'raw = ""': x=>{x.presigned.unvault.raw=''}, 'raw = null': x=>{x.presigned.unvault.raw=null},
    'chain.levels = {}': x=>{x.presigned.chain.levels={}}, 'chain.depth = -1': x=>{x.presigned.chain.depth=-1; x.presigned.chain.levels=[]},
    'chain.depth = "1"': x=>{x.presigned.chain.depth='1'}, 'levels[0] = null': x=>{x.presigned.chain.levels[0]=null},
    'levels[0].cancel = "x"': x=>{x.presigned.chain.levels[0].cancel='x'}, 'levels[0].from = null': x=>{x.presigned.chain.levels[0].from=null},
    'N = "20"': x=>{x.N=String(x.N)}, 'fee = "1e3"': x=>{x.presigned.unvault.fee='1e3'}, 'fee = -1': x=>{x.presigned.unvault.fee=-1},
    'unvault.scripts = null': x=>{x.unvault.scripts=null}, 'vault = null': x=>{x.vault=null}, 'keys = null': x=>{x.keys=null},
    'anchor = "abc"': x=>{x.presigned.unvault.anchor='abc'}, 'presigned = {}': x=>{x.presigned={}},
    'version = "1"': x=>{x.version='1'}, 'huge amount': x=>{x.funding.amount='9'.repeat(40)},
    // AV-06: гигантские hex-поля отвергаются схемой ДО parseTx (и быстро).
    'raw = 8 МБ hex': x=>{x.presigned.unvault.raw='00'.repeat(4*1024*1024)},
    'levels[1].transition.raw = 1 МБ': x=>{x.presigned.chain.levels[1].transition.raw='ab'.repeat(512*1024)},
    'funding.raw = 1 МБ': x=>{x.funding.raw='ab'.repeat(512*1024)},
    'vault.script = 1 МБ': x=>{x.vault.script='ab'.repeat(512*1024)},
    // Раунд 7, пробные мутанты M193-M198: эти поля не подменял НИ ОДИН тест, и
    // соответствующие проверки в verifyBundle можно было снять незамеченно.
    // Подмена идёт вместе с ПЕРЕСЧЁТОМ контрольной суммы (reseal) — именно так
    // поступит тот, кто может писать файл паспорта; без пересчёта проверка
    // падала бы на сумме, не доходя до сути.
    'version = 3 (чужой формат)': [x=>{x.version=3}, 'BUNDLE_VERSION'],
    // Паспорт одного вида под номером другого: форма у них разная.
    'version другого вида': [x=>{x.version=3-x.version}, 'BUNDLE_SCHEMA'],
    'version = 0': [x=>{x.version=0}, 'BUNDLE_VERSION'],
    'N + 1 (таймлок в файле не тот)': [x=>{x.N=x.N+1}, 'TIMELOCK_MISMATCH'],
    'P + 1': [x=>{x.P=x.P+1}, 'TIMELOCK_MISMATCH'],
    'N = 0': [x=>{x.N=0}, 'TIMELOCK_MISMATCH'],
    'vault.descriptor подменён': [x=>{x.vault.descriptor='tr(50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0)'}, 'DESCRIPTOR_MISMATCH'],
    'unvault.descriptor подменён': [x=>{x.unvault.descriptor='tr(50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0)'}, 'DESCRIPTOR_MISMATCH'],
    // Версия транзакции 1 НЕ знает BIP-68: относительный таймлок в nSequence
    // не действует вовсе, то есть предподписанный переход можно потратить сразу.
    'переход: версия транзакции 1': [x=>{x.presigned.unvault.raw='01000000'+x.presigned.unvault.raw.slice(8)}, 'TX_VERSION'],
    'отмена уровня 0: версия транзакции 1': x=>{x.presigned.chain.levels[0].cancel.raw='01000000'+x.presigned.chain.levels[0].cancel.raw.slice(8)},
  };
  const N_CASES = Object.keys(cases).length;
  total += N_CASES;
  for (const [name, spec] of Object.entries(cases)) {
    // Случай задаётся функцией (любой типизированный отказ) ЛИБО парой
    // [функция, ожидаемый код]. Пара важна: «отказал» — слабое утверждение.
    // Снимешь сверку — откажет соседняя, и снятие останется незамеченным.
    // Поэтому у сверок, которые здесь и пинятся, код проверяется ТОЧНО.
    const mut = Array.isArray(spec) ? spec[0] : spec;
    const want = Array.isArray(spec) ? spec[1] : null;
    let x = JSON.parse(JSON.stringify(b)); try { mut(x); } catch { continue; } x = reseal(x);
    const t0 = Date.now();
    // ПРИНЯТЫЙ паспорт после подмены — ПРОВАЛ, а не строка в отчёте.
    // Здесь стоял только console.log: фаззер считал провалом лишь ПАДЕНИЕ
    // модуля, поэтому снятие любой сверки внутри verifyBundle он не замечал —
    // подменённый паспорт «принимался», и набор оставался зелёным. Найдено
    // пробными мутантами M193-M198 раунда 7.
    try { verifyBundle(x); crash++; console.log('ПРИНЯТ ‼  ', name, '— подменённый паспорт принят'); }
    catch(e) { if (Date.now() - t0 > 2000) { crash++; console.log('МЕДЛЕННО ', name, Date.now() - t0, 'мс'); }
      // AV-06: гигантское поле обязано отбиваться СХЕМОЙ, до hex-декодирования и parseTx.
      if (/МБ/.test(name) && e.code !== 'BUNDLE_SCHEMA') { crash++; console.log('НЕ СХЕМОЙ', name, '→', e.code); }
      if (want && e.code !== want) { crash++; console.log('НЕ ТОТ КОД', name, '→', e.code, 'вместо', want); } const isV = e.name==='VaultInvalid'||e.name==='ChainError'||e.name==='TxError'||e.name==='CovenantError'||e.name==='PolicyError'||e.name==='ParseError'; if(!isV) crash++; console.log((isV?'отвергнут ':'CRASH     '), name, '→', e.code || (e.constructor.name+': '+e.message.slice(0,70))); }
  }
  }
  N.done();
  console.log(`\nИТОГ: ${crash===0?total:0} пройдено, ${crash} провалено.`);
  process.exit(crash?1:0);
})();
