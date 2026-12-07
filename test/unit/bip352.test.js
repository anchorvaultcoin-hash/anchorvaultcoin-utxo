// Официальные векторы BIP-352 (send_and_receive_test_vectors.json из репозитория BIPs).
//
// Сверяются не только конечные выходы, но и промежуточные величины: сумма
// приватных ключей входов, сумма публичных ключей и твик приватного ключа
// получателя. Совпадение итога при неверной середине маловероятно, но
// проверять надо всё, что можно проверить.

const fs = require('fs');
const path = require('path');
const { hex } = require('@scure/base');
const sp = require('../../src/bip352/silent_payments.js');

const VECTORS = path.join(__dirname, '..', 'bip352_vectors.json');
if (!fs.existsSync(VECTORS)) {
  console.error(`нет файла векторов: ${VECTORS}`);
  console.error('скачать: curl -sSL -o test/bip352_vectors.json \\');
  console.error('  https://raw.githubusercontent.com/bitcoin/bips/master/bip-0352/send_and_receive_test_vectors.json');
  process.exit(3);
}
const cases = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));

let ok = 0, fail = 0;
const failures = [];
const check = (good, label, detail = '') => {
  good ? ok++ : (fail++, failures.push(`${label}${detail ? '\n       ' + detail : ''}`));
};
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

for (const c of cases) {
  for (const s of c.sending) {
    const recipients = s.given.recipients.map(r => (typeof r === 'string' ? r : r.address));
    let res, threw = null;
    try { res = sp.createOutputs({ vin: s.given.vin, recipients }); }
    catch (e) { threw = e; }

    // Особый случай K_max. В векторе список получателей усечён до ОДНОГО адреса
    // (иначе файл распух бы на 2324 записи), а ожидание «отправка не даёт
    // выходов» соответствует полному списку. С усечённым списком по букве
    // спецификации отправка обязана пройти — группа из одного адреса предела не
    // превышает. Поэтому проверяем само правило: подставляем полный список.
    if (/K_max/.test(c.comment)) {
      let threwK = null;
      try { sp.createOutputs({ vin: s.given.vin, recipients: new Array(sp.K_MAX + 1).fill(recipients[0]) }); }
      catch (e) { threwK = e; }
      check(threwK && threwK.code === 'K_MAX_EXCEEDED',
        `[${c.comment}] отправка: группа из ${sp.K_MAX + 1} адресов отвергается`,
        threwK ? `код ${threwK.code}` : 'исключения не было');
      let okK = null;
      try { okK = sp.createOutputs({ vin: s.given.vin, recipients: new Array(sp.K_MAX).fill(recipients[0]) }); }
      catch (e) { okK = e; }
      check(okK && okK.outputs && okK.outputs.length === sp.K_MAX,
        `[${c.comment}] отправка: группа ровно из ${sp.K_MAX} адресов проходит`,
        okK && okK.outputs ? '' : `бросило ${okK && okK.code}`);
      continue;
    }

    const expectedSets = s.expected.outputs || [];
    if (!expectedSets.length || !expectedSets[0].length) {
      check(threw || !res.outputs.filter(Boolean).length,
        `[${c.comment}] отправка: выходов быть не должно`,
        threw ? `бросило ${threw.code}` : `получено ${JSON.stringify(res.outputs)}`);
      continue;
    }
    if (threw) { check(false, `[${c.comment}] отправка бросила исключение`, threw.message); continue; }

    const got = res.outputs.filter(Boolean);
    const matched = expectedSets.some(set => sameSet(set.map(x => x.toLowerCase()), got));
    check(matched, `[${c.comment}] отправка: выходы совпали`,
      matched ? '' : `наш  ${JSON.stringify(got)}\n       ждали одно из ${JSON.stringify(expectedSets)}`);

    if (s.expected.input_private_key_sum)
      check(res.aSum === s.expected.input_private_key_sum.toLowerCase(),
        `[${c.comment}] отправка: сумма приватных ключей входов`,
        `наш ${res.aSum}, ждали ${s.expected.input_private_key_sum}`);
    if (s.expected.shared_secrets)
      check(sameSet(s.expected.shared_secrets.map(x => x.toLowerCase()), res.sharedSecrets),
        `[${c.comment}] отправка: общие секреты`,
        `наш ${JSON.stringify(res.sharedSecrets)}, ждали ${JSON.stringify(s.expected.shared_secrets)}`);
  }

  for (const r of c.receiving) {
    const km = r.given.key_material;
    const scanPriv = km.scan_priv_key;
    const bScan = sp.modN(sp.toInt(hex.decode(scanPriv)));
    const Bspend = sp.P.BASE.multiply(sp.modN(sp.toInt(hex.decode(km.spend_priv_key))));
    const Bscan = sp.P.BASE.multiply(bScan);
    const labels = r.given.labels || [];

    const addrs = [sp.encodeAddress(Bscan, Bspend)];
    for (const m of labels)
      addrs.push(sp.encodeAddress(Bscan, Bspend.add(sp.P.BASE.multiply(sp.labelTweak(bScan, m)))));
    if (r.expected.addresses)
      check(sameSet(r.expected.addresses, addrs), `[${c.comment}] получатель: адреса`,
        `наш  ${JSON.stringify(addrs)}\n       ждали ${JSON.stringify(r.expected.addresses)}`);

    let scan, threw = null;
    try {
      scan = sp.scanOutputs({ vin: r.given.vin, outputs: r.given.outputs,
                              scanPriv, spendPub: hex.encode(Bspend.toBytes(true)), labels });
    } catch (e) { threw = e; }

    const expOut = r.expected.outputs || [];
    if (threw) { check(expOut.length === 0, `[${c.comment}] сканирование бросило исключение`, threw.message); continue; }

    // У кейса про K_max ожидание задано числом, а не списком выходов.
    const expCount = r.expected.n_outputs !== undefined ? r.expected.n_outputs : expOut.length;
    check(scan.found.length === expCount,
      `[${c.comment}] получатель: найдено выходов ${expCount}`,
      `найдено ${scan.found.length}`);

    for (const e of expOut) {
      const hit = scan.found.find(f => f.output === e.pub_key.toLowerCase());
      check(!!hit, `[${c.comment}] получатель: выход ${e.pub_key.slice(0, 12)}… найден`);
      if (hit) check(hit.tweak === e.priv_key_tweak.toLowerCase(),
        `[${c.comment}] получатель: твик приватного ключа`,
        `наш ${hit.tweak}, ждали ${e.priv_key_tweak}`);
    }
    if (r.expected.input_pub_key_sum && scan.Asum)
      check(scan.Asum === r.expected.input_pub_key_sum.toLowerCase(),
        `[${c.comment}] получатель: сумма публичных ключей входов`,
        `наш ${scan.Asum}, ждали ${r.expected.input_pub_key_sum}`);
  }
}

console.log(`векторов BIP-352: ${cases.length}`);
console.log(`проверок: ${ok + fail}, пройдено ${ok}, провалено ${fail}`);
if (fail) {
  console.log('\nПРОВАЛЫ:');
  for (const f of failures.slice(0, 20)) console.log('  ' + f);
  if (failures.length > 20) console.log(`  … и ещё ${failures.length - 20}`);
  process.exit(1);
}
console.log('Все векторы сошлись.');
