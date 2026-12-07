// Проверка сейфа: по каждому листу собираем трату, подписываем вручную
// и независимо от библиотеки проверяем, что лист действительно принадлежит адресу.
const btc = require('@scure/btc-signer');
const { hex } = require('@scure/base');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1.js');
const { sha256 } = require('@noble/hashes/sha2.js');
const { buildVault, LEVELS } = require('../../src/vault/policy/vault.js');

const regtest = { bech32:'bcrt', pubKeyHash:0x6f, scriptHash:0xc4, wif:0xef };
const enc = s => new TextEncoder().encode(s);
const mk  = t => { const p = sha256(enc('anchorvault-test-'+t)); return { priv:p, pub:schnorr.getPublicKey(p) }; };
const cat = (...a) => { const n=a.reduce((s,x)=>s+x.length,0), o=new Uint8Array(n); let i=0; for(const x of a){o.set(x,i);i+=x.length;} return o; };

// ── BIP-340/341: собственная реализация, чтобы не верить библиотеке на слово ──
const tagCache = {};
function taggedHash(tag, ...msg) {
  if (!tagCache[tag]) { const h = sha256(enc(tag)); tagCache[tag] = cat(h, h); }
  return sha256(cat(tagCache[tag], ...msg));
}
function compactSize(n) {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  throw new Error('скрипт слишком длинный для этого прототипа');
}
const tapLeafHash = (script, ver=0xc0) => taggedHash('TapLeaf', Uint8Array.of(ver), compactSize(script.length), script);
const tapBranch = (a, b) => {
  // BIP-341: ветви складываются в лексикографическом порядке,
  // иначе корень зависит от порядка обхода и проверка развалится.
  const [x, y] = hex.encode(a) <= hex.encode(b) ? [a, b] : [b, a];
  return taggedHash('TapBranch', x, y);
};

// Проверяем control block так же, как это делает узел: сворачиваем путь Меркла
// от листа к корню, твикаем внутренний ключ и сверяем с адресом сейфа.
function verifyControlBlock(controlBlock, script, scriptPubKey) {
  const ver = controlBlock[0] & 0xfe;
  const parity = controlBlock[0] & 0x01;
  const internalKey = controlBlock.slice(1, 33);
  const path = controlBlock.slice(33);
  if (path.length % 32 !== 0) return { ok:false, why:'длина пути Меркла не кратна 32' };

  let node = tapLeafHash(script, ver);
  for (let i = 0; i < path.length; i += 32) node = tapBranch(node, path.slice(i, i+32));

  const t = taggedHash('TapTweak', internalKey, node);
  const P = secp256k1.Point.fromBytes(cat(Uint8Array.of(0x02), internalKey));
  const Q = P.add(secp256k1.Point.BASE.multiply(BigInt('0x'+hex.encode(t))));
  const Qa = Q.toBytes(true);                 // сжатая форма: [префикс][x]
  const qx = Qa.slice(1), qParity = Qa[0] === 0x03 ? 1 : 0;

  const addrKey = scriptPubKey.slice(2);      // OP_1 <32 байта>
  return {
    ok: hex.encode(qx) === hex.encode(addrKey) && qParity === parity,
    root: hex.encode(node),
    keyMatch: hex.encode(qx) === hex.encode(addrKey),
    parityMatch: qParity === parity,
  };
}

// ── Сборка сейфа ──
const main = mk('main'), pult = mk('pult'), rec = mk('recovery'), burn = mk('burn');
const LEVEL = process.env.LEVEL || 'VAULT';
const { N, M } = LEVELS[LEVEL];
const v = buildVault({ mainPub:main.pub, pultPub:pult.pub, recoveryPub:rec.pub, burnPub:burn.pub, level:LEVEL, network:regtest, netKey:'btc-regtest' });

// Индексы листьев библиотека переупорядочивает — ищем по содержимому скрипта.
const leafOf = (script) => {
  const want = hex.encode(script);
  const l = v.p.tapLeafScript.find(x => hex.encode(x[1].slice(0,-1)) === want);
  if (!l) throw new Error('лист не найден в дереве');
  return { meta:l[0], controlBlock: btc.TaprootControlBlock.encode(l[0]) };
};

const FAKE_TXID = hex.decode('a'.repeat(64));
const AMOUNT = 100_000_000n, FEE = 2_000n;
const DEST = btc.p2wpkh(secp256k1.getPublicKey(sha256(enc('anchorvault-test-dest')), true), regtest);

function spend(name, script, sequence, signers) {
  const { controlBlock } = leafOf(script);
  const tx = new btc.Transaction({ allowUnknownOutputs:true, allowLegacyWitnessUtxo:true });
  tx.addInput({ txid:FAKE_TXID, index:0, witnessUtxo:{ script:v.p.script, amount:AMOUNT }, sequence });
  tx.addOutputAddress(DEST.address, AMOUNT - FEE, regtest);

  const msg = tx.preimageWitnessV1(0, [v.p.script], btc.SigHash.DEFAULT, [AMOUNT], undefined, script, 0xc0);
  // Порядок подписей в свидетеле обратный порядку проверок в скрипте:
  // верхний элемент стека потребляется первой инструкцией CHECKSIG.
  const sigs = signers.map(s => schnorr.sign(msg, s.priv, sha256(cat(msg, s.priv))));
  const verified = sigs.map((sig,i) => schnorr.verify(sig, msg, signers[i].pub));

  const cb = verifyControlBlock(controlBlock, script, v.p.script);
  const witness = [...sigs.slice().reverse(), script, controlBlock];
  const wBytes = witness.reduce((s,x)=>s+x.length,0);

  return { name, sequence, sigs:sigs.length, verified, cb, witnessItems:witness.length, wBytes };
}

console.log(`Уровень ${LEVEL}   N=${N} блоков   M=${M} блоков`);
console.log(`Адрес сейфа: ${v.p.address}`);
console.log(`Merkle root: ${hex.encode(v.p.tapMerkleRoot)}`);
console.log();

const rows = [
  spend('лист 1 · обычный вывод (main + ПУЛЬТ)',      v.scripts.leafNormal,    0xfffffffd, [main, pult]),
  spend('лист 2 · вывод без ПУЛЬТА (main + CSV N)',   v.scripts.leafSolo,      N,          [main]),
  spend('лист 3 · аварийный выход (recovery + CSV M)',v.scripts.leafRecovery,  M,          [rec]),
  spend('лист 4 · предподписанная транзакция',        v.scripts.leafPresigned, 0xfffffffd, [burn]),
];

let allOk = true;
for (const r of rows) {
  const sigOk = r.verified.every(Boolean);
  const ok = sigOk && r.cb.ok;
  if (!ok) allOk = false;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${r.name}`);
  console.log(`       nSequence=${r.sequence}  подписей=${r.sigs} (все верны: ${sigOk})`);
  console.log(`       control block: корень=${r.cb.root.slice(0,16)}…  ключ сходится: ${r.cb.keyMatch}  чётность: ${r.cb.parityMatch}`);
  console.log(`       свидетель: ${r.witnessItems} элементов, ${r.wBytes} байт`);
}
console.log();
console.log(allOk ? 'ИТОГ: все четыре пути расхода собираются и проверяются.'
                  : 'ИТОГ: есть непройденные проверки.');
process.exit(allOk ? 0 : 1);
