// ВСТРОЕННЫЙ КОШЕЛЁК — офлайн-проверки.
//
// Кошелёк заменил собой требование «укажите свой узел с кошельком»: ключи
// теперь свои, и значит на нём лежат те же обязанности, что на остальных
// денежных путях модуля — потолок комиссии, сеть получателя, порог пыли,
// принадлежность сдачи и совпадение собранного с БАЙТАМИ.
//
// Внешний оракул для деривации — официальные векторы BIP-86: если бы путь или
// тапвик были другими, адреса не совпали бы с эталоном, и «кошелёк работает»
// означало бы «работает по-своему».

require('../finish.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hex } = require('@scure/base');
const {
  createWallet, openWallet, walletFromMnemonic, broadcast,
  encryptKeystore, decryptKeystore, upgradeKeystore, btcToSats, satsToBtc, maxMoneySatsFor, DUST_P2TR, WalletError,
  recordSent, markSent, readSent, readSentRaw, reviewSent,
  assertBytesMatch,
} = require('../../src/vault/wallet/embedded.js');

// Монета на первом адресе получения кошелька — для проверок, где узел не нужен.
const coinFor = (wal, amount) => {
  const k = [...wal.knownScripts(2).values()].find(x => x.chain === 0 && x.index === 0);
  return { txid: 'dd'.repeat(32), vout: 0, amount: BigInt(amount), script: k.script, address: k.address, path: k.path };
};
const { parseTx } = require('../../src/vault/tx_parser/parse.js');
const { dustThresholdFor } = require('../../src/vault/covenant/transitions.js');
const btc = require('@scure/btc-signer');
const { schnorr } = require('@noble/curves/secp256k1.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const codeOf = (fn) => { try { const r = fn(); if (r && typeof r.then === 'function') return r.then(() => null, e => e.code || e.name); return null; } catch (e) { return e.code || e.name; } };

const M12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const M24 = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal will';

(async () => {
  console.log('══ 1. деривация: официальные векторы BIP-86 ══\n');
  {
    const w = walletFromMnemonic({ mnemonic: M12, netKey: 'btc-mainnet' });
    say(w.receiveAddress(0) === 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
        "m/86'/0'/0'/0/0 совпадает с вектором BIP-86", w.receiveAddress(0));
    say(w.receiveAddress(1) === 'bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh',
        "m/86'/0'/0'/0/1 совпадает с вектором BIP-86");
    say(w.changeAddress(0) === 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7',
        "m/86'/0'/0'/1/0 (сдача) совпадает с вектором BIP-86");
    const ltc = walletFromMnemonic({ mnemonic: M12, netKey: 'ltc-regtest' });
    say(ltc.receiveAddress(0) !== w.receiveAddress(0) && ltc.receiveAddress(0).startsWith('rltc1'),
        'та же фраза в другой сети даёт ДРУГОЙ ключ (coinType разделяет сети)', ltc.receiveAddress(0));
    say(codeOf(() => walletFromMnemonic({ mnemonic: 'не фраза вовсе', netKey: 'btc-regtest' })) === 'BAD_MNEMONIC',
        'испорченная фраза отвергается');
    say(codeOf(() => walletFromMnemonic({ mnemonic: M12, netKey: 'btc-nosuch' })) === 'UNKNOWN_NETWORK',
        'неизвестная сеть отвергается');
  }

  console.log('\n══ 1bis. фраза приводится к канонической форме ══\n');
  {
    // Человек перепечатывает фразу с бумаги: лишние пробелы, перевод строки,
    // заглавные буквы. Всё это ОБЯЗАНО дать тот же кошелёк — иначе он увидит
    // пустой баланс и решит, что деньги пропали.
    const base = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' }).receiveAddress(0);
    const variants = [
      ['лишние пробелы', M24.replace(/ /g, '   ')],
      ['перевод строки и табы', M24.split(' ').join('\n\t')],
      ['заглавные буквы', M24.toUpperCase()],
      ['пробелы по краям', `   ${M24}\n`],
      ['неразрывный пробел', M24.replace(/ /g, '\u00a0')],
    ];
    for (const [what, variant] of variants) {
      let got = null;
      try { got = walletFromMnemonic({ mnemonic: variant, netKey: 'btc-regtest' }).receiveAddress(0); } catch (e) { got = e.code; }
      say(got === base, `${what} — тот же кошелёк`, got === base ? '' : String(got));
    }
  }

  console.log('\n══ 2. деньги считаются строкой, а не плавающей точкой ══\n');
  {
    say(btcToSats('0.1') === 10_000_000n, '0.1 BTC = 10 000 000 сат ровно', String(btcToSats('0.1')));
    say(btcToSats('21000000') === 2_100_000_000_000_000n, 'весь запас монет приводится без потерь');
    say(satsToBtc(1n) === '0.00000001', 'обратное преобразование даёт сатоши');
    // Было: сначала say(false) на первом провале, а СЛЕДОМ безусловный say(true)
    // про то же самое. Набор при этом краснел (счётчик провалов), но в отчёте
    // стояли обе строки — и отказ, и «всё хорошо» об одном и том же. Отчёт,
    // который врёт, хуже отсутствующего.
    {
      const bads = ['0.123456789', 'ALL', '', '-1', '1e8', null, '0,1', '1e-7', ' ', '0x10', 'Infinity', 'NaN'];
      const missed = bads.filter(bad => codeOf(() => btcToSats(bad)) !== 'BAD_AMOUNT');
      say(missed.length === 0,
          `мусор вместо суммы отвергается (${bads.length} вариантов)`,
          missed.length ? `прошли, а не должны были: ${missed.map(x => JSON.stringify(x)).join(', ')}` : '');
    }
  }

  console.log('\n══ 3. хранилище фразы: без пароля ничего не достаётся ══\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-wallet-'));
  {
    const ks = encryptKeystore({ mnemonic: M24, netKey: 'btc-regtest', password: 'правильный пароль' });
    say(!JSON.stringify(ks).includes('legal'), 'в файле нет слов фразы — только шифртекст');
    say(decryptKeystore(ks, 'правильный пароль') === M24, 'с паролем фраза восстанавливается побайтово');
    say(codeOf(() => decryptKeystore(ks, 'другой пароль')) === 'BAD_PASSWORD', 'чужой пароль отвергается');
    const tampered = { ...ks, ct: ks.ct.slice(0, -2) + (ks.ct.endsWith('00') ? '11' : '00') };
    say(codeOf(() => decryptKeystore(tampered, 'правильный пароль')) === 'BAD_PASSWORD',
        'подменённый шифртекст не расшифровывается (GCM держит целостность)');
    say(codeOf(() => decryptKeystore({ kind: 'чужое' }, 'x')) === 'BAD_KEYSTORE', 'чужой файл отвергается');

    const made = createWallet({ dir, netKey: 'btc-regtest', password: 'пароль кошелька', mnemonic: M24 });
    const mode = fs.statSync(path.join(dir, 'wallet.json')).mode & 0o777;
    say(mode === 0o600, 'файл кошелька создан с правами 600', '0' + mode.toString(8));
    say(!fs.readFileSync(path.join(dir, 'wallet.json'), 'utf8').includes('legal'), 'фраза на диск в открытом виде не попала');
    const reopened = openWallet({ dir, password: 'пароль кошелька' });
    say(reopened.receiveAddress(0) === made.address, 'кошелёк открывается тем же адресом, что при создании', made.address);
    say(codeOf(() => openWallet({ dir, password: 'не тот' })) === 'BAD_PASSWORD', 'с чужим паролем кошелёк не открыть');
    say(codeOf(() => createWallet({ dir, netKey: 'btc-regtest', password: 'пароль кошелька' })) === 'EXISTS',
        'второй кошелёк поверх существующего не создаётся');
    say(codeOf(() => createWallet({ dir: path.join(dir, 'w2'), netKey: 'btc-regtest', password: 'корот' })) === 'WEAK_PASSWORD',
        'короткий пароль отвергается');
    say(codeOf(() => createWallet({ dir: path.join(dir, 'w3'), netKey: 'btc-mainnet', password: 'пароль кошелька' })) === 'MAINNET_BLOCKED',
        'боевая сеть закрыта и для кошелька');
    const fresh = createWallet({ dir: path.join(dir, 'w4'), netKey: 'ltc-regtest', password: 'пароль кошелька' });
    say(fresh.mnemonic.trim().split(/\s+/).length === 24, 'новая фраза — 24 слова');

    // Главный сценарий владельца: компьютер сломался. Файл кошелька потерян,
    // осталась только записанная фраза — адреса обязаны восстановиться теми же,
    // и пароль при этом можно взять новый (старый мог утечь вместе с машиной).
    const lost = path.join(dir, 'lost');
    const before = createWallet({ dir: lost, netKey: 'btc-signet', password: 'старый пароль' });
    const addrsBefore = [0, 1, 2].map(i => before.wallet.receiveAddress(i));
    fs.rmSync(lost, { recursive: true, force: true });
    const after = createWallet({ dir: lost, netKey: 'btc-signet', password: 'совсем другой пароль', mnemonic: before.mnemonic });
    const addrsAfter = [0, 1, 2].map(i => after.wallet.receiveAddress(i));
    say(addrsBefore.join() === addrsAfter.join(), 'после потери каталога кошелёк восстановлен из фразы — адреса те же', addrsAfter[0]);
    say(openWallet({ dir: lost, password: 'совсем другой пароль' }).receiveAddress(0) === addrsBefore[0],
        'и открывается уже НОВЫМ паролем: старый не нужен');
  }

  console.log('\n══ 4. сборка перевода: проверки ДО подписи ══\n');
  const w = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
  const scripts = w.knownScripts();
  const mineKeys = [...scripts.values()];
  // Фиктивные монеты на наших же адресах: узел здесь не нужен — проверяется
  // сборка, а не связь с сетью.
  const coin = (i, amount, chain = 0, index = 0) => {
    const k = mineKeys.find(k => k.chain === chain && k.index === index);
    return { txid: String(i + 1).repeat(64).slice(0, 64), vout: 0, amount: BigInt(amount),
             script: k.script, address: k.address, path: k.path };
  };
  // Получатель — ЧУЖОЙ кошелёк (другая фраза) в той же сети: адрес настоящий,
  // а не выдуманный, иначе проверка сети срабатывала бы раньше остальных.
  const DEST = walletFromMnemonic({ mnemonic: M12, netKey: 'btc-regtest' }).receiveAddress(0);
  const BTC_SCRIPT = mineKeys[0].script;
  {
    const utxos = [coin(0, 1_000_000)];
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', amount: '0.001' })) === 'WRONG_NETWORK',
        'адрес майнета в regtest отвергается до подписи');
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.5' })) === 'INSUFFICIENT',
        'перевод больше баланса отвергается');
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.00000100' })) === 'DUST',
        `перевод ниже порога пыли (${dustThresholdFor(BTC_SCRIPT, 'btc-regtest')} на BTC) отвергается`);
    // Порог зависит от СЕТИ: в Litecoin dustRelayFee вдесятеро выше, и 2000 сат
    // там уже пыль, а на биткоине — обычный выход.
    const ltc = walletFromMnemonic({ mnemonic: M24, netKey: 'ltc-regtest' });
    const ltcKey = [...ltc.knownScripts(1).values()].find(k => k.chain === 0 && k.index === 0);
    const ltcDest = walletFromMnemonic({ mnemonic: M12, netKey: 'ltc-regtest' }).receiveAddress(0);
    const ltcCoin = [{ txid: 'cd'.repeat(32), vout: 0, amount: 1_000_000n, script: ltcKey.script, address: ltcKey.address, path: ltcKey.path }];
    say(dustThresholdFor(ltcKey.script, 'ltc-regtest') === 3300n, 'на Litecoin порог пыли для taproot — 3300 сат');
    say(await codeOf(() => ltc.prepareSend({ utxos: ltcCoin, toAddress: ltcDest, amount: '0.00002000' })) === 'DUST',
        '2000 сат на Litecoin отвергаются как пыль');
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.00002000' })) === null,
        'те же 2000 сат на Bitcoin проходят — порог берётся из карточки сети');
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.001', feeRate: 0 })) === 'BAD_FEERATE',
        'нулевая ставка комиссии отвергается');
    say(await codeOf(() => w.prepareSend({ utxos: [], toAddress: DEST, amount: '0.001' })) === 'NO_COINS',
        'пустой кошелёк честно говорит, что монет нет');
    const main = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-mainnet' });
    say(await codeOf(() => main.prepareSend({ utxos, toAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', amount: '0.001' })) === 'MAINNET_BLOCKED',
        'в боевой сети кошелёк не собирает перевод вовсе');
  }

  console.log('\n══ 5. собранное сходится с БАЙТАМИ ══\n');
  {
    const utxos = [coin(0, 1_000_000)];
    const p = await w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 5 });
    const parsed = parseTx(p.raw, [1_000_000n]);
    say(p.sent === '500000', 'получателю уходит ровно запрошенное', p.sent + ' сат');
    say(parsed.outputs.some(o => o.amount === 500000n), 'та же сумма видна в байтах');
    say(String(parsed.fee) === p.fee, 'комиссия из байтов совпадает с объявленной', p.fee + ' сат');
    say(Number(p.fee) >= Math.ceil(parsed.vsize * 5) && Number(p.fee) <= Math.ceil(parsed.vsize * 5) + 60,
        'комиссия соответствует ставке 5 сат/вБ', `${p.fee} сат при ${parsed.vsize} вБ`);
    const change = p.outputs.find(o => o.address === p.changeAddress);
    say(!!change && change.mine === true, 'сдача вернулась на СВОЙ адрес кошелька', p.changeAddress);
    say(p.outputs.every(o => o.mine || o.address === DEST), 'чужих выходов, кроме получателя, нет');
    say(BigInt(p.sent) + BigInt(p.change) + BigInt(p.fee) === 1_000_000n, 'входы = выходы + комиссия');
    say(p.raw.length > 0 && /^[0-9a-f]+$/.test(p.raw) && p.txid.length === 64, 'вернулись готовые байты и txid');
  }
  {
    // Несколько монет и «отправить всё»: сдачи быть не должно.
    const utxos = [coin(0, 300_000), coin(1, 400_000, 1, 0), coin(2, 200_000, 0, 1)];
    const p = await w.prepareSend({ utxos, toAddress: DEST, sendAll: true, feeRate: 3 });
    say(p.inputs.length === 3, 'при «отправить всё» тратятся все монеты', `${p.inputs.length} входа`);
    say(p.change === '0' && p.outputs.length === 1, 'сдачи нет — выход ровно один');
    say(BigInt(p.sent) + BigInt(p.fee) === 900_000n, 'вся сумма ушла получателю за вычетом комиссии');
    const parsed = parseTx(p.raw, utxos.map(u => u.amount));
    say(String(parsed.fee) === p.fee && parsed.outputs.length === 1, 'байты подтверждают: один выход, та же комиссия');
  }
  {
    // Подпись проверяется ЗДЕСЬ же, офлайн: ключ выхода taproot тапвикнут
    // (BIP-86), и если подписать внутренним ключом, узел ответит «Invalid
    // Schnorr signature» — но узнать об этом только на живой сети поздно.
    const utxos = [coin(0, 1_000_000)];
    const p = await w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 5 });
    const tx = btc.Transaction.fromRaw(hex.decode(p.raw), { allowUnknownOutputs: true });
    const msg = tx.preimageWitnessV1(0, [utxos[0].script], btc.SigHash.DEFAULT, [utxos[0].amount]);
    const sig = tx.getInput(0).finalScriptWitness[0];
    const outKey = utxos[0].script.slice(2);
    // 64 байта — это SIGHASH_DEFAULT (эквивалент ALL): подпись фиксирует ВСЕ
    // входы и выходы. Подпись в 65 байт означала бы иной тип (NONE, SINGLE,
    // ANYONECANPAY), при котором подтверждённую транзакцию можно переписать.
    say(sig.length === 64, 'свидетель — одна подпись Шнорра key path, тип DEFAULT/ALL', `${sig.length} байт`);
    say(tx.getInput(0).finalScriptWitness.length === 1, 'в свидетеле ровно один элемент — ничего лишнего');
    say(schnorr.verify(sig, msg, outKey), 'подпись проверяется ключом ИЗ scriptPubKey выхода');
  }
  {
    // Чужая монета не подписывается: ключа к ней нет, и делать вид, что есть,
    // нельзя — иначе кошелёк молча соберёт транзакцию, которую сеть отвергнет.
    const alien = walletFromMnemonic({ mnemonic: M12, netKey: 'btc-regtest' });
    const alienKey = [...alien.knownScripts(1).values()][0];
    const foreign = [{ txid: 'ab'.repeat(32), vout: 0, amount: 1_000_000n,
                       script: alienKey.script, address: alienKey.address, path: alienKey.path }];
    let err = null;
    try { await w.prepareSend({ utxos: foreign, toAddress: DEST, amount: '0.005' }); } catch (e) { err = e; }
    say(err && err.code === 'NOT_MINE', 'монета с чужого адреса не подписывается');
    // Проверяем не только код, но и МЕСТО отказа: он обязан случиться на
    // проверке монет, до всякой сборки. Если ранний отказ убрать, ту же ошибку
    // выдаст подпись — код совпадёт, а работа будет сделана впустую, и человек
    // получит сообщение про «вход 0» вместо понятного «эта монета не ваша».
    say(err && /не лежит на адресе кошелька/.test(err.message), 'отказ приходит с проверки монет, а не из подписи', err && err.message);
  }
  {
    // Пылевая сдача не становится выходом: она уходит в комиссию.
    const utxos = [coin(0, 500_300)];
    const p = await w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 1 });
    say(p.change === '0' && p.outputs.length === 1, 'сдача ниже пыли не создаёт выход', `комиссия ${p.fee} сат`);
    say(BigInt(p.sent) + BigInt(p.fee) === 500_300n, 'остаток ушёл в комиссию, а не потерялся');
  }
  {
    // То же правило на Litecoin, где порог вдесятеро выше: сдача 2000 сат —
    // это пыль, и выходом она стать не должна, иначе узел отвергнет перевод.
    const ltc = walletFromMnemonic({ mnemonic: M24, netKey: 'ltc-regtest' });
    const k = [...ltc.knownScripts(1).values()].find(x => x.chain === 0 && x.index === 0);
    const ltcDest = walletFromMnemonic({ mnemonic: M12, netKey: 'ltc-regtest' }).receiveAddress(0);
    const utxos = [{ txid: 'ef'.repeat(32), vout: 0, amount: 502_000n, script: k.script, address: k.address, path: k.path }];
    const p = await ltc.prepareSend({ utxos, toAddress: ltcDest, amount: '0.005', feeRate: 1 });
    say(p.change === '0' && p.outputs.length === 1, 'на Litecoin сдача 2000 сат тоже уходит в комиссию, а не в выход', `комиссия ${p.fee} сат`);
  }

  console.log('\n══ 6. потолок комиссии — тот же жёсткий, что у сейфа ══\n');
  {
    const utxos = [coin(0, 1_000_000)];
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 400 })) === 'FEE_TOO_HIGH',
        'ставка, которая съедает больше 5 % тратимой суммы, отвергается (checkFee)');
    // Контракт модуля: наружу выходит ТОЛЬКО WalletError. checkFee — чужая
    // функция и бросает свой тип; если он уйдёт наружу, мост ответит 500
    // «внутренняя ошибка» вместо понятного отказа. Проверяем КЛАСС, а не код:
    // код у обоих одинаковый, и разницу видно только по типу.
    let feeErr = null;
    try { await w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 400 }); } catch (e) { feeErr = e; }
    say(feeErr instanceof WalletError, 'и приходит как WalletError, а не как чужой тип',
        feeErr && feeErr.constructor.name);
    let dustErr = null;
    try { await w.prepareSend({ utxos, toAddress: DEST, amount: '0.00000100' }); } catch (e) { dustErr = e; }
    say(dustErr instanceof WalletError, 'то же для отказа по порогу пыли', dustErr && dustErr.constructor.name);
    const big = [coin(0, 500_000_000)];
    say(await codeOf(() => w.prepareSend({ utxos: big, toAddress: DEST, amount: '4', feeRate: 4999 })) === 'FEE_TOO_HIGH',
        'и абсолютный потолок 100 000 сат тоже держится');
    say(await codeOf(() => w.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 9999 })) === 'BAD_FEERATE',
        'запредельная ставка отвергается ещё раньше');
  }

  console.log('\n══ 7. незрелые coinbase-монеты в траты не идут ══\n');
  {
    // Узел-макет: отдаёт одну coinbase-монету глубиной 11 блоков. На живом
    // regtest это уже проверено — узел отвечает
    // «bad-txns-premature-spend-of-coinbase, tried to spend coinbase at depth 11»,
    // причём УЖЕ ПОСЛЕ подписи. Здесь та же ситуация проверяется офлайн и для
    // обеих сетей: Bitcoin Core отдаёт признак `coinbase`, Litecoin Core его
    // не отдаёт вовсе, и признак берётся из блока (coinbase — первая tx).
    const scriptOf = (w, chain, index) => [...w.knownScripts(2).values()].find(k => k.chain === chain && k.index === index);
    const mk = (netKey, withFlag) => {
      const wal = walletFromMnemonic({ mnemonic: M24, netKey });
      const key = scriptOf(wal, 0, 0);
      const CB = 'aa'.repeat(32), NORMAL = 'bb'.repeat(32);
      const rpc = async (m, p) => {
        if (m === 'scantxoutset') return { success: true, height: 110, unspents: [
          { txid: CB, vout: 0, scriptPubKey: hex.encode(key.script), amount: 50, height: 100,
            ...(withFlag ? { coinbase: true } : {}) },
          { txid: NORMAL, vout: 1, scriptPubKey: hex.encode(key.script), amount: 1, height: 100,
            ...(withFlag ? { coinbase: false } : {}) },
        ] };
        if (m === 'getblockhash') return 'cc'.repeat(32);
        if (m === 'getblock') return { tx: [CB, NORMAL] };      // coinbase — первая
        throw new Error(`лишний вызов узла: ${m}`);
      };
      return { wal, rpc, CB, NORMAL };
    };
    for (const [netKey, withFlag, how] of [['btc-regtest', true, 'по признаку coinbase от узла'],
                                            ['ltc-regtest', false, 'по первой транзакции блока (узел признака не даёт)']]) {
      const { wal, rpc, CB, NORMAL } = mk(netKey, withFlag);
      const r = await wal.scan(rpc);
      say(r.utxos.length === 1 && r.utxos[0].txid === NORMAL, `${netKey}: незрелая монета отделена ${how}`);
      say(r.immature.length === 1 && r.immature[0].txid === CB && r.immature[0].matureIn === 89,
          `${netKey}: она показана отдельно, с числом блоков до зрелости`, r.immature[0] && `ждать ${r.immature[0].matureIn}`);
      say(r.total === 100_000_000n && r.immatureTotal === 5_000_000_000n,
          `${netKey}: в доступный баланс незрелые 50 монет не входят`);
    }
  }

  console.log('\n══ 8. сдача не уходит туда, где кошелёк её больше не найдёт ══\n');
  {
    // Это была настоящая находка: окно сканирования — 20 адресов, и когда все
    // адреса сдачи заняты, сдача уходила на индекс за окном. Деньги на месте,
    // но следующий обход их НЕ ВИДИТ: баланс молча уменьшается, потратить
    // нельзя. Проверяем макетом узла, который — как настоящий scantxoutset —
    // отвечает ТОЛЬКО по тем адресам, о которых его спросили.
    const wide = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const coins = new Map();                       // адрес → монета
    const keys = [...wide.knownScripts(120).values()];
    const at = (chain, index) => keys.find(k => k.chain === chain && k.index === index);
    for (let i = 0; i < 100; i++) {                // все 100 адресов сдачи заняты
      const k = at(1, i);
      coins.set(k.address, { txid: String(i % 10).repeat(64).slice(0, 64), vout: i, amount: 100_000n, script: k.script });
    }
    let asked = 0;
    const rpc = async (m, p) => {
      // Кошелёк сверяет каждую монету с узлом прямо перед подписью, поэтому
      // макет обязан отвечать и на gettxout — как настоящий узел.
      if (m === 'gettxout') {
        const c = [...coins.values()].find(x => x.txid === p[0] && x.vout === p[1]);
        return c ? { value: Number(c.amount) / 1e8, scriptPubKey: { hex: hex.encode(c.script) } } : null;
      }
      if (m !== 'scantxoutset') throw new Error(`лишний вызов узла: ${m}`);
      const addrs = p[1].map(d => d.slice(5, -1));
      asked = Math.max(asked, addrs.length);
      const unspents = [];
      for (const a of addrs) {
        const c = coins.get(a);
        if (c) unspents.push({ txid: c.txid, vout: c.vout, scriptPubKey: hex.encode(c.script),
                               amount: Number(c.amount) / 1e8, height: 10, coinbase: false });
      }
      return { success: true, height: 1000, unspents };
    };

    const first = await wide.scan(rpc);
    say(first.utxos.length === 100, 'обход нашёл все 100 монет: окно расширилось за первоначальные границы',
        `спрошено адресов: ${asked}`);

    const p = await wide.prepareSend({ rpc, toAddress: DEST, amount: '0.005', feeRate: 2 });
    // Здесь заняты ВСЕ сто адресов сдачи разом — свободного в окне обхода нет.
    // Раньше сдача в этом случае уходила на адрес №100, первый ЗА окном, и тест
    // это закреплял («не на занятый»). Но адрес за окном виден обходу, только
    // пока у края окна лежат другие монеты; потрать их — и сдача пропадает из
    // баланса (R8-9). Повтор адреса стоит приватности, невидимая монета — денег,
    // поэтому сдача остаётся в окне, которое обходится ВСЕГДА.
    say(Number.isInteger(p.changeIndex) && p.changeIndex < wide.SCAN_WINDOW,
        'при занятых всех адресах сдача остаётся в окне обхода, а не уходит за его край', `индекс сдачи ${p.changeIndex}`);

    // Теперь монета сдачи лежит на цепи — и следующий обход обязан её увидеть.
    const chKey = keys.find(k => k.address === p.changeAddress);
    say(!!chKey, 'адрес сдачи выводится из фразы кошелька');
    // Сдача легла на адрес, где монета уже была: в макете узла адрес = ключ,
    // поэтому прежняя монета остаётся под своим именем, а сдача добавляется рядом.
    for (const a of [...coins.keys()]) if (a !== p.changeAddress) coins.delete(a);   // всё остальное потрачено
    coins.set(p.changeAddress, { txid: p.txid, vout: 1, amount: BigInt(p.change), script: chKey.script });
    const second = await wide.scan(rpc);
    say(second.utxos.some(u => u.address === p.changeAddress),
        'повторный обход ВИДИТ сдачу — деньги не пропали из баланса');
    say(p.outputs.some(o => o.address === p.changeAddress && o.mine), 'и по байтам она по-прежнему наша');
  }

  console.log('\n══ 9. ответ узла — НЕДОВЕРЕННЫЙ вход ══\n');
  {
    // Находки внешнего ревью по этому вектору. Узел может быть сломан, устареть
    // или врать; до правок он мог (1) уронить модуль сырым TypeError,
    // (2) заставить считать незрелую награду за блок зрелой, (3) задвоить
    // баланс, (4) получить «успех публикации» ничего не опубликовав.
    const w9 = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const k9 = [...w9.knownScripts(2).values()].find(k => k.chain === 0 && k.index === 0);
    const CB = 'aa'.repeat(32), OTHER = 'bb'.repeat(32), S9 = hex.encode(k9.script);
    const node = (unspents, tip = 110, block = { tx: [CB, OTHER] }) => async (m) => {
      if (m === 'scantxoutset') return { success: true, height: tip, unspents };
      if (m === 'getblockhash') return 'cc'.repeat(32);
      if (m === 'getblock') return block;
      throw new Error('неожиданный вызов узла: ' + m);
    };
    const coin = (extra = {}) => ({ txid: CB, vout: 0, scriptPubKey: S9, amount: 50, height: 100, ...extra });

    say(await codeOf(() => w9.scan(node([null]))) === 'BAD_NODE_REPLY',
        'мусор вместо монеты — типизированный отказ, а не сырой TypeError');
    say(await codeOf(() => w9.scan(node([coin({ height: null })]))) === 'BAD_NODE_REPLY',
        'монета без высоты отвергается: по высоте считается зрелость');
    say(await codeOf(() => w9.scan(node([coin()], '110'))) === 'BAD_NODE_REPLY',
        'высота вершины строкой — сломанный узел, а не «монеты зрелые»');
    say(await codeOf(() => w9.scan(node([coin({ height: 99999999 })]))) === 'BAD_NODE_REPLY',
        'монета «подтверждена выше вершины» отвергается');
    say(await codeOf(() => w9.scan(node([coin({ scriptPubKey: 'не hex' })]))) === 'BAD_NODE_REPLY',
        'испорченный scriptPubKey отвергается');

    for (const [what, block] of [['пустой список транзакций', { tx: [] }],
                                 ['список объектами вместо txid', { tx: [{ txid: CB }, { txid: OTHER }] }]]) {
      const r = await w9.scan(node([coin()], 110, block));
      say(r.immature.length === 1 && r.utxos.length === 0,
          `узел не дал признака coinbase (${what}) → монета считается незрелой, а не тратится`);
    }

    {
      // Дубликаты: точный повтор отбрасывается, противоречие — отказ.
      const dup = [{ txid: OTHER, vout: 0, scriptPubKey: S9, amount: 1, height: 1 },
                   { txid: OTHER, vout: 0, scriptPubKey: S9, amount: 1, height: 1 }];
      const r = await w9.scan(node(dup));
      say(r.utxos.length === 1 && r.total === 100_000_000n, 'повторённая монета не задваивает баланс', `${r.total} сат`);
      const k2 = [...w9.knownScripts(2).values()].find(k => k.chain === 1 && k.index === 0);
      const clash = [{ txid: OTHER, vout: 0, scriptPubKey: S9, amount: 1, height: 1 },
                     { txid: OTHER, vout: 0, scriptPubKey: hex.encode(k2.script), amount: 1, height: 1 }];
      say(await codeOf(() => w9.scan(node(clash))) === 'BAD_NODE_REPLY',
          'один outpoint на двух разных адресах — отказ, а не выбор наугад');
    }

    {
      // Публикация: txid считается из байтов, слову узла веры нет.
      const utxos = [coinFor(w9, 1_000_000)];
      const p = await w9.prepareSend({ utxos, toAddress: DEST, amount: '0.005', feeRate: 3 });
      say(await codeOf(() => broadcast(async () => ({ nonsense: true }), p.raw)) === 'BROADCAST_UNCONFIRMED',
          'узел ответил не txid — это не успех публикации');
      say(await codeOf(() => broadcast(async () => 'ff'.repeat(32), p.raw)) === 'BROADCAST_UNCONFIRMED',
          'узел ответил ЧУЖИМ txid — тоже не успех');
      // Узел говорит «принято», но у себя транзакции не показывает — это не
      // публикация, а слова: показывать человеку «отправлено» нельзя.
      say(await codeOf(() => broadcast(async (m) => (m === 'sendrawtransaction' ? p.txid : (() => { throw new Error('нет такой'); })()), p.raw)) === 'BROADCAST_UNCONFIRMED',
          'узел ответил успехом, но транзакции у себя не видит — это не успех');
      const okTxid = await broadcast(async (m) => (m === 'sendrawtransaction' ? p.txid : { fee: 1 }), p.raw);
      say(okTxid === p.txid, 'честный ответ узла принимается', okTxid.slice(0, 16) + '…');
      // W-09. Перевод попал в блок в тот же миг, когда его отправили: в мемпуле
      // его уже нет, а по txid его найдёт только узел с txindex — по умолчанию
      // выключенным. Раньше это давало ложную тревогу «принял и не показывает»,
      // и мост не записывал в журнал реально ушедший перевод.
      {
        const mined = async (m, a) => {
          if (m === 'sendrawtransaction') return p.txid;
          if (m === 'getmempoolentry') throw new Error('Transaction not in mempool');
          if (m === 'getrawtransaction') throw new Error('No such mempool transaction. Use -txindex');
          if (m === 'gettxout') return (a[0] === p.txid && a[1] === 0)
            ? { confirmations: 1, value: 0.005, scriptPubKey: { hex: '00' } } : null;
          throw new Error('неожиданный вызов ' + m);
        };
        let got = null;
        try { got = await broadcast(mined, p.raw); } catch (e) { got = `отказ ${e.code}`; }
        say(got === p.txid,
            'перевод, попавший в блок сразу после отправки, публикацией и считается (узел без txindex)',
            String(got).slice(0, 24));
        // Но если узел не подтверждает НИЧЕМ — это по-прежнему не публикация.
        const blind = async (m) => {
          if (m === 'sendrawtransaction') return p.txid;
          if (m === 'gettxout') return null;
          throw new Error('нет такой');
        };
        say(await codeOf(() => broadcast(blind, p.raw)) === 'BROADCAST_UNCONFIRMED',
            'узел не подтверждает ни мемпулом, ни блоком, ни выходом — это не успех');
      }
    }
  }

  console.log('\n══ 9bis. находки внешнего ревью: файл кошелька и подбор монет ══\n');
  {
    // Сеть и номер счёта лежат в файле рядом с шифртекстом. Раньше тег GCM их
    // не покрывал: правка одной строки в JSON — и тот же пароль открывал
    // «кошелёк в другой сети», то есть совсем другие ключи. Пароль для этого
    // не нужен вовсе.
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'av-aad-'));
    const made = createWallet({ dir: d2, netKey: 'btc-regtest', password: 'пароль кошелька', mnemonic: M24 });
    const file = path.join(d2, 'wallet.json');
    const ks = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...ks, netKey: 'ltc-regtest' }), { mode: 0o600 });
    say(codeOf(() => openWallet({ dir: d2, password: 'пароль кошелька' })) === 'BAD_PASSWORD',
        'подменённая СЕТЬ в файле ломает проверку целостности, а не открывает другой кошелёк');
    fs.writeFileSync(file, JSON.stringify({ ...ks, account: 7 }), { mode: 0o600 });
    say(codeOf(() => openWallet({ dir: d2, password: 'пароль кошелька' })) === 'BAD_PASSWORD',
        'подменённый НОМЕР СЧЁТА — тоже');
    fs.writeFileSync(file, JSON.stringify({ ...ks, netKey: 'btc-mainnet' }), { mode: 0o600 });
    say(['BAD_PASSWORD', 'MAINNET_BLOCKED'].includes(codeOf(() => openWallet({ dir: d2, password: 'пароль кошелька' }))),
        'боевая сеть в файле не открывается даже с верным паролем');
    fs.writeFileSync(file, JSON.stringify(ks), { mode: 0o600 });
    say(openWallet({ dir: d2, password: 'пароль кошелька' }).receiveAddress(0) === made.address,
        'нетронутый файл открывается как прежде');
    fs.chmodSync(file, 0o644);
    say(codeOf(() => openWallet({ dir: d2, password: 'пароль кошелька' })) === 'LOOSE_PERMISSIONS',
        'файл, читаемый не только владельцем, в работу не берётся');
    fs.chmodSync(file, 0o600);

    // Мусор в полях файла — понятный отказ, а не сырое исключение Node.
    for (const [what, patch] of [['без соли', { kdf: { name: 'scrypt', N: 1024, r: 8, p: 1 } }],
                                 ['вектор не hex', { iv: 'не hex' }],
                                 ['запредельный N', { kdf: { ...ks.kdf, N: 1 << 30 } }],
                                 ['чужая сеть', { netKey: 'нет такой' }],
                                 ['дробный счёт', { account: 1.5 }]]) {
      say(codeOf(() => decryptKeystore({ ...ks, ...patch }, 'пароль кошелька')) === 'BAD_KEYSTORE',
          `испорченный файл (${what}) даёт BAD_KEYSTORE`);
    }
    // Кошелёк, созданный ДО того, как сеть и счёт стали частью проверки
    // целостности, обязан открываться прежним паролем: иначе обновление
    // программы выглядело бы как потеря денег.
    {
      const crypto = require('crypto');
      const old = path.join(dir, 'старый');
      fs.mkdirSync(old, { recursive: true });
      const pass = 'пароль кошелька';
      const salt = crypto.randomBytes(16);
      const key = crypto.scryptSync(Buffer.from(pass, 'utf8'), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);          // БЕЗ AAD — прежний формат
      const ct = Buffer.concat([c.update(Buffer.from(M24, 'utf8')), c.final()]);
      fs.writeFileSync(path.join(old, 'wallet.json'), JSON.stringify({
        v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey: 'btc-regtest', account: 0,
        kdf: { name: 'scrypt', N: 1 << 15, r: 8, p: 1, salt: salt.toString('hex') },
        cipher: 'aes-256-gcm', iv: iv.toString('hex'), ct: ct.toString('hex'), tag: c.getAuthTag().toString('hex'),
      }), { mode: 0o600 });
      const expected = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' }).receiveAddress(0);
      // Кошелёк обязательно закрываем: открытый держит замок каталога, и
      // следующее открытие получило бы WALLET_BUSY.
      const openOnce = () => {
        let w = null;
        try { w = openWallet({ dir: old, password: pass }); return w.receiveAddress(0); }
        catch (e) { return e.code; }
        finally { if (w) w.close(); }
      };
      const opened = openOnce();
      say(opened === expected, 'кошелёк ПРЕЖНЕГО формата открывается тем же паролем', String(opened).slice(0, 24) + '…');
      // Прежний формат не просто открывается — файл ОБНОВЛЯЕТСЯ сам, потому что
      // просьба «перезапишите вручную» выполняется почти никогда, а до тех пор
      // сеть и счёт в файле остаются подменяемыми.
      const after = JSON.parse(fs.readFileSync(path.join(old, 'wallet.json'), 'utf8'));
      const phrase = decryptKeystore(after, pass);
      say(phrase === M24 && decryptKeystore.lastWasLegacy === false,
          'файл обновился сам: та же фраза, но сеть и счёт теперь защищены');
      say(openOnce() === expected, 'после обновления кошелёк открывается тем же паролем и даёт тот же адрес');
      // И подмена сети в обновлённом файле больше не проходит.
      const swapped = { ...after, netKey: 'ltc-regtest' };
      fs.writeFileSync(path.join(old, 'wallet.json'), JSON.stringify(swapped), { mode: 0o600 });
      say(openOnce() === 'BAD_PASSWORD', 'подменённая сеть в обновлённом файле отвергается');
      // Файл, который не удалось обновить (каталог только для чтения), всё равно
      // открывается — обновление не имеет права мешать доступу к деньгам.
      fs.writeFileSync(path.join(old, 'wallet.json'), JSON.stringify({
        v: 1, kind: 'anchorvaultcoin-embedded-wallet', netKey: 'btc-regtest', account: 0,
        kdf: { name: 'scrypt', N: 1 << 15, r: 8, p: 1, salt: salt.toString('hex') },
        cipher: 'aes-256-gcm', iv: iv.toString('hex'), ct: ct.toString('hex'), tag: c.getAuthTag().toString('hex'),
      }), { mode: 0o600 });
      // Мешаем записать новый файл: на его месте каталог. Обновление обязано
      // тихо отступить — доступ к деньгам важнее формата файла.
      fs.mkdirSync(path.join(old, 'wallet.json.новый'), { recursive: true });
      const said = [];
      const realWarn = console.warn;
      console.warn = (...a) => { said.push(a.join(' ')); };
      let blocked;
      try { blocked = openOnce(); } finally { console.warn = realWarn; }
      fs.rmSync(path.join(old, 'wallet.json.новый'), { recursive: true, force: true });
      say(blocked === expected, 'кошелёк открывается, даже если обновить файл не вышло', String(blocked).slice(0, 18) + '…');
      say(said.some(x => /не удалось обновить файл кошелька/.test(x)), 'и об этом честно сказано',
          (said[0] || '').slice(0, 50));

      // САМОЕ важное в обновлении: испорченная запись не имеет права уничтожить
      // кошелёк. Портим новый файл сразу после записи — старый обязан уцелеть.
      const before = fs.readFileSync(path.join(old, 'wallet.json'), 'utf8');
      const said2 = [];
      const realWarn2 = console.warn;
      console.warn = (...a) => { said2.push(a.join(' ')); };
      let upgraded;
      try {
        upgraded = upgradeKeystore(path.join(old, 'wallet.json'),
          { mnemonic: M24, netKey: 'btc-regtest', account: 0, password: pass },
          // Подменяем новый файл на ВАЛИДНЫЙ, но с другой фразой: так проверяется
          // именно сверка. Мусор вместо файла поймал бы и разбор JSON, а от
          // подмены целым и правильным на вид файлом спасает только она.
          { afterWrite: (tmp) => fs.writeFileSync(tmp, JSON.stringify(
              encryptKeystore({ mnemonic: M12, netKey: 'btc-regtest', password: pass }))) });
      } finally { console.warn = realWarn2; }
      say(upgraded === false, 'испорченная запись нового файла не принимается');
      say(fs.readFileSync(path.join(old, 'wallet.json'), 'utf8') === before,
          'СТАРЫЙ файл кошелька остался нетронутым — деньги не потеряны');
      say(!fs.existsSync(path.join(old, 'wallet.json.новый')), 'недоделанный файл за собой убран');
      say(openOnce() === expected, 'и кошелёк по-прежнему открывается');
    }

    fs.rmSync(d2, { recursive: true, force: true });
  }
  {
    // Порядок монет в наборе не должен менять цену перевода: тот же набор,
    // поданный «мелкие впереди», давал 51 вход и комиссию в 7.5 раза больше.
    const wp = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const k = [...wp.knownScripts(2).values()].find(x => x.chain === 0 && x.index === 0);
    const small = Array.from({ length: 50 }, (_, i) => ({ txid: String(i % 10).repeat(64).slice(0, 64), vout: i,
      amount: 400n, script: k.script, address: k.address, path: k.path }));
    const big = { txid: 'ab'.repeat(32), vout: 99, amount: 500_000n, script: k.script, address: k.address, path: k.path };
    const a = await wp.prepareSend({ utxos: [...small, big], toAddress: DEST, amount: '0.005004', feeRate: 3 });
    const b = await wp.prepareSend({ utxos: [big, ...small], toAddress: DEST, amount: '0.005004', feeRate: 3 });
    say(a.fee === b.fee && a.inputs.length === b.inputs.length,
        'цена перевода не зависит от порядка монет в наборе', `${a.inputs.length} входов, комиссия ${a.fee}`);

    // Много монет: каждая добавленная монета сама увеличивает вес и комиссию,
    // и четырёх попыток не хватало — кошелёк отвечал «комиссия не сошлась» там,
    // где решение существует. Теперь собирается.
    const many = Array.from({ length: 80 }, (_, i) => ({ txid: String(i % 10).repeat(64).slice(0, 64), vout: i,
      amount: 20_000n, script: k.script, address: k.address, path: k.path }));
    const p = await wp.prepareSend({ utxos: many, toAddress: DEST, amount: '0.005', feeRate: 5 });
    say(BigInt(p.sent) === 500_000n && p.inputs.length > 4,
        'перевод, которому нужно много входов, собирается, а не отвергается',
        `${p.inputs.length} входов, комиссия ${p.fee} сат`);

    // А когда монеты настолько мелкие, что их трата дороже самой суммы, отказ
    // обязан называть НАСТОЯЩУЮ причину: не «не сошлось», а потолок комиссии.
    const dusty = Array.from({ length: 200 }, (_, i) => ({ txid: String(i % 10).repeat(64).slice(0, 64), vout: i,
      amount: 700n, script: k.script, address: k.address, path: k.path }));
    say(await codeOf(() => wp.prepareSend({ utxos: dusty, toAddress: DEST, amount: '0.0001', feeRate: 5 })) === 'FEE_TOO_HIGH',
        'перевод мелочью, где комиссия больше 5 % суммы, отвергается по потолку');
  }

  console.log('\n══ 9ter. жизнь кошелька во времени ══\n');
  {
    // Цепь может перестроиться прямо во время обхода: часть монет тогда взята
    // из одной версии цепи, часть из другой, и человек увидит баланс, которого
    // никогда не было.
    const w10 = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const k10 = [...w10.knownScripts(2).values()].find(k => k.chain === 0 && k.index === 0);
    let call = 0;
    const movingChain = async (m) => {
      if (m !== 'scantxoutset') throw new Error('лишний вызов: ' + m);
      call++;
      return { success: true, height: 500, bestblock: 'aa'.repeat(31) + String(call % 10).repeat(2),
               unspents: [{ txid: 'bb'.repeat(32), vout: 0, scriptPubKey: hex.encode(k10.script), amount: 1, height: 100 }] };
    };
    say(await codeOf(() => w10.scan(movingChain)) === 'CHAIN_MOVING',
        'обход на перестраивающейся цепи прерывается, а не показывает смесь двух цепей');
    const steady = async (m) => ({ success: true, height: 500, bestblock: 'cc'.repeat(32),
      unspents: [{ txid: 'bb'.repeat(32), vout: 0, scriptPubKey: hex.encode(k10.script), amount: 1, height: 100 }] });
    const r10 = await w10.scan(steady);
    say(r10.utxos.length === 1, 'на спокойной цепи обход работает как прежде');
  }
  {
    // Фраза кошелька и основная фраза сейфа обязаны быть разными: кошелёк подписывает
    // каждый день на рабочей машине, и его кража не должна забирать сейф.
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'av-seed-'));
    say(codeOf(() => createWallet({ dir: path.join(d3, 'a'), netKey: 'btc-regtest', password: 'пароль кошелька',
                                    mnemonic: M24, vaultMnemonics: [M24] })) === 'SHARED_SEED',
        'фраза кошелька, совпавшая с основной фразой сейфа, отвергается');
    say(codeOf(() => createWallet({ dir: path.join(d3, 'b'), netKey: 'btc-regtest', password: 'пароль кошелька',
                                    mnemonic: M24, vaultMnemonics: [M12] })) === null,
        'разные фразы принимаются');
    // Два процесса на одном каталоге: кошельки не знают друг о друге и
    // выберут одни монеты — один перевод сеть отвергнет.
    const first = openWallet({ dir: path.join(d3, 'b'), password: 'пароль кошелька' });
    say(codeOf(() => openWallet({ dir: path.join(d3, 'b'), password: 'пароль кошелька' })) === 'WALLET_BUSY',
        'второй кошелёк на том же каталоге не открывается, пока открыт первый');
    first.close();
    const again = openWallet({ dir: path.join(d3, 'b'), password: 'пароль кошелька' });
    say(!!again.receiveAddress(0), 'после закрытия первого каталог снова доступен');
    again.close();
    fs.rmSync(d3, { recursive: true, force: true });
  }

  console.log('\n══ 9quater. монеты сверяются с узлом ПЕРЕД подписью ══\n');
  {
    // Между обходом и подписью проходит время: блок мог откатиться, монету мог
    // потратить второй экземпляр кошелька, узел мог соврать о сумме. Подпись
    // taproot фиксирует суммы входов, поэтому ложь о сумме делает её
    // недействительной — и узнали бы мы об этом уже ПОСЛЕ «Отправить».
    const w11 = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const k11 = [...w11.knownScripts(2).values()].find(k => k.chain === 0 && k.index === 0);
    const COIN = 'ee'.repeat(32);
    const node = (txout) => async (m, p) => {
      if (m === 'scantxoutset') return { success: true, height: 500, bestblock: 'dd'.repeat(32),
        unspents: [{ txid: COIN, vout: 0, scriptPubKey: hex.encode(k11.script), amount: 1, height: 100 }] };
      if (m === 'gettxout') return txout;
      throw new Error('лишний вызов: ' + m);
    };
    const honest = { value: 1, scriptPubKey: { hex: hex.encode(k11.script) } };
    const p11 = await w11.prepareSend({ rpc: node(honest), toAddress: DEST, amount: '0.005', feeRate: 3 });
    say(p11.sent === '500000', 'при честном узле перевод собирается как прежде');
    say(await codeOf(() => w11.prepareSend({ rpc: node(null), toAddress: DEST, amount: '0.005' })) === 'COIN_GONE',
        'монета исчезла с цепи (откат блока или потрачена) — отказ ДО подписи');
    say(await codeOf(() => w11.prepareSend({ rpc: node({ value: 5, scriptPubKey: { hex: hex.encode(k11.script) } }),
                                             toAddress: DEST, amount: '0.005' })) === 'COIN_MISMATCH',
        'узел назвал другую сумму монеты — отказ, а не недействительная подпись');
    const alien = [...walletFromMnemonic({ mnemonic: M12, netKey: 'btc-regtest' }).knownScripts(1).values()][0];
    say(await codeOf(() => w11.prepareSend({ rpc: node({ value: 1, scriptPubKey: { hex: hex.encode(alien.script) } }),
                                             toAddress: DEST, amount: '0.005' })) === 'COIN_MISMATCH',
        'у монеты на цепи другой адрес — отказ');
    say(await codeOf(() => w11.prepareSend({ rpc: node({ value: 1 }), toAddress: DEST, amount: '0.005' })) === 'BAD_NODE_REPLY',
        'ответ узла неожиданной формы — типизированный отказ');
  }

  console.log('\n══ 10. ключи не остаются в памяти дольше нужного ══\n');
  {
    const tmp = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const addr = tmp.receiveAddress(0);
    tmp.close();
    // Раньше close() затирал только кэш выведенных ключей, а мастер-ключ
    // оставался в замыкании — и ключи выводились заново, то есть секрет никуда
    // не девался. Теперь затирается и он, поэтому после close() кошелёк мёртв.
    say(codeOf(() => tmp.receiveAddress(0)) === 'CLOSED', 'после close() ключи не выводятся вовсе', addr);
    say(codeOf(() => tmp.knownScripts(1)) === 'CLOSED', 'и список своих адресов тоже недоступен');
  }

  console.log('\n══ 11bis. занятая монета не запрещает перевод (W-12) ══\n');
  {
    // «Занятая» монета — та, которую уже тратит другая транзакция, чаще всего
    // предыдущий перевод этого же кошелька, ещё не попавший в блок. Такая монета
    // остаётся в наборе ПОДТВЕРЖДЁННЫХ (мемпул его не меняет), поэтому раньше
    // выходило так: кошелёк сверял ВСЕ монеты пула, натыкался на занятую и
    // запрещал перевод целиком — даже если она переводу не нужна. И советовал
    // «обновите баланс», что не помогает вообще никогда.
    const wb = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const coinAt = (amount, idx, byte) => {
      const k = [...wb.knownScripts(idx + 2).values()].find(x => x.chain === 0 && x.index === idx);
      return { txid: String(byte).repeat(32), vout: 0, amount: BigInt(amount),
               script: k.script, address: k.address, path: k.path };
    };
    const big = coinAt(1_000_000, 0, '1a'), small = coinAt(300_000, 1, '2b');
    const asked = [];
    const nodeSees = (gone) => async (m, a) => {
      if (m !== 'gettxout') throw new Error('неожиданный вызов ' + m);
      asked.push(a[0]);
      if (gone.includes(a[0])) return null;
      const c = [big, small].find(x => x.txid === a[0]);
      return { value: Number(c.amount) / 1e8, scriptPubKey: { hex: hex.encode(c.script) }, confirmations: 5 };
    };

    // (1) занята мелкая монета, переводу она не нужна — перевод собирается.
    asked.length = 0;
    const p1 = await wb.prepareSend({ rpc: nodeSees([small.txid]), utxos: [big, small],
                                      toAddress: DEST, amount: '0.005', feeRate: 3 });
    say(p1.ok && p1.inputs.length === 1 && p1.inputs[0].outpoint.startsWith(big.txid),
        'занятая монета, которая переводу не нужна, его не запрещает', p1.inputs.map(i => i.outpoint.slice(0, 8)).join(','));
    say(asked.length === 1 && asked[0] === big.txid,
        'у узла спрашивают только ВЫБРАННЫЕ монеты, а не весь пул', `${asked.length} обращение(й)`);

    // (2) занята как раз нужная монета — перевод пересобирается из остальных.
    asked.length = 0;
    const p2 = await wb.prepareSend({ rpc: nodeSees([big.txid]), utxos: [big, small],
                                     toAddress: DEST, amount: '0.002', feeRate: 3 });
    say(p2.ok && p2.inputs.length === 1 && p2.inputs[0].outpoint.startsWith(small.txid),
        'занятая нужная монета исключается, и перевод собирается из другой', p2.inputs[0].outpoint.slice(0, 8));

    // (3) заняты все — отказ, но с понятной причиной и верным советом.
    let e3 = null;
    try { await wb.prepareSend({ rpc: nodeSees([big.txid, small.txid]), utxos: [big, small],
                                 toAddress: DEST, amount: '0.002', feeRate: 3 }); } catch (x) { e3 = x; }
    say(e3 && e3.code === 'COIN_GONE' && /другая транзакция/.test(e3.message)
        && /ещё не в блоке/.test(e3.message) && !/обновите баланс/.test(e3.message),
        'когда заняты все монеты — сказано ПОЧЕМУ и что делать, без бесполезного «обновите баланс»',
        e3 && e3.message.slice(0, 80));

    // Адрес сдачи не должен переиспользоваться МЕЖДУ переводами. Пула для этого
    // мало: как только прошлая сдача потрачена, её монеты из пула исчезают, и
    // индекс снова выглядит свободным — а значит все переводы кошелька опять
    // связываются на цепи. Индексы прошлых переводов помнит журнал.
    {
      const pa = await wb.prepareSend({ rpc: nodeSees([]), utxos: [big], toAddress: DEST, amount: '0.005', feeRate: 3 });
      say(pa.changeIndex === 0 && pa.changeAddress, 'у первого перевода сдача на первом свободном адресе', String(pa.changeIndex));
      const pb = await wb.prepareSend({ rpc: nodeSees([]), utxos: [big], toAddress: DEST, amount: '0.005',
                                        feeRate: 3, avoidChange: [0] });
      say(pb.changeIndex === 1 && pb.changeAddress !== pa.changeAddress,
          'адрес сдачи прошлого перевода второй раз не берётся', `${pa.changeIndex} → ${pb.changeIndex}`);
      const pc = await wb.prepareSend({ rpc: nodeSees([]), utxos: [big], toAddress: DEST, amount: '0.005',
                                        feeRate: 3, avoidChange: [0, 1, 2, 3] });
      say(pc.changeIndex === 4, 'занятые индексы пропускаются подряд, а не только первый', String(pc.changeIndex));
      say(new Set([pa.changeAddress, pb.changeAddress, pc.changeAddress]).size === 3,
          'три перевода — три разных адреса сдачи');
    }

    // (4) занятая монета не должна «съедать» деньги: если без неё не хватает,
    //     это INSUFFICIENT, и человеку объясняют, куда делись монеты.
    let e4 = null;
    try { await wb.prepareSend({ rpc: nodeSees([big.txid]), utxos: [big, small],
                                 toAddress: DEST, amount: '0.009', feeRate: 3 }); } catch (x) { e4 = x; }
    say(e4 && e4.code === 'INSUFFICIENT' && /другая транзакция/.test(e4.message),
        'не хватило из-за занятых монет — так и написано', e4 && e4.code);
  }

  console.log('\n══ 11ter. «столько монет не существует» — у каждой сети своё (NEW-01) ══\n');
  {
    // В Litecoin 84 млн монет, а не 21 млн. Биткоиновый предел, применённый к
    // Litecoin, отвергал законные суммы — и не только при отправке: тот же
    // предел стоит на разборе ответа узла, то есть монета выше него становилась
    // для кошелька невидимой. Найдено внешним ревью.
    say(maxMoneySatsFor('btc-regtest') === 21_000_000n * 100_000_000n, 'у Bitcoin предел 21 млн');
    say(maxMoneySatsFor('ltc-regtest') === 84_000_000n * 100_000_000n, 'у Litecoin предел 84 млн');
    say(maxMoneySatsFor('нет-такой-сети') === 21_000_000n * 100_000_000n, 'для неизвестной сети берётся осторожный предел');

    const wl = walletFromMnemonic({ mnemonic: M24, netKey: 'ltc-regtest' });
    const kl = [...wl.knownScripts(2).values()].find(k => k.chain === 0 && k.index === 0);
    const huge = { txid: 'ab'.repeat(32), vout: 0, amount: 30_000_000n * 100_000_000n,
                   script: kl.script, address: kl.address, path: kl.path };
    const pl = await wl.prepareSend({ utxos: [huge], toAddress: wl.receiveAddress(1), amount: '25000000', feeRate: 2 });
    say(pl.ok && pl.sent === String(25_000_000n * 100_000_000n),
        'перевод 25 млн LTC собирается — это законная для Litecoin сумма', `${pl.sent} сат`);

    // Та же сумма в Bitcoin — невозможна, и это по-прежнему отказ.
    const wb2 = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const kb = [...wb2.knownScripts(2).values()].find(k => k.chain === 0 && k.index === 0);
    say(await codeOf(() => wb2.prepareSend({ utxos: [{ ...huge, script: kb.script, address: kb.address, path: kb.path }],
                                             toAddress: wb2.receiveAddress(1), amount: '25000000', feeRate: 2 })) === 'BAD_AMOUNT',
        '25 млн BTC отвергаются — столько биткоинов не существует');
    // И выше предела САМОЙ сети — тоже отказ.
    say(await codeOf(() => wl.prepareSend({ utxos: [huge], toAddress: wl.receiveAddress(1), amount: '90000000', feeRate: 2 })) === 'BAD_AMOUNT',
        '90 млн LTC отвергаются — столько лайткоинов тоже не существует');

    // Разбор ответа узла: монета выше биткоинового предела в Litecoin ВИДНА.
    const nodeLtc = async (m) => {
      if (m === 'scantxoutset') return { success: true, height: 500, bestblock: 'ff'.repeat(32),
        unspents: [{ txid: 'cd'.repeat(32), vout: 0, scriptPubKey: hex.encode(kl.script),
                     amount: 30_000_000, height: 400, coinbase: false }] };
      if (m === 'gettxout') return { confirmations: 100, value: 30_000_000, scriptPubKey: { hex: hex.encode(kl.script) } };
      throw new Error('неожиданный вызов ' + m);
    };
    const scanned = await wl.scan(nodeLtc, { count: 2 });
    say(scanned.total === 30_000_000n * 100_000_000n,
        'монета в 30 млн LTC видна кошельку, а не «узел вернул невозможную сумму»', `${scanned.total}`);
  }

  console.log('\n══ 11quater. пароль: что считается тем же самым ══\n');
  {
    // Если нормализация пароля при создании и при открытии разойдётся, кошелёк
    // просто перестанет открываться — это потеря денег без всякой атаки.
    // Правило: одна и та же строка в разных формах Unicode — один пароль;
    // всё остальное (регистр, пробелы) — разные пароли.
    const tryPass = (create, open) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'av-pw-'));
      let res;
      try {
        createWallet({ dir: d, netKey: 'btc-regtest', password: create, mnemonic: M24 });
        const w = openWallet({ dir: d, password: open });
        res = w.receiveAddress(0) === expectedAddr ? 'открылся' : 'ДРУГОЙ адрес';
        w.close();
      } catch (e) { res = e.code; }
      fs.rmSync(d, { recursive: true, force: true });
      return res;
    };
    const expectedAddr = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' }).receiveAddress(0);
    say(tryPass('пароль кошелька', 'пароль кошелька') === 'открылся', 'обычный пароль открывает кошелёк');
    // «й» одной буквой и «и» с краткостью — для человека одно и то же.
    say(tryPass('пар\u0438\u0306ное слово', 'пар\u0439ное слово') === 'открылся',
        'разные формы Unicode — ОДИН пароль, иначе кошелёк не открыть после смены клавиатуры');
    say(tryPass('пароль🔐замок', 'пароль🔐замок') === 'открылся', 'эмодзи в пароле работают');
    say(tryPass('пароль кошелька', 'пароль кошелька ') === 'BAD_PASSWORD', 'хвостовой пробел — ДРУГОЙ пароль');
    say(tryPass('Пароль Кошелька', 'пароль кошелька') === 'BAD_PASSWORD', 'регистр значим');
    say(tryPass('я'.repeat(300), 'я'.repeat(300)) === 'открылся', 'длинный пароль работает целиком');
  }

  console.log('\n══ 11quinquies. атака пылью: кошелёк не подвесить чужими монетами ══\n');
  {
    // Прислать на чужой адрес тысячи мелких монет может кто угодно и почти
    // бесплатно. Раньше это подвешивало мост: цикл подбора комиссии собирал и
    // ПОДПИСЫВАЛ транзакцию заново до тридцати раз, а подпись taproot хеширует
    // данные всех входов для каждого входа. На пяти тысячах пылинок сборка не
    // укладывалась и в пять минут, и всё это время мост не отвечал вовсе.
    const wd = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const ks = [...wd.knownScripts(4).values()].filter(k => k.chain === 0);
    const coins = (n, amount, pfx) => Array.from({ length: n }, (_, i) => {
      const k = ks[i % ks.length];
      return { txid: (pfx + i.toString(16)).padStart(64, '0'), vout: 0, amount: BigInt(amount),
               script: k.script, address: k.address, path: k.path };
    });

    const t0 = Date.now();
    const p1 = await wd.prepareSend({ utxos: [...coins(3000, 400, 'a'), ...coins(1, 100_000_000, 'f')],
                                      toAddress: DEST, amount: '0.01', feeRate: 4 });
    const ms = Date.now() - t0;
    say(p1.inputs.length === 1, 'среди трёх тысяч пылинок берётся ОДНА крупная монета', `${p1.inputs.length} вход`);
    say(ms < 5000, 'и делается это быстро, а не за минуты', `${ms} мс`);

    // Когда кроме пыли ничего нет, перевод честно отвергается — вместо того
    // чтобы молча подписывать тысячи входов и замораживать мост.
    let e = null;
    const t1 = Date.now();
    try { await wd.prepareSend({ utxos: coins(3000, 400, 'b'), toAddress: DEST, amount: '0.01', feeRate: 4 }); }
    catch (x) { e = x; }
    say(e && e.code === 'TOO_MANY_INPUTS' && Date.now() - t1 < 2000,
        'кошелёк из одной пыли даёт понятный отказ мгновенно, а не висит', e && e.code);
    say(e && /КОНКРЕТНУЮ сумму/.test(e.message), 'и говорит, что делать дальше (совет выполним: отправить сумму, а не «всё»)');

    // Ровно на потолке перевод собирается — граница не съезжает.
    const p2 = await wd.prepareSend({ utxos: coins(100, 50_000, 'c'), toAddress: DEST, amount: '0.049', feeRate: 2 });
    say(p2.inputs.length <= 100, 'на потолке перевод собирается', `${p2.inputs.length} входов`);
    // Размер, по которому считалась комиссия, обязан совпасть с настоящим.
    say(parseTx(p2.raw, p2.inputs.map(i => BigInt(i.amount))).vsize === p2.vsize,
        'посчитанный размер сошёлся с настоящим до байта', `${p2.vsize} вБ`);
  }

  console.log('\n══ 12. журнал отправок: состояние узнаётся без txindex (W-10) ══\n');
  {
    // Узел по умолчанию идёт БЕЗ txindex, и тогда подтверждённый перевод по
    // одному txid он не находит. Раньше из этого делался вывод «перевод пропал»,
    // мост показывал его как «ещё летит, может уйти дважды» — и предупреждение
    // врало навсегда после первой же успешной отправки.
    const jd = fs.mkdtempSync(path.join(os.tmpdir(), 'av-journal-'));
    const TX = 'ab'.repeat(32), IN = 'cd'.repeat(32);
    recordSent(jd, { txid: TX, inputs: [`${IN}:0`], raw: '00' });
    const one = async (rows) => (await reviewSent(rows, jd))[0];

    const noTxindex = async (m, a) => {
      if (m === 'getrawtransaction') throw new Error('No such mempool transaction. Use -txindex to enable blockchain transaction queries');
      if (m === 'gettxout' && a[0] === TX && a[1] === 0) return { confirmations: 3, value: 0.005 };
      if (m === 'gettxout') return null;
      throw new Error('неожиданный вызов ' + m);
    };
    const r1 = await one(noTxindex);
    say(r1.state === 'confirmed' && r1.confirmations === 3,
        'подтверждённый перевод на узле БЕЗ txindex виден как подтверждённый', `${r1.state}/${r1.confirmations}`);

    // Тот же узел, перевод ещё в мемпуле: подтверждений ноль, но он не потерян.
    const inMempool = async (m, a) => {
      if (m === 'getrawtransaction') throw new Error('Use -txindex');
      if (m === 'gettxout' && a[0] === TX) return { confirmations: 0, value: 0.005 };
      return null;
    };
    say((await one(inMempool)).state === 'pending', 'перевод в мемпуле — «ещё летит»');

    // Перевода нет, а его монеты ЦЕЛЫ: он не прошёл, деньги вернулись — об этом
    // человеку сказать обязаны.
    const gone = async (m, a) => {
      if (m === 'getrawtransaction') throw new Error('Use -txindex');
      if (m === 'gettxout' && a[0] === TX) return null;
      if (m === 'gettxout' && a[0] === IN) return { confirmations: 9, value: 1 };
      return null;
    };
    say((await one(gone)).state === 'lost', 'перевода нет, а монеты целы — перевод потерян');

    // Узел не отвечает вовсе — это «неизвестно», а не «потерян»: выдуманная
    // тревога здесь ничем не лучше выдуманного успеха.
    const dead = async () => { throw new Error('узел недоступен'); };
    say((await one(dead)).state === 'unknown', 'узел не отвечает — честное «неизвестно»');

    // Нулевым выходом транзакции может быть OP_RETURN — его в UTXO-сете нет
    // вовсе. Спрашивать только про нулевой выход значило бы читать «выхода нет»
    // как «перевода не было». Выходы берутся из сохранённых байтов.
    {
      const wj = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
      const pj = await wj.prepareSend({ utxos: [coinFor(wj, 1_000_000)], toAddress: DEST, amount: '0.005', feeRate: 3 });
      const jd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'av-journal2-'));
      recordSent(jd2, { txid: pj.txid, inputs: [`${'dd'.repeat(32)}:0`], raw: pj.raw });
      const zeroGone = async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === pj.txid && a[1] === 0) return null;   // как OP_RETURN
        if (m === 'gettxout' && a[0] === pj.txid) return { confirmations: 2, value: 0.005 };
        return null;
      };
      const rj = (await reviewSent(zeroGone, jd2))[0];
      say(rj.state === 'confirmed', 'перевод виден по ЛЮБОМУ своему выходу, не только нулевому', `${rj.state}/${rj.confirmations}`);

      // То же правило при публикации: нулевой выход мог быть не-UTXO.
      const minedZeroGone = async (m, a) => {
        if (m === 'sendrawtransaction') return pj.txid;
        if (m === 'getmempoolentry') throw new Error('not in mempool');
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[1] === 0) return null;
        if (m === 'gettxout') return { confirmations: 1, value: 0.005 };
        throw new Error('неожиданный вызов ' + m);
      };
      let pub = null;
      try { pub = await broadcast(minedZeroGone, pj.raw); } catch (e) { pub = `отказ ${e.code}`; }
      say(pub === pj.txid, 'публикация подтверждается по любому выходу перевода', String(pub).slice(0, 24));
      fs.rmSync(jd2, { recursive: true, force: true });
    }

    // ОТКАТ БЛОКА. Перевод был в блоке, блок отменили — это НЕ то же самое, что
    // «перевод не прошёл»: он может вернуться в цепь в любой момент, и отправлять
    // второй раз нельзя. Чтобы это различать, надо помнить высоту первого
    // подтверждения — раньше её не записывал никто, и состояние 'reorged' было
    // недостижимо: код обещал различать, а на деле не различал никогда.
    {
      const rd = fs.mkdtempSync(path.join(os.tmpdir(), 'av-reorg-'));
      const TX2 = 'ef'.repeat(32), IN2 = '12'.repeat(32);
      recordSent(rd, { txid: TX2, inputs: [`${IN2}:1`], raw: '00' });

      const confirmed = async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX2) return { confirmations: 3, value: 1 };
        if (m === 'getblockcount') return 100;
        return null;
      };
      const c1 = (await reviewSent(confirmed, rd))[0];
      say(c1.state === 'confirmed' && c1.height === 98,
          'высота первого подтверждения запоминается (вершина 100, подтверждений 3)', `height=${c1.height}`);
      say(readSent(rd).some(r => r.height === 98), 'высота записана в журнал, а не только показана');
      // Дополнение — отдельная строка файла, но НАРУЖУ журнал отдаёт цельные
      // записи: по одной на перевод, с потраченными монетами и временем.
      say(readSentRaw(rd).length === 2 && readSent(rd).length === 1,
          'дополнение дописано отдельной строкой, а читателю видна одна цельная запись',
          `строк ${readSentRaw(rd).length}, записей ${readSent(rd).length}`);
      const one = readSent(rd)[0];
      say(Array.isArray(one.inputs) && one.at && one.height === 98,
          'в цельной записи есть и монеты, и время отправки, и высота');
      say(readSent(rd).find(r => r.at) && (await reviewSent(confirmed, rd))[0].at === c1.at,
          'время отправки не подменяется при обновлении записи');

      // Блок откатился: транзакции у узла нет, а её монета снова цела.
      const rolledBack = async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX2) return null;
        if (m === 'gettxout' && a[0] === IN2) return { confirmations: 7, value: 1 };
        if (m === 'getblockcount') return 100;
        return null;
      };
      const c2 = (await reviewSent(rolledBack, rd))[0];
      say(c2.state === 'reorged',
          'перевод был в блоке, блок отменён — это откат, а не «перевод не прошёл»', c2.state);

      // А тот, которого в блоке НИКОГДА не было, так и остаётся потерянным.
      const rd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'av-lost-'));
      recordSent(rd2, { txid: TX2, inputs: [`${IN2}:1`], raw: '00' });
      say((await reviewSent(rolledBack, rd2))[0].state === 'lost',
          'перевод, которого в блоке не было, остаётся потерянным');
      fs.rmSync(rd, { recursive: true, force: true });
      fs.rmSync(rd2, { recursive: true, force: true });
    }

    // Устоявшийся перевод узел больше не спрашивают: журнал из полусотни записей
    // иначе стоил бы сотню обращений к узлу на КАЖДОЕ движение денег.
    {
      const sd = fs.mkdtempSync(path.join(os.tmpdir(), 'av-settled-'));
      const TX3 = '77'.repeat(32);
      recordSent(sd, { txid: TX3, inputs: [`${'88'.repeat(32)}:0`], raw: '00' });
      let asked2 = 0;
      const deep = async (m, a) => {
        asked2++;
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX3) return { confirmations: 40, value: 1 };
        if (m === 'getblockcount') return 1000;
        return null;
      };
      const s1 = (await reviewSent(deep, sd))[0];
      say(s1.state === 'confirmed', 'глубоко подтверждённый перевод виден подтверждённым', s1.state);
      say(readSent(sd).some(r => r.settled === true), 'и помечен в журнале как устоявшийся');
      const before2 = asked2;
      // Пометке «устоявшийся» верим не на слово: высота обязана быть достаточно
      // глубокой относительно НЫНЕШНЕЙ вершины, иначе испорченная строка файла
      // навсегда объявила бы неушедший перевод подтверждённым. Поэтому одно
      // обращение всё же есть — спросить вершину, ОДНО на весь обход.
      for (let i = 0; i < 9; i++) {
        const tx = ('a' + i).repeat(32).slice(0, 64);
        recordSent(sd, { txid: tx, inputs: [], raw: '00' });
        markSent(sd, tx, { height: 100, settled: true });
      }
      asked2 = 0;
      const many = await reviewSent(async (m) => { asked2++; if (m === 'getblockcount') return 1000; throw new Error('лишний вызов ' + m); }, sd);
      say(many.every(r => r.state === 'confirmed') && asked2 === 1,
          'десять устоявшихся записей стоят ОДНОГО вопроса о вершине', `было ${before2}, стало ${asked2}`);
      // А пометка без правдоподобной высоты не считается доказательством.
      const fd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'av-fake-settled-'));
      const FT = 'ee'.repeat(32);
      recordSent(fd2, { txid: FT, inputs: [`${'ff'.repeat(32)}:0`], raw: '00' });
      markSent(fd2, FT, { settled: true });                      // без высоты — как от порчи файла
      const checked = (await reviewSent(async (m, a) => {
        if (m === 'getblockcount') return 1000;
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        return null;                                             // узел перевода не знает
      }, fd2))[0];
      say(checked.state !== 'confirmed',
          'пометка «устоявшийся» без высоты не выдаётся за подтверждение', checked.state);
      fs.rmSync(fd2, { recursive: true, force: true });
      fs.rmSync(sd, { recursive: true, force: true });
    }

    // «Откат блока» не может длиться вечно: если перевода нет уже сотню блоков,
    // вернуться в цепь он не может, и вечное предупреждение только мешает.
    {
      const gd = fs.mkdtempSync(path.join(os.tmpdir(), 'av-giveup-'));
      const TX4 = '99'.repeat(32), IN4 = 'aa'.repeat(32);
      recordSent(gd, { txid: TX4, inputs: [`${IN4}:0`], raw: '00' });
      const gone = (tip) => async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX4) return null;
        if (m === 'gettxout' && a[0] === IN4) return { confirmations: 5, value: 1 };
        if (m === 'getblockcount') return tip;
        return null;
      };
      // сначала он был подтверждён на высоте 900
      await reviewSent(async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX4) return { confirmations: 1, value: 1 };
        if (m === 'getblockcount') return 900;
        return null;
      }, gd);
      say((await reviewSent(gone(950), gd))[0].state === 'reorged',
          'пока прошло мало блоков — это откат, и предупреждение стоит');
      say((await reviewSent(gone(1100), gd))[0].state === 'lost',
          'через сотню блоков это уже «не прошёл», а не вечная тревога');
      fs.rmSync(gd, { recursive: true, force: true });
    }

    // Найдено фаззером журнала: перевод, который после отката лежит В МЕМПУЛЕ,
    // назвать потерянным нельзя НИКОГДА — узел его видит, и подтвердиться он
    // может в любую секунду. Сдаваться можно только когда его нет нигде.
    {
      const md = fs.mkdtempSync(path.join(os.tmpdir(), 'av-mem-'));
      const TX5 = 'bb'.repeat(32), IN5 = 'cc'.repeat(32);
      recordSent(md, { txid: TX5, inputs: [`${IN5}:0`], raw: '00' });
      // сначала подтверждён на высоте 100
      await reviewSent(async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX5) return { confirmations: 1, value: 1 };
        if (m === 'getblockcount') return 100;
        return null;
      }, md);
      // цепь ушла далеко вперёд, а перевод снова в мемпуле (ноль подтверждений)
      const backInMempool = async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX5) return { confirmations: 0, value: 1 };
        if (m === 'getblockcount') return 9999;
        return null;
      };
      say((await reviewSent(backInMempool, md))[0].state === 'reorged',
          'перевод в мемпуле после отката — откат, а не «не прошёл», сколько бы блоков ни прошло');
      // а вот когда его нет НИГДЕ и монеты целы — через сотню блоков сдаёмся
      const nowhere = async (m, a) => {
        if (m === 'getrawtransaction') throw new Error('Use -txindex');
        if (m === 'gettxout' && a[0] === TX5) return null;
        if (m === 'gettxout' && a[0] === IN5) return { confirmations: 9, value: 1 };
        if (m === 'getblockcount') return 9999;
        return null;
      };
      say((await reviewSent(nowhere, md))[0].state === 'lost',
          'перевода нет нигде сотни блоков, монеты целы — это «не прошёл»');
      fs.rmSync(md, { recursive: true, force: true });
    }

    // Журнал растёт без предела, а спрашивается на каждой подготовке перевода.
    for (let i = 0; i < 60; i++) recordSent(jd, { txid: String(i).padStart(2, '0').repeat(32), inputs: [], raw: '00' });
    let asked = 0;
    await reviewSent(async (m) => { asked++; if (m === 'getrawtransaction') throw new Error('Use -txindex'); return null; }, jd, { limit: 10 });
    say(asked <= 30, 'опрашивается хвост журнала, а не вся история', `${asked} вызовов на 61 запись`);
    fs.rmSync(jd, { recursive: true, force: true });
  }

  fs.rmSync(dir, { recursive: true, force: true });
  // ── ПРАВА НА ФАЙЛЫ: mode при записи действует ТОЛЬКО при создании ──
  // Проверено на платформе: writeFileSync/appendFileSync с { mode: 0o600 } в УЖЕ
  // СУЩЕСТВУЮЩИЙ файл оставляют его права как были. Значит журнал переводов с
  // правами 644 (прошлая версия, правка руками, распакованный архив) так и
  // остался бы открытым для чтения любому пользователю машины, а промежуточный
  // файл обновления кошелька перенёс бы свои широкие права на сам кошелёк.
  {
    const fsx = require('fs'), osx = require('os'), pathx = require('path');
    const modeOf = (f) => (fsx.statSync(f).mode & 0o777).toString(8);

    // 1. Сама платформа: утверждение выше — факт, а не предположение.
    {
      const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-mode-fact-'));
      const f = pathx.join(d, 'f');
      fsx.writeFileSync(f, 'a', { mode: 0o644 });
      fsx.writeFileSync(f, 'b', { mode: 0o600 });
      say(modeOf(f) === '644', 'платформа: mode при записи в существующий файл игнорируется', modeOf(f));
      fsx.rmSync(d, { recursive: true, force: true });
    }

    // 2. Журнал переводов: права поджимаются после записи.
    {
      const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-mode-j-'));
      const j = pathx.join(d, 'sent.jsonl');
      fsx.writeFileSync(j, '', { mode: 0o644 });
      recordSent(d, { txid: 'ab'.repeat(32), inputs: ['cd'.repeat(32) + ':0'], raw: '00' });
      say(modeOf(j) === '600', 'журнал переводов закрыт (600), даже если существовал с 644', modeOf(j));
      markSent(d, 'ab'.repeat(32), { settled: true });
      say(modeOf(j) === '600', 'и после пометки в журнале права те же', modeOf(j));
      fsx.rmSync(d, { recursive: true, force: true });
    }

    // 3. Обновление файла кошелька: промежуточный файл не переносит широкие права.
    {
      const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-mode-k-'));
      const file = pathx.join(d, 'wallet.json');
      const pass = 'пароль-для-проверки-прав';
      // старый файл без AAD — как раз тот случай, когда обновление и происходит
      const legacy = encryptKeystore({ mnemonic: M24, netKey: 'btc-regtest', password: pass });
      delete legacy.aad;
      fsx.writeFileSync(file, JSON.stringify(legacy, null, 2), { mode: 0o600 });
      // промежуточный файл ОСТАЛСЯ от прошлой прерванной перезаписи, с 644
      fsx.writeFileSync(file + '.новый', 'мусор', { mode: 0o644 });
      const said = [];
      const realWarn = console.warn; console.warn = (...a) => said.push(a.join(' '));
      let res;
      try { res = upgradeKeystore(file, { mnemonic: M24, netKey: 'btc-regtest', account: 0, password: pass }); }
      catch (e) { res = e.code; }
      finally { console.warn = realWarn; }
      // Утверждение ДОЛЖНО быть строгим: «или обновилось, или честно отказало»
      // пропускало снятие chmod — отказ BAD_FILE_MODE тоже считался успехом.
      // В этой среде chmod работает, значит обновление обязано ПРОЙТИ, а файл —
      // оказаться закрытым. Отказ здесь означает, что права не поджали.
      say(res === true && modeOf(file) === '600',
          'после обновления файл кошелька закрыт (600), хотя промежуточный существовал с 644',
          `${res === true ? 'обновлён' : String(res)}, права ${fsx.existsSync(file) ? modeOf(file) : 'нет файла'}`);
      fsx.rmSync(d, { recursive: true, force: true });
    }

    // 4. R8-11: новый файл кошелька сбрасывается на диск ДО замены старого.
    // Переименование без сброса при отключении питания оставляет на месте
    // кошелька пустой файл. Отключить питание в тесте нельзя, но порядок вызовов
    // проверить можно: сброс обязан случиться, и раньше переименования.
    {
      const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-sync-k-'));
      const file = pathx.join(d, 'wallet.json');
      const pass = 'пароль-для-проверки-сброса';
      const legacy = encryptKeystore({ mnemonic: M24, netKey: 'btc-regtest', password: pass });
      delete legacy.aad;
      fsx.writeFileSync(file, JSON.stringify(legacy, null, 2), { mode: 0o600 });
      const order = [];
      const realSync = fsx.fsyncSync, realRename = fsx.renameSync, realLog = console.log;
      fsx.fsyncSync = (fd) => { order.push('сброс'); return realSync(fd); };
      fsx.renameSync = (a, b) => { order.push('замена'); return realRename(a, b); };
      console.log = () => {};
      let res;
      try { res = upgradeKeystore(file, { mnemonic: M24, netKey: 'btc-regtest', account: 0, password: pass }); }
      finally { fsx.fsyncSync = realSync; fsx.renameSync = realRename; console.log = realLog; }
      say(res === true && order.indexOf('сброс') >= 0 && order.indexOf('сброс') < order.indexOf('замена'),
          'R8-11: обновлённый файл кошелька сброшен на диск ДО замены прежнего', order.join(' → ') || 'вызовов не было');
      fsx.rmSync(d, { recursive: true, force: true });
    }
  }
  // ── ПОСЛЕДНЯЯ СВЕРКА ПЕРЕД ПОДПИСЬЮ ──
  // Три отказа (TX_DRIFT дважды и CHANGE_NOT_MINE) — последняя защита: показывается
  // и уходит наружу только то, что РАЗОБРАНО ИЗ БАЙТОВ, а не переменные сборки.
  // Сверка кодов отказа по всему проекту показала, что ни один тест их не
  // проверял: чтобы их вызвать, нужна собранная транзакция, НЕ совпадающая с
  // намерением, а сборщик такую не делает. Поэтому сверка вынесена в чистую
  // функцию — и вот она проверяется прямо, на подложенных выходах.
  {
    const base = {
      outs: [{ index: 0, amount: '1000', address: 'адрес-получателя', mine: false },
             { index: 1, amount: '500',  address: 'мой-адрес',        mine: true }],
      to: 'адрес-получателя', send: 1000n, fee: 50n, feeInBytes: 50n,
    };
    const code = (patch) => { try { assertBytesMatch({ ...base, ...patch }); return null; } catch (e) { return e.code; } };
    say(code({}) === null, 'сходится всё — сверка молчит');
    say(code({ send: 999n }) === 'TX_DRIFT', 'сумма получателя в байтах не та — отказ', String(code({ send: 999n })));
    say(code({ to: 'чужой-адрес' }) === 'TX_DRIFT', 'получателя в байтах нет вовсе — отказ', String(code({ to: 'чужой-адрес' })));
    say(code({ feeInBytes: 60n }) === 'TX_DRIFT', 'комиссия в байтах не та — отказ', String(code({ feeInBytes: 60n })));
    // ГЛАВНОЕ: второй выход НЕ наш — это сдача, уходящая чужому.
    const stranger = { outs: [base.outs[0], { ...base.outs[1], mine: false, address: 'чужой-адрес' }] };
    say(code(stranger) === 'CHANGE_NOT_MINE', 'сдача ушла бы ЧУЖОМУ — отказ', String(code(stranger)));
    // Получатель дважды: сумма «та», но выходов два — собрали не то.
    const twice = { outs: [base.outs[0], { index: 1, amount: '1000', address: 'адрес-получателя', mine: false }] };
    say(code(twice) === 'TX_DRIFT', 'получатель встречается дважды — отказ', String(code(twice)));
    // Один выход и он получатель — законный случай «отправить всё».
    say(code({ outs: [base.outs[0]] }) === null, 'единственный выход-получатель (отправить всё) проходит');
    // Наш выход с нулевым индексом и получатель вторым — порядок не важен.
    say(code({ outs: [{ index: 0, amount: '500', address: 'мой-адрес', mine: true },
                      { index: 1, amount: '1000', address: 'адрес-получателя', mine: false }] }) === null,
        'порядок выходов не важен: сдача первой — тоже норма');
  }


  console.log('\n══ 11. окно адресов: монета за сотым адресом и сотый перевод (заход 8) ══\n');
  {
    const w8 = walletFromMnemonic({ mnemonic: M24, netKey: 'btc-regtest' });
    const keys = [...w8.knownScripts(130).values()];
    const recv = (i) => keys.find(k => k.chain === 0 && k.index === i);
    const chng = (i) => keys.find(k => k.chain === 1 && k.index === i);

    // R8-8. Обход расширяется сам (монета у края окна), а «свои» адреса считались
    // по исходной сотне: монета на адресе №120 находилась, не узнавалась как своя,
    // и отказ NOT_MINE запрещал ВСЕ переводы кошелька.
    const coins = [{ txid: 'a1'.repeat(32), k: recv(85), amount: 0.5 }, { txid: 'a2'.repeat(32), k: recv(120), amount: 0.7 }];
    const node = async (m, p) => {
      if (m === 'scantxoutset') {
        const asked = new Set(p[1]);               // как настоящий узел: только то, о чём спросили
        return { success: true, height: 500, bestblock: 'dd'.repeat(32),
          unspents: coins.filter(c => asked.has(`addr(${c.k.address})`))
            .map(c => ({ txid: c.txid, vout: 0, scriptPubKey: hex.encode(c.k.script), amount: c.amount, height: 100 })) };
      }
      if (m === 'gettxout') { const c = coins.find(x => x.txid === p[0]); return c ? { value: c.amount, scriptPubKey: { hex: hex.encode(c.k.script) } } : null; }
      throw new Error('лишний вызов: ' + m);
    };
    const seen = await w8.scan(node);
    say(seen.window >= 200 && seen.utxos.length === 2, 'обход нашёл монету на адресе №120 (окно расширилось само)', `окно ${seen.window}, монет ${seen.utxos.length}`);
    let far = null;
    try { far = await w8.prepareSend({ rpc: node, toAddress: DEST, amount: '0.6', feeRate: 3 }); } catch (e) { far = { code: e.code, message: e.message }; }
    say(far && far.sent === '60000000', 'R8-8: монета за сотым адресом НЕ запрещает переводы — она тратится как своя',
        far && (far.code ? `${far.code}: ${far.message}` : `отправлено ${far.sent}`));

    // R8-9. После сотого перевода индекс сдачи обязан остаться ВНУТРИ окна обхода.
    // Раньше он становился равен 100 — первому адресу ЗА окном: обход его не видел,
    // и баланс показывал ноль, как только прежняя сдача была потрачена.
    const coin0 = { txid: 'b1'.repeat(32), vout: 0, amount: 1_000_000n, script: recv(0).script, address: recv(0).address, path: recv(0).path };
    const allUsed = Array.from({ length: 100 }, (_, i) => i);
    const p100 = await w8.prepareSend({ utxos: [coin0], toAddress: DEST, amount: '0.005', feeRate: 3, avoidChange: allUsed });
    say(Number.isInteger(p100.changeIndex) && p100.changeIndex < 100,
        'R8-9: после сотни переводов сдача остаётся в окне обхода, а не уходит на невидимый адрес №100', `индекс сдачи ${p100.changeIndex}`);
    say(p100.changeIndex < w8.SCAN_WINDOW && w8.knownScripts(w8.SCAN_WINDOW).has(hex.encode(chng(p100.changeIndex).script)),
        'R8-9: адрес этой сдачи входит в то окно, которое обходит баланс по умолчанию');
    // Повторно берётся адрес, на котором СЕЙЧАС нет монет.
    const onChange0 = { txid: 'b2'.repeat(32), vout: 0, amount: 2_000_000n, script: chng(0).script, address: chng(0).address, path: chng(0).path };
    const p101 = await w8.prepareSend({ utxos: [onChange0], toAddress: DEST, amount: '0.005', feeRate: 3, avoidChange: allUsed });
    say(p101.changeIndex === 1, 'R8-9: при повторе берётся адрес без монет, а не тот, где они лежат', `индекс сдачи ${p101.changeIndex}`);
    // Контроль: пока свободные индексы есть, повторов нет.
    const pFresh = await w8.prepareSend({ utxos: [coin0], toAddress: DEST, amount: '0.005', feeRate: 3, avoidChange: [0, 1, 2] });
    say(pFresh.changeIndex === 3, 'контроль: свободный индекс сдачи берётся без повторов', `индекс сдачи ${pFresh.changeIndex}`);
  }

  console.log('\n══ 12. журнал: допись после оборванной строки (заход 8) ══\n');
  {
    const { recordSent, readSent } = require('../../src/vault/wallet/embedded.js');
    const jd = fs.mkdtempSync(path.join(os.tmpdir(), 'av-j8-'));
    recordSent(jd, { txid: '11'.repeat(32), inputs: ['aa:0'] });
    // Обрыв записи: в файле остаётся начало строки без перевода строки в конце.
    fs.appendFileSync(path.join(jd, 'sent.jsonl'), '{"txid":"22222222","inputs":["bb');
    recordSent(jd, { txid: '33'.repeat(32), inputs: ['cc:0'] });
    const ids = readSent(jd).map(r => r.txid);
    say(ids.includes('33'.repeat(32)), 'R8-10: перевод, записанный ПОСЛЕ оборванной строки, из журнала не пропадает', `записей прочитано: ${ids.length}`);
    say(ids.includes('11'.repeat(32)) && ids.length === 2, 'R8-10: целые записи на месте, обрывок пропущен', ids.map(x => x.slice(0, 4)).join(','));
    fs.rmSync(jd, { recursive: true, force: true });
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
