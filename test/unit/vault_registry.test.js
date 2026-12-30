// РЕЕСТР СЕЙФОВ: мост знает адреса сейфов без флага.
//
// Почему это проверяется отдельно. Монета, отправленная на адрес сейфа ОБЫЧНЫМ
// переводом, оттуда не выйдет никогда. Мост такой перевод останавливает, но
// раньше знал адреса сейфов только из `--vault <каталог>`: забыл флаг — защита
// осталась только в браузере. Теперь каждый созданный сейф пишет свой каталог в
// реестр этой машины, а мост читает его сам.
//
// Проверяется: запись без дублей, испорченный и отсутствующий реестр не роняют
// ничего, каталог из реестра реально попадает в запрет, перенесённый или
// удалённый сейф НЕ валит старт моста (в отличие от явного --vault), и отказ от
// реестра работает.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-home-'));
const REPO = path.join(__dirname, '..', '..');
// Настоящий сейф с настоящим bundle.json — тот же, на котором стоят остальные тесты.
const REAL_VAULT = path.join(REPO, 'docs', 'signet_rehearsal');

(async () => {
  console.log('── сам реестр ──');
  {
    process.env.AV_HOME = home();
    const reg = require('../../src/vault/registry.js');
    say(Array.isArray(reg.knownVaults()) && reg.knownVaults().length === 0,
        'пустого реестра нет — и это не ошибка, а пустой список');
    say(String(reg.registryFile()).startsWith(process.env.AV_HOME), 'файл реестра лежит в AV_HOME', reg.registryFile());

    say(!!reg.rememberVault('/tmp/av-vault-a'), 'каталог записывается');
    reg.rememberVault('/tmp/av-vault-a');
    reg.rememberVault('/tmp/av-vault-a/');
    reg.rememberVault('/tmp/av-vault-b');
    say(reg.knownVaults().length === 2, 'повторная запись того же каталога не раздваивает его',
        reg.knownVaults().join(', '));
    say(reg.knownVaults().every(p => path.isAbsolute(p)), 'пути хранятся абсолютными');

    const st = fs.statSync(reg.registryFile());
    say((st.mode & 0o777) === 0o600, 'файл реестра читает только владелец', (st.mode & 0o777).toString(8));

    say(reg.forgetVault('/tmp/av-vault-a') && reg.knownVaults().length === 1, 'каталог убирается из реестра');
    say(reg.forgetVault('/tmp/нет-такого') === false, 'удаление того, чего нет, — не ошибка');

    // Испорченный реестр — подсказка, а не источник истины: он не должен ронять
    // ни сейф, ни мост.
    fs.writeFileSync(reg.registryFile(), '{это не json');
    say(reg.knownVaults().length === 0, 'испорченный реестр читается как пустой, а не падением');
    fs.writeFileSync(reg.registryFile(), JSON.stringify({ v: 1, vaults: [42, null, '', '  ', '/tmp/ok'] }));
    say(reg.knownVaults().length === 1 && reg.knownVaults()[0] === '/tmp/ok',
        'мусор внутри реестра отбрасывается, а живые записи остаются', reg.knownVaults().join(', '));

    // Домашнего каталога может не быть вовсе.
    process.env.AV_HOME = path.join(os.tmpdir(), 'av-home-none-' + process.pid, 'вложенный');
    say(reg.knownVaults().length === 0, 'нет каталога — нет записей, и это не ошибка');
    say(!!reg.rememberVault('/tmp/av-vault-c'), 'каталог реестра создаётся при первой записи');
    say(reg.knownVaults()[0] === '/tmp/av-vault-c', 'и запись читается обратно');
    fs.rmSync(path.dirname(process.env.AV_HOME), { recursive: true, force: true });
  }

  console.log('\n── мост читает реестр сам ──');
  {
    // Сейф из реестра обязан попасть в запрет.
    const h = home();
    process.env.AV_HOME = h;
    const reg = require('../../src/vault/registry.js');
    reg.rememberVault(REAL_VAULT);

    // Переводы включены: иначе честный ответ моста — «переводы выключены», и
    // проверку адреса сейфа мы бы попросту не дошли.
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const bridge = require('../../scripts/pult_bridge.js');
    bridge.loadVaultAddresses();
    const bundle = JSON.parse(fs.readFileSync(path.join(REAL_VAULT, 'bundle.json'), 'utf8'));
    say(bridge.VAULT_ADDRESSES.has(bundle.vault.address),
        'адрес сейфа из реестра попал в запрет БЕЗ флага --vault', bundle.vault.address.slice(0, 20) + '…');
    const e = await bridge.routes['POST /wallet/prepare']({ toAddress: bundle.vault.address, amount: '0.001' })
      .then(() => null).catch(x => x);
    say(e && e.code === 'VAULT_ADDRESS', 'перевод на этот адрес мост не готовит', e && e.code);

    // Экран подтверждения в терминале — последнее место, где решает человек.
    // Байты туда приносят ГОТОВЫМИ (ручка /broadcast), и запретить выход на
    // адрес сейфа там нельзя: переход самого сейфа законно платит на адрес
    // сейфа. Значит человек обязан видеть, что это именно он.
    {
      const L0 = bundle.presigned.chain.levels[0];
      const lines = bridge.confirmLines(L0.transition.raw, [BigInt(bundle.funding.amount)], bundle.netKey).join('\n');
      say(/АДРЕС СЕЙФА/.test(lines), 'выход на адрес сейфа отмечен на экране подтверждения',
          (lines.split('\n').find(l => /АДРЕС СЕЙФА/.test(l)) || '').trim().slice(0, 70));
      // Метка ставится ПО КАЖДОМУ выходу, а не всей транзакции: у того же
      // перехода второй выход — якорь для разгона, и он не адрес сейфа.
      const marked = bridge.confirmLines(L0.transition.raw, [BigInt(bundle.funding.amount)], bundle.netKey)
        .filter(l => /→/.test(l));
      say(marked.length === 2 && marked.filter(l => /АДРЕС СЕЙФА/.test(l)).length === 1
          && /ЧУЖОЙ адрес/.test(marked[1]),
          'метка ставится по каждому выходу отдельно: сейф — сейфом, якорь — чужим',
          marked.map(l => l.trim().split(' ').slice(-2).join(' ')).join(' | '));
    }

    // Перенесённый или удалённый сейф: запись реестра устарела. Это не повод не
    // запускать мост — в отличие от каталога, названного в --vault.
    reg.rememberVault('/tmp/av-vault-переехал-' + process.pid);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b2 = require('../../scripts/pult_bridge.js');
    let died = false;
    try { b2.loadVaultAddresses(); } catch { died = true; }
    say(!died && b2.VAULT_ADDRESSES.has(bundle.vault.address),
        'устаревшая запись реестра пропускается, живая продолжает работать');

    // Отказ от реестра работает.
    process.argv.push('--no-vault-registry');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b3 = require('../../scripts/pult_bridge.js');
    b3.loadVaultAddresses();
    say(b3.VAULT_ADDRESSES.size === 0, '--no-vault-registry выключает чтение реестра', String(b3.VAULT_ADDRESSES.size));
    process.argv.splice(process.argv.indexOf('--no-vault-registry'), 1);
    process.argv.splice(process.argv.indexOf('--allow-send'), 1);
    fs.rmSync(h, { recursive: true, force: true });
  }

  console.log('\n── путь «через кошелёк узла» так же строг, как встроенный ──');
  {
    // Класс «одно правило, два пути, разная строгость». У встроенного
    // кошелька адрес сейфа проверялся у КАЖДОГО выхода, а у пути через кошелёк
    // узла — только у названного получателя. Сдачу выбирает узел, и монета
    // могла уйти на адрес сейфа мимо запрета.
    const http = require('http');
    const bundle = JSON.parse(fs.readFileSync(path.join(REAL_VAULT, 'bundle.json'), 'utf8'));
    const VAULT = bundle.vault.address;
    // Поддельный узел: подписывает что угодно и возвращает разбор, где СДАЧА
    // уходит на адрес сейфа, а получатель — обычный адрес.
    const fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let m = '', id = 0;
        try { const j = JSON.parse(body); m = j.method; id = j.id; } catch {}
        const reply = (result) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ result, error: null, id })); };
        // Узел называет свою сеть (нулевой блок): мост сверяет её до любого действия с деньгами.
        if (m === 'getblockhash') return reply(require('../../src/vault/network_rules/networks.js').NETWORKS[bundle.netKey].genesis);
        if (m === 'createrawtransaction') return reply('00');
        if (m === 'fundrawtransaction') return reply({ hex: '00', fee: 0.00001, changepos: 1 });
        if (m === 'signrawtransactionwithwallet') return reply({ hex: '00', complete: true });
        if (m === 'decoderawtransaction') return reply({ txid: 'aa'.repeat(32), vsize: 150, vout: [
          { n: 0, value: 0.01, scriptPubKey: { address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' } },
          { n: 1, value: 0.02, scriptPubKey: { address: VAULT } },     // СДАЧА на адрес сейфа
        ] });
        return reply(null);
      });
    });
    await new Promise(r => fake.listen(0, '127.0.0.1', r));
    const h = home();
    process.env.AV_HOME = h;
    require('../../src/vault/registry.js').rememberVault(REAL_VAULT);
    process.env.AV_PULT_RPC = `http://127.0.0.1:${fake.address().port}/`;
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b = require('../../scripts/pult_bridge.js');
    b.loadVaultAddresses();
    const e = await b.routes['POST /prepare-send']({
      netKey: bundle.netKey, toAddress: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', amount: 0.01,
    }).then(() => null).catch(x => x);
    say(e && e.code === 'VAULT_ADDRESS',
        'сдача на адрес сейфа не проходит и на пути через кошелёк узла', e && e.code);
    process.argv.splice(process.argv.indexOf('--allow-send'), 1);
    await new Promise(r => fake.close(r));
    fs.rmSync(h, { recursive: true, force: true });
  }

  console.log('\n── сейф создан, когда мост уже работает ──');
  {
    // Человек запускает мост, и ТОЛЬКО ПОТОМ создаёт сейф (vault:new). Список,
    // прочитанный один раз при старте, устарел бы молча — и обычный перевод на
    // адрес нового сейфа прошёл бы. Монета осталась бы там навсегда.
    const h = home();
    process.env.AV_HOME = h;
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b = require('../../scripts/pult_bridge.js');
    b.loadVaultAddresses();                       // старт: сейфов нет
    say(b.VAULT_ADDRESSES.size === 0, 'на старте мост не знает ни одного сейфа');

    const bundle = JSON.parse(fs.readFileSync(path.join(REAL_VAULT, 'bundle.json'), 'utf8'));
    const before = await b.routes['POST /wallet/prepare']({ toAddress: bundle.vault.address, amount: '0.001' })
      .then(() => null).catch(x => x);
    say(!before || before.code !== 'VAULT_ADDRESS', 'пока сейфа нет, этот адрес для моста обычный', before && before.code);

    // ...и вот сейф создан: запись в реестре появилась.
    require('../../src/vault/registry.js').rememberVault(REAL_VAULT);
    const after = await b.routes['POST /wallet/prepare']({ toAddress: bundle.vault.address, amount: '0.001' })
      .then(() => null).catch(x => x);
    say(after && after.code === 'VAULT_ADDRESS',
        'мост замечает новый сейф БЕЗ перезапуска и перевод туда не готовит', after && after.code);

    // Каталог сейфа пропал (перенесли, отключили диск): защита не должна
    // ослабнуть — уже известные адреса остаются под запретом.
    const moved = path.join(h, 'сейф-переехал');
    fs.mkdirSync(moved, { recursive: true });
    fs.writeFileSync(path.join(moved, 'bundle.json'), fs.readFileSync(path.join(REAL_VAULT, 'bundle.json')));
    require('../../src/vault/registry.js').forgetVault(REAL_VAULT);
    require('../../src/vault/registry.js').rememberVault(moved);
    b.refreshVaultAddresses();
    say(b.VAULT_ADDRESSES.has(bundle.vault.address), 'сейф, найденный по новому пути, по-прежнему под запретом');
    fs.rmSync(path.join(moved, 'bundle.json'));
    b.refreshVaultAddresses();
    say(b.VAULT_ADDRESSES.has(bundle.vault.address),
        'каталог перестал читаться — известные адреса ОСТАЮТСЯ под запретом, защита не слабеет',
        String(b.VAULT_ADDRESSES.size));

    process.argv.splice(process.argv.indexOf('--allow-send'), 1);
    fs.rmSync(h, { recursive: true, force: true });
  }

  console.log('\n── испорченный файл реестра не снимает запрет ──');
  {
    // Реестр — обычный файл на диске. Он может обрезаться при отключении
    // питания, испортиться, быть переписан наполовину. «Файл не читается» — это
    // НЕ «сейфов нет»: это «мы не знаем, какие есть». Принять одно за другое
    // значит тихо разрешить перевод на адрес сейфа, а такую монету не вернуть.
    // Найдено фаззером реестра.
    const h = home();
    process.env.AV_HOME = h;
    const reg = require('../../src/vault/registry.js');
    reg.rememberVault(REAL_VAULT);
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b = require('../../scripts/pult_bridge.js');
    b.loadVaultAddresses();
    const bundle = JSON.parse(fs.readFileSync(path.join(REAL_VAULT, 'bundle.json'), 'utf8'));
    say(b.VAULT_ADDRESSES.has(bundle.vault.address), 'сейф из целого реестра под запретом');
    const was = b.VAULT_ADDRESSES.size;

    // портим файл
    fs.writeFileSync(reg.registryFile(), '{это не json');
    say(reg.knownVaultsStatus().ok === false && /JSON/.test(reg.knownVaultsStatus().reason || ''),
        'реестр честно сообщает, что испорчен, а не притворяется пустым');
    const said = [];
    const realErr = console.error;
    console.error = (...a) => { said.push(a.join(' ')); };
    try { b.refreshVaultAddresses(); } finally { console.error = realErr; }
    say(b.VAULT_ADDRESSES.has(bundle.vault.address) && b.VAULT_ADDRESSES.size === was,
        'после порчи файла запрет ОСТАЛСЯ полностью', `${b.VAULT_ADDRESSES.size} из ${was}`);
    say(said.some(x => /реестр сейфов испорчен/.test(x)), 'и мост сказал об этом вслух',
        (said[0] || '').slice(0, 60));

    // запись нового сейфа поверх испорченного файла: прежний файл сохраняется,
    // а известные адреса не выпадают из запрета
    const other = path.join(h, 'второй-сейф');
    fs.mkdirSync(other, { recursive: true });
    fs.copyFileSync(path.join(REAL_VAULT, 'bundle.json'), path.join(other, 'bundle.json'));
    reg.rememberVault(other);
    say(fs.existsSync(reg.registryFile() + '.испорчен-1'), 'испорченный файл сохранён копией, а не затёрт');
    b.refreshVaultAddresses();
    say(b.VAULT_ADDRESSES.has(bundle.vault.address),
        'запись нового сейфа поверх потерянного реестра не сняла прежний запрет');

    process.argv.splice(process.argv.indexOf('--allow-send'), 1);
    fs.rmSync(h, { recursive: true, force: true });
  }

  console.log('\n── переводы включены, а сейфов не знаем: мост говорит об этом ──');
  {
    const h = home();
    process.env.AV_HOME = h;
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b = require('../../scripts/pult_bridge.js');
    const said = [];
    const real = console.log;
    console.log = (...a) => { said.push(a.join(' ')); };
    try { b.loadVaultAddresses(); } finally { console.log = real; }
    say(said.some(s => /ни один сейф не известен/.test(s)),
        'мост прямо предупреждает, что остановить перевод на сейф не сможет', said.join(' | ').slice(0, 90));
    process.argv.splice(process.argv.indexOf('--allow-send'), 1);
    fs.rmSync(h, { recursive: true, force: true });
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
