// РАУНД 4, находка R4-06: разгон отмены у АРХИВНОГО bundle.
//
// R-4 (REPORT_24) даёт обещание: любой bundle, который модуль когда-либо
// записал на живой сети, обслуживается любой более новой версией кода.
// Проверялось это только для чтения (legacy_bundles.test.js: загрузка, ядро,
// восстановление). Разгон отмены не проверялся — и там обещание нарушалось:
// `buildBump` собирал якорь по СЕГОДНЯШНЕЙ карточке сети, а не по виду якоря
// ИЗ BUNDLE. Для архива signet (якорь P2A, до U-8) карточка сегодня говорит
// «ключевой», ключа якоря в том bundle нет — `anchorFor` отказывал
// (NO_ANCHOR_KEY), и CPFP у старого сейфа был невозможен ровно в том случае,
// для которого он существует: отмена подписана с фиксированной комиссией,
// сеть подорожала, окно N идёт.
//
// Тест офлайн: `buildBump` — чистая сборка, узел не нужен; второй блок гоняет
// `watchOnce` на узле-макете, чтобы проверить и саму передачу вида якоря.

require('../finish.js');
const fs = require('fs'), path = require('path');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { randomBytes } = require('crypto');
const { buildBump, watchOnce } = require('../../src/vault/watcher/watcher.js');
const { anchorKindOf } = require('../../src/vault/covenant/lifecycle.js');
const { anchorFor } = require('../../src/vault/covenant/transitions.js');

const ARCHIVE = [
  { file: 'docs/signet_rehearsal/bundle.json', note: 'Bitcoin signet, якорь P2A (до U-8)', kind: 'p2a' },
  { file: 'docs/ltc_testnet4_rehearsal/bundle.json', note: 'Litecoin testnet4, ключевой якорь', kind: 'p2wsh-key' },
];

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const feeSrc = () => { const priv = Uint8Array.from(randomBytes(32));
  return { txid: 'cd'.repeat(32), vout: 0, amount: 200_000n, priv, anchorPriv: priv }; };

(async () => {
  for (const a of ARCHIVE) {
    const b = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', a.file), 'utf8'));
    console.log(`── ${a.note} ──`);
    const L = b.presigned.chain.levels[0];
    const anchorPub = b.keys.anchor ? hex.decode(b.keys.anchor) : null;
    const kind = anchorKindOf(b);
    say(kind === a.kind, `вид якоря из bundle: ${kind}`, `в карточке сети сейчас: ${require('../../src/vault/network_rules/networks.js').NETWORKS[b.netKey].anchor}`);

    // Главное, независимо от ключей: спецификация якоря, собранная по виду ИЗ
    // BUNDLE, обязана побайтово совпасть с тем якорным выходом, который в этой
    // отмене реально записан. По карточке сети это не так.
    const spec = anchorFor(b.netKey, anchorPub, kind);
    const cancelTx = btc.Transaction.fromRaw(hex.decode(L.cancel.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    const anchorOut = cancelTx.getOutput(L.cancel.anchorVout);
    say(hex.encode(anchorOut.script) === hex.encode(spec.script) && String(anchorOut.amount) === String(spec.value),
        'R4-06: якорь по виду из bundle совпадает с якорным выходом отмены',
        `${spec.kind}, ${spec.value} сат`);

    if (spec.keyed) {
      // Ключевой якорь: собрать ребёнка можно только НАСТОЯЩИМ ключом якоря
      // (в архив он не попадает). Значит проверяем, что дело осталось ровно за
      // ключом — вид якоря разрешён верно.
      let e = null;
      try { buildBump({ netKey: b.netKey, L, feeSource: feeSrc(), bumpFeeSats: 20_000n, anchorPub, anchorKind: kind }); } catch (x) { e = x; }
      say(e && e.code === 'WRONG_ANCHOR_KEY', 'ключевой якорь: сборка упирается только в ключ сторожа', e ? `${e.code}` : 'собрался без ключа!');
    } else {
      let bump = null, err = null;
      try { bump = buildBump({ netKey: b.netKey, L, feeSource: feeSrc(), bumpFeeSats: 20_000n, anchorPub, anchorKind: kind }); }
      catch (e) { err = e; }
      say(!!bump, 'R4-06: разгон отмены собирается для архивного bundle', err ? `${err.code}: ${err.message}` : `${bump.raw.length / 2} байт`);
      if (bump) {
        const child = btc.Transaction.fromRaw(hex.decode(bump.raw), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
        const i0 = child.getInput(0);
        say(hex.encode(i0.txid) === L.cancel.txid && i0.index === L.cancel.anchorVout,
            'ребёнок тратит якорный выход отмены', `${L.cancel.txid.slice(0, 12)}…:${L.cancel.anchorVout}`);
      }
      // И то же самое БЕЗ вида якоря — как было до исправления.
      let old = null, oldErr = null;
      try { old = buildBump({ netKey: b.netKey, L, feeSource: feeSrc(), bumpFeeSats: 20_000n, anchorPub }); }
      catch (e) { oldErr = e; }
      say(!old && !!oldErr, 'без вида якоря из bundle разгон невозможен — это и была находка',
          oldErr ? `${oldErr.code}: ${oldErr.message}` : 'собрался!');
    }
  }

  // Полный путь: watchOnce обязан ПЕРЕДАТЬ вид якоря в разгон.
  console.log('── watchOnce на узле-макете (архив signet) ──');
  {
    const b = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', ARCHIVE[0].file), 'utf8'));
    const L = b.presigned.chain.levels[0];
    const sent = [];
    const rpc = async (m, p = []) => {
      if (m === 'help') return 'help: unknown command: submitpackage';
      if (m === 'getmempoolentry') throw new Error('Transaction not in mempool');
      if (m === 'gettxout') {
        // Уровень 0 анволен: выход UNVAULT существует, всё остальное — нет.
        if (p[0] === L.transition.txid && p[1] === 0) return { confirmations: 2, value: Number(L.transition.carried) / 1e8 };
        return null;
      }
      if (m === 'sendrawtransaction') { sent.push(p[0]); return btc.Transaction.fromRaw(hex.decode(p[0]), { allowUnknownOutputs: true, allowLegacyWitnessUtxo: true }).id; }
      throw new Error(`узел-макет не знает ${m}`);
    };
    const r = await watchOnce({ rpc, bundle: b, notes: {}, feeSource: feeSrc(), bumpFeeSats: 20_000n,
                               ownerKeys: { main: b.keys.main, pult: b.keys.pult, revault: b.keys.revault } });
    const row = r.report.find(x => x.level === 0);
    say(row.action === 'cancel-published' && row.cancelTxid === L.cancel.txid,
        'отмена опубликована', JSON.stringify({ action: row.action, bumpTxid: row.bumpTxid, bumpError: row.bumpError }));
    say(!!row.bumpTxid && !row.bumpError, 'R4-06: разгон ушёл вместе с отменой, а не «bumpError»',
        row.bumpError || `${sent.length} транзакции отправлено`);
    say(sent.length === 2, 'узел получил обе транзакции: отмену и ребёнка', `${sent.length}`);
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
