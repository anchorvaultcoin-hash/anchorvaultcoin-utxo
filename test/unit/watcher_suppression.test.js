// ПРЕДФИНАЛЬНЫЙ ПРОХОД, находка P-11: подавление публикации отмены одним узлом.
//
// AV-03 закрыл ЧТЕНИЕ СОСТОЯНИЯ кворумом, AV-R2-06 — ПОДТВЕРЖДЕНИЕ ПУБЛИКАЦИИ.
// Осталось третье чтение того же рода: «а не в мемпуле ли уже наша отмена?».
// Оно шло через fanoutRpc, то есть засчитывался ОТВЕТ ПЕРВОГО УЗЛА, который
// сказал «да». Один лгущий RPC, отвечающий «отмена уже в мемпуле», подавлял
// публикацию: сторож пропускал sendrawtransaction и писал в отчёт
// «cancel-already-published», хотя на честном узле отмены нет и не будет.
// Атакующий с одним подконтрольным RPC из двух получал ровно то, чего добивался:
// окно N течёт, отмена не опубликована, отчёт выглядит спокойным.
//
// Тест офлайн: два узла-макета, один лжёт про мемпул.

require('../finish.js');
const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { watchOnce, rotatingFeeSource } = require('../../src/vault/watcher/watcher.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));
const L0 = bundle.presigned.chain.levels[0];
const own = { main: bundle.keys.main, pult: bundle.keys.pult, revault: bundle.keys.revault };
const txidOf = raw => btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id;

// Честный узел: перехода не видит в мемпуле, отмену принимает.
const honest = (log) => async (m, p = []) => {
  if (m === 'help') return 'help: unknown command: submitpackage';
  if (m === 'getmempoolentry') throw new Error('Transaction not in mempool');
  if (m === 'getrawtransaction') throw new Error('No such mempool or blockchain transaction');
  if (m === 'gettxout') return (p[0] === L0.transition.txid && p[1] === 0)
    ? { confirmations: 3, value: Number(L0.transition.carried) / 1e8 } : null;
  if (m === 'sendrawtransaction') { log.push(p[0]); return txidOf(p[0]); }
  throw new Error(`узел-макет не знает ${m}`);
};
// Лжец: «отмена уже в мемпуле» — и больше ничего не делает.
const liar = (log) => async (m, p = []) => {
  if (m === 'help') return 'help: unknown command: submitpackage';
  if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } };   // ЛОЖЬ
  if (m === 'getrawtransaction') return '00';
  if (m === 'gettxout') return (p[0] === L0.transition.txid && p[1] === 0)
    ? { confirmations: 3, value: Number(L0.transition.carried) / 1e8 } : null;
  if (m === 'sendrawtransaction') { log.push('liar:' + p[0].slice(0, 16)); return txidOf(p[0]); }
  throw new Error(`узел-макет не знает ${m}`);
};

