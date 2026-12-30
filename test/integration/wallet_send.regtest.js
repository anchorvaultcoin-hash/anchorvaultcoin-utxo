// ВСТРОЕННЫЙ КОШЕЛЁК НА ЖИВОМ УЗЛЕ.
//
// Этим кошелёк заменил требование «укажите свой узел с кошельком»: ключи свои,
// подпись своя, а узлу достаётся только роль источника данных цепи и
// ретранслятора — ни кошелька, ни импорта адресов в нём не нужно.
//
// Проверяется на настоящем regtest:
//   * узел ВИДИТ монеты кошелька без всякого импорта (scantxoutset);
//   * без --allow-send денежные ручки моста молчат;
//   * подготовка ничего не публикует;
//   * отправить можно ТОЛЬКО подготовленные этим мостом байты;
//   * узел принимает подписанную нами транзакцию и показывает того же
//     получателя с той же суммой;
//   * сдача действительно вернулась кошельку (баланс сходится до сатоши);
//   * адрес узла страница не передаёт — он берётся из конфигурации моста.

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWallet, openWallet, walletFromMnemonic, satsToBtc } = require('../../src/vault/wallet/embedded.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
// Порт узла — по сети прогона: у Litecoin regtest он свой (19443), и тест
// обязан идти к ТОМУ узлу, который поднял стенд, а не к соседнему.
const PORT = Number(process.env.AV_REGTEST_PORT) || (NETKEY.startsWith('ltc') ? 19443 : 18443);
const RPC = process.env.AV_RPC_URL || `http://127.0.0.1:${PORT}/`;
const AUTH = process.env.AV_RPC_AUTH || 'av:avtest';
const rpcUrl = RPC.replace('://', `://${AUTH}@`);

let id = 0;
async function node(m, p = [], wallet = false) {
  const r = await fetch(RPC + (wallet ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(AUTH).toString('base64') },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(`${m}: ${j.error.message}`); return j.result;
}

const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.name; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wallet-rt-'));
  const PASS = 'пароль для прогона';
  const made = createWallet({ dir, netKey: NETKEY, password: PASS });
  const wallet = openWallet({ dir, password: PASS });
  const DEST = await node('getnewaddress', [], true);

  console.log('══ 1. узел видит монеты кошелька без импорта ══\n');
  await node('sendtoaddress', [made.address, 1], true);
  await node('generatetoaddress', [1, DEST], true);
  const scanned = await wallet.scan((m, p) => node(m, p));
  say(scanned.total === 100_000_000n, 'на адресе кошелька ровно 1 BTC', `${satsToBtc(scanned.total)} (${scanned.utxos.length} монета)`);
  say(scanned.utxos.every(u => u.address === made.address), 'все найденные монеты лежат на нашем адресе');
  say(scanned.confirmedOnly === true, 'кошелёк честно говорит, что видит только подтверждённые монеты');

  console.log('\n══ 2. мост без --allow-send денег не трогает ══\n');
  process.env.AV_WALLET_DIR = dir;
  process.env.AV_PULT_RPC = rpcUrl;
  const locked = require('../../scripts/pult_bridge.js');
  locked.attachWallet(wallet);
  {
    const st = await locked.routes['GET /wallet']();
    say(st.enabled && st.configured && st.netKey === NETKEY, 'мост сообщает, что кошелёк подключён', st.address);
    say(st.address === made.address, 'адрес пополнения тот же, что показала команда создания');
    say(st.chainSource === true, 'источник данных цепи задан при запуске моста, а не страницей');
    say(await codeOf(() => locked.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' })) === 'SEND_DISABLED',
        'без флага перевод не готовится');
    say(await codeOf(() => locked.routes['POST /wallet/send']({ raw: '00' })) === 'SEND_DISABLED',
        'и не отправляется');
    // Чтение при этом работает: баланс — не денежная операция.
    const b = await locked.routes['POST /wallet/balance']({});
    say(b.total === '100000000', 'баланс читается и без флага', `${b.btc} ${b.netKey}`);
  }

  // Дальше — как если бы мост запустили с флагом.
  process.argv.push('--allow-send');
  delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
  const bridge = require('../../scripts/pult_bridge.js');
  bridge.attachWallet(wallet);

  console.log('\n══ 3. подготовка: подписано, но НЕ отправлено ══\n');
  const p = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.25', feeRate: 4 });
  say(/^[0-9a-f]{64}$/.test(p.txid), 'перевод собран и подписан ВСТРОЕННЫМ кошельком', p.txid.slice(0, 16) + '…');
  say(p.sent === '25000000', 'сумма получателю сходится с запрошенной', `${p.sent} сат`);
  say(p.outputs.some(o => o.address === DEST && o.amount === p.sent), 'получатель и сумма видны в байтах');
  say(p.outputs.some(o => o.mine && o.address === p.changeAddress), 'сдача идёт на адрес нашего кошелька', p.changeAddress);
  say(Number(p.fee) >= p.vsize * 4 && Number(p.fee) < 100000, 'комиссия соответствует ставке и потолку', `${p.fee} сат при ${p.vsize} вБ`);
  {
    let inMempool = false;
    try { await node('getmempoolentry', [p.txid]); inMempool = true; } catch {}
    say(!inMempool, 'подготовка НИЧЕГО не опубликовала — в мемпуле перевода нет');
  }

  console.log('\n══ 4. отправить можно только подготовленное ══\n');
  {
    const other = await bridge.routes['POST /decode']({ raw: p.raw, netKey: NETKEY });
    say(other.txid === p.txid, 'те же байты разбираются общим разборщиком модуля');
    // Меняем байт В СЕРЕДИНЕ: последние четыре байта — locktime, и «подмена»
    // нулём на ноль оставила бы те же самые байты (на этом тест уже один раз
    // показал зелёное там, где проверять было нечего).
    const tampered = p.raw.slice(0, 20) + (p.raw[20] === 'f' ? '0' : 'f') + p.raw.slice(21);
    say(tampered !== p.raw, 'подменённые байты действительно отличаются от подготовленных');
    say(await codeOf(() => bridge.routes['POST /wallet/send']({ raw: tampered })) === 'UNKNOWN_TX',
        'подменённые байты мост отправлять отказывается');
    say(await codeOf(() => bridge.routes['POST /wallet/send']({ raw: 'нехекс' })) === 'UNKNOWN_TX',
        'мусор вместо транзакции тоже отвергается');
  }

  console.log('\n══ 5. узел принимает нашу подпись ══\n');
  {
    const r = await bridge.routes['POST /wallet/send']({ raw: p.raw });
    say(r.txid === p.txid, 'узел подтвердил тот же txid, что показывали человеку', r.txid.slice(0, 16) + '…');
    const entry = await node('getmempoolentry', [p.txid]).catch(() => null);
    say(!!entry, 'перевод в мемпуле узла');
    const dec = await node('getrawtransaction', [p.txid, true]);
    // Узлы разных поколений называют адрес выхода по-разному: Bitcoin Core 22+
    // кладёт `address`, Litecoin Core 0.21.4 — массив `addresses`.
    const addrOfOut = (o) => o.scriptPubKey.address || (o.scriptPubKey.addresses || [])[0] || null;
    const out = dec.vout.find(o => addrOfOut(o) === DEST);
    say(!!out && Math.round(out.value * 1e8) === 25_000_000, 'узел видит того же получателя и ту же сумму', `${out && out.value} BTC`);
    say(await codeOf(() => bridge.routes['POST /wallet/send']({ raw: p.raw })) === 'UNKNOWN_TX',
        'повторная отправка тех же байтов невозможна — запись снята после публикации');
  }

  console.log('\n══ 6. сдача вернулась кошельку ══\n');
  {
    await node('generatetoaddress', [1, DEST], true);
    const after = await wallet.scan((m, pr) => node(m, pr));
    const expected = 100_000_000n - 25_000_000n - BigInt(p.fee);
    say(after.total === expected, 'баланс сошёлся до сатоши: было − перевод − комиссия', `${satsToBtc(after.total)}`);
    say(after.utxos.some(u => u.address === p.changeAddress), 'сдача лежит на адресе сдачи кошелька');
  }

  console.log('\n══ 6bis. две подготовки на одни монеты ══\n');
  {
    // Человек нажал «Подготовить» дважды. Обе подписаны на одни и те же монеты:
    // первая уходит, вторая на цепи невозможна. До правки узел отвечал
    // «insufficient fee, rejecting replacement» — человек читает это как
    // проблему с комиссией, хотя причина в том, что монеты уже ушли.
    const a = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.1', feeRate: 3 });
    const b = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.2', feeRate: 3 });
    say(a.inputs[0].outpoint === b.inputs[0].outpoint, 'обе подготовки тратят одну и ту же монету');
    // Защита от подмены: мост помнит РОВНО ОДНУ, последнюю подготовку. Иначе
    // страница могла бы подготовить перевод себе, следом безобидный, показать
    // человеку безобидный — и отправить первый.
    say(await codeOf(() => bridge.routes['POST /wallet/send']({ raw: a.raw })) === 'UNKNOWN_TX',
        'ПРЕДЫДУЩУЮ подготовку отправить нельзя — она вытеснена последней');
    const r = await bridge.routes['POST /wallet/send']({ raw: b.raw });
    say(/^[0-9a-f]{64}$/.test(r.txid), 'последняя подготовка уходит в сеть', r.txid.slice(0, 16) + '…');
    say(await codeOf(() => bridge.routes['POST /wallet/send']({ raw: b.raw })) === 'UNKNOWN_TX',
        'повторно те же байты мост не отправляет');
    // А если вытесненные байты принести напрямую модулю — отказ обязан быть понятным.
    const { broadcast } = require('../../src/vault/wallet/embedded.js');
    let code = null;
    try { await broadcast((m, p) => node(m, p), a.raw); } catch (e) { code = e.code; }
    say(code === 'ALREADY_SPENT', 'ответ узла переведён на человеческий: ALREADY_SPENT', String(code));
    await node('generatetoaddress', [1, DEST], true);
  }

  console.log('\n══ 6ter. подтверждение в терминале ══\n');
  {
    // Заголовки защищают от чужой СТРАНИЦЫ, но не от программы на этой же
    // машине: она подделает и Origin, и Sec-Fetch-Site. Нажать «да» в терминале
    // владельца она не может — поэтому с флагом --confirm перевод без ответа в
    // терминале не уходит. Здесь терминала нет вовсе, и это честный отказ.
    process.argv.push('--confirm');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const guarded = require('../../scripts/pult_bridge.js');
    guarded.attachWallet(wallet);
    const p2 = await guarded.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01', feeRate: 3 });
    say(!!p2.raw, 'подготовка при включённом подтверждении работает как прежде');
    say(await codeOf(() => guarded.routes['POST /wallet/send']({ raw: p2.raw })) === 'NO_TERMINAL',
        'без терминала подтвердить нечем — перевод не уходит');
    // Публикация в обход подтверждения: старая ручка /broadcast принимала любые
    // готовые байты и отправляла их, не спрашивая терминал. Это был обход.
    say(await codeOf(() => guarded.routes['POST /broadcast']({ netKey: NETKEY, raw: p2.raw })) === 'NO_TERMINAL',
        'и через старую ручку публикации тоже не уходит');
    const inMempool = await node('getmempoolentry', [p2.txid]).catch(() => null);
    say(!inMempool, 'и в сети его действительно нет');
    // Возвращаем мост в обычный режим для остальных проверок.
    process.argv.splice(process.argv.indexOf('--confirm'), 1);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
  }

  console.log('\n══ 6quater. журнал исходящих ══\n');
  {
    // Кошелёк не хранит историю: после отката блока отправленный перевод
    // исчезает из виду, и человек может отправить его второй раз. Журнал —
    // минимальный способ это заметить.
    const { readSent, reviewSent } = require('../../src/vault/wallet/embedded.js');
    const rows = readSent(dir);
    say(rows.length >= 1, 'отправленные переводы записаны в журнал', `${rows.length} записей`);
    say(rows.every(r => /^[0-9a-f]{64}$/.test(r.txid) && Array.isArray(r.inputs) && r.at),
        'у каждой записи есть txid, потраченные монеты и время');
    const reviewed = await reviewSent((m, p) => node(m, p), dir);
    const known = reviewed.filter(r => r.state === 'confirmed' || r.state === 'pending');
    say(known.length === reviewed.length, 'узел знает все записанные переводы: подтверждены или ещё летят',
        reviewed.map(r => r.state).join(', '));
    // Узел, который не отвечает НИ НА ЧТО, не доказывает ни успеха, ни потери:
    // «потерян» здесь был бы такой же выдумкой, как «подтверждён».
    const fake = await reviewSent(async () => { throw new Error('No such mempool or blockchain transaction'); }, dir);
    say(fake.every(r => r.state === 'unknown'),
        'молчащий узел даёт «неизвестно», а не выдуманный успех или выдуманную потерю',
        fake.map(r => r.state).join(', '));
    // А вот узел, который отвечает и показывает монеты перевода ЦЕЛЫМИ, —
    // доказательство, что перевод не прошёл: деньги вернулись.
    const rows2 = readSent(dir);
    const back = await reviewSent(async (m, a) => {
      if (m === 'getrawtransaction') throw new Error('Use -txindex to enable blockchain transaction queries');
      if (m === 'gettxout' && rows2.some(r => r.txid === a[0])) return null;
      return { confirmations: 5, value: 1 };
    }, dir);
    say(back.every(r => r.state !== 'confirmed'),
        'узел больше не знает этих переводов — успех не выдумывается', back.map(r => r.state).join(', '));
    // Эти переводы УЖЕ были подтверждены живым узлом выше, поэтому их высота
    // записана в журнал. Значит «нет транзакции, а монеты целы» — это откат
    // блока, а не «перевод не прошёл»: он может вернуться в цепь, и отправлять
    // второй раз нельзя.
    say(back.some(r => r.state === 'reorged'),
        'перевод, который БЫЛ в блоке, помечен откатом, а не «перевод не прошёл»', back.map(r => r.state).join(', '));
  }

  console.log('\n══ 6quinquies. сдача не переиспользует адрес, и узел без txindex ══\n');
  {
    const { readSent, reviewSent } = require('../../src/vault/wallet/embedded.js');
    // ТРИ перевода подряд. После второго адрес сдачи ПЕРВОГО уже потрачен,
    // поэтому в пуле его нет — и без памяти журнала третий перевод взял бы тот
    // же адрес снова, связав все переводы кошелька на цепи.
    const a = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' });
    await bridge.routes['POST /wallet/send']({ raw: a.raw });
    await node('generatetoaddress', [1, DEST], true);
    const b = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' });
    await bridge.routes['POST /wallet/send']({ raw: b.raw });
    await node('generatetoaddress', [1, DEST], true);
    const c = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' });
    const addrs = [a.changeAddress, b.changeAddress, c.changeAddress];
    say(addrs.every(Boolean) && new Set(addrs).size === 3,
        'три перевода подряд — три РАЗНЫХ адреса сдачи', addrs.map(x => String(x).slice(-8)).join(' · '));
    say(readSent(dir).filter(r => r.raw).every(r => Number.isInteger(r.changeIndex)),
        'журнал помнит адрес сдачи каждого перевода — иначе помнить нечем');

    // И главное: на узле, который НЕ умеет искать по txid (txindex выключен по
    // умолчанию, а здесь он включён), состояние отправок всё равно определяется
    // верно. Подменяем только getrawtransaction, остальное — живой узел.
    const noTxindex = async (m, pr) => {
      if (m === 'getrawtransaction') throw new Error('No such mempool transaction. Use -txindex');
      return node(m, pr);
    };
    const st = await reviewSent(noTxindex, dir);
    say(st.length > 0 && st.every(r => r.state === 'confirmed' || r.state === 'pending'),
        'на узле БЕЗ txindex состояние отправок определяется верно, а не «пропал»',
        st.map(r => r.state).join(', '));
  }

  const reviewSentLive = () =>
    require('../../src/vault/wallet/embedded.js').reviewSent((m, pr) => node(m, pr), dir);

  console.log('\n══ 6quinquies-bis. переводы через кошелёк УЗЛА тоже попадают в журнал ══\n');
  {
    // Раньше этот путь не писал в журнал ВООБЩЕ: ни предупреждение «прошлый
    // перевод ещё летит», ни запрет после отката его переводов не видели.
    const { readSent } = require('../../src/vault/wallet/embedded.js');
    const before = readSent(dir).length;
    const pn = await bridge.routes['POST /prepare-send']({ netKey: NETKEY, toAddress: DEST, amount: 0.001 });
    const bn = await bridge.routes['POST /broadcast']({ netKey: NETKEY, raw: pn.raw });
    const rows = readSent(dir);
    const rec = rows.find(r => r.txid === bn.txid);
    say(rows.length > before && !!rec, 'перевод через кошелёк узла записан в журнал', `${before} → ${rows.length}`);
    say(rec && rec.viaNodeWallet === true && Array.isArray(rec.inputs) && rec.inputs.length > 0,
        'и в записи видно, каким путём он ушёл и какие монеты потрачены',
        rec ? `${rec.inputs.length} монет(ы)` : '');
    await node('generatetoaddress', [1, DEST], true);
  }

  console.log('\n══ 6sexies. откат блока требует ОТДЕЛЬНОГО ответа человека ══\n');
  {
    // Настоящий откат: перевод подтверждается блоком, блок объявляется
    // недействительным, транзакция возвращается в мемпул. В этот момент она
    // может снова попасть в цепь в любую секунду — и второй перевод получателю
    // означал бы заплатить дважды. Предупреждения рядом с кнопкой тут мало.
    const p = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' });
    await bridge.routes['POST /wallet/send']({ raw: p.raw });
    const [hash] = await node('generatetoaddress', [1, DEST], true);
    // Высота первого подтверждения попадает в журнал при ближайшем обзоре —
    // без неё откат неотличим от «перевод не прошёл».
    await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.001' }).catch(() => {});
    const before = (await reviewSentLive()).find(r => r.txid === p.txid);
    say(before && before.state === 'confirmed' && Number.isInteger(before.height),
        'перевод подтверждён и его высота записана', before && `${before.state}/${before.height}`);

    await node('invalidateblock', [hash]);
    const after = (await reviewSentLive()).find(r => r.txid === p.txid);
    say(after && after.state === 'reorged', 'после отката блока перевод помечен откатом', after && after.state);

    const blocked = await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.001' }));
    say(blocked === 'REORGED_PENDING', 'новый перевод НЕ готовится, пока человек не ответил', String(blocked));
    const acked = await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.001', acknowledgeReorg: true }));
    say(acked !== 'REORGED_PENDING', 'с явным подтверждением перевод готовится (или отказывает по другой причине)', String(acked));

    // Щель между подготовкой и отправкой: перевод подготовлен ДО отката, а
    // отправляется ПОСЛЕ. Запрет обязан стоять и здесь, иначе он обходится
    // простым ожиданием.
    await node('reconsiderblock', [hash]);
    const ready = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.001' });
    await node('invalidateblock', [hash]);
    const onSend = await codeOf(() => bridge.routes['POST /wallet/send']({ raw: ready.raw }));
    say(onSend === 'REORGED_PENDING', 'подготовленный ДО отката перевод не отправляется без ответа человека', String(onSend));
    const onSendAcked = await codeOf(() => bridge.routes['POST /wallet/send']({ raw: ready.raw, acknowledgeReorg: true }));
    say(onSendAcked !== 'REORGED_PENDING', 'с подтверждением отправка идёт дальше', String(onSendAcked));

    // Тот же запрет обязан стоять и на ПУТИ ЧЕРЕЗ КОШЕЛЁК УЗЛА: откат бьёт по
    // обоим одинаково, а раньше второй путь его не спрашивал вовсе.
    await node('invalidateblock', [hash]).catch(() => {});
    const nodePath = await codeOf(() => bridge.routes['POST /prepare-send']({ netKey: NETKEY, toAddress: DEST, amount: 0.001 }));
    say(nodePath === 'REORGED_PENDING', 'подготовка через кошелёк узла тоже отказывает после отката', String(nodePath));
    const nodeSend = await codeOf(() => bridge.routes['POST /broadcast']({ netKey: NETKEY, raw: ready.raw }));
    say(nodeSend === 'REORGED_PENDING', 'и публикация через него тоже', String(nodeSend));
    const nodeAcked = await codeOf(() => bridge.routes['POST /prepare-send']({ netKey: NETKEY, toAddress: DEST, amount: 0.001, acknowledgeReorg: true }));
    say(nodeAcked !== 'REORGED_PENDING', 'с явным подтверждением проходит и он', String(nodeAcked));

    // Возвращаем цепь и ПОДТВЕРЖДАЕМ всё, что осталось в мемпуле: иначе сдача
    // этих переводов останется неподтверждённой, а кошелёк видит только
    // подтверждённые монеты — следующим проверкам будет нечем платить.
    await node('reconsiderblock', [hash]);
    await node('generatetoaddress', [2, DEST], true);
  }

  console.log('\n══ 7. отказы на живом узле ══\n');
  {
    const alien = walletFromMnemonic({ mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', netKey: 'btc-mainnet' }).receiveAddress(0);
    say(await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: alien, amount: '0.01' })) === 'WRONG_NETWORK',
        'адрес чужой сети отвергается до подписи');
    say(await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '100' })) === 'INSUFFICIENT',
        'перевод больше баланса отвергается');
    say(await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.2', feeRate: 900 })) === 'FEE_TOO_HIGH',
        'комиссия выше жёсткого потолка отвергается');
    // Проверяется КАЖДЫЙ выход готовой транзакции, а не только названный адрес.
    // Иначе адрес сейфа мог бы попасть в перевод через СДАЧУ или второй выход —
    // и монета ушла бы туда, откуда её не достать. Полный мутационный прогон
    // показал, что эту проверку можно было удалить, и ни один тест не падал.
    {
      // Индексы сдачи с каждым переводом уходят дальше (W-13: адрес не
      // переиспользуется), поэтому берём заведомо широкий диапазон, а не
      // первые несколько — иначе проверка молча перестанет что-либо проверять.
      const change = [...wallet.knownScripts(40).values()].filter(k => k.chain === 1).map(k => k.address);
      say(change.length > 0, 'у кошелька есть адреса сдачи', `${change.length} шт.`);
      for (const a of change) bridge.VAULT_ADDRESSES.set(a, '/сейф-для-проверки');
      const code = await codeOf(() => bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' }));
      for (const a of change) bridge.VAULT_ADDRESSES.delete(a);
      say(code === 'VAULT_ADDRESS',
          'адрес сейфа не проходит и через СДАЧУ, не только через названного получателя', code);
      // И убедимся, что убрали за собой: обычный перевод снова готовится.
      const okAgain = await bridge.routes['POST /wallet/prepare']({ toAddress: DEST, amount: '0.01' })
        .then(r => !!r.ok).catch(() => false);
      say(okAgain, 'после снятия запрета обычный перевод готовится как раньше');
    }

    // Секреты через мост не проходят — правило не ослабло от появления кошелька.
    let secret = null;
    try { require('../../scripts/pult_bridge.js').assertNoSecrets({ toAddress: DEST, passphrase: 'x' }); } catch (e) { secret = e.code; }
    say(secret === 'SECRET_REJECTED', 'поле, похожее на секрет, мост по-прежнему отвергает');
  }

  wallet.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
