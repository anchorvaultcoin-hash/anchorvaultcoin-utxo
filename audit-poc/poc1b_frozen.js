// Регрессия к находке B-5: жёсткие таблицы неизменяемы.
const R = process.env.AV_ROOT;
const timelocks = require(R + '/src/vault/covenant/timelocks.js');
const transitions = require(R + '/src/vault/covenant/transitions.js');
const { NETWORKS } = require(R + '/src/vault/network_rules/networks.js');
let ok = 0, bad = 0;
const say = (g, l, d = '') => { g ? ok++ : bad++; console.log(`  ${g ? 'OK  ' : 'ПРОВАЛ'} ${l}${d ? '  — ' + d : ''}`); };
const tryset = fn => { try { fn(); } catch (e) { return e.constructor.name; } return 'молча проигнорировано'; };

const feeBefore = transitions.HARD.MAX_FEE_SATS;
const r = tryset(() => { transitions.HARD.MAX_FEE_SATS = 21_000_000n * 100_000_000n; });
say(transitions.HARD.MAX_FEE_SATS === feeBefore, 'потолок комиссии не подменяется', `${r}, осталось ${feeBefore}`);

const before = timelocks.requireLevel('btc-regtest', 'VAULT');
tryset(() => { timelocks.LEVEL_DAYS.VAULT.normalDays = 0.007; });
tryset(() => { timelocks.LEVEL_DAYS.VAULT.deviceLossDays = 0.02; });
const after = timelocks.requireLevel('btc-regtest', 'VAULT');
say(after.N === before.N && after.P === before.P, 'таблица уровней не подменяется',
    `N=${after.N} P=${after.P} (было N=${before.N} P=${before.P})`);

const bs = NETWORKS['btc-mainnet'].blockSeconds;
tryset(() => { NETWORKS['btc-mainnet'].blockSeconds = 1; });
say(NETWORKS['btc-mainnet'].blockSeconds === bs, 'поле карточки сети не подменяется', `blockSeconds=${bs}`);
tryset(() => { NETWORKS['btc-mainnet'] = { ...NETWORKS['btc-mainnet'], dustRelayFee: 1 }; });
say(NETWORKS['btc-mainnet'].dustRelayFee === 3000, 'карточка сети не подменяется целиком');
tryset(() => { NETWORKS['evil-net'] = { support: 'full' }; });
say(NETWORKS['evil-net'] === undefined, 'новую сеть в таблицу подсунуть нельзя');
tryset(() => { timelocks.HARD.CSV_MIN_BLOCKS = 0; });
say(timelocks.HARD.CSV_MIN_BLOCKS === 1, 'жёсткие границы таймлоков неизменяемы');
tryset(() => { timelocks.REGTEST_ONLY.TEST_FAST.N = 1; });
say(timelocks.REGTEST_ONLY.TEST_FAST.N === 20, 'regtest-уровень неизменяем');

console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
process.exit(bad ? 1 : 0);
