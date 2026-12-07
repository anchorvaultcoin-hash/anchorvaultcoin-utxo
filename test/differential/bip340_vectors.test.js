// Официальные векторы BIP-340 (bitcoin/bips, bip-0340/test-vectors.csv) против
// той же функции подписи/проверки, что подписывает переходы и отмены сейфа.
//
// Особенно важны отрицательные случаи: открытый ключ вне кривой (U-10),
// R вне кривой, s ≥ n, неверная чётность R, подпись под другим сообщением —
// всё это обязано ОТВЕРГАТЬСЯ, иначе сторож/загрузчик принял бы битую подпись.
//
// Скачать: curl -sSfL -o ~/.av-tools/bip341/bip340-test-vectors.csv \
//   https://raw.githubusercontent.com/bitcoin/bips/master/bip-0340/test-vectors.csv

const fs = require('fs'), path = require('path'), os = require('os');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { hex } = require('@scure/base');

const FILE = process.env.BIP340_VECTORS || path.join(os.homedir(), '.av-tools', 'bip341', 'bip340-test-vectors.csv');
if (!fs.existsSync(FILE)) { console.error(`векторы BIP-340 не найдены: ${FILE}`); process.exit(3); }
const rows = fs.readFileSync(FILE, 'utf8').trim().split('\n').slice(1).map(l => l.split(','));

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const H = s => hex.decode(s.toLowerCase());

console.log(`BIP-340: ${rows.length} векторов\n`);
for (const [idx, sk, pk, aux, msg, sig, expect, comment] of rows) {
  const want = expect.trim() === 'TRUE';
  // Подпись — только там, где дан секретный ключ.
  if (sk) {
    let got;
    try { got = hex.encode(schnorr.sign(H(msg), H(sk), H(aux))); } catch (e) { got = 'ERR ' + e.message; }
    say(got === sig.toLowerCase(), `#${idx}: подпись совпадает с эталоном`, got === sig.toLowerCase() ? '' : got.slice(0, 40));
  }
  let v;
  try { v = schnorr.verify(H(sig), H(msg), H(pk)); } catch { v = false; }
  say(v === want, `#${idx}: verify = ${want}${comment ? ' — ' + comment.trim().slice(0, 60) : ''}`);
}

console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
process.exit(fail ? 1 : 0);
