#!/usr/bin/env node
// ФАЙЛЫ ВЫПУСКА, КОТОРЫЕ НЕ ПОМЕЩАЮТСЯ В GIT.
//
// GitHub не принимает в ветку файлы от 100 МиБ, а установщики с нынешним движком бывают больше. Дорога у них такая:
//   split   — сборка режет большие файлы на части и кладёт их в ветку desktop-dist/<система>;
//   join    — на своём компьютере части собираются обратно: проверить и подписать список;
//   collect — работа «Выпуск» (.github/workflows/desktop-release.yml) собирает то, что ляжет на страницу выпусков.
//
// collect спрашивает о файлах тот же код, который стоит у людей (desktop/lib/updater.js): что он примет по
// подписанному списку и по какому адресу за этим придёт. Нет подписи Creator, нет файла или не сходится сумма —
// выпуска нет. Чужих модулей здесь нет: работа с правом записи не ставит ни одной зависимости.
//
//   node scripts/release_files.js split --dir <папка> [--max <байт>]
//   node scripts/release_files.js join --dir <папка>
//   node scripts/release_files.js collect --tag desktop-v1.6.0 --signed <папка> --from <папка>[,<папка>…] --out <папка>
'use strict';
const fs = require('fs');
const path = require('path');
const U = require('../desktop/lib/updater.js');

const PUBKEY = path.join(__dirname, '..', 'docs', 'RELEASE_PUBKEY.txt');
const MAX = 95 * 1024 * 1024;                              // предел GitHub — 100 МиБ, с запасом
const PART = /^(.+)\.part-(\d{1,3})-of-(\d{1,3})$/;
const SUMS = 'SHA256SUMS', SIG = 'SHA256SUMS.sig';

// Байты [from, to) из одного файла в другой, кусками: установщик целиком в памяти не нужен.
function pour(src, dst, from, to) {
  const buf = Buffer.alloc(1 << 20);
  for (let at = from; at < to;) {
    const n = fs.readSync(src, buf, 0, Math.min(buf.length, to - at), at);
    if (!n) throw new Error('файл стал короче, пока его читали');
    fs.writeSync(dst, buf, 0, n); at += n;
  }
}
const withFd = (file, flags, fn) => { const fd = fs.openSync(file, flags); try { return fn(fd); } finally { fs.closeSync(fd); } };

function split(dir, max = MAX) {
  const done = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name), size = fs.statSync(file).size;
    if (!fs.statSync(file).isFile() || size <= max || PART.test(name)) continue;
    const n = Math.ceil(size / max);
    withFd(file, 'r', (src) => {
      for (let i = 0; i < n; i++) withFd(`${file}.part-${i + 1}-of-${n}`, 'wx', (dst) => pour(src, dst, i * max, Math.min(size, (i + 1) * max)));
    });
    fs.rmSync(file); done.push({ name, size, parts: n });
  }
  return done;
}

// Из чего складывается файл: он сам или все его части по порядку. null — нет ни того, ни другого.
function pieces(dir, name) {
  const whole = path.join(dir, name);
  if (fs.existsSync(whole)) return [whole];
  const parts = fs.readdirSync(dir).map((f) => ({ f, m: PART.exec(f) })).filter((x) => x.m && x.m[1] === name).sort((a, b) => a.m[2] - b.m[2]);
  if (!parts.length) return null;
  const n = Number(parts[0].m[3]);
  if (parts.length !== n || parts.some((p, i) => Number(p.m[2]) !== i + 1 || Number(p.m[3]) !== n)) throw new Error(`${name}: частей ${parts.length}, а нужны все ${n} по порядку`);
  return parts.map((p) => path.join(dir, p.f));
}
function glue(from, to) {
  withFd(to, 'wx', (dst) => { for (const f of from) withFd(f, 'r', (src) => pour(src, dst, 0, fs.fstatSync(src).size)); });
}

function join(dir) {
  const names = [...new Set(fs.readdirSync(dir).map((f) => (PART.exec(f) || [])[1]).filter(Boolean))].sort();
  for (const name of names) {
    if (fs.existsSync(path.join(dir, name))) throw new Error(`${name}: рядом с частями уже лежит целый файл`);
    const from = pieces(dir, name);
    glue(from, path.join(dir, name));
    for (const f of from) fs.rmSync(f);
  }
  return names;
}

async function collect({ tag, signed, from, out, pubkeyFile = PUBKEY }) {
  const pubkey = U.readPubkey(pubkeyFile);
  if (!pubkey) throw new Error('открытого ключа выпуска нет — проверять нечем');
  for (const f of [SUMS, SIG]) if (!fs.existsSync(path.join(signed, f))) throw new Error(`нет файла ${f}: сначала подпись, потом выпуск`);
  const fetch = async (name) => { const b = fs.readFileSync(path.join(signed, name)); return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => b }; };
  const want = [];
  for (const kind of Object.keys(U.KINDS).filter((k) => U.familyOf(k) === 'desktop')) {
    const { update } = await U.checkRelease({ fetch, pubkey, currentVersion: '0.0.0', kind, base: '' });
    if (update && update.spare === `${U.FILES}${tag}/${encodeURIComponent(update.name)}`) want.push(update);
  }
  if (!want.length) throw new Error(`в подписанном списке нет установщиков для метки ${tag}`);
  fs.mkdirSync(out, { recursive: true });
  for (const { name, hash } of want) {
    const src = from.map((d) => pieces(d, name)).find(Boolean);
    if (!src) throw new Error(`${name} есть в подписанном списке, а среди собранных файлов его нет`);
    glue(src, path.join(out, name));
    if (U.hashFile(path.join(out, name)) !== hash) throw new Error(`${name}: сумма не та, что в подписанном списке`);
  }
  for (const f of [SUMS, SIG]) fs.copyFileSync(path.join(signed, f), path.join(out, f), fs.constants.COPYFILE_EXCL);
  return want.map((x) => x.name);
}

const USAGE = `файлы выпуска больше 100 МиБ

  split --dir <папка> [--max <байт>]      разрезать большие файлы на части
  join --dir <папка>                      собрать части обратно
  collect --tag desktop-v<версия> --signed <папка> --from <папка>[,<папка>…] --out <папка>
                                          файлы для страницы выпусков — только из подписанного списка`;

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const need = (...names) => { const no = names.filter((n) => !arg(n)); if (no.length) throw new Error(`не хватает: ${no.map((n) => '--' + n).join(', ')}\n\n${USAGE}`); };
  try {
    if (argv[0] === 'split') {
      need('dir');
      const max = arg('max') ? Number(arg('max')) : MAX;
      if (!Number.isSafeInteger(max) || max < 1) throw new Error('--max: нужно целое число байт больше нуля');
      for (const x of split(arg('dir'), max)) console.log(`${x.name}: ${x.size} байт — частей ${x.parts}`);
    } else if (argv[0] === 'join') {
      need('dir');
      for (const n of join(arg('dir'))) console.log(`собран: ${n}`);
    } else if (argv[0] === 'collect') {
      need('tag', 'signed', 'from', 'out');
      for (const n of await collect({ tag: arg('tag'), signed: arg('signed'), from: arg('from').split(','), out: arg('out') })) console.log(`подпись и сумма сошлись: ${n}`);
    } else { console.log(USAGE); return argv[0] === undefined || argv[0] === '--help' ? 0 : 1; }
    return 0;
  } catch (e) { console.error(`ОТКАЗ: ${e.message}`); return 1; }
}

if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
module.exports = { split, join, collect, PART, MAX };
