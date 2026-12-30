// НЕСВОДИМОЕ ЯДРО BUNDLE.
//
// Блокер №1 перед майнетом: потеря bundle.json = потеря средств. Прежде чем
// решать, ГДЕ его хранить, надо понять, СКОЛЬКО данных обязательно хранить.
//
// Подписи заново не сделать: ключ setup-подписанта уничтожен. Всё остальное —
// скрипты, адреса, control block, дерево taproot, суммы — ВЫВОДИТСЯ из
// открытых ключей и параметров уровня. Здесь измеряется, сколько байт
// действительно несводимо.
//
// Запуск: ./scripts/with_regtest.sh audit-poc/e3_bundle_core.js

const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib');
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { withSetupSigners } = require('../src/vault/signer/setup_signer.js');
const { createVault } = require('../src/vault/covenant/lifecycle.js');
const { generateRevaultKey } = require('../src/vault/keys/domains.js');
const { deriveAuthKey } = require('../src/vault/keys/keys.js');
const { generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');

const NETKEY = process.env.AV_NETKEY || 'btc-regtest';
const AUTH = 'Basic ' + Buffer.from('av:avtest').toString('base64');
let id = 0;
async function rpc(m, p = [], w = false) {
  const r = await fetch(`http://127.0.0.1:${NETKEY.startsWith('ltc')?19443:18443}/` + (w ? 'wallet/av' : ''), { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const addrOf = s => s.address || (s.addresses && s.addresses[0]);

// Из подписанной транзакции достаём ТОЛЬКО то, что нельзя вывести заново:
// подписи из свидетеля. Скрипт листа и control block выводятся из ключей.
function signaturesOf(raw) {
  const t = btc.RawTx.decode(hex.decode(raw));
  const out = [];
  for (const w of t.witnesses || [])
    for (const item of w || [])
      if (item.length === 64 || item.length === 65) out.push(item);   // schnorr
  return out;
}

(async () => {
  const phrase = generateMnemonic(wordlist, 256);
  const main = deriveAuthKey(phrase, NETKEY, { index: 0 }), pult = deriveAuthKey(phrase, NETKEY, { index: 1 });
  const common = { netKey: NETKEY, level: 'TEST_FAST', mainPub: main.pub, pultPub: pult.pub,
    revault: generateRevaultKey(), mnemonics: [phrase], domainScan: { netKeys: [NETKEY], scanDepth: 2 } };
  const fund = async (addr) => {
    const t = await rpc('sendtoaddress', [addr, 0.5], true);
    const d = await rpc('getrawtransaction', [t, true]);
    const v = d.vout.findIndex(o => addrOf(o.scriptPubKey) === addr);
    return { txid: t, vout: v, amount: BigInt(Math.round(d.vout[v].value * 1e8)),
             raw: await rpc('getrawtransaction', [t]) };
  };

  console.log('сколько данных о сейфе действительно невосстановимо\n');
  console.log('глубина │ bundle │ он же gzip │ ядро (подписи+привязки) │ ядро gzip │ QR-кодов');
  console.log('────────┼────────┼────────────┼─────────────────────────┼───────────┼─────────');

  for (const depth of [1, 3, 5, 10]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-core-'));
    await withSetupSigners(depth + 1, ss => createVault({ ...common, dir, signers: ss, chainDepth: depth, fund }));
    const bundleRaw = fs.readFileSync(path.join(dir, 'bundle.json'));
    const b = JSON.parse(bundleRaw);

    // Ядро: подписи всех предподписанных транзакций + привязки, которые задают,
    // ЧТО именно подписано (outpoint и сумма первого входа цепочки).
    const sigs = [];
    const collect = raw => { for (const s of signaturesOf(raw)) sigs.push(hex.encode(s)); };
    if (b.presigned && b.presigned.unvault) collect(b.presigned.unvault.raw);
    for (const L of (b.presigned && b.presigned.chain ? b.presigned.chain.levels : [])) {
      if (L.transition) collect(L.transition.raw);
      if (L.cancel) collect(L.cancel.raw);
    }
    const core = {
      v: 1, net: b.netKey || NETKEY, level: b.level, depth,
      // Ключи — открытые, их и так знает владелец, но кладём для самопроверки.
      keys: b.keys,
      // Привязка к деньгам: что именно потрачено первой транзакцией.
      anchorPoint: b.presigned && b.presigned.unvault
        ? { txid: b.presigned.unvault.txid, amount: String(b.total || '') } : null,
      sigs,
    };
    const coreRaw = Buffer.from(JSON.stringify(core));
    const gz = x => zlib.gzipSync(x, { level: 9 }).length;
    // Один QR версии 40 в двоичном режиме вмещает ~2953 байта.
    const qr = Math.ceil(gz(coreRaw) / 2953);
    console.log(`${String(depth).padStart(7)} │ ${String(bundleRaw.length).padStart(6)} │ ` +
                `${String(gz(bundleRaw)).padStart(10)} │ ${String(coreRaw.length).padStart(23)} │ ` +
                `${String(gz(coreRaw)).padStart(9)} │ ${String(qr).padStart(7)}`);
    if (depth === 10) {
      console.log(`\n  подписей в ядре: ${sigs.length} (по 64 байта = ${sigs.length * 64} байт «чистого» секрета)`);
      console.log(`  доля ядра от bundle: ${(100 * coreRaw.length / bundleRaw.length).toFixed(0)} %`);
    }
  }

  console.log('\n── что это значит ──');
  console.log('  Подписи заново не сделать — ключ setup-подписанта уничтожен.');
  console.log('  Всё остальное в bundle (скрипты листьев, control block, дерево taproot,');
  console.log('  адреса, суммы) ВЫВОДИТСЯ из открытых ключей и имени уровня.');
  console.log('  Значит резервировать надо не весь файл, а ядро: оно помещается');
  console.log('  в один-два QR-кода даже при глубине цепочки 10.');
  console.log('  Это переводит блокер №1 из «непонятно, как хранить» в «распечатать');
  console.log('  два кода и положить в два разных места».');
  console.log('\n  ВАЖНО: это ЗАМЕР, а не готовый формат. Восстановление bundle из ядра');
  console.log('  ещё не написано — нужен обратный сборщик и тест round-trip.');
})().catch(e => { console.error('ОШИБКА:', e.stack || e.message); process.exit(2); });
