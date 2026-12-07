// ПРЕДОХРАНИТЕЛЬ ПЕРЕД МАЙНЕТОМ.
//
// Всё остальное тестируется на regtest. Но regtest — это сеть, где параметры
// специально ослаблены: уровень TEST_FAST с задержкой 20 блоков, локальный RPC,
// другие префиксы адресов. Ровно эти послабления и представляют опасность:
// если хоть одно из них дотянется до боевой сети, сейф превратится в кошелёк
// с задержкой в три минуты.
//
// Здесь проверяются БОЕВЫЕ карточки сетей. Узел не нужен: ни одна проверка
// не выходит в сеть, поэтому тест обязан проходить в CI и на машине сборки.

const { hex } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes } = require('crypto');
const { NETWORKS, capabilityOf, blocksForDays } = require('../../src/vault/network_rules/networks.js');
const { covenantLevels, requireLevel, HARD, REGTEST_ONLY, LEVEL_DAYS,
        CSV_TYPE_FLAG, CSV_DISABLE_FLAG } = require('../../src/vault/covenant/timelocks.js');
const { buildVaultState, buildUnvaultState, NUMS } = require('../../src/vault/covenant/covenant.js');
const { dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
const { hrpFor } = require('../../src/vault/deposit/deposit_layer.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const throws = (fn, label, need) => {
  try { fn(); say(false, label, 'исключения НЕ БЫЛО'); }
  catch (e) { say(!need || (e.code === need || e.message.includes(need)), label, `${e.code || ''} ${e.message}`.trim()); }
};
const mk = () => schnorr.getPublicKey(Uint8Array.from(randomBytes(32)));

// Сети, в которых лежат настоящие деньги.
const LIVE = ['btc-mainnet', 'ltc-mainnet'];
const HRP_EXPECT = { 'btc-mainnet': 'bc1p', 'ltc-mainnet': 'ltc1p',
                     'btc-regtest': 'bcrt1p', 'ltc-regtest': 'rltc1p' };

console.log('боевые параметры сетей: проверка без выхода в сеть\n');

// ═══ 1. Внутренний ключ действительно непотратим ═══
console.log('── 1. NUMS: у внутреннего ключа не может быть владельца ──');
// BIP-341: H = sha256(НЕсжатого кодирования генератора) — «ничего в рукаве».
// Любой может повторить этот расчёт и убедиться, что приватный ключ не
// «потерян», а не существует по построению.
const G = secp256k1.Point.BASE.toBytes(false);
say(hex.encode(sha256(G)) === hex.encode(NUMS),
    'NUMS = sha256(несжатый генератор) — воспроизводимая точка BIP-341', hex.encode(NUMS).slice(0, 24) + '…');
say(NUMS.length === 32, 'NUMS — 32 байта x-only');
// И это действительно точка кривой: иначе выход был бы непотратим вообще.
let lifted = false;
try { secp256k1.Point.fromBytes(Uint8Array.from([0x02, ...NUMS])); lifted = true; } catch {}
say(lifted, 'NUMS лежит на кривой (lift_x успешен)');

// ═══ 2. Regtest-послабления не дотягиваются до боевых сетей ═══
console.log('\n── 2. послабления regtest не существуют в боевых сетях ──');
for (const nk of LIVE) {
  const table = covenantLevels(nk);
  const names = Object.keys(table).sort().join(',');
  say(names === 'FORTRESS,SAFE,VAULT', `${nk}: доступны ровно SAFE/VAULT/FORTRESS`, names);
  for (const lvl of Object.keys(REGTEST_ONLY))
    throws(() => requireLevel(nk, lvl), `${nk}: уровень ${lvl} недоступен`, 'UNKNOWN_LEVEL');
  say(NETWORKS[nk].rpc === null, `${nk}: в карточке нет адреса RPC — локальный узел не подставится молча`);
  say(NETWORKS[nk].chain === 'main', `${nk}: chain = main`);
}
throws(() => requireLevel('btc-mainnet', 'TEST_FAST'), 'TEST_FAST на боевом BTC отвергнут', 'UNKNOWN_LEVEL');
say(requireLevel('btc-regtest', 'TEST_FAST').N === 20, 'на regtest TEST_FAST по-прежнему доступен (тесты не сломаны)');

// ═══ 3. Обещание пользователю в сутках выполняется в блоках ═══
console.log('\n── 3. задержки: обещаны сутки, проверяем блоки ──');
for (const nk of LIVE) {
  const net = NETWORKS[nk], table = covenantLevels(nk);
  for (const [lvl, d] of Object.entries(LEVEL_DAYS)) {
    const { N, P } = table[lvl];
    const wantN = blocksForDays(net, d.normalDays), wantP = blocksForDays(net, d.deviceLossDays);
    const hours = (v) => (v * net.blockSeconds / 3600).toFixed(1);
    say(N === wantN && P === wantP, `${nk} ${lvl}: N=${N} (${hours(N)} ч), P=${P} (${hours(P)} ч)`,
        `обещано ${d.normalDays}/${d.deviceLossDays} сут`);
    say(P > N && P - N >= HARD.MIN_GAP_BLOCKS, `${nk} ${lvl}: P строго больше N`);
    say(N >= HARD.CSV_MIN_BLOCKS && P <= HARD.CSV_MAX_BLOCKS, `${nk} ${lvl}: в пределах BIP-68`);
    say(!(N & CSV_TYPE_FLAG) && !(P & CSV_TYPE_FLAG), `${nk} ${lvl}: бит 22 (отсчёт по 512 с) не выставлен`);
    say(N < CSV_DISABLE_FLAG && P < CSV_DISABLE_FLAG, `${nk} ${lvl}: бит 31 (отключение CSV) не выставлен`);
  }
  // Самая короткая боевая задержка не должна быть «тремя минутами».
  const minN = Math.min(...Object.values(table).map(x => x.N));
  const minHours = minN * net.blockSeconds / 3600;
  say(minHours >= 20, `${nk}: минимальное окно отмены ${minHours.toFixed(1)} ч — не меньше 20 ч`);
}

// ═══ 4. Две таблицы суток не разъехались ═══
console.log('\n── 4. дубль таблицы уровней в двух файлах ──');
const NW = require('../../src/vault/network_rules/networks.js').LEVEL_DAYS;
// Ключ якоря сторожа (U-8: якорь ключевой во всех сетях).
const ANCHOR_KEY = (() => { const priv = Uint8Array.from(require('crypto').randomBytes(32));
  return { priv, pub: require('@noble/curves/secp256k1.js').secp256k1.getPublicKey(priv, true) }; })();
for (const lvl of Object.keys(LEVEL_DAYS)) {
  const a = LEVEL_DAYS[lvl], b = NW[lvl];
  say(!!b && a.normalDays === b.soloDays && a.deviceLossDays === b.recoveryDays,
      `${lvl}: timelocks.js и networks.js обещают одно и то же`,
      `${a.normalDays}/${a.deviceLossDays} против ${b ? b.soloDays + '/' + b.recoveryDays : 'нет уровня'}`);
}

// ═══ 5. Адреса: префикс сети и невозможность спутать сети ═══
console.log('\n── 5. адреса боевых сетей ──');
for (const [nk, want] of Object.entries(HRP_EXPECT)) {
  const V = buildVaultState({ unvaultAuthPub: mk(), netKey: nk });
  const U = buildUnvaultState({ mainPub: mk(), pultPub: mk(), revaultPub: mk(),
                                netKey: nk, level: NETWORKS[nk].chain === 'regtest' ? 'TEST_FAST' : 'VAULT', anchorPub: ANCHOR_KEY.pub });
  say(V.p.address.startsWith(want), `${nk}: адрес VAULT начинается с ${want}`, V.p.address.slice(0, 18) + '…');
  say(U.p.address.startsWith(want), `${nk}: адрес UNVAULT начинается с ${want}`, U.p.address.slice(0, 18) + '…');
}
// Боевые BTC и LTC внешне похожи — убеждаемся, что префиксы всё же различны.
const btcAddr = buildVaultState({ unvaultAuthPub: mk(), netKey: 'btc-mainnet' }).p.address;
const ltcAddr = buildVaultState({ unvaultAuthPub: mk(), netKey: 'ltc-mainnet' }).p.address;
say(btcAddr.split('1')[0] !== ltcAddr.split('1')[0], 'боевые BTC и LTC имеют разные bech32-префиксы',
    `${btcAddr.split('1')[0]} против ${ltcAddr.split('1')[0]}`);
say(!btcAddr.startsWith('tb1') && !btcAddr.startsWith('bcrt'), 'боевой BTC-адрес не тестовый');

// ═══ 6. Порог пыли масштабируется по карточке сети ═══
console.log('\n── 6. порог пыли берётся из карточки, а не зашит ──');
const trBtc = buildVaultState({ unvaultAuthPub: mk(), netKey: 'btc-mainnet' }).p.script;
const trLtc = buildVaultState({ unvaultAuthPub: mk(), netKey: 'ltc-mainnet' }).p.script;
const dB = dustThresholdFor(trBtc, 'btc-mainnet'), dL = dustThresholdFor(trLtc, 'ltc-mainnet');
say(dB === 330n, `BTC: порог пыли P2TR = ${dB}`);
say(dL === 3300n, `LTC: порог пыли P2TR = ${dL} (вдесятеро, как dustRelayFee)`);
// Запас якоря (REPORT_22). Пороги — из бисекции на живом узле (REPORT_20):
// P2A на BTC 240 сат, P2WSH на LTC 3300 сат. Оракул независим от кода.
{
  const { anchorFor, keyedAnchorScript, KEYED_ANCHOR_CSV, checkPresignFeeRate, TxError } = require('../../src/vault/covenant/transitions.js');
  const { secp256k1 } = require('@noble/curves/secp256k1.js');
  const aPub = secp256k1.getPublicKey(Uint8Array.from(randomBytes(32)), true);
  const aB = anchorFor('btc-mainnet', aPub).value, aL = anchorFor('ltc-mainnet', aPub).value;
  say(aB >= 330n * 14n / 10n && aB <= 330n * 2n, `BTC: якорь ${aB} сат — запас ≥ 40 % над порогом P2WSH 330`);
  say(aL >= 3300n * 14n / 10n && aL <= 3300n * 2n, `LTC: якорь ${aL} сат — запас ≥ 40 % над порогом 3300`);
  // Ключевой якорь LTC (RELAY_RBF_DECISION): без ключа не строится, скрипт — как в Lightning.
  throws(() => anchorFor('ltc-mainnet'), 'LTC: якорь без ключа сторожа не строится', 'NO_ANCHOR_KEY');
  throws(() => anchorFor('btc-mainnet'), 'BTC: якорь без ключа сторожа не строится (U-8)', 'NO_ANCHOR_KEY');
  const ws = hex.encode(keyedAnchorScript(aPub));
  say(ws === '21' + hex.encode(aPub) + 'ac7364' + '60' + 'b268' && KEYED_ANCHOR_CSV === 16,
      'LTC: скрипт якоря = <pub> CHECKSIG IFDUP NOTIF 16 CSV ENDIF', ws);
  say(anchorFor('ltc-mainnet', aPub).keyed === true && anchorFor('btc-mainnet', aPub).keyed === true,
      'ключевой якорь на обеих боевых сетях (U-8)');
  // Пол ставки предподписей: 50 сат/вБ на боевом LTC, на BTC пола нет.
  throws(() => checkPresignFeeRate('ltc-mainnet', 2000n, 150, 'отмена'), 'LTC: 2000 сат на 150 вБ ниже пола 50 сат/вБ', 'PRESIGN_FEE_LOW');
  let okFloor = true; try { checkPresignFeeRate('ltc-mainnet', 7500n, 150, 'отмена'); checkPresignFeeRate('btc-mainnet', 300n, 150, 'переход'); } catch { okFloor = false; }
  say(okFloor, 'LTC: 7500 сат на 150 вБ проходит пол; BTC: 300 сат на 150 вБ проходит пол 2 сат/вБ');
  throws(() => checkPresignFeeRate('btc-mainnet', 200n, 150, 'переход'), 'BTC: 200 сат на 150 вБ ниже пола 2 сат/вБ (U-9)', 'PRESIGN_FEE_LOW');
}
say(dL === dB * 10n, 'отношение порогов совпадает с отношением dustRelayFee');

// ═══ 7. Якорь соответствует возможностям сети ═══
console.log('\n── 7. якорь CPFP соответствует тому, что сеть ретранслирует ──');
for (const nk of LIVE) {
  const c = NETWORKS[nk];
  // U-8: якорь «кто угодно может потратить» (P2A / P2WSH-OP_TRUE) — поверхность
  // для пиннинга отмены держателем bundle. В выпуске только ключевой якорь.
  say(c.anchor === 'p2wsh-key',
      `${nk}: якорь «${c.anchor}» при p2aAnchor=${c.supports.p2aAnchor}`);
  say(capabilityOf(nk).tier === 'full', `${nk}: уровень поддержки full`);
}

// ═══ 8. Слой депозита: путь деривации и HRP тихих платежей ═══
console.log('\n── 8. слой депозита в боевых сетях ──');
say(NETWORKS['btc-mainnet'].coinType === 0 && NETWORKS['ltc-mainnet'].coinType === 2,
    'coinType по BIP-44: BTC 0, LTC 2');
say(NETWORKS['btc-regtest'].coinType === 1 && NETWORKS['ltc-regtest'].coinType === 1,
    'тестовые сети используют coinType 1 — боевые ключи не выведутся по тестовому пути');
say(hrpFor('btc-mainnet') === 'sp' && hrpFor('ltc-mainnet') === 'sp', 'BIP-352 HRP боевых сетей: sp');
say(hrpFor('btc-regtest') === 'tsp' && hrpFor('ltc-regtest') === 'tsp', 'BIP-352 HRP тестовых сетей: tsp');

// ═══ 9. Боевые карточки заморожены ═══
console.log('\n── 9. боевые параметры нельзя переписать на ходу ──');
for (const nk of LIVE) {
  const before = JSON.stringify(NETWORKS[nk]);
  try { NETWORKS[nk].blockSeconds = 1; } catch {}
  try { NETWORKS[nk].supports.taproot = false; } catch {}
  try { NETWORKS[nk].dustRelayFee = 1; } catch {}
  say(JSON.stringify(NETWORKS[nk]) === before, `${nk}: карточка не изменилась после попытки записи`);
}
const hardBefore = JSON.stringify(HARD);
try { HARD.CSV_MIN_BLOCKS = 0; } catch {}
say(JSON.stringify(HARD) === hardBefore, 'HARD не изменился после попытки записи');
try { REGTEST_ONLY.TEST_FAST = { N: 1, P: 2 }; } catch {}
say(requireLevel('btc-regtest', 'TEST_FAST').N === 20, 'REGTEST_ONLY не подменяется');
try { NETWORKS['btc-mainnet-evil'] = { ...NETWORKS['btc-mainnet'] }; } catch {}
say(NETWORKS['btc-mainnet-evil'] === undefined, 'в таблицу сетей нельзя дописать новую сеть');

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
