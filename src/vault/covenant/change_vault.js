// B-12: сдача при частичной трате уходит в НОВЫЙ ХОЛОДНЫЙ СЕЙФ, а не обратно
// в UNVAULT.
//
// Проблема (REPORT_15, B-12; audit-poc/poc11_change.js). buildUnvaultSpend
// возвращает сдачу на адрес UNVAULT. Это горячее состояние: у него заново идёт
// отсчёт CSV, но предподписанной отмены для нового outpoint'а НЕТ — цепочка
// отмен привязана к другим outpoint'ам. Сдача остаётся без защиты до тех пор,
// пока её не вытянут ключами main+pult через N блоков.
//
// Решение (audit-poc/d1_change_vault.js, доказано на узле). txid segwit-
// транзакции не зависит от свидетеля, значит outpoint сдачи известен ДО
// подписания. Под него заранее создаётся новый сейф со своей предподписанной
// цепочкой — штатным createVault, — и только потом трата подписывается и
// публикуется. Сдача попадает в VAULT нового сейфа: под ту же защиту, что и
// первичный депозит.
//
// Порядок неслучайный:
//   1. собрать НЕПОДПИСАННУЮ трату: получатель + сдача на адрес нового VAULT;
//   2. createVault для нового сейфа с fund() = «вот этот outpoint» — bundle
//      записан, проверен, READY;
//   3. только теперь подписать трату ключами main+pult и отдать байты.
// Падение между 2 и 3 безопасно: старый UNVAULT тратится как раньше, новый
// bundle просто никогда не получит пополнения (адрес одноразовый, повторно
// он не используется).

const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { parseTx } = require('../tx_parser/parse.js');
const { toSats, checkFee, checkOutpoint, dustThresholdFor, anchorFor, checkPresignFeeRate, TxError } =
  require('./transitions.js');
const { parseLeaf } = require('../tx_parser/parse.js');
const S = require('./spend.js');
const { createVault, VaultInvalid } = require('./lifecycle.js');
const { NETWORKS } = require('../network_rules/networks.js');

class ChangeError extends Error {
  constructor(code, msg) { super(msg); this.name = 'ChangeError'; this.code = code; }
}

