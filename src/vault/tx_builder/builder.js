// Построитель трат из сейфа. Каждая проверка здесь — инвариант из записки № 1.
// Правило: если построитель сомневается, он отказывается, а не «чинит» молча.
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { LEVELS } = require('../policy/vault.js');
// Порог пыли берётся из ОБЩЕГО правила, а не вписывается числом: см. NEW-32.
const { dustThresholdFor, HARD } = require('../covenant/transitions.js');

// Порог пыли для taproot-выхода. Всё, что меньше, сеть считает мусором.
const DUST_P2TR = 330n;

// Больше денег в биткоине не существует. Любая сумма выше — заведомо мусор
// на входе, а не законная операция.
const MAX_MONEY = 21_000_000n * 100_000_000n;

class BuildError extends Error {
  constructor(code, message) { super(message); this.name = 'BuildError'; this.code = code; }
}

// Приведение к сатоши. Всё, что не приводится, — отказ с понятным кодом,
// а не падение где-то в глубине библиотеки.
// Найдено фаззингом: null, строка «ALL» вместо «all» и суммы больше
// вместимости uint64 роняли построитель вместо штатного отказа.
function toSats(v, what) {
  if (typeof v === 'bigint') { /* ok */ }
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new BuildError('BAD_NUMBER', `${what}: не целое число в безопасном диапазоне`);
    v = BigInt(v);
  }
  else if (typeof v === 'string' && /^\d+$/.test(v)) v = BigInt(v);
  else throw new BuildError('BAD_NUMBER', `${what}: ожидалось целое число, получено ${v === null ? 'null' : typeof v}`);
  if (v < 0n)          throw new BuildError('BAD_NUMBER', `${what}: отрицательное значение`);
  if (v > MAX_MONEY)   throw new BuildError('BAD_NUMBER', `${what}: больше, чем существует биткоинов`);
  return v;
}

const PATHS = {
  normal:    { leaf:'leafNormal',    keys:['main','pult'], csv:null, seq:0xfffffffd },
  solo:      { leaf:'leafSolo',      keys:['main'],        csv:'N',  seq:null },
  recovery:  { leaf:'leafRecovery',  keys:['recovery'],    csv:'M',  seq:null },
  presigned: { leaf:'leafPresigned', keys:['burn'],        csv:null, seq:0xfffffffd },
};

// ПОТОЛКИ — ИЗ ОБЩЕГО ПРАВИЛА, а не второй копией тех же чисел.
// Здесь стояли свои 100_000n и 500n — численно равные HARD.MAX_FEE_SATS и
// HARD.MAX_FEE_BPS, но НЕЗАВИСИМЫЕ от них. Класс «избыточность» из аудита
// Класс «одно правило, два места»: пока числа совпадают, всё хорошо; ужесточи инвариант в transitions.js —
// и этот построитель молча останется мягче, причём он экспортируется пакетом
// наружу. Одно правило — один источник.
const DEFAULT_LIMITS = {
  maxFeeSats: HARD.MAX_FEE_SATS,     // абсолютный потолок комиссии майнеру
  maxFeeShareBps: HARD.MAX_FEE_BPS,  // и не более 5 % от тратимой суммы
};

// ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-04). Это построитель ПРЕДЫДУЩЕГО поколения (до
// ковенанта); production-путь сейфа его не вызывает, но он экспортируется
// пакетом, и внешний интегратор мог получить из него транзакцию со СНЯТЫМИ
// потолками: `limits` приходил аргументом. Ровно это запрещено находкой H-03
// аудита REPORT_15 («границы комиссии — hard invariant, снаружи их не
// переопределить»), и в ковенантном пути параметра `limits` поэтому нет.
// Здесь параметр остаётся ради совместимости, но теперь он может только
// УЖЕСТОЧИТЬ: потолок берётся как минимум из переданного и жёсткого.
function tightenLimits(limits) {
  const l = limits && typeof limits === 'object' ? limits : {};
  const pick = (v, hard) => {
    if (v === undefined || v === null) return hard;
    let x;
    try { x = toSats(v, 'потолок комиссии'); } catch { return hard; }
    return x < hard ? x : hard;
  };
  return { maxFeeSats: pick(l.maxFeeSats, DEFAULT_LIMITS.maxFeeSats),
           maxFeeShareBps: pick(l.maxFeeShareBps, DEFAULT_LIMITS.maxFeeShareBps) };
}

