#!/usr/bin/env node
// ПРОВЕРКА УЗЛОВ ETHEREUM, которыми пользуются пульт и команда вывода.
//
// Каждый узел из списка пульта (RPC_LISTS в docs/pulse_test_utxo.html) и
// публичные узлы команды вывода (PUBLIC_ETH_RPC в scripts/vault_withdraw.js)
// получают три вопроса — те же, что задаёт программа:
//   eth_chainId — та ли сеть;
//   eth_call creator() у контракта сейфов — умеет ли узел читать контракт
//     (узлы «только для отправки» номер блока отдают, а читать не умеют);
//   CORS — пустит ли узел запрос со страницы. Браузер перед POST с
//     content-type: application/json шлёт предварительный OPTIONS; узел обязан
//     ответить на него разрешением источника и заголовка content-type. Одного
//     заголовка в ответе на POST мало: без предварительного разрешения браузер
//     POST вообще не отправит.
// Мёртвый или непригодный узел — код выхода 1 и строка с причиной. Узел, который
// просто ограничил частоту запросов (публичные узлы так делают при частых
// опросах с одного адреса), повторяется через паузу; не помогло — помечается
// «ЛИМИТ» и непригодным не считается.
//
// Запуск: npm run check:rpc

const fs = require('fs');
const path = require('path');
const { FEE_POLICY } = require('../src/vault/fee_control/ancr_fee.js');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
const wd = fs.readFileSync(path.join(ROOT, 'scripts', 'vault_withdraw.js'), 'utf8');

function pultList() {
  const m = html.match(/const RPC_LISTS = \{\s*mainnet: \[([\s\S]*?)\]/);
  if (!m) throw new Error('в пульте не найден RPC_LISTS.mainnet');
  return [...m[1].matchAll(/"(https:\/\/[^"]+)"/g)].map(x => x[1]);
}
function withdrawList() {
  const m = wd.match(/const PUBLIC_ETH_RPC = \{([^}]*)\}/);
  if (!m) throw new Error('в команде вывода не найден PUBLIC_ETH_RPC');
  return [...m[1].matchAll(/(\d+): '(https:\/\/[^']+)'/g)].map(x => ({ chainId: Number(x[1]), url: x[2] }));
}
// Контракт сейфов той сети, где спрашиваем: у него есть creator().
const vaultOn = (chainId) => (Object.values(FEE_POLICY).find(p => p.ethChainId === chainId && p.ethVault) || {}).ethVault;

const LIMIT = /rate|limit|too many|HTTP (429|30[127])/i;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const errText = (e) => (e && (e.message || JSON.stringify(e))) || 'ошибка без текста';

async function askOnce(url, method, params) {
  const r = await fetch(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Origin: 'https://anchorvaultcoin.com' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json().catch(() => ({ error: { message: `HTTP ${r.status}, не JSON` } }));
  return { j, cors: r.headers.get('access-control-allow-origin') };
}
async function ask(url, method, params) {
  let res;
  for (let i = 0; i < 3; i++) {
    res = await askOnce(url, method, params);
    if (!(res.j.error && LIMIT.test(errText(res.j.error)))) return res;
    await sleep(3000 * (i + 1));
  }
  res.limited = true;
  return res;
}

// Предварительный запрос CORS — ровно такой, какой шлёт браузер.
async function preflight(url) {
  const r = await fetch(url, { method: 'OPTIONS', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { Origin: 'https://anchorvaultcoin.com', 'Access-Control-Request-Method': 'POST',
               'Access-Control-Request-Headers': 'content-type' } });
  const ao = r.headers.get('access-control-allow-origin');
  const ah = (r.headers.get('access-control-allow-headers') || '').toLowerCase();
  if (!(r.status >= 200 && r.status < 300)) return `предварительный запрос CORS: HTTP ${r.status}`;
  if (!(ao === '*' || ao === 'https://anchorvaultcoin.com')) return 'предварительный запрос CORS: нет разрешения источника';
  if (!(ah === '*' || ah.split(/\s*,\s*/).includes('content-type'))) return 'предварительный запрос CORS: не разрешён content-type';
  return null;
}

async function check(url, chainId, needCors) {
  const why = [];
  let limited = false;
  try {
    const c = await ask(url, 'eth_chainId', []);
    limited = limited || !!c.limited;
    if (c.j.error || !c.j.result) why.push(`eth_chainId: ${c.j.error ? errText(c.j.error) : 'пустой ответ'}`);
    else if (Number(BigInt(c.j.result)) !== chainId) why.push(`сеть ${BigInt(c.j.result)}, ожидалась ${chainId}`);
    if (needCors && !(c.cors === '*' || c.cors === 'https://anchorvaultcoin.com')) why.push('нет CORS — из браузера не ответит');
    if (needCors) { const pf = await preflight(url); if (pf) why.push(pf); }
    const v = vaultOn(chainId);
    const e = await ask(url, 'eth_call', [{ to: v, data: '0x02d05d3f' }, 'latest']);
    limited = limited || !!e.limited;
    if (e.j.error || !/^0x[0-9a-fA-F]{64}$/.test(String(e.j.result))) why.push(`eth_call: ${e.j.error ? errText(e.j.error) : 'не 32 байта'}`);
  } catch (err) { why.push(err.name === 'TimeoutError' ? 'таймаут 15 с' : err.message); }
  return { why, limited };
}

(async () => {
  const jobs = [...pultList().map(url => ({ url, chainId: 1, where: 'пульт', cors: true })),
                ...withdrawList().map(x => ({ ...x, where: 'команда вывода', cors: false }))];
  let bad = 0, lim = 0;
  for (const j of jobs) {
    const { why, limited } = await check(j.url, j.chainId, j.cors);
    const mark = !why.length ? 'OK   ' : limited ? 'ЛИМИТ' : 'НЕТ  ';
    if (why.length && limited) lim++; else if (why.length) bad++;
    console.log(`${mark} ${j.where.padEnd(15)} ${j.url}${why.length ? '  — ' + why.join('; ') : ''}`);
  }
  console.log(`\nИТОГ: узлов ${jobs.length}, непригодных ${bad}, временно ограничили частоту ${lim}.`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