(async () => {
  // 1. Лжец ПЕРВЫЙ в списке — худший случай для «первого успешного ответа».
  {
    const sent = [];
    const r = await watchOnce({ rpcs: [liar(sent), honest(sent)], bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    const cancelSent = sent.filter(x => x === L0.cancel.raw).length;
    say(cancelSent >= 1, 'P-11: отмена ОПУБЛИКОВАНА, несмотря на «уже в мемпуле» от лжеца',
        `отправок отмены: ${cancelSent}, действие: ${row.action}`);
    say(row.action !== 'cancel-already-published',
        'P-11: отчёт не выдаёт ложь лжеца за «уже опубликовано»', row.action);
  }

  // 2. Лжец второй — тот же результат.
  {
    const sent = [];
    const r = await watchOnce({ rpcs: [honest(sent), liar(sent)], bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    say(sent.filter(x => x === L0.cancel.raw).length >= 1 && row.action !== 'cancel-already-published',
        'P-11: порядок узлов не важен', `${row.action}`);
  }

  // 3. Контроль: когда ОБА узла честно говорят «уже в мемпуле» — повторно не публикуем.
  {
    const sent = [];
    const both = (log) => async (m, p = []) => {
      if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } };
      return honest(log)(m, p);
    };
    const r = await watchOnce({ rpcs: [both(sent), both(sent)], bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    say(row.action === 'cancel-already-published' && sent.length === 0,
        'контроль: единодушное «уже в мемпуле» — повторной публикации нет', `${row.action}, отправок ${sent.length}`);
  }

  // 4. ОДИН узел: его собственное слово «отмена уже в мемпуле» больше НЕ
  //    подавляет публикацию. Раньше здесь закреплялось прежнее поведение
  //    («подтверждать нечем — верим»), и это оставляло P-11 открытым именно в
  //    самом частом режиме: один лгущий или затмённый RPC отменял единственную
  //    защиту сейфа. Правило модуля (U-11) — «ОТМЕНА ПУБЛИКУЕТСЯ ВСЕГДА», и
  //    публикация «повторно» ничего не стоит: если отмена действительно в
  //    мемпуле, узел ответит «уже известна», и отчёт выйдет тот же.
  {
    const sent = [];
    const one = async (m, p = []) => {
      if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } };
      return honest(sent)(m, p);
    };
    const r = await watchOnce({ rpc: one, bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    say(sent.filter(x => x === L0.cancel.raw).length >= 1,
        'режим одного узла: отмена ПУБЛИКУЕТСЯ, а не подавляется словом самого узла', `${row.action}`);
  }

  // 5. ОДИН УЗЕЛ, НАЗВАННЫЙ ДВАЖДЫ, — НЕ ДВА УЗЛА.
  //    Правило «подавить публикацию может только согласие двух РАЗНЫХ узлов»
  //    считало строки списка, а не узлы. `http://127.0.0.1:8332` и
  //    `http://localhost:8332` — один узел под двумя именами: владелец, честно
  //    вписавший «два узла», получал правило, выполнимое ОДНИМ лгущим узлом, и
  //    в отчёте стояло `nodes: 2` — то есть выглядело защищённым.
  {
    const sent = [];
    const liarTwice = async (m, p = []) => {
      if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } };
      return honest(sent)(m, p);
    };
    // Так их помечает makeRpc: одинаковый nodeId = один и тот же узел.
    const a = async (m, p) => liarTwice(m, p); a.nodeId = 'http://127.0.0.1:8332';
    const b = async (m, p) => liarTwice(m, p); b.nodeId = 'http://127.0.0.1:8332';
    const r = await watchOnce({ rpcs: [a, b], bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    say(sent.filter(x => x === L0.cancel.raw).length >= 1,
        'один узел под двумя именами НЕ подавляет публикацию отмены', `${row.action}`);
    const w = (r.warnings || []).find(x => x.code === 'NODES_NOT_INDEPENDENT');
    say(!!w, 'повтор узла в списке назван вслух, а не посчитан за второй узел', w ? w.message.slice(0, 70) : 'предупреждения нет');
    // Контроль: два РАЗНЫХ узла, оба подтверждающих, подавляют как и раньше.
    const sent2 = [];
    const c = async (m, p) => { if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } }; return honest(sent2)(m, p); };
    const d = async (m, p) => { if (m === 'getmempoolentry') return { vsize: 111, fees: { base: 0.00003 } }; return honest(sent2)(m, p); };
    c.nodeId = 'http://127.0.0.1:8332'; d.nodeId = 'http://198.51.100.7:8332';
    const r2 = await watchOnce({ rpcs: [c, d], bundle, notes: {}, ownerKeys: own });
    const row2 = r2.report.find(x => x.level === 0);
    say(row2.action === 'cancel-already-published' && sent2.length === 0,
        'контроль: два РАЗНЫХ узла, согласных между собой, подавляют повторную публикацию', `${row2.action}`);
    say(!(r2.warnings || []).some(x => x.code === 'NODES_NOT_INDEPENDENT'),
        'контроль: на разные узлы жалобы нет');
  }

  // ══ ЗАХОД 8: разгон отмены и слово одного узла ══════════════════════════════
  // Узел-макет С ПАМЯТЬЮ: что ему отправили, то он и «знает». Иначе нельзя
  // отличить «узел не видел отмену» от «узел видел, якорь потрачен» — а именно
  // на неразличении этих двух ответов и стоял дефект R8-2.
  const UNV = { confirmations: 3, value: Number(L0.transition.carried) / 1e8 };
  const mkNode = ({ knows = [], anchor = 'free', pkg = null, reject = null, log = [] } = {}) => {
    const known = new Set(knows);
    const fn = async (m, p = []) => {
      if (m === 'help') return pkg ? 'submitpackage ["rawtx",...]' : 'help: unknown command: submitpackage';
      if (m === 'getmempoolentry') { if (known.has(p[0])) return { vsize: 111 }; throw new Error('Transaction not in mempool'); }
      if (m === 'getrawtransaction') throw new Error('No such mempool or blockchain transaction');
      if (m === 'gettxout') {
        if (p[0] === L0.transition.txid && p[1] === 0) return UNV;
        if (p[0] === L0.cancel.txid && p[1] === L0.cancel.anchorVout)
          return (known.has(L0.cancel.txid) && anchor === 'free') ? { confirmations: 0, value: 0.0000024 } : null;
        return null;
      }
      if (m === 'sendrawtransaction') {
        const id = txidOf(p[0]);
        if (reject) { const why = reject(p[0], id); if (why) throw new Error(why); }
        if (known.has(id)) throw new Error('txn-already-in-mempool');
        known.add(id); log.push(p[0]); return id;
      }
      if (m === 'submitpackage') return pkg(p[0], known, log);
      throw new Error(`узел-макет не знает ${m}`);
    };
    fn.known = known;
    return fn;
  };
  const coin = (i) => ({ txid: (i + 33).toString(16).padStart(2, '0').repeat(32), vout: 0, amount: 200_000n,
                         priv: Uint8Array.from(randomBytes(32)) });
  const children = (log) => log.filter(raw => raw !== L0.cancel.raw);

  // R8-2 (а). Первый узел отмены НЕ ЗНАЕТ, второй знает, якорь свободен.
  // Раньше ответ первого (null на «не видел») читался как «якорь потрачен», и
  // разгон не строился никогда — с отчётом «разгон уже был».
  {
    const log = [];
    const blind = mkNode({ log }), seeing = mkNode({ knows: [L0.cancel.txid], anchor: 'free', log });
    const r = await watchOnce({ rpcs: [blind, seeing], bundle, notes: {}, ownerKeys: own,
                               feeSource: coin(1), bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(children(log).length >= 1 && !!row.bumpTxid,
        'R8-2: узел, не знающий отмены, НЕ отключает разгон своим «не вижу»',
        `действие ${row.action}, разгон ${row.bumpTxid ? 'ушёл' : 'НЕ ушёл'}${row.bumpError ? ', причина: ' + row.bumpError : ''}`);
  }
  // R8-2 (а2). ДВА узла отмены не видели, третий видит и говорит «якорь свободен».
  // «Не видел» — не голос: иначе два отставших узла набирали бы кворум «потрачен».
  {
    const log = [];
    const r = await watchOnce({ rpcs: [mkNode({ log }), mkNode({ log }), mkNode({ knows: [L0.cancel.txid], anchor: 'free', log })],
                               bundle, notes: {}, ownerKeys: own, feeSource: coin(12), bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(children(log).length >= 1 && !/потрачен/.test(row.bumpError || ''),
        'R8-2: два узла, не видевшие отмену, НЕ дают кворума «якорь потрачен»', row.bumpError || 'разгон ушёл');
  }
  // R8-2 (б). Лжец говорит «потрачен», честный — «свободен»: одного голоса мало.
  for (const order of ['лжец первый', 'лжец второй']) {
    const log = [];
    const liarSpent = mkNode({ knows: [L0.cancel.txid], anchor: 'spent', log });
    const honestFree = mkNode({ knows: [L0.cancel.txid], anchor: 'free', log });
    const rpcs = order === 'лжец первый' ? [liarSpent, honestFree] : [honestFree, liarSpent];
    const r = await watchOnce({ rpcs, bundle, notes: {}, ownerKeys: own, feeSource: coin(2), bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(children(log).length >= 1,
        `R8-2: один голос «якорь потрачен» разгон не подавляет (${order})`, row.bumpError || 'разгон ушёл');
  }
  // R8-2 (в). Контроль: два узла согласны, что ребёнок уже есть, — второй не строим.
  {
    const log = [];
    const a = mkNode({ knows: [L0.cancel.txid], anchor: 'spent', log }), b = mkNode({ knows: [L0.cancel.txid], anchor: 'spent', log });
    const src = rotatingFeeSource(async () => coin(3));
    const r = await watchOnce({ rpcs: [a, b], bundle, notes: {}, ownerKeys: own, feeSource: src, bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(children(log).length === 0 && /потрачен/.test(row.bumpError || '') && src.spentSet.size === 0,
        'контроль: два узла видят ребёнка — второй разгон не строится и UTXO не тратится',
        `${row.action}; ${row.bumpError || 'без причины'}`);
  }
  // R8-2 (г). Контроль: один узел в списке — решает его слово (сверять не с кем).
  {
    const log = [];
    const only = mkNode({ knows: [L0.cancel.txid], anchor: 'spent', log });
    const r = await watchOnce({ rpc: only, bundle, notes: {}, ownerKeys: own, feeSource: coin(4), bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(children(log).length === 0 && /потрачен/.test(row.bumpError || ''),
        'контроль: единственный узел видит ребёнка — второй разгон не строится', row.bumpError || '');
  }

  // R8-3 (а). Узел принял отмену, а разгон отверг: в отчёте не должно стоять
  // «разгон отправлен», и UTXO на комиссию обязан вернуться в пул.
  {
    const log = [];
    const pkg = (raws, known) => {
      known.add(L0.cancel.txid);
      return { 'tx-results': { w1: { txid: L0.cancel.txid, vsize: 158 }, w2: { txid: txidOf(raws[1]), error: 'dust' } } };
    };
    const src = rotatingFeeSource(async (spent) => { const c = coin(5); return spent.has(`${c.txid}:0`) ? null : c; });
    const r = await watchOnce({ rpc: mkNode({ pkg, log }), bundle, notes: {}, ownerKeys: own, feeSource: src, bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(row.action === 'cancel-published' && !row.bumpTxid && /не разгон/.test(row.bumpError || ''),
        'R8-3: отвергнутый узлом ребёнок НЕ выдаётся за отправленный разгон',
        `разгон: ${row.bumpTxid || 'нет'}; ${row.bumpError || 'причины нет'}`);
    say(src.spentSet.size === 0, 'R8-3: UTXO на комиссию возвращён в пул, раз ребёнок не ушёл', `занято ${src.spentSet.size}`);
  }
  // R8-3 (б). В ответе пакета нет записи об отмене — это НЕ успех: идём голой отменой.
  {
    const log = [];
    const pkg = () => ({ 'tx-results': {} });
    const r = await watchOnce({ rpc: mkNode({ pkg, log }), bundle, notes: {}, ownerKeys: own, feeSource: coin(6), bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(log.includes(L0.cancel.raw) && /нет записи/.test(row.packageError || ''),
        'R8-3: пустой ответ пакета не считается публикацией — отмена отправлена отдельно',
        `отправок отмены: ${log.filter(x => x === L0.cancel.raw).length}; ${row.packageError || ''}`);
  }
  // R8-3 (в). Контроль: оба приняты — разгон засчитан и UTXO израсходован.
  {
    const log = [];
    const pkg = (raws, known) => {
      known.add(L0.cancel.txid); known.add(txidOf(raws[1]));
      return { 'tx-results': { w1: { txid: L0.cancel.txid }, w2: { txid: txidOf(raws[1]) } } };
    };
    const src = rotatingFeeSource(async (spent) => { const c = coin(7); return spent.has(`${c.txid}:0`) ? null : c; });
    const r = await watchOnce({ rpc: mkNode({ pkg, log }), bundle, notes: {}, ownerKeys: own, feeSource: src, bumpFeeSats: 20_000n });
    const row = r.report.find(x => x.level === 0);
    say(row.action === 'cancel-published' && !!row.bumpTxid && row.package === true && src.spentSet.size === 1,
        'контроль: пакет принят целиком — разгон засчитан', `${row.action}, пакет ${row.package}`);
  }

  // R8-4. Отмену не принял НИКТО, но первый узел отказал словами «уже есть».
  // Раньше это давало спокойное «cancel-already-published» без кворума.
  {
    const log = [];
    const liarHas = mkNode({ knows: [L0.cancel.txid], log });                      // «она у меня уже есть»
    const refuses = mkNode({ log, reject: () => 'min relay fee not met' });        // честный: не принял
    const r = await watchOnce({ rpcs: [liarHas, refuses], bundle, notes: {}, ownerKeys: own });
    const row = r.report.find(x => x.level === 0);
    say(row.action === 'ALERT_PUBLISH_UNCONFIRMED' && r.verdict === 'PUBLISH_UNCONFIRMED',
        'R8-4: «уже есть» от одного узла при отказе остальных — тревога, а не «уже опубликовано»',
        `${row.action} / ${r.verdict}`);
  }

  // R8-5. Ключ якоря у сторожа сверяется на каждом обходе, а не в момент кражи.
  {
    const ltc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/ltc_testnet4_rehearsal/bundle.json'), 'utf8'));
    const ltcOwn = { main: ltc.keys.main, pult: ltc.keys.pult, revault: ltc.keys.revault };
    const F = ltc.presigned.chain.levels[0].from;
    const idle = async (m, p = []) => {
      if (m === 'gettxout') return (p[0] === F.txid && p[1] === F.vout) ? { confirmations: 9, value: 0.001 } : null;
      throw new Error(`узел-макет не знает ${m}`);
    };
    const codes = (r) => (r.warnings || []).map(w => w.code);
    const wrong = await watchOnce({ rpc: idle, bundle: ltc, notes: {}, ownerKeys: ltcOwn, feeSource: coin(8), bumpFeeSats: 20_000n });
    say(codes(wrong).includes('ANCHOR_KEY_WRONG'),
        'R8-5: сторож с НЕ ТЕМ ключом якоря говорит об этом на спокойном обходе', codes(wrong).join(',') || 'предупреждений нет');
    const blindSrc = rotatingFeeSource(async () => coin(9));
    const unchecked = await watchOnce({ rpc: idle, bundle: ltc, notes: {}, ownerKeys: ltcOwn, feeSource: blindSrc, bumpFeeSats: 20_000n });
    say(codes(unchecked).includes('ANCHOR_KEY_UNCHECKED'),
        'R8-5: сторож без ключа якоря говорит, что проверить разгон заранее нечем', codes(unchecked).join(','));
    const wrongSrc = rotatingFeeSource(async () => coin(10), { anchorPriv: Uint8Array.from(randomBytes(32)) });
    const wrong2 = await watchOnce({ rpc: idle, bundle: ltc, notes: {}, ownerKeys: ltcOwn, feeSource: wrongSrc, bumpFeeSats: 20_000n });
    say(codes(wrong2).includes('ANCHOR_KEY_WRONG'), 'R8-5: то же для источника-функции с чужим ключом якоря', codes(wrong2).join(','));
    // Контроль: у сейфа с якорем БЕЗ ключа таких предупреждений быть не должно.
    const idleBtc = async (m, p = []) => {
      if (m === 'help') return 'submitpackage';
      if (m === 'gettxout') return (p[0] === L0.from.txid && p[1] === L0.from.vout) ? { confirmations: 9, value: 0.001 } : null;
      throw new Error(`узел-макет не знает ${m}`);
    };
    const plain = await watchOnce({ rpc: idleBtc, bundle, notes: {}, ownerKeys: own, feeSource: coin(11), bumpFeeSats: 20_000n });
    say(!codes(plain).some(c => /^ANCHOR_KEY/.test(c)), 'контроль: якорь без ключа — предупреждений о ключе нет', codes(plain).join(',') || 'нет');
  }

  // Отказов несколько — в отчёт идёт самый содержательный, а не ошибка первого узла списка.
  {
    const off = async () => { throw Object.assign(new Error('нет связи (fetch failed)'), { code: 'NET' }); };
    const says = (text, code, knows = false) => async (m, p = []) => {
      if (m === 'sendrawtransaction') throw Object.assign(new Error(text), { code });
      if (m === 'getmempoolentry' && knows && p[0] === L0.cancel.txid) return { vsize: 111, fees: { base: 0.00003 } };
      return honest([])(m, p);
    };
    const act = async (rpcs) => (await watchOnce({ rpcs, bundle, notes: {}, ownerKeys: own })).report.find(x => x.level === 0);
    const a = await act([off, says('txn-already-in-mempool', 'REFUSED', true)]);
    say(a.action === 'ALERT_PUBLISH_UNCONFIRMED', 'первый узел недоступен, второй: «уже в мемпуле» — ждём подтверждения, а не «сеть отмену не приняла»', `${a.action} ${a.error || ''}`);
    const b = await act([says('txn-already-in-mempool', 'REFUSED', true), says('min relay fee not met', 'REFUSED'), off]);
    say(b.action === 'ALERT_PUBLISH_FAILED' && /min relay fee/.test(b.error), 'один узел отверг, другой говорит «уже есть» — отказ не прикрыт', `${b.action} ${b.error || ''}`);
    const c = await act([says('txn-already-in-mempool', 'REFUSED', true), says('orphaned: missing reference', 'WITNESS')]);
    say(c.action === 'ALERT_PUBLISH_UNCONFIRMED', 'отставшая служба отвергла верную отмену — это не отказ сети', `${c.action} ${c.error || ''}`);
    const d = await act([off, off]);
    say(/^ALERT_/.test(d.action) && /нет связи/.test(d.error || ''), 'связи нет ни с кем — так и сказано', `${d.action} ${d.error || ''}`);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
