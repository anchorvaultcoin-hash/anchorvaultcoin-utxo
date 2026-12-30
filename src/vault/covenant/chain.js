// Предподписанная цепочка CANCEL (решение N-01, гибридный вариант).
//
// Проблема. Leaf B — это `revault CHECKSIG` без ограничения получателя. Значит,
// тот, кто держит ключ revault, может в любой момент окна UNVAULT увести
// средства куда угодно. А держать этот ключ должен наблюдатель, который сидит
// онлайн круглосуточно — то есть самый уязвимый компонент системы.
//
// Решение. На этапе setup заранее подписывается цепочка отмен:
//
//   VAULT₀ ──T₀──► UNVAULT ──C₀──► VAULT₁ ──T₁──► UNVAULT ──C₁──► VAULT₂ …
//
// Каждая Cᵢ возвращает средства в СЛЕДУЮЩИЙ сейф со своим эфемерным ключом,
// уничтоженным в том же setup. После этого наблюдателю не нужен ключ вообще:
// он хранит готовые байты и в нужный момент просто публикует их.
//
// Что это даёт:
//   * компрометация наблюдателя больше ничего не даёт — у него нет ключа,
//     а опубликовать отмену безвредно;
//   * ключ revault уходит в глубокий холод и не участвует в работе.
//
// Чего это НЕ даёт: Leaf B остаётся в дереве (так зафиксировано в брифе), и
// свободная трата по revault по-прежнему возможна — как аварийный вариант и
// как последний уровень цепочки. Поэтому сам ключ всё равно ценность.

const { hex } = require('@scure/base');
const K = require('./kinds.js');
const { scriptInWitness } = require('./spend.js');
const { prepareUnvaultTransition, finalizeUnvaultTransition, buildUnvaultSpend, anchorFor, checkPresignFeeRate } = require('./transitions.js');
const { parseTx } = require('../tx_parser/parse.js');
const { NETWORKS } = require('../network_rules/networks.js');

class ChainError extends Error {
  constructor(code, msg) { super(msg); this.name = 'ChainError'; this.code = code; }
}

const DEFAULT_DEPTH = 2;      // сколько отмен подготовлено заранее

// signers — массив изолированных setup-signer'ов, по одному на уровень.
// revaultKey нужен здесь и только здесь: он подписывает отмены на этапе setup,
// после чего может уйти в холод.
// У нынешнего вида сейфа (kind 'wsh') ключи у каждого уровня свои, поэтому unvaultState, revaultKey и keysHex — списки по
// уровням. У прежнего они одни на всю цепочку.
async function buildPresignedChain({
  kind = 'tr', vaultState0, unvaultState, funding, signers, revaultKey, netKey, level,
  keysHex, transitionFee = 1000n, cancelFee = 1200n, depth = DEFAULT_DEPTH,
}) {
  const net = NETWORKS[netKey];
  if (!net) throw new ChainError('UNKNOWN_NETWORK', `неизвестная сеть: ${netKey}`);
  if (signers.length !== depth + 1)
    throw new ChainError('BAD_SIGNERS',
      `для глубины ${depth} нужно ${depth + 1} setup-signer'ов, передано ${signers.length}`);
  const at = (x, i) => (Array.isArray(x) ? x[i] : x);
  for (let i = 0; i < depth; i++)
    if (!at(revaultKey, i) || !at(revaultKey, i).priv)
      throw new ChainError('NO_REVAULT', 'для предподписания отмен нужен приватный ключ revault');
  const authOf = (i) => K.authOf(kind, signers[i]), leaf = K.KINDS[kind].vaultScript;

  const levels = [];
  let vault = vaultState0;
  let utxo = { txid: funding.txid, vout: funding.vout, amount: BigInt(funding.amount) };

  for (let i = 0; i <= depth; i++) {
    // Переход VAULTᵢ → UNVAULT, подписывается эфемерным ключом уровня i.
    const U = at(unvaultState, i);
    const prepared = prepareUnvaultTransition({
      vaultState: vault, unvaultState: U, utxo, feeSats: transitionFee });
    // AV-R2-01: подписанту уходит ОПИСАНИЕ, он строит ту же транзакцию сам.
    // Если он построил другую — подпись не сойдётся с нашим sighash, и
    // finalizeUnvaultTransition её отвергнет.
    const answer = await signers[i].signTransition({
      netKey, level, ...at(keysHex, i), utxo: { txid: utxo.txid, vout: utxo.vout, amount: String(utxo.amount) },
      feeSats: String(transitionFee) });
    if (answer.sighash !== hex.encode(prepared.sighash))
      throw new ChainError('SIGNER_MISMATCH', `уровень ${i}: подписант построил другой переход (${answer.vault} → ${answer.unvault})`);
    const sig = hex.decode(answer.sig);
    const transition = finalizeUnvaultTransition({ prepared, vaultState: vault, signature: sig });
    checkPresignFeeRate(netKey, transition.fee, parseTx(transition.raw, [utxo.amount]).vsize, `переход уровня ${i}`);

    const lvl = {
      index: i,
      vault: { address: vault.p.address, script: hex.encode(vault.p.script),
               [leaf]: hex.encode(vault.scripts[leaf]), authPub: authOf(i) },
      ...(kind === 'wsh' ? { unvault: K.placeOf(U), keys: K.pick(kind, U.pubs) } : {}),
      from: { txid: utxo.txid, vout: utxo.vout, amount: String(utxo.amount) },
      transition: { raw: transition.raw, txid: transition.txid,
                    carried: String(transition.carried), fee: String(transition.fee),
                    anchor: String(transition.anchor), anchorVout: transition.anchorVout },
      cancel: null,
    };

    if (i < depth) {
      // Отмена: UNVAULT → VAULT следующего уровня. Получатель зафиксирован
      // подписью, свободы выбора у публикующего нет.
      const nextVault = K.vaultOf(kind, authOf(i + 1), netKey);
      // Якорь у отмены обязателен там, где сеть его ретранслирует: отмена
      // подписана на годы вперёд, переподписать её нечем, а окно N идёт.
      // Разгон CPFP — единственный способ поднять её комиссию (REPORT_22).
      const cancel = buildUnvaultSpend({
        unvaultState: U, path: 'cancel',
        utxo: { txid: transition.txid, vout: 0, amount: transition.carried, confirmations: 0 },
        toAddress: nextVault.p.address, sendAmount: 'all', feeSats: cancelFee,
        keys: { revault: at(revaultKey, i) }, network: net, withAnchor: anchorFor(netKey, U.anchorPub || null, U.anchorKind || null) !== null });
      checkPresignFeeRate(netKey, cancel.fee, cancel.vsize, `отмена уровня ${i}`);

      lvl.cancel = { raw: cancel.raw, txid: cancel.txid, to: nextVault.p.address,
                       amount: String(cancel.send), fee: String(cancel.fee),
                       anchor: String(cancel.anchor), anchorVout: cancel.anchorVout };
      levels.push(lvl);
      vault = nextVault;
      utxo = { txid: cancel.txid, vout: 0, amount: cancel.send };
    } else {
      levels.push(lvl);
    }
  }
  return { depth, levels };
}