function buildSpend({
  vault, level, path, utxo, toAddress, sendAmount, feeSats,
  network, keys, limits = DEFAULT_LIMITS, levels = LEVELS,
}) {
  limits = tightenLimits(limits);      // P-04: снаружи можно только ужесточить
  if (!utxo || typeof utxo !== 'object')
    throw new BuildError('BAD_UTXO', 'не передан UTXO');
  if (!Number.isInteger(utxo.vout) || utxo.vout < 0)
    throw new BuildError('BAD_UTXO', 'номер выхода UTXO должен быть целым неотрицательным');
  if (typeof utxo.txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(utxo.txid))
    throw new BuildError('BAD_UTXO', 'txid должен быть 64 шестнадцатеричными символами');

  const spec = PATHS[path];
  if (!spec) throw new BuildError('UNKNOWN_PATH', `неизвестный путь расхода: ${path}`);
  const lvl = levels[level];
  if (!lvl) throw new BuildError('UNKNOWN_LEVEL', `неизвестный уровень: ${level}`);

  // ── Приведение и проверка чисел до всякой работы ──
  const total = toSats(utxo && utxo.amount, 'сумма UTXO');
  const fee   = toSats(feeSats, 'комиссия');
  let send;
  if (typeof sendAmount === 'string') {
    if (sendAmount !== 'all')
      throw new BuildError('BAD_AMOUNT', `сумма перевода: допустима только строка «all», получено «${sendAmount}»`);
    send = null;                       // посчитаем после проверки комиссии
  } else {
    send = toSats(sendAmount, 'сумма перевода');
  }

  // ── И-4. Получатель должен принадлежать той же сети ──
  // Транзакция, собранная для одной сети, не должна уходить в другую.
  let outScript;
  try {
    outScript = btc.OutScript.encode(btc.Address(network).decode(toAddress));
  } catch {
    throw new BuildError('WRONG_NETWORK', `адрес получателя не разбирается в этой сети: ${toAddress}`);
  }
  if (btc.Address(network).encode(btc.OutScript.decode(outScript)) !== toAddress) {
    throw new BuildError('WRONG_NETWORK', 'адрес получателя не совпадает после обратной сборки');
  }

  // ── И-2. Зрелость таймлока ──
  // Сеть всё равно отвергнет незрелую трату, но пусть отказ будет понятным
  // и до подписи, а не после публикации.
  let sequence = spec.seq;
  if (spec.csv) {
    const need = lvl[spec.csv];
    if (!Number.isInteger(utxo.confirmations) || utxo.confirmations < 0)
      throw new BuildError('NO_CONFIRMATIONS',
        'число подтверждений UTXO должно быть целым неотрицательным');
    if (utxo.confirmations < need)
      throw new BuildError('IMMATURE',
        `путь «${path}» доступен через ${need} блоков, сейчас подтверждений ${utxo.confirmations}`);
    sequence = need;
  }

  // ── И-7. Потолок комиссии майнеру ──
  if (fee <= 0n) throw new BuildError('BAD_FEE', 'комиссия должна быть положительной');
  if (fee > limits.maxFeeSats)
    throw new BuildError('FEE_TOO_HIGH',
      `комиссия ${fee} превышает абсолютный потолок ${limits.maxFeeSats}`);
  if (fee * 10000n > total * limits.maxFeeShareBps)
    throw new BuildError('FEE_TOO_HIGH',
      `комиссия ${fee} превышает ${Number(limits.maxFeeShareBps)/100}% от суммы ${total}`);

  // ── И-10. Баланс входов и выходов ──
  if (send === null) send = total - fee;
  if (send <= 0n) throw new BuildError('BAD_AMOUNT', 'сумма перевода должна быть положительной');
  const change = total - send - fee;
  if (change < 0n)
    throw new BuildError('INSUFFICIENT', `не хватает: есть ${total}, нужно ${send + fee}`);

  const tx = new btc.Transaction({ allowUnknownOutputs:true, allowLegacyWitnessUtxo:true });
  tx.addInput({ txid: hex.decode(utxo.txid), index: utxo.vout,
                witnessUtxo: { script: vault.p.script, amount: total }, sequence });
  tx.addOutput({ script: outScript, amount: send });

  // ── И-6. Сдача возвращается только на адрес сейфа ──
  // Классическая кража: подменить адрес сдачи на свой.
  if (change > 0n) {
    // Порог пыли — ПО СЕТИ. Вписанное 330 — биткоиновая величина для taproot;
    // Litecoin держит dustRelayFee вдесятеро выше, и настоящий порог там 3300.
    // Сдача в 1000 сат собиралась бы успешно, а литкоиновый узел отверг бы всю
    // транзакцию как пыль — тот же класс, что NEW-32 у разгона сторожа.
    const dustChange = dustThresholdFor(vault.p.script, network);
    if (change < dustChange)
      throw new BuildError('DUST_CHANGE',
        `сдача ${change} ниже порога пыли ${dustChange}: отправляйте всю сумму или уменьшите перевод`);
    tx.addOutput({ script: vault.p.script, amount: change });
  }

  // Пересчёт постфактум: доверяем не намерению, а собранной транзакции.
  let outSum = 0n, changeOuts = 0;
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    outSum += o.amount;
    if (hex.encode(o.script) === hex.encode(vault.p.script)) changeOuts++;
  }
  if (outSum + fee !== total)
    throw new BuildError('UNBALANCED', `выходы ${outSum} + комиссия ${fee} != входы ${total}`);
  if (changeOuts > 1)
    throw new BuildError('MULTIPLE_CHANGE', `выходов сдачи ${changeOuts}, допустим один`);

  // ── Подпись ──
  const script = vault.scripts[spec.leaf];
  const cb = btc.TaprootControlBlock.encode(
    vault.p.tapLeafScript.find(x => hex.encode(x[1].slice(0,-1)) === hex.encode(script))[0]);
  const msg = tx.preimageWitnessV1(0, [vault.p.script], btc.SigHash.DEFAULT, [total], undefined, script, 0xc0);
  const sigs = spec.keys.map(name => {
    const k = keys[name];
    if (!k) throw new BuildError('NO_KEY', `для пути «${path}» нужен ключ «${name}», он не передан`);
    return schnorr.sign(msg, k.priv, sha256(Uint8Array.from([...msg, ...k.priv])));
  });
  // Свидетель в обратном порядке: вершина стека потребляется первой.
  tx.updateInput(0, { finalScriptWitness: [...sigs.slice().reverse(), script, cb] });

  return { hex: hex.encode(tx.extract()), fee, send, change, sequence, vsize: tx.vsize };
}

module.exports = { buildSpend, BuildError, DEFAULT_LIMITS, DUST_P2TR, MAX_MONEY, PATHS, toSats, tightenLimits };