// Неподписанная трата из UNVAULT по пути normal: получатель + сдача на VAULT
// нового сейфа. Возвращает транзакцию, предсказанный txid и outpoint сдачи.
function prepareChangeSpend({ unvaultState, utxo, toAddress, sendAmount, feeSats, changeVaultAddress, network }) {
  checkOutpoint(utxo);
  // У нынешнего вида ключи на каждый сейф и уровень свои, и собрать такой сейф под сдачу здесь не из чего.
  noChangeFor(unvaultState);
  const total = toSats(utxo.amount, 'сумма UNVAULT UTXO');
  const fee = toSats(feeSats, 'комиссия');
  checkFee(fee, total);
  const send = toSats(sendAmount, 'сумма перевода');
  if (send <= 0n) throw new TxError('BAD_AMOUNT', 'сумма перевода должна быть положительной');

  const decode = a => {
    let s;
    try { s = btc.OutScript.encode(btc.Address(network).decode(a)); }
    catch { throw new TxError('WRONG_NETWORK', `адрес не разбирается в этой сети: ${a}`); }
    if (btc.Address(network).encode(btc.OutScript.decode(s)) !== a)
      throw new TxError('WRONG_NETWORK', 'адрес не совпал после обратной сборки');
    return s;
  };
  const outScript = decode(toAddress), changeScript = decode(changeVaultAddress);
  if (hex.encode(changeScript) === hex.encode(unvaultState.p.script))
    throw new ChangeError('CHANGE_TO_UNVAULT', 'сдача на адрес UNVAULT — это и есть B-12; нужен новый сейф');

  const csv = S.csvOf(unvaultState, 'normal');
  if (!Number.isInteger(utxo.confirmations) || utxo.confirmations < 0)
    throw new TxError('NO_CONFIRMATIONS', 'нужно целое неотрицательное число подтверждений UNVAULT UTXO');
  if (utxo.confirmations < csv)
    throw new TxError('IMMATURE', `путь «normal» доступен через ${csv} блоков, сейчас подтверждений ${utxo.confirmations}`);

  // НАХОДКА U-4 (REPORT_23). Bundle нового сейфа привязан к txid этой траты.
  // Если трата застрянет по комиссии, переподписать её с другой комиссией
  // НЕЛЬЗЯ: новый txid = мёртвый bundle и сдача на адресе без пути наружу.
  // Единственный способ поднять комиссию, не меняя txid, — CPFP. Поэтому у
  // траты есть якорь, как у всех транзакций, которые нельзя переподписывать.
  // R4-06: вид якоря — как во всех остальных местах, из состояния, а не только
  // из карточки сети (у восстановленного из ядра UNVAULT он задан явно).
  const anchorSpec = anchorFor(unvaultState.netKey, unvaultState.anchorPub || null, unvaultState.anchorKind || null);
  const anchor = anchorSpec ? anchorSpec.value : 0n;
  const change = total - send - fee - anchor;
  if (change <= 0n)
    throw new ChangeError('NO_CHANGE',
      `сдачи нет (есть ${total}, уходит ${send + fee}); для полной траты используйте buildUnvaultSpend`);
  const dustDest = dustThresholdFor(outScript, unvaultState.netKey);
  if (send < dustDest) throw new TxError('DUST_DESTINATION', `перевод ${send} ниже порога пыли ${dustDest}`);
  const dustChange = dustThresholdFor(changeScript, unvaultState.netKey);
  if (change < dustChange) throw new TxError('DUST_CHANGE', `сдача ${change} ниже порога пыли ${dustChange}`);

  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({
    txid: hex.decode(utxo.txid), index: utxo.vout,
    witnessUtxo: { script: unvaultState.p.script, amount: total },
    sequence: S.sequenceOf(unvaultState, 'normal'),
  });
  tx.addOutput({ script: outScript, amount: send });
  tx.addOutput({ script: changeScript, amount: change });
  const CHANGE_VOUT = 1;
  const anchorVout = anchorSpec ? 2 : null;
  if (anchorSpec) tx.addOutput({ script: anchorSpec.script, amount: anchorSpec.value });

  return { tx, txid: tx.id, send, change, fee, total, anchor, anchorVout,
           changeOutpoint: { txid: tx.id, vout: CHANGE_VOUT, amount: change } };
}

// Полный цикл: новый сейф под сдачу → подпись траты. Возвращает подписанную
// трату (НЕ публикует) и результат createVault для нового сейфа.
//
// newVault — параметры createVault нового сейфа без fund (dir, netKey, level,
// mainPub, pultPub, revault, signers, chainDepth, feeSats, cancelFee, …).
// ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-10). Ключи владельца ТРАТИМОГО сейфа читаются из
// БАЙТОВ его листьев: leafA даёт main и pult, leafB — revault (§11: истина в
// байтах, не в параметрах). Сдача обязана уйти в сейф под теми же ключами:
// иначе владелец СВОЕЙ ЖЕ подписью main+pult отправляет сдачу в сейф, который
// откроется чужим revault. Проверить это глазами нельзя — адрес нового VAULT
// выглядит как случайный taproot-адрес. Раньше не сверялось ничего: совпадение
// сети, outpoint сдачи и то, что выход ведёт в новый VAULT, — но не ЧЕЙ он.
function ownerKeysOfUnvault(unvaultState) {
  const a = parseLeaf(unvaultState.scripts.leafA);      // <N> CSV VERIFY <main> CHECKSIGVERIFY <pult> CHECKSIG
  const b = parseLeaf(unvaultState.scripts.leafB);      // <revault> CHECKSIG
  if (a.shape !== 'CSV_2KEY' || b.shape !== 'KEY')
    throw new ChangeError('UNVAULT_SHAPE', 'форма листьев тратимого UNVAULT не та, что ожидается');
  return { main: a.keys[0], pult: a.keys[1], revault: b.keys[0] };
}

