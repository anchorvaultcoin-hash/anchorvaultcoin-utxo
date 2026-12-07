// ЗАЩИТЫ, КОТОРЫХ НЕ ПРОВЕРЯЛ НИ ОДИН ТЕСТ.
//
// Сплошная сверка по проекту: из 177 кодов отказа, которые код умеет выдавать,
// 65 не упоминались НИ В ОДНОМ тесте. То есть защита написана, а работает ли она —
// неизвестно; удалить её можно было незамеченно. Здесь закрываются те из них,
// которые проверяются прямым вызовом, с ТОЧНЫМ кодом отказа: «отказал хоть
// как-нибудь» ничего не пиннит — снимешь проверку, откажет соседняя.
//
// Остальные из списка либо стоят за другими проверками (задние рубежи — их код
// недостижим, и это правильный порядок), либо требуют стенда с узлом; они
// закрываются в своих файлах.

const keys = require('../../src/vault/keys/keys.js');
const dom = require('../../src/vault/keys/domains.js');
const tr = require('../../src/vault/covenant/transitions.js');
const nets = require('../../src/vault/network_rules/networks.js');
const { walletFromMnemonic } = require('../../src/vault/wallet/embedded.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code || e.name; } };
const want = (label, fn, code) => {
  const got = codeOf(fn);
  say(got === code, label, got === code ? '' : `ожидали ${code}, получили ${got}`);
};

const M12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

console.log('── ключи: пустая и негодная фраза ──\n');
want('пустая фраза отвергается', () => keys.deriveAuthKey('', 'btc-regtest'), 'EMPTY_MNEMONIC');
want('фраза из пробелов — тоже пустая', () => keys.deriveAuthKey('   \t  ', 'btc-regtest'), 'EMPTY_MNEMONIC');
want('фраза с опечаткой отвергается', () => keys.deriveAuthKey('abandon abandon abandon', 'btc-regtest'), 'BAD_MNEMONIC');
want('неизвестная сеть отвергается', () => keys.deriveAuthKey(M12, 'выдуманная'), 'UNKNOWN_NETWORK');

console.log('\n── кошелёк: номера счёта и адреса ──\n');
for (const bad of [-1, 1.5, NaN, 0x80000000, '0']) {
  want(`номер счёта ${JSON.stringify(bad)} отвергается`,
       () => walletFromMnemonic({ mnemonic: M12, netKey: 'btc-regtest', account: bad }), 'BAD_ACCOUNT');
}
{
  const w = walletFromMnemonic({ mnemonic: M12, netKey: 'btc-regtest' });
  for (const bad of [-1, 1.5, NaN, 0x80000000, '0']) {
    want(`номер адреса ${JSON.stringify(bad)} отвергается`, () => w.receiveAddress(bad), 'BAD_INDEX');
  }
  say(typeof w.receiveAddress(0) === 'string' && typeof w.receiveAddress(0x7fffffff) === 'string',
      'крайние допустимые номера адреса работают (0 и 2^31−1)');
}

console.log('\n── сроки: предел относительного таймлока ──\n');
// CSV в BIP-68 — 16 бит: срок, который не влезает в 65535 блоков, обязан быть
// ОТКАЗОМ, а не молча урезанным сроком. У Litecoin блок вчетверо быстрее, поэтому
// предел достигается вчетверо раньше по календарю — это и проверяем.
want('срок, не влезающий в 16 бит CSV, отвергается',
     () => nets.blocksForDays(nets.NETWORKS['ltc-regtest'], 100000), 'CSV_RANGE');
say(nets.blocksForDays(nets.NETWORKS['btc-regtest'], 1) === 144
    && nets.blocksForDays(nets.NETWORKS['ltc-regtest'], 1) === 576,
    'сутки — это 144 блока на Bitcoin и 576 на Litecoin',
    `${nets.blocksForDays(nets.NETWORKS['btc-regtest'], 1)} / ${nets.blocksForDays(nets.NETWORKS['ltc-regtest'], 1)}`);

console.log('\n── якорь: вид и пороги ──\n');
want('неизвестный вид якоря отвергается', () => tr.anchorFor('btc-regtest', null, 'выдуманный'), 'UNKNOWN_ANCHOR');
want('нулевой dustRelayFee в карточке отвергается', () => tr.dustScale({ dustRelayFee: 0, name: 'плохая' }), 'BAD_DUST_FEE');
want('отрицательный dustRelayFee отвергается', () => tr.dustScale({ dustRelayFee: -3000, name: 'плохая' }), 'BAD_DUST_FEE');
// Порог пыли НЕ УГАДЫВАЕТСЯ (NEW-35): карточка без dustRelayFee — отказ, а не
// молчаливый биткоиновый откат.
want('карточка без dustRelayFee отвергается', () => tr.dustScale({ name: 'без поля' }), 'UNKNOWN_NETWORK');

console.log('\n── домены ключей: revault не имеет права быть ВЫВЕДЕННЫМ ──\n');
// U-13: если revault выводится по пути из фразы владельца, то владелец фразы
// восстановит его сам — и «два независимых ключа» превращаются в один.
{
  const r = dom.generateRevaultKey();
  want('revault с путём вывода отвергается',
       () => dom.assertRevaultIsolated({ ...r, path: "m/86'/0'/0'/0/0" }, []), 'DERIVED_KEY');
  want('revault без метки домена отвергается',
       () => dom.assertRevaultIsolated({ pub: r.pub }, []), 'WRONG_DOMAIN');
  want('revault не передан вовсе', () => dom.assertRevaultIsolated(null, []), 'MISSING_KEY');
  say(codeOf(() => dom.assertRevaultIsolated(r, [M12])) === null,
      'нормальный изолированный revault проходит');
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
