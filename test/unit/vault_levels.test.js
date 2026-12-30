// СЕЙФ ПОСЛЕ ОТМЕН. Отмена переводит деньги на следующий уровень, а у нынешнего вида сейфа там уже другие ключи.
// Здесь человек проходит этот путь в пульте: вор начал вывод, сторож отменил, хозяин начинает и завершает свой вывод со
// второго уровня; с последнего — аварийный вывод. Для обоих видов сейфа; оба лежат рядом в одной папке.
require('../finish.js');
const fs = require('fs'), path = require('path');
const KIND = require('../both_kinds.js')(__filename);
const S = require('../../src/vault/covenant/spend.js');
const stand = require('../password_stand.js');
const { person, makeWsh } = require('../new_vault.js');

let ok = 0, fail = 0;
const say = (g, name, more = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${name}${more && !g ? `\n       ${more}` : ''}`); };
(async () => {
  const T = await stand(), { E, L, NK, BTC, chain, phrases, GOOD, hand } = T, H = E.hex, K = E.kinds;
  const paper = { phrase: null }, askRevault = async ({ check }) => { if (!check(paper.phrase)) throw new Error('не та фраза'); return { phrase: paper.phrase }; };
  const svc = T.make({ askRevault }), old = T.make({ askRevault, newKind: 'tr' });
  // Подпись траты сходится со скриптом уровня i и тратит именно его вывод.
  const signedBy = (raw, U, p, L_) => { const t = E.btc.Transaction.fromRaw(H.decode(raw), T.LOOSE), n = t.getInput(0);
    if (H.encode(n.txid) !== L_.transition.txid) return `тратит ${H.encode(n.txid)}`;
    return S.witnessProblem(U, p, E.btc.RawTx.decode(H.decode(raw)).witnesses[0], S.sighashOf(t, 0, U, p, BigInt(L_.transition.carried))) || 'верна'; };
  const open = async (level) => {
    const made = await (KIND === 'tr' ? old : svc).create({ ...BTC, level, amount: '0.001' }); chain.mine();
    const words = phrases.at(-1), text = (await svc.core({ id: made.id })).core, whole = await E.core.restoreBundle(E.owner.openString(E.core.readSealed(text), { owner: words.owner }));
    return { id: made.id, words, b: whole, Us: L.verifyBundle(whole).Us, lv: whole.presigned.chain.levels };
  };
  const theft = async (v, i) => { await chain.rpc('sendrawtransaction', [v.lv[i].transition.raw]); chain.mine(); };

  const a = await open('SAFE'), secret = JSON.parse(Buffer.from(T.newStore().getKey('v' + a.id).slice(2), 'hex').toString());
  if (KIND === 'wsh') {
    say(a.b.version === 2 && a.b.kind === 'wsh' && secret.v === 2 && secret.x === K.keysMark(K.allKeys(a.b)), 'новый сейф — нынешнего вида, отпечаток ключей всех уровней лежит в хранилище');
    say(new Set(a.lv.flatMap((x) => [x.keys.main, x.keys.pult, x.keys.late, x.keys.revault])).size === 12, 'на трёх уровнях двенадцать разных ключей');
  } else say(a.b.version === 1 && a.b.kind === undefined && secret.v === undefined && secret.x === undefined, 'сейф прежнего вида открыт только по особому указанию проверки');
  const mineAddr = svc.ownAddresses();
  say([a.b.vault.address, ...a.lv.map((x) => x.vault.address), ...a.Us.map((u) => u.p.address)].every((x) => mineAddr.has(x.toLowerCase())), 'адреса всех уровней — свои: отправить на них монеты пульт не даст');

  await theft(a, 0);
  say((await T.kinds(svc, a.id)).some((k) => /cancel/.test(k)) && chain.has(a.lv[0].cancel.txid), 'вор начал вывод — сторож отменил, деньги на втором уровне'); chain.mine();
  hand.word = GOOD;
  const began = await svc.start({ id: a.id }); chain.mine();
  const notes = JSON.parse(fs.readFileSync(path.join(T.vaults, NK, a.id, 'unvault-notes.json'), 'utf8')), at = a.lv[1].from, note = notes[E.watcher.noteKey(at.txid, at.vout)];
  say(chain.has(a.lv[1].transition.txid) && !!began && E.watcher.verifyUnvaultNote(note, at.txid, at.vout, K.levelKeys(a.b, 1), NK), 'хозяин начал свой вывод со второго уровня, разрешение подписано ключами этого уровня');
  say(!(await T.kinds(svc, a.id)).some((k) => /cancel/.test(k)) && !chain.has(a.lv[1].cancel.txid), 'сторож свой вывод не отменяет');
  chain.mine(a.b.N);
  const self = await svc.finish({ id: a.id, to: a.Us[2].p.address, feeRate: 3 }).then(() => 'принято', (e) => e.code);
  say(self === 'VAULT_ADDRESS', 'вывести на адрес следующего уровня этого же сейфа нельзя', self);
  const to = T.addr(), done = await svc.finish({ id: a.id, to, feeRate: 3 }), how = signedBy(chain.raw(done.txid), a.Us[1], 'normal', a.lv[1]);
  say(how === 'верна', 'вывод завершён: подписи — ключами второго уровня', how);
  const paid = await chain.rpc('getspender', [a.lv[1].transition.txid, 0]);
  say(paid && paid.to === to, 'деньги ушли на названный адрес');

  // Последний уровень: отмен больше нет, аварийный перевод подписан ключом этого уровня.
  const b = await open('SAFE');
  for (const i of [0, 1]) { await theft(b, i); await svc.watchAll(); chain.mine(); }
  await theft(b, 2);
  const out = await svc.reserve({ id: b.id, tail: (await svc.reserveAddress(BTC)).address.slice(-4) }), sure = signedBy(chain.raw(out.txid), b.Us[2], 'cancel', b.lv[2]);
  say(sure === 'верна', 'с последнего уровня деньги ушли аварийным переводом этого уровня', sure);

  // FORTRESS: разрешение несёт и подпись запасной фразой — тоже ключом своего уровня.
  const c = await open('FORTRESS'); paper.phrase = c.words.revault;
  await theft(c, 0); await svc.watchAll(); chain.mine();
  await svc.start({ id: c.id }); chain.mine();
  const n2 = JSON.parse(fs.readFileSync(path.join(T.vaults, NK, c.id, 'unvault-notes.json'), 'utf8'))[E.watcher.noteKey(c.lv[1].from.txid, c.lv[1].from.vout)];
  const digest = (ks) => E.watcher.verifyUnvaultNote({ ...n2, sigPult: null }, c.lv[1].from.txid, c.lv[1].from.vout, ks, NK);
  say(!!n2.sigRevault && digest(K.levelKeys(c.b, 1)) && !(await T.kinds(svc, c.id)).some((k) => /cancel/.test(k)), 'FORTRESS со второго уровня: подпись запасной фразой принята сторожем');

  if (KIND === 'wsh') {
    // Паспорт с чужими ключами на следующих уровнях: нулевой — хозяина, поэтому деньги на нём лежат «как свои», а после отмены достались бы вору.
    const own = person(NK, 2, { owner: c.words.owner, reserve: c.words.revault }), thief = person(NK, 2), look = async () => (await T.make().list()).find((x) => x.id === c.id) || {};
    const forged = await makeWsh({ netKey: NK, level: 'FORTRESS', who: own, keys: [own.keys[0], thief.keys[1], thief.keys[2]], mnemonics: [] }), before = T.files.read(NK, c.id, 'bundle.json');
    T.files.write(NK, c.id, 'bundle.json', JSON.stringify(forged.bundle));
    const r = await look();
    say(!r.error && r.address === c.b.vault.address, 'подложенный паспорт с чужими ключами уровней не принят: пульт работает по второй копии', JSON.stringify(r).slice(0, 200));
    T.files.write(NK, c.id, 'bundle.json', JSON.stringify(before)); forged.done();
    // Без отпечатка ключей всех уровней — или с незнакомым видом — сейф не обслуживается вслепую.
    const store = T.newStore(), good = store.getKey('v' + c.id), was = JSON.parse(Buffer.from(good.slice(2), 'hex').toString()), codes = [];
    for (const bad of [{ ...was, x: undefined }, { ...was, v: 3 }, { ...was, v: undefined }]) {
      T.newStore().put('v' + c.id, c.b.vault.address, '0x' + Buffer.from(JSON.stringify(bad)).toString('hex')); codes.push((await look()).errorCode);
    }
    say(codes[0] === 'SECRETS_CORRUPT' && codes[1] === 'SECRETS_CORRUPT' && !!codes[2], 'ключи без отпечатка уровней и ключи незнакомого вида не принимаются', codes.join(', '));
    T.newStore().put('v' + c.id, c.b.vault.address, good);
    const plain = await T.make({ newKind: undefined }).create({ ...BTC, level: 'SAFE', amount: '0.001' }); chain.mine();
    say(T.files.read(NK, plain.id, 'bundle.json').version === 2, 'без всяких указаний пульт открывает сейф нынешнего вида');
  }

  // Оба вида в одной папке: каждый обслуживается своими ключами.
  const other = await (KIND === 'tr' ? svc : old).create({ ...BTC, level: 'SAFE', amount: '0.001' }); chain.mine();
  const list = await svc.list(), row = list.find((x) => x.id === other.id);
  say(row && row.state === 'IDLE' && list.some((x) => x.id === c.id && x.state === 'UNVAULTED'), 'сейфы обоих видов рядом: пульт видит и ведёт оба', JSON.stringify(row));

  // Litecoin: пол ставки высокий, а скрипт стал длиннее. Аварийный перевод обязан быть у каждого уровня — и на самый длинный адрес.
  const LTC = 'ltc-mainnet', card = E.networks.NETWORKS[LTC], long = E.btc.p2wsh(E.btc.p2pk(E.secp256k1.getPublicKey(new Uint8Array(32).fill(4), true), card), card).address;
  const wallet = { ownsAddress: async () => false, publishRaw: async (n, raw, txid) => ({ txid }),
    async fundingTx({ to, amountSats }) {
      const priv = new Uint8Array(32).fill(6), p = E.btc.p2wpkh(E.secp256k1.getPublicKey(priv, true), card), t = new E.btc.Transaction();
      t.addInput({ txid: '33'.repeat(32), index: 0, witnessUtxo: { script: p.script, amount: amountSats + 5000n } }); t.addOutputAddress(to, amountSats, card); t.sign(priv); t.finalize();
      return { txid: t.id, vout: 0, amount: amountSats, raw: t.hex, preview: { outputs: [], fee: '0' } };
    } };
  const lt = await T.make({ wallet, newKind: KIND, rpcsFor: () => [async () => null] }).create({ coin: 'ltc', mainnet: true, level: 'SAFE', amount: '1', reserve: long });
  const R = T.files.read(LTC, lt.id, 'reserve.json'), rates = R.levels.map((x) => (x.raw ? Number(x.fee) / (E.btc.Transaction.fromRaw(H.decode(x.raw), T.LOOSE).vsize + 12) : 0));   // +12: и адрес сбора мог бы быть самым длинным (43 байта вместо 31)
  say(rates.length === 3 && rates.every((r) => r >= card.presignMinFeeRate), `Litecoin: аварийный перевод есть у всех трёх уровней, ставка не ниже ${card.presignMinFeeRate} и на самых длинных адресах`, JSON.stringify(R.levels.map((x) => x.error || x.fee)) + ' ' + rates.join(' '));

  fs.rmSync(T.dir, { recursive: true, force: true });
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL', e.stack); process.exit(1); });
