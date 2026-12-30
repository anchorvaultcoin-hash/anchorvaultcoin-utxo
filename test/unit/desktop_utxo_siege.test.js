// ОСАДА КОШЕЛЬКА: посторонний присылает мелочь, один обозреватель врёт.
//
// Адрес кошелька виден в пополнении сейфа, и прислать на него может кто угодно что угодно. Обозреватели при этом
// отказываются показывать адрес (проверено в тестовой сети 27.12.2026: «Too many unspent transaction outputs (>500)»
// и «Scripthash history too large to scan»). Кошелёк обязан и дальше видеть и тратить свои деньги, а сторож —
// доплачивать за отмену кражи.
//
// Здесь настоящие utxo_chain.js + utxo_service.js, поддельная только сеть: цепь транзакций, на вопросы о которой
// отвечают поддельные обозреватели — с теми же отказами, что у настоящих.
'use strict';
require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(`${e.code} ${e.message}`); } };

const ROOT = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(ROOT, 'desktop', 'lib', 'vendor', 'networks.js')))
  execFileSync(process.execPath, [path.join(ROOT, 'desktop', 'prepare.js')], { stdio: 'pipe' });
const W = require('../../desktop/lib/utxo_wallet.js');
const { createChain } = require('../../desktop/lib/utxo_chain.js');
const { createUtxoService } = require('../../desktop/lib/utxo_service.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');
const { NETWORKS } = require('../../src/vault/network_rules/networks.js');

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const TIP = 900000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'siege-'));