// Проверка цепочки по фактическим байтам. Ничего не берётся на веру:
// каждый уровень должен ссылаться на выход предыдущего.
// unvaultScriptHex — скрипт выхода UNVAULT: один на всю цепочку или список по уровням.
function verifyChain(chain, { kind = 'tr', unvaultScriptHex, netKey, anchorPub = null, anchorKind = null }) {
  if (!chain || !Array.isArray(chain.levels) || chain.levels.length !== chain.depth + 1)
    throw new ChainError('CHAIN_SHAPE', 'структура цепочки повреждена');

  for (let i = 0; i < chain.levels.length; i++) {
    const L = chain.levels[i];
    if (L.index !== i) throw new ChainError('CHAIN_SHAPE', `уровень ${i} записан под номером ${L.index}`);
    const inAmount = BigInt(L.from.amount);
    const t = parseTx(L.transition.raw, [inAmount]);

    if (t.version !== 2) throw new ChainError('TX_VERSION', `уровень ${i}: версия перехода ${t.version}`);
    if (t.inputs[0].txid !== L.from.txid || t.inputs[0].vout !== L.from.vout)
      throw new ChainError('LINK_BROKEN', `уровень ${i}: переход подписан на другой outpoint`);
    if (t.outputs[0].script !== (Array.isArray(unvaultScriptHex) ? unvaultScriptHex[i] : unvaultScriptHex))
      throw new ChainError('DEST_MISMATCH', `уровень ${i}: переход ведёт не в UNVAULT`);
    if (scriptInWitness(kind, t.inputs[0].witness) !== L.vault[K.KINDS[kind].vaultScript])
      throw new ChainError('WITNESS_SCRIPT', `уровень ${i}: в свидетеле перехода не тот тапскрипт`);
    if (t.fee !== BigInt(L.transition.fee) || t.fee <= 0n)
      throw new ChainError('FEE_MISMATCH', `уровень ${i}: комиссия перехода не сходится`);
    if (t.outputs[0].amount !== BigInt(L.transition.carried))
      throw new ChainError('AMOUNT_MISMATCH', `уровень ${i}: перенесённая сумма не сходится`);
    // Якорь перехода: форма та же, что у отмены (B-9: метаданные обязаны совпадать с байтами).
    {
      const spec = anchorFor(netKey, anchorPub, anchorKind);
      if (spec) {
        if (t.outputs.length !== 2 || t.outputs[1].script !== hex.encode(spec.script) || t.outputs[1].amount !== spec.value)
          throw new ChainError('TRANSITION_ANCHOR', `уровень ${i}: второй выход перехода — не якорь этой сети`);
        if (L.transition.anchorVout !== 1 || BigInt(L.transition.anchor) !== spec.value)
          throw new ChainError('TRANSITION_ANCHOR', `уровень ${i}: якорь перехода записан неверно`);
      } else if (t.outputs.length !== 1)
        throw new ChainError('TRANSITION_SHAPE', `уровень ${i}: у перехода должен быть ровно один выход`);
    }

    if (i === chain.levels.length - 1) {
      if (L.cancel) throw new ChainError('CHAIN_SHAPE', 'у последнего уровня не должно быть отмены');
      continue;
    }
    if (!L.cancel) throw new ChainError('CHAIN_SHAPE', `уровень ${i}: нет предподписанной отмены`);

    const c = parseTx(L.cancel.raw, [BigInt(L.transition.carried)]);
    if (c.inputs[0].txid !== L.transition.txid || c.inputs[0].vout !== 0)
      throw new ChainError('LINK_BROKEN', `уровень ${i}: отмена подписана не на выход своего перехода`);
    if ((c.inputs[0].sequence & 0x80000000) === 0)
      throw new ChainError('CANCEL_TIMELOCK', `уровень ${i}: у отмены включён относительный таймлок`);
    // Форма отмены: выход в сейф + якорь (если сеть его ретранслирует), и ничего больше.
    const spec = anchorFor(netKey, anchorPub, anchorKind);
    if (spec) {
      if (c.outputs.length !== 2)
        throw new ChainError('CANCEL_SHAPE', `уровень ${i}: у отмены должно быть два выхода: сейф и якорь`);
      if (c.outputs[1].script !== hex.encode(spec.script) || c.outputs[1].amount !== spec.value)
        throw new ChainError('CANCEL_ANCHOR', `уровень ${i}: второй выход отмены — не якорь этой сети`);
      if (L.cancel.anchorVout !== 1 || BigInt(L.cancel.anchor) !== spec.value)
        throw new ChainError('CANCEL_ANCHOR', `уровень ${i}: якорь отмены записан неверно`);
    } else if (c.outputs.length !== 1)
      throw new ChainError('CANCEL_SHAPE', `уровень ${i}: у отмены должен быть ровно один выход`);
    if (c.fee !== BigInt(L.cancel.fee) || c.fee <= 0n)
      throw new ChainError('FEE_MISMATCH', `уровень ${i}: комиссия отмены не сходится`);

    // Отмена обязана вести в сейф следующего уровня, а не куда угодно.
    const next = chain.levels[i + 1];
    if (c.outputs[0].script !== next.vault.script)
      throw new ChainError('CANCEL_DEST', `уровень ${i}: отмена ведёт не в сейф следующего уровня`);
    // И ЗАПИСАННЫЙ АДРЕС — ТОЖЕ (R8-7). Байты отмены закреплены подписью и сверены
    // строкой выше, но рядом в файле лежит строка `cancel.to`, и именно её пульт
    // показывает человеку в колонке «Куда». Её не сверял никто: правкой файла экран
    // можно было заставить показывать любой адрес возврата. Денег это не уводит,
    // но паспорт, который врёт о том, куда вернутся деньги, — не паспорт. Тот же
    // класс, что TXID_MISMATCH и AMOUNT_MISMATCH: поле хранится — значит сверяется.
    if (L.cancel.to !== next.vault.address)
      throw new ChainError('CANCEL_TO_MISMATCH',
        `уровень ${i}: адрес возврата отмены в файле (${String(L.cancel.to).slice(0, 24)}…) не совпадает с сейфом следующего уровня`);
    if (next.from.txid !== L.cancel.txid || next.from.vout !== 0)
      throw new ChainError('LINK_BROKEN', `уровень ${i + 1}: вход не является выходом предыдущей отмены`);
    // ПРЕДФИНАЛЬНЫЙ ПРОХОД (P-13). Связность проверялась по outpoint, но НЕ по
    // сумме: `next.from.amount` ничем не сверялся с `L.cancel.amount`. Эта сумма
    // идёт входом в расчёт комиссии следующего уровня (parseTx выше), то есть
    // пересобранный и заново засуммированный bundle мог заявить завышенный вход
    // и согласованную с ним комиссию — проверка пола ставки прошла бы, а на цепи
    // переход оказался бы недофинансирован. Кражи это не даёт, но аварийный путь
    // может застрять — ровно то, от чего проверка пола и существует.
    if (BigInt(next.from.amount) !== BigInt(L.cancel.amount))
      throw new ChainError('LINK_BROKEN',
        `уровень ${i + 1}: сумма входа (${next.from.amount}) не равна сумме выхода предыдущей отмены (${L.cancel.amount})`);
    if (c.outputs[0].amount !== BigInt(L.cancel.amount))
      throw new ChainError('AMOUNT_MISMATCH', `уровень ${i}: сумма отмены не сходится`);
  }
  return true;
}

module.exports = { buildPresignedChain, verifyChain, ChainError, DEFAULT_DEPTH };