// createVaultFn — только для проверяемости второго рубежа (P-10). По умолчанию
// это настоящий createVault; тест подставляет «лгущую» фабрику, возвращающую
// bundle не с теми ключами, которые просили, — иначе ветку второго рубежа
// невозможно ни исполнить, ни убить мутантом (первый рубеж отсекает раньше).
// Из нынешнего вида сейфа (P2WSH) выводится вся сумма: сдача осталась бы под ключами, которые вывод уже показал сети.
function noChangeFor(state) {
  if (S.isWsh(state)) throw new ChangeError('KIND_UNSUPPORTED', 'из этого сейфа выводится вся сумма сразу, сдачу оставить нельзя');
}
async function spendWithChangeVault({ unvaultState, utxo, toAddress, sendAmount, feeSats, keys, network, newVault,
                                      allowKeyRotation = false, allowNoCancelChain = false,
                                      createVaultFn = createVault }) {
  if (!newVault || !newVault.dir) throw new ChangeError('NO_NEW_VAULT', 'нужны параметры нового сейфа');
  noChangeFor(unvaultState);
  if (newVault.netKey && newVault.netKey !== unvaultState.netKey)
    throw new ChangeError('NETWORK_MISMATCH', 'новый сейф обязан быть в той же сети, что и тратимый');
  // КЛЮЧИ ДЛЯ ПОДПИСИ ПРОВЕРЯЮТСЯ ДО СОЗДАНИЯ СЕЙФА, А НЕ ПОСЛЕ.
  // Проверка стояла только в момент подписи — то есть ПОСЛЕ того, как новый сейф
  // уже записан на диск и подписанты уничтожены. Забытый ПУЛЬТ или опечатка в
  // `keys` оставляли на диске READY-сейф, привязанный к outpoint'у, которого
  // никогда не будет: сторож и реестр ждали бы его вечно. Денег это не теряет
  // (старый UNVAULT тратится как раньше — см. шапку файла), но каталог-сирота и
  // путаница не нужны, а проверка стоит одну строку.
  {
    const need = unvaultState.paths && unvaultState.paths.normal ? unvaultState.paths.normal.keys : [];
    for (const name of need) {
      const k = keys && keys[name];
      if (!k || !k.priv)
        throw new TxError('NO_KEY',
          `для пути «normal» нужен ключ «${name}» — проверено ДО создания сейфа, чтобы не оставлять каталог-сироту`);
    }
  }

  // СДАЧА НЕ ИМЕЕТ ПРАВА МОЛЧА УЕХАТЬ В СЕЙФ БЕЗ ОТМЕН.
  // Весь смысл этого пути (B-12) — увести сдачу в сейф СО СВОЕЙ предподписанной
  // цепочкой отмен. Но `newVault` приходит от вызывающего, а P-10 объявил этот
  // источник недоверенным, и `chainDepth` проходил насквозь: не передал —
  // createVault берёт значение по умолчанию 0, цепочки нет вовсе, и сторож у
  // такого сейфа может только ПРЕДУПРЕДИТЬ, но не отменить вывод. Молчаливое
  // значение по умолчанию здесь — потеря защиты, поэтому глубина требуется явно.
  // Осознанный отказ от цепочки возможен, но словами: allowNoCancelChain.
  if (!allowNoCancelChain) {
    const depth = newVault.chainDepth;
    if (!Number.isInteger(depth) || depth < 1)
      throw new ChangeError('NO_CANCEL_CHAIN',
        `новый сейф для сдачи запрошен с глубиной цепочки отмен ${depth === undefined ? '(не задана)' : depth}: ` +
        'сдача уехала бы в сейф, который сторож не сможет защитить, а только предупредить. ' +
        'Задайте chainDepth ≥ 1 или подтвердите отказ от цепочки явно (allowNoCancelChain)');
  }
  // P-10, первый рубеж: сверяем ДО createVault, чтобы не писать на диск сейф,
  // который всё равно будет отвергнут.
  const mineKeys = ownerKeysOfUnvault(unvaultState);
  if (!allowKeyRotation) {
    const { hex: H } = require('@scure/base');
    const asked = {
      main: newVault.mainPub ? H.encode(newVault.mainPub) : null,
      pult: newVault.pultPub ? H.encode(newVault.pultPub) : null,
      revault: newVault.revault && newVault.revault.pub ? H.encode(newVault.revault.pub) : null,
    };
    const diff = Object.keys(mineKeys).filter(k => asked[k] && asked[k] !== mineKeys[k]);
    if (diff.length)
      throw new ChangeError('OWNER_KEYS_CHANGED',
        `новый сейф под другими ключами владельца (${diff.join(', ')}): сдача ушла бы в сейф, который ими и откроется. ` +
        `Если смена ключей намеренная — allowKeyRotation: true`);
    const oldAnchor = unvaultState.anchorPub ? H.encode(unvaultState.anchorPub) : null;
    const newAnchor = newVault.anchorPub ? H.encode(newVault.anchorPub) : null;
    if (oldAnchor && newAnchor && oldAnchor !== newAnchor)
      throw new ChangeError('ANCHOR_KEY_CHANGED',
        'у нового сейфа другой ключ якоря: сторож владельца не сможет разгонять его отмены (allowKeyRotation: true — если намеренно)');
  }
  if (!network) network = NETWORKS[unvaultState.netKey];

  let prepared = null;
  // fund() получает адрес нового VAULT и возвращает outpoint сдачи. Байтов
  // пополнения нет: пополнением станет сама трата, подписанная ПОЗЖЕ.
  const fund = async (vaultAddress) => {
    prepared = prepareChangeSpend({ unvaultState, utxo, toAddress, sendAmount, feeSats,
                                    changeVaultAddress: vaultAddress, network });
    return { ...prepared.changeOutpoint, raw: null };
  };
  const created = await createVaultFn({ ...newVault, netKey: unvaultState.netKey, fund });
  if (!prepared) throw new ChangeError('FUND_NOT_CALLED', 'createVault не запросил пополнение');

  // Бандл нового сейфа привязан к предсказанному outpoint'у. Сверяем ДО подписи.
  if (created.bundle.funding.txid !== prepared.txid || created.bundle.funding.vout !== 1)
    throw new ChangeError('OUTPOINT_MISMATCH', 'bundle нового сейфа привязан не к outpoint\'у сдачи');
  // И СУММА ТОЖЕ. Сверялись только txid и vout, а сумма входа КОММИТИТСЯ В SIGHASH
  // taproot: разойдись она с фактическим выходом сдачи — предподписанный переход
  // нового сейфа недействителен на цепи, и у сдачи не остаётся ни одного пути
  // наружу. Деньги застревают навсегда.
  // Обычная сверка суммы с байтами пополнения (FUNDING_MISMATCH в verifyBundle)
  // здесь не срабатывает: у пополнения-сдачи байтов нет вовсе (`raw: null` — трата
  // ещё не подписана в момент создания сейфа), проверка стоит под `if (b.funding.raw)`.
  // Значит это ЕДИНСТВЕННОЕ место, где сумму можно сверить, — и она сверяется.
  if (String(created.bundle.funding.amount) !== String(prepared.changeOutpoint.amount))
    throw new ChangeError('AMOUNT_MISMATCH',
      `bundle нового сейфа записал сумму пополнения ${created.bundle.funding.amount}, ` +
      `а выход сдачи несёт ${prepared.changeOutpoint.amount}: предподписанный переход был бы недействителен`);
  // P-10, второй рубеж: сверяем ФАКТИЧЕСКИЙ bundle, а не то, что просили. Между
  // просьбой и результатом стоит createVault — и он тоже внешний код.
  if (!allowKeyRotation) {
    const got = created.bundle.keys;
    const diff2 = Object.keys(mineKeys).filter(k => mineKeys[k] !== got[k]);
    if (diff2.length)
      throw new ChangeError('OWNER_KEYS_CHANGED_AFTER_CREATE',
        `bundle нового сейфа собран под другими ключами владельца (${diff2.join(', ')}), ` +
        `хотя запрошены были верные: createVault вернул не то, что просили`);
  }
  // ЭТА ПРОВЕРКА БОЛЬШЕ НЕ УСЛОВНАЯ.
  // Стояло `if (created.vault.p.script && ...)`: фабрика, не вернувшая скрипт
  // (подставленная через открытый параметр createVaultFn, другая версия модуля,
  // подменённая зависимость), ОТКЛЮЧАЛА единственную проверку того, что сдача
  // ушла в новый сейф, — и уводила всю сдачу частичной траты на свой адрес, а
  // владелец подписывал это своими ключами. Тот же класс, что P-04: защита
  // работала, только если вызывающий сам её попросил.
  if (!created.vault || !created.vault.p || !created.vault.p.script)
    throw new ChangeError('CHANGE_DEST',
      'createVault не вернул скрипт VAULT нового сейфа — проверить, куда уходит сдача, нечем; трата отменена');
  if (hex.encode(created.vault.p.script) !== hex.encode(prepared.tx.getOutput(1).script))
    throw new ChangeError('CHANGE_DEST', 'выход сдачи ведёт не в VAULT нового сейфа');

  const spec = unvaultState.paths.normal;
  const privs = spec.keys.map(name => {
    const k = keys && keys[name];
    if (!k || !k.priv) throw new TxError('NO_KEY', `для пути «normal» нужен ключ «${name}»`);
    return k.priv;
  });
  S.signInput(prepared.tx, 0, unvaultState, 'normal', prepared.total, privs);
  const raw = hex.encode(prepared.tx.extract());

  // ПОЛ СТАВКИ — И ЗДЕСЬ ТОЖЕ (U-3, четвёртое место).
  // Пол проверяется при создании сейфа, при загрузке и при восстановлении из ядра
  // — «везде одинаково», как записано в шапке U-3. У траты со сдачей его не было,
  // а именно её ПЕРЕПОДПИСАТЬ НЕЛЬЗЯ: новый txid обесточит паспорт нового сейфа,
  // и сдача окажется на адресе без пути наружу. Слишком скупая трата не
  // публикуется вовсе, а на Litecoin её не спасёт и CPFP: пакетной ретрансляции
  // там нет (docs/RELAY_RBF_DECISION.md), значит родитель ниже minrelay в мемпул
  // просто не попадёт.
  // Проверка стоит ПОСЛЕ подписи, потому что размер нужен настоящий: у
  // неподписанной транзакции его считать нельзя. Отказ здесь — это отказ ОТДАТЬ
  // байты наружу; ничего ещё не опубликовано, и деньги старого UNVAULT целы.
  {
    const vsizeReal = parseTx(raw, [prepared.total]).vsize;
    try { checkPresignFeeRate(unvaultState.netKey, prepared.fee, vsizeReal, 'трата со сдачей'); }
    catch (e) { throw new TxError(e.code || 'PRESIGN_FEE_LOW', e.message); }
  }
  const txid = prepared.tx.id;
  // Свидетель в txid не входит; если это не так — bundle нового сейфа мёртв.
  if (txid !== prepared.txid)
    throw new ChangeError('TXID_DRIFT', 'txid после подписи не совпал с предсказанным — трату публиковать нельзя');

  return {
    // ПРАВИЛО: эту транзакцию нельзя переподписывать. Застряла — разгонять
    // ребёнком через anchorVout, не менять комиссию.
    spend: { raw, txid, send: prepared.send, change: prepared.change, fee: prepared.fee, changeVout: 1,
             anchor: prepared.anchor, anchorVout: prepared.anchorVout, neverResign: true },
    vault: created,
  };
}

module.exports = { prepareChangeSpend, spendWithChangeVault, ownerKeysOfUnvault, ChangeError };