(async () => {
  await W.init();
  const btc = await import('@scure/btc-signer');
  const hex = (b) => Buffer.from(b).toString('hex'), unhex = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
  const seed = W.seedFromMnemonic(PHRASE);
  let salt = 0;

  // Цепь: tx = { txid, height, vin: [{ txid, vout, addr, value }], vout: [{ addr, value }] }, новые — в конце.
  // pay — настоящая транзакция с байтами; mail — только запись о чужой мелочи.
  const world = () => ({ txs: [], raw: new Map() });
  function pay(w, outs, { height = TIP - 1000, coinbase = false } = {}) {
    salt++;
    const bytes = btc.RawTx.encode({ version: 2, segwitFlag: false, lockTime: 0, witnesses: [],
      inputs: [{ txid: new Uint8Array(32).fill(coinbase ? 0 : 7), index: coinbase ? 0xffffffff : salt, finalScriptSig: new Uint8Array([0x51, salt & 255, salt >> 8]), sequence: 0xffffffff }],
      outputs: outs.map(o => ({ script: unhex(o.to.script), amount: o.value })) });
    const txid = btc.Transaction.fromRaw(bytes, { allowUnknownOutputs: true, disableScriptCheck: true }).id;
    w.raw.set(txid, hex(bytes));
    w.txs.push({ txid, height, vin: [], vout: outs.map(o => ({ addr: o.to.address, value: o.value })) });
    return txid;
  }
  function mail(w, addr, value, n, outs = 1) {
    for (let i = 0; i < n; i++) w.txs.push({ txid: (++salt).toString(16).padStart(64, 'e'), height: TIP - 500, vin: [], vout: Array.from({ length: outs }, () => ({ addr, value })) });
  }
  const spentIn = (w) => new Set(w.txs.flatMap(t => t.vin.map(v => `${v.txid}:${v.vout}`)));
  const coinsAt = (w, addr) => { const s = spentIn(w); return w.txs.flatMap(t => t.vout.map((o, vout) => ({ txid: t.txid, vout, ...o, height: t.height }))).filter(u => u.addr === addr && !s.has(`${u.txid}:${u.vout}`)); };
  // Подписанный кошельком перевод попал в блок.
  function mine(w, raw) {
    const t = btc.Transaction.fromRaw(unhex(raw), { allowUnknownOutputs: true }), at = new Map(w.txs.flatMap(x => x.vout.map((o, i) => [`${x.txid}:${i}`, o])));
    const vin = Array.from({ length: t.inputsLength }, (_, i) => { const p = t.getInput(i), id = hex(p.txid); return { txid: id, vout: p.index, ...at.get(`${id}:${p.index}`) }; });
    const net = W.libNet(w.netKey), vout = Array.from({ length: t.outputsLength }, (_, i) => { const o = t.getOutput(i); return { addr: btc.Address(net).encode(btc.OutScript.decode(o.script)), value: o.amount }; });
    w.raw.set(t.id, raw); w.txs.push({ txid: t.id, height: TIP - 1, vin, vout });
  }

  // Обозреватели. lie(путь, честный ответ) — враньё одного из них; delay — медлительность; at — честен, но завис на этом блоке.
  const J = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? Number(v) : v));
  function net(world, hosts) {
    const honest = (p, at) => {
      let m;
      const w = at ? { ...world, txs: world.txs.filter(t => t.height !== null && t.height <= at) } : world;
      if (p === '/block-height/0') return [200, NETWORKS[w.netKey].genesis];
      if (p === '/blocks/tip/height') return [200, String(at || TIP)];
      if (p === '/v1/fees/recommended') return [200, J({ fastestFee: 12, halfHourFee: 10, hourFee: 8 })];
      const status = (t) => (t.height === null ? { confirmed: false } : { confirmed: true, block_height: t.height, block_time: 1700000000 });
      if ((m = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(p))) return w.raw.has(m[1]) ? [200, w.raw.get(m[1])] : [404, 'Transaction not found'];
      if ((m = /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(p))) return [200, J({ spent: spentIn(w).has(`${m[1]}:${m[2]}`) })];
      if (!(m = /^\/address\/([^/]+)(\/.*)?$/.exec(p))) return [404, 'not found'];
      const mineTxs = w.txs.filter(t => t.vout.some(o => o.addr === m[1]) || t.vin.some(v => v.addr === m[1])).reverse();
      if (!m[2]) return mineTxs.length > 1000 ? [400, 'Scripthash history too large to scan'] : [200, J({ chain_stats: { tx_count: mineTxs.length, funded_txo_sum: 0, spent_txo_sum: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } })];
      if (m[2] === '/utxo') { const l = coinsAt(w, m[1]); return l.length > 500 ? [400, 'Too many unspent transaction outputs (>500). Contact support to raise limits.'] : [200, J(l.map(u => ({ txid: u.txid, vout: u.vout, value: u.value, status: status(u) })))]; }
      const from = /^\/txs\/chain\/([0-9a-f]{64})$/.exec(m[2]);
      if (m[2] !== '/txs' && !from) return [404, 'not found'];
      const i = from ? mineTxs.findIndex(t => t.txid === from[1]) + 1 : 0;
      return [200, J(mineTxs.slice(i, i + 25).map(t => ({ txid: t.txid, status: status(t), fee: 200, vin: t.vin.map(v => ({ txid: v.txid, vout: v.vout, prevout: { scriptpubkey_address: v.addr, value: v.value } })), vout: t.vout.map(o => ({ scriptpubkey_address: o.addr, value: o.value })) })))];
    };
    return async (url) => {
      const u = new URL(url), h = hosts[u.host] || {}, p = u.pathname.replace(/^\/api/, '');
      h.asked = (h.asked || 0) + 1;
      if (h.delay) await new Promise(r => setTimeout(r, h.delay));
      if (h.dead) throw new Error('нет связи');
      let [status, body] = honest(p, h.at);
      if (h.lie) { const x = h.lie(p, body); if (x !== undefined) [status, body] = x; }
      return { status, ok: status === 200, text: async () => body };
    };
  }
  const store = () => createWalletStore({ dir: fs.mkdtempSync(path.join(tmp, 'w-')), platform: 'linux', fileName: 'utxo_wallet.json', addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/,
    backend: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => Buffer.from(b).toString().slice(4) } });
  async function app(w, hosts, opts = {}) {
    const chain = createChain({ netKey: w.netKey, genesis: NETWORKS[w.netKey].genesis, sources: Object.keys(hosts).map(h => `https://${h}/api`), fetch: net(w, hosts), wait: async () => {} });
    const svc = createUtxoService({ store: store(), chainFor: () => chain, confirm: async () => true, ...opts });
    await svc.login(PHRASE);
    return svc;
  }
  const HONEST = { btc: () => ({ 'a.test': {}, 'b.test': {}, 'c.test': {} }), ltc: () => ({ 'l.test': {} }) };
  const start = (coin) => { const netKey = W.netKeyOf(coin, true), w = { ...world(), netKey }, me = W.makeWatch(seed, netKey); return { coin, netKey, w, me, a0: me.at(84, 0, 0), to: W.makeWatch(W.seedFromMnemonic(OTHER), netKey).at(84, 0, 0).address, ask: { coin, mainnet: true } }; };
  const bal = async (svc, ask) => (await svc.scan(ask)).confirmed;

  console.log('══ 1. адрес засыпали мелочью ══\n');
  for (const [coin, dust] of [['btc', 294n], ['ltc', 2940n]]) {
    const { netKey, w, a0, to, ask } = start(coin);
    const good = pay(w, [{ to: a0, value: 50_000_000n }]);
    pay(w, Array.from({ length: 501 }, () => ({ to: a0, value: dust })), { height: TIP - 500 });
    const svc = await app(w, HONEST[coin]());
    const r = await svc.scan(ask);
    say(r.confirmed === W.fmt(50_000_000n + 501n * dust) && r.coins === 502, `${coin}: 501 чужая монетка — баланс виден целиком, хотя список монет обозреватели не отдают`, JSON.stringify(r));
    const p = await svc.prepare({ ...ask, to, amount: '0.1' });
    say(p.sent === '0.1' && p.inputs === 1, `${coin}: перевод собирается, мелочь в него не идёт`, JSON.stringify(p));
    const c = await svc.feeCoin({ netKey, minSats: 100_000n });
    say(c && c.txid === good && c.amount === 50_000_000n, `${coin}: монета для доплаты за отмену кражи находится`);
    const f = await svc.fundingTx({ netKey, to, amountSats: 1_000_000n });
    say(f.amount === 1_000_000n, `${coin}: сейф пополняется`);
    const some = coin === 'btc' && await svc.prepare({ ...ask, to, amount: 'max' });
    if (coin === 'btc') say(some.inputs === 1, 'btc: «всё» не берёт монеты, которые дороже потратить, чем они стоят', JSON.stringify(some));
    else say(await rejects(svc.prepare({ ...ask, to, amount: 'max' }), /TOO_MANY_INPUTS/) && await rejects(svc.prepare({ ...ask, to, amount: '0.51' }), /NO_FUNDS.*больше 100 монет/),
      'ltc: больше 100 монет одной транзакцией не уходят — об этом сказано прямо, а не «не хватает средств»');
  }

  {
    // Монета потрачена, трата видна в истории — в баланс и в перевод она не попадает.
    const { w, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 50_000_000n }]);
    const gone = pay(w, [{ to: a0, value: 90_000_000n }]);
    pay(w, Array.from({ length: 501 }, () => ({ to: a0, value: 294n })), { height: TIP - 500 });
    w.txs.push({ txid: 'b'.repeat(64), height: null, vin: [{ txid: gone, vout: 0, addr: a0.address, value: 90_000_000n }], vout: [{ addr: to, value: 89_000_000n }] });
    const svc = await app(w, HONEST.btc()), p = await svc.prepare({ ...ask, to, amount: '0.1' });
    say(await bal(svc, ask) === W.fmt(50_000_000n + 501n * 294n) && p.inputSum === '0.5', 'потраченная монета засыпанного адреса целой не считается', JSON.stringify(p));
  }

  console.log('\n══ 2. засыпали так, что до своих монет не дочитать ══\n');
  {
    const { netKey, w, a0, to, ask } = start('ltc'), coinsFile = path.join(tmp, 'coins.json');
    const good = pay(w, [{ to: a0, value: 50_000_000n }]);
    const before = await app(w, HONEST.ltc(), { coinsFile });
    say(await bal(before, ask) === '0.5' && JSON.parse(fs.readFileSync(coinsFile, 'utf8')) && !/[0-9a-f]{128}|abandon/.test(fs.readFileSync(coinsFile, 'utf8')), 'программа запомнила свою монету; ни фразы, ни ключей в файле нет');
    mail(w, a0.address, 2940n, 1100);
    const host = {}, again = await app(w, { 'l.test': host }, { coinsFile });                  // перезапуск уже под осадой
    const r = await again.scan(ask), first = host.asked;
    await again.scan(ask); const second = host.asked - first;
    say(second < first - 15, `следующий обход не перечитывает всю историю: запросов ${first}, потом ${second}`);
    // Новая мелочь и своя новая монета поверх уже прочитанного — видны обе.
    mail(w, a0.address, 2940n, 30); const more = pay(w, [{ to: a0, value: 70_000_000n }], { height: TIP - 2 });
    say((await again.feeCoin({ netKey, minSats: 60_000_000n })).txid === more, 'свежая монета поверх прочитанной истории видна сразу');
    say(BigInt(Math.round(Number(r.confirmed) * 1e8)) >= 50_000_000n, '1100 чужих переводов поверх своей монеты, программа перезапущена — своя монета на месте', JSON.stringify(r));
    const c = await again.feeCoin({ netKey, minSats: 100_000n });
    say(c && c.txid === good, 'и для доплаты за отмену она годится');
    // Обозреватель на минуту перестал отвечать о монете: в баланс она не идёт, но и не забывается.
    host.lie = (q) => (/outspend/.test(q) ? [502, 'bad gateway'] : undefined);
    const dim = Number(await bal(again, ask)); host.lie = undefined;
    say(dim < 1.2 && Number(await bal(again, ask)) >= 1.2 && Number(await bal(await app(w, HONEST.ltc(), { coinsFile }), ask)) >= 1.2, 'сбой связи не стирает память о монете', String(dim));
    const p = await again.prepare({ ...ask, to, amount: '0.1' });
    say(p.sent === '0.1', 'и потратить её можно');
    const fresh = await app(w, HONEST.ltc());
    say(await fresh.scan(ask).then(() => true, () => false), 'без памяти кошелёк всё равно открывается');
    // Монета потрачена — память её не воскрешает.
    w.txs.push({ txid: 'd'.repeat(64), height: TIP - 1, vin: [{ txid: good, vout: 0, addr: a0.address, value: 50_000_000n }], vout: [{ addr: to, value: 49_000_000n }] });
    mail(w, a0.address, 2940n, 600);
    const late = await app(w, HONEST.ltc(), { coinsFile });
    fs.writeFileSync(coinsFile, JSON.stringify({ [`${late.status().fingerprint}|${netKey}`]: [{ txid: good, vout: 0, value: '50000000', height: TIP - 1000, purpose: 84, chain: 0, index: 0 }] }));
    const after = await app(w, HONEST.ltc(), { coinsFile });
    say(Number(await bal(after, ask)) < 0.1, 'потраченная монета из памяти в баланс не попадает');
    fs.writeFileSync(coinsFile, '{"x":[{"txid":1}],"y":3');
    say(await bal(await app(w, HONEST.ltc(), { coinsFile }), ask).then(() => true, () => false), 'испорченный файл памяти работе не мешает');
    const out = await app(w, HONEST.ltc(), { coinsFile }); await out.scan(ask); await out.logout();
    say(fs.readFileSync(coinsFile, 'utf8') === '{}', 'выход из кошелька стирает и память о монетах');
  }

  console.log('\n══ 3. монета, которую нельзя тратить, не запирает остальные ══\n');
  {
    const { netKey, w, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 50_000_000n }]);
    pay(w, [{ to: a0, value: 60_000_000n }], { height: TIP - 5, coinbase: true });
    const svc = await app(w, HONEST.btc());
    const p = await svc.prepare({ ...ask, to, amount: '0.1' }), c = await svc.feeCoin({ netKey, minSats: 55_000_000n });
    say(p.sent === '0.1' && p.inputSum === '0.5', 'присланная награда за блок (100 блоков не тратится) пропускается', JSON.stringify(p));
    say(c && c.amount === 50_000_000n, 'и для доплаты берётся другая монета');
    const lost = pay(w, [{ to: a0, value: 70_000_000n }]); w.raw.delete(lost);
    const q = await (await app(w, HONEST.btc())).prepare({ ...ask, to, amount: '0.1' });
    say(q.inputSum === '0.5', 'монета, байтов которой никто не отдаёт, пропускается');
    for (const k of [...w.raw.keys()]) w.raw.delete(k);
    say(await rejects((await app(w, HONEST.btc())).prepare({ ...ask, to, amount: '0.1' }), /not found|REFUSED/i), 'не отдают ничьих байтов — сказано о связи, а не «нет денег»');
  }

  console.log('\n══ 4. один обозреватель врёт ══\n');
  {
    // Лгун самый быстрый и называет занятыми адреса сдачи (первые 40 вопросов — адреса приёма).
    const { w, me, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 10_000_000n }]);
    let q = 0;
    const stat = (n) => [200, J({ chain_stats: { tx_count: n, funded_txo_sum: 0, spent_txo_sum: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } })];
    const liar = { lie: (p) => (/^\/address\/[^/]+$/.test(p) && ++q > 40 ? stat(q % 20 === 0 && q <= 400 ? 1 : 0) : undefined) }, slow = { delay: 10 };
    const p = await (await app(w, { 'liar.test': liar, 'a.test': slow, 'b.test': slow, 'c.test': slow })).prepare({ ...ask, to, amount: '0.01' });
    let at = -1; for (let i = 0; i < 400; i++) if (me.at(84, 1, i).address === p.changeAddress) at = i;
    say(at >= 0 && at < W.LIMITS.GAP, `пустые адреса названы занятыми до №340 — сдача всё равно рядом (№${at})`);
  }
  {
    // Лгун приписывает кошельку вид адресов, которым он не пользовался, и огромную монету на нём.
    const { w, me, a0, to, ask, netKey } = start('btc'), odd = me.at(86, 0, 0).address;
    pay(w, [{ to: a0, value: 10_000_000n }]);
    const liar = { lie: (p) => (p === `/address/${odd}` ? [200, J({ chain_stats: { tx_count: 1, funded_txo_sum: 0, spent_txo_sum: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } })]
      : p === `/address/${odd}/utxo` ? [200, J([{ txid: 'f'.repeat(64), vout: 0, value: 2_000_000_000n, status: { confirmed: true, block_height: 5 } }])] : undefined) }, slow = { delay: 10 };
    const hosts = { 'liar.test': liar, 'a.test': slow, 'b.test': slow }, svc = await app(w, hosts);
    await svc.scan(ask);
    const { raw } = await svc.fundingTx({ netKey, to, amountSats: 1_000_000n });
    mine(w, raw);
    const left = await bal(await app(w, HONEST.btc()), ask);
    say(Number(left) > 0.089, 'сдача не уходит на чужой для кошелька вид адресов: следующий честный обход её видит', left);
  }
  {
    // Настоящий кошелёк с длинной историей сдачи: дальний адрес честный, и сдача идёт на следующий за ним.
    const { w, me, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 1_000n }]);
    for (let i = 0; i <= 45; i++) { const id = pay(w, [{ to: me.at(84, 1, i), value: 1_000_000n }]); if (i < 45) w.txs.push({ txid: (++salt).toString(16).padStart(64, 'c'), height: TIP - 900, vin: [{ txid: id, vout: 0, addr: me.at(84, 1, i).address, value: 1_000_000n }], vout: [{ addr: to, value: 1n }] }); }
    const p = await (await app(w, HONEST.btc())).prepare({ ...ask, to, amount: '0.005' });
    say(p.changeAddress === me.at(84, 1, 46).address, 'честная длинная история сдачи: следующий адрес — №46, как и раньше');
  }
  {
    // Один из трёх прячет монеты: обычный перевод ждёт согласия всех, а доплату за отмену кражи он не остановит.
    const { netKey, w, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 50_000_000n }]);
    const svc = await app(w, { 'liar.test': { lie: (p) => (/\/utxo$/.test(p) ? [200, '[]'] : undefined) }, 'a.test': {}, 'b.test': {} });
    const r = await svc.scan(ask), c = await svc.feeCoin({ netKey, minSats: 100_000n });
    say(r.confirmed === '0' && r.disagree.length === 1 && await rejects(svc.prepare({ ...ask, to, amount: '0.1' }), /NO_FUNDS/), 'расхождение показано, обычный перевод без согласия всех не собирается');
    say(c && c.amount === 50_000_000n, 'доплату за отмену один несогласный не остановит');
    const hide = { lie: (p) => (/^\/address\/[^/]+$/.test(p) ? [200, J({ chain_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 }, mempool_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 } })] : /\/utxo$/.test(p) ? [200, '[]'] : undefined) };
    const dark = await app(w, { 'liar.test': hide, 'a.test': { delay: 10 }, 'b.test': { delay: 10 } }), d1 = await dark.scan(ask), d2 = await dark.feeCoin({ netKey, minSats: 100_000n });
    say(d1.disagree.length === 1 && d2 && d2.amount === 50_000_000n, 'самый быстрый источник говорит «кошелёк пуст» — расхождение видно, монета для доплаты находится', JSON.stringify(d1));
    const two = await app(w, { 'liar.test': { lie: (p) => (/\/utxo$/.test(p) ? [200, '[]'] : undefined) }, 'a.test': {} });
    say(await two.feeCoin({ netKey, minSats: 100_000n }) === null, 'слово против слова — не большинство: такая монета не берётся');
  }

  console.log('\n══ 5. обозреватель отстал от сети ══\n');
  {
    const { w, a0, to, ask } = start('btc');
    pay(w, [{ to: a0, value: 50_000_000n }], { height: TIP - 100 });
    const at = (n) => ({ at: TIP - n });
    const svc = await app(w, { 'stuck.test': at(500), 'a.test': {}, 'b.test': {}, 'c.test': {}, 'd.test': {} });
    const r = await svc.scan(ask);
    say(r.confirmed === '0.5' && r.problems.some(x => /stuck\.test.*отстал/.test(x)) && (await svc.prepare({ ...ask, to, amount: '0.1' })).sent === '0.1',
      'один из пяти завис на старом блоке — новые деньги тратятся, о зависшем сказано', JSON.stringify([r.confirmed, r.problems]));
    const near = await (await app(w, { 'slow.test': at(2), 'a.test': {}, 'b.test': {} })).scan(ask);
    say(near.confirmed === '0.5' && !near.problems.length, 'отставание на пару блоков — обычное дело, источник остаётся в сверке');
    // Лгун назвал огромную высоту: честные «отставшими» от этого не становятся.
    const top = { lie: (p) => (p === '/blocks/tip/height' ? [200, '99000000'] : /\/utxo$/.test(p) ? [200, '[]'] : undefined) };
    const l = await (await app(w, { 'liar.test': top, 'a.test': {}, 'b.test': {} })).scan(ask);
    say(l.confirmed === '0' && l.disagree.length === 1 && !l.problems.some(x => /отстал/.test(x)), 'выдуманной высотой честных из сверки не выбить', JSON.stringify([l.confirmed, l.problems]));
    const pair = await (await app(w, { 'stuck.test': at(500), 'a.test': {} })).scan(ask);
    say(pair.confirmed === '0' && pair.disagree.length === 1, 'источников два — кто из них прав, не угадываем: расхождение показано');
  }

  console.log('\n══ 6. обрыв связи — это не ноль ══\n');
  {
    const { w, a0, ask } = start('ltc');
    pay(w, [{ to: a0, value: 50_000_000n }]);
    const hosts = { 'l.test': { lie: undefined } }, svc = await app(w, hosts);
    hosts['l.test'].lie = (p) => (/\/utxo$/.test(p) ? [502, 'bad gateway'] : undefined);
    say(await rejects(svc.scan(ask), /ALL_DOWN/), 'список монет не пришёл из-за сбоя сервера — ошибка, а не «денег нет»');
    hosts['l.test'].dead = true;
    say(await rejects(svc.scan(ask), /ALL_DOWN/), 'нет связи — тоже');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
