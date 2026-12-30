// ПЕРЕДАЧА СЕЙФА ДРУГОМУ ЧЕЛОВЕКУ: что видит и подписывает каждая сторона.
//
// Ключи сейфа назначает отправитель. Получатель обязан увидеть их ДО приёма, а подпись — относиться ровно к тому,
// что на экране. Куски берутся из самой страницы пульта, сеть и кошелёк подставные.
'use strict';
require('../finish.js');
const fs = require('fs'), path = require('path');
const { ethers } = require('../../desktop/node_modules/ethers');
const html = fs.readFileSync(path.join(__dirname, '../../docs/pulse_test_utxo.html'), 'utf8');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d && !g) console.log(`       ${d}`); };
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('нет куска: ' + from); return html.slice(a, b); };
const J = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
const line = (s) => cut(s, '\n') + '\n', fn = (s) => cut(s, '\n}\n') + '\n}\n', win = (s) => cut(s, '\n};\n') + '\n};\n';
const A = (n) => ethers.getAddress('0x' + ethers.id('адрес ' + n).slice(26));
// Свободные имена куска ищутся в env: подставляем только то, чем кусок пользуется.
const run = (src, env) => new Function('env', `with(env){${src}}`)(env);
const field = (value = '') => { const on = {}; return { value, dataset: {}, style: {}, innerHTML: '', isConnected: true, on, addEventListener: (k, f) => { (on[k] = on[k] || []).push(f); }, type(v) { this.value = v; (on.input || []).forEach((f) => f({ target: this })); } }; };
const quiet = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
const base = line('const adrKey=');
const T712 = run(cut('const T712', '\n};') + '\n};\nreturn T712;', {});

(async () => {
  // ── 1. ключи и держащий запрос лежат в памяти контракта ──
  {
    const abi = ethers.AbiCoder.defaultAbiCoder(), at = (type, key, slot) => BigInt(ethers.keccak256(abi.encode([type, 'uint256'], [key, slot])));
    const from = A('он'), to = A('я'), k1 = A('ключ 1'), k2 = A('ключ 2'), vid = 77n, id = 4321n;
    const tr = at('uint256', id, 10), va = at('uint256', vid, at('address', from, 5));
    const mem = () => ({ [tr]: from, [tr + 1n]: to, [tr + 2n]: ethers.toBeHex(vid), [tr + 3n]: k1, [tr + 4n]: ethers.toBeHex((1n << 200n) | (999n << 160n) | BigInt(k2)), [va + 2n]: ethers.toBeHex((id << 128n) | (1n << 120n) | (2n << 112n) | 1_700_000_000n) });
    const node = (m, dead) => ({ getStorage: async (a, i) => { if (dead) throw quiet(); if (a !== 'КОНТРАКТ') throw new Error('не тот адрес'); return ethers.zeroPadValue(ethers.toBeHex(BigInt(m[i] || 0)), 32); } });
    const M = (...nodes) => run(base + cut('const slotOf=', 'const trKeyBox=') + 'return { trKeys, heldTr };', { ethers, C: { CONTRACT: 'КОНТРАКТ' }, S: { prov: {} }, ensureRpcPool: async () => {}, ethNodes: () => nodes, askNodes: async (n, ask) => (await Promise.all(n.map((p) => ask(p).then((v) => [v], () => [])))).flat() });
    const x = { id: '4321', from, to }, good = mem(), liar = { ...mem(), [tr + 3n]: A('вор') };
    const all = await M(node(good), node(good), node(good)).trKeys(x), two = await M(node(liar), node(good), node(good)).trKeys(x), one = await M(node(good), node(0, 1), node(0, 1)).trKeys(x);
    say([all, two, one].every((k) => J(k) === J([k1, k2])), 'ключи, назначенные отправителем, прочитаны из памяти контракта; один лживый узел их не подменит, один живой узел годится', J([all, two, one]));
    const split = await M(node(liar), node(good)).trKeys(x), none = await M(node(0, 1), node(0, 1)).trKeys(x);
    say(split === null && none === null, 'узлы разошлись или молчат — ключей не показываем', J([split, none]));
    const other = await M(node(good), node(good)).trKeys({ ...x, to: A('другой') }), other2 = await M(node(good), node(good)).trKeys({ ...x, from: A('другой') });
    say(other === null && other2 === null, 'отправитель или получатель в памяти не те — место не то, ключей не показываем', J([other, other2]));
    const P = M(node(good), node(good)), held = await P.heldTr(from, vid), free = await P.heldTr(from, 78n), mute = await M(node(0, 1)).heldTr(from, vid);
    say(held === 4321 && free === 0 && mute === 0, 'номер запроса, держащего сейф, взят из самого сейфа', J([held, free, mute]));
  }

  // ── 2. свой удерживающий запрос находится за тысячами чужих ──
  {
    const src = base + cut('const TR_ST=', '\n') + '\n' + fn('async function trScanOutgoing(part){') + 'return trScanOutgoing;';
    const mk = (held, own) => {
      const S = { user: 'Я', vlt: { activeVaultIdByToken: async (_w, a) => (a === 'a' ? 7n : 0n), getVaultCore: async () => [7n, 'a', 1n, held ? 1n : 0n, 0n], nextSecureTransferId: async () => 5000n, getSecureTransfer: async (id) => [Number(id) === own ? 'Я' : 'он'] } }, parts = [];
      return { S, parts, go: () => run(src, { S, vaultTokens: () => ({ A: { address: 'a' }, B: { address: 'b' } }), heldTr: async () => held, trFetch: async (id) => ({ id: String(id), from: S.alien ? 'он' : 'Я' }), perr: String, log: () => {} })((l) => parts.push(l.map((x) => x.id).join())) };
    };
    const far = mk(12, 4990), near = mk(4990, 4990), no = mk(0, 4990), alien = mk(12, 1); alien.S.alien = true;
    const ids = []; for (const m of [far, near, no, alien]) { await m.go(); ids.push(m.S.outgoingTransfers.map((x) => x.id).join() + '|' + m.parts.join()); }
    say(ids[0] === '12,4990|12' && ids[1] === '4990|4990' && ids[2] === '4990|' && ids[3] === '|', 'запрос, держащий сейф, найден первым и сразу показан, дважды он не выводится; чужой не показан', J(ids));
  }

  // ── 3. «Входящие»: под таблицей оба ключа каждого запроса ──
  {
    const src = base + cut('const TR_ST=', '\n') + '\n' + fn('function trIsExpired(st){').split('\n')[0] + '\n' + line('const trKeyBox=') + fn('async function rTrIn(){') + 'return rTrIn;';
    const page = { isConnected: true, innerHTML: '' }, S = { user: 'я', route: 'trin' }, row = (id, keys, x = {}) => ({ id, from: 'он' + id, sym: 'ANCR', amount: 1n, dec: 18, status: 0, expiresAt: 5000, keys, ...x });
    let hold = null; const box = async (l, a, kind) => { if (hold) await hold; return `<${l}:${a}:${kind}>`; };
    const draw = run(src, { S, $: () => page, t: (k) => k, E: String, sh: String, tr: String, fu: String, chainNow: () => 1000, trTimeLeft: () => '', trStatusLabel: () => '', nwc: () => 'войдите', adrBox: box });
    S.incomingTransfers = [row('1', ['К1', 'К2']), row('2', null), row('3', ['Б1', 'Б2'], { expiresAt: 900 })]; await draw();
    say(page.innerHTML.includes('<key_main:К1:key><key_backup:К2:key>') && page.innerHTML.split('tr_keys_q').length === 2 && page.innerHTML.split('tr_keys_unread').length === 2 && !page.innerHTML.includes('Б1'), 'ключи видны до приёма; не прочитались — так и сказано; у вышедшего запроса ключей нет', page.innerHTML.slice(-400));
    let go; hold = new Promise((r) => { go = r; }); const old = draw(); S.incomingTransfers = []; hold = null; await draw(); go(); await old;
    say(page.innerHTML.includes('tr_none') && !page.innerHTML.includes('К1'), 'список сменился, пока читали ключи, — старое не затирает новое', page.innerHTML.slice(-200));
  }

  // ── 3а. «Исходящие»: найденное видно сразу, остальное дорисовывается ──
  {
    const src = base + cut('const TR_ST=', '\n') + '\n' + fn('async function rTrOut(){') + 'return rTrOut;', page = { isConnected: true, n: 0, h: '', set innerHTML(v) { this.h = v; this.n++; }, get innerHTML() { return this.h; } }, S = { user: 'Я', trOutLost: true };
    const row = (id) => ({ id, to: 'он', sym: 'ANCR', amount: 1n, dec: 18, status: 0, expiresAt: 5000 }), more = { remove() { page.h = page.h.replace('tr_more', ''); page.cut = 1; } };
    let rest, first = [row('12')], mid = ''; const draw = run(src, { S, $: (i) => (i === 'page' ? page : i === 'tro-more' && page.h.includes('tro-more') ? more : null), t: (k) => k, E: String, sh: String, tr: String, fu: String, trIsExpired: () => false, trTimeLeft: () => '', trStatusLabel: () => '', trSoundOn: () => false, netClock: async () => {}, nwc: () => 'войдите',
      trScanOutgoing: async (part) => { if (part) part(first); mid = page.h; S.trOutLost = !!S.fail; if (S.hop) S.user = 'другой'; return rest; } });
    rest = first; await draw(); const calm = page.cut === 1 && !page.h.includes('tr_more') && page.n === 2;
    say(mid.includes("trCancel('12')") && mid.includes('tr_more') && !mid.includes('tr_out_lost') && calm, 'запрос, держащий сейф, виден до конца поиска; нового не нашлось — строки под пальцем не дёргаются', J([mid.slice(-300), page.n]));
    rest = [...first, row('40')]; await draw(); const both = page.h.includes("trCancel('40')"); S.fail = 1; rest = first; await draw(); const lost = page.h.includes('tr_out_lost') && page.h.includes("trCancel('12')"); S.fail = 0; first = rest = []; await draw(); const none = page.h.includes('tr_none') && !mid.includes('tr_none');
    say(both && lost && none, 'нашлось ещё — дорисовано; сеть замолчала — сказано, что список неполный; «пока ничего нет» — только в конце поиска', J([both, lost, none]));
    S.hop = 1; rest = [row('77')]; await draw(); say(!page.h.includes('77'), 'кошелёк сменили во время поиска — чужой список не показан');
  }

  // ── 4. приём: негодные ключи остановлены, ключи — в самом вопросе ──
  {
    const mk = async (keys, dead) => {
      const said = [], asked = [], w = {}, S = { user: 'я', vlt: { activeVaultIdByToken: async () => 0n, confirmSecureTransfer: () => {} } };
      run(base + cut('const TR_ST=', '\n') + '\n' + line('const trKeyBox=') + win('window.trAccept=async function(id){'), { window: w, S, $: () => ({}), t: (k) => k, toast: (m) => said.push(m), perr: String, log: () => {}, trIsExpired: () => false, readEm: async () => ({ em: 'адрес' }), emSure: async () => true, txDetails: () => '', payRows: () => ({}), adrBox: async (l, a) => `<${l}:${a}>`, trGone: () => {}, doneGo: async () => {}, route: () => {},
        trFetch: async () => ({ id: '5', from: 'он', to: 'Я', status: 0, amount: null, token: 'т' }), trKeys: async () => keys, keyDead: async () => !!dead, txc: async (_n, _p, h) => { asked.push(h); return null; } });
      await w.trAccept('5'); return said.join() + '|' + asked.join();
    };
    const good = await mk(['К1', 'К2']), dead = await mk(['К1', 'К2'], true), none = await mk(null);
    say(good.startsWith('|') && good.includes('tr_keys_q') && good.includes('<key_main:К1><key_backup:К2>'), 'в вопросе о приёме стоят оба ключа', good);
    say(dead === 't_tr_deadkeys|' && none.includes('tr_keys_unread'), 'ключ, которым нельзя подписать, — приём остановлен; ключи не прочитались — об этом сказано в вопросе', J([dead, none]));
  }

  // ── 5. «Принять сейф»: данные отправителя проверены до подписи ──
  const me = ethers.Wallet.createRandom(), giver = A('отправитель'), NOW = 1_000_000;
  const deal = (x = {}) => ({ from: giver, vaultId: '7', to: me.address, newMainKey: A('к1'), newRecoveryKey: A('к2'), deadline: String(NOW + 43200), ...x });
  const accept = (o = {}) => {
    const el = {}, said = [], asked = [], w = {}, S = { user: me.address, mode: 'wc', vault: [7n, A('токен'), 5n, 0n, 1n] };
    for (const id of ['acc-in', 'acc-details', 'acc-sign-wrap', 'acc-out-wrap', 'acc-out']) el[id] = field();
    S.vlt = { getVaultCore: async () => { if (S.mid) await S.mid(); if (S.vault === 'нет') throw Object.assign(new Error('revert'), { gone: 1 }); if (S.vault === 'сеть') throw quiet(); return S.vault; } };
    S.sign = { signTypedData: async (d, ty, m) => { S.got = m; if (S.mid2) S.mid2(); if (S.no) throw S.no; return me.signTypedData(d, ty, m); } };
    const P = run(base + cut('const okAddr=', '\n') + '\n' + cut('async function trParse0(){', 'window.trCopyAccept=function(){') + 'return { trParse0, gaveUp };', { window: w, S, ethers, T712, $: (id) => el[id] || null, t: (k) => k, E: String, sh: String, fd: String, toast: (m, k) => said.push(m + (k === 'info' ? '(спокойно)' : '')), perr: (e) => e.message, chainNow: () => NOW + (S.late || 0), emNo: (a) => !a || /^0x0{40}$/.test(a), isRevert: (e) => !!e.gone, ethDown: () => new Error('нет сети'), vlCancelled: (e) => e.code === 'CANCELLED',
      tokByAddr: () => ({ decimals: 18, symbol: 'ANCR' }), readTokenMeta: async () => null, keyTrouble: async () => o.key || '', adrBoxes: async (l) => l.map((x) => `<${x.join(':')}>`).join(''), adrText: String, payBox: J, payRows: (v, a) => ({ сумма: String(a) }), swKeyFor: async () => 'owner', cdlg: async (_t, h) => { asked.push(h); return !S.refuse; }, buildDom: async () => ({ name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: A('контракт') }) });
    const parse = async (x) => { el['acc-in'].value = typeof x === 'string' ? x : JSON.stringify(x); said.length = 0; await P.trParse0(); return said.join() + '|' + (el['acc-sign-wrap'].style.display === 'block' && S.accData ? 'можно' : 'нельзя'); };
    return { el, S, said, asked, parse, sign: async () => { said.length = 0; await w.trSignAccept(); return said.join(); } };
  };
  {
    const F = accept(), bad = [], want = [[{}, '|можно'], ['не данные', 't_bad_payload|нельзя'], ['null', 't_bad_payload|нельзя'], [{ from: '0x12' }, 't_bad_payload|нельзя'], [{ newMainKey: '0x' + '0'.repeat(40) }, 't_bad_payload|нельзя'], [{ vaultId: '7; 8' }, 't_bad_payload|нельзя'],
      [{ to: A('другой') }, 't_acc_not_you|нельзя'], [{ from: me.address }, 't_bad_payload|нельзя'], [{ deadline: String(NOW) }, 't_acc_expired|нельзя'], [{ deadline: String(NOW + 90001) }, 't_acc_far|нельзя'], [{ deadline: String(NOW + 90000) }, '|можно'],
      [{ newRecoveryKey: A('к1').toLowerCase() }, 't_keys_differ|нельзя'], [{ newMainKey: me.address }, 't_keys_not_yours|нельзя'], [{ newRecoveryKey: me.address.toLowerCase() }, 't_keys_not_yours|нельзя']];
    for (const [x, w] of want) { const got = await F.parse(typeof x === 'string' ? x : deal(x)); if (got !== w) bad.push(J([x, got, w])); }
    say(!bad.length, 'данные отправителя: чужие, испорченные, просроченные и слишком долгие отклонены, свой кошелёк и один ключ дважды ключами не станут', bad.join(' ; '));
    await F.parse(deal()); const h = F.el['acc-details'].innerHTML;
    say(h.includes('"сумма":"5"') && h.includes('ANCR') && h.includes(giver) && h.includes(A('к1')) && h.includes(A('к2')) && h.includes('tr_acc_sum'), 'до подписи видно: от кого, что за токен, сколько придёт, оба ключа и что сумма ещё может измениться', h.slice(0, 500));
    F.S.vault = 'нет'; const gone = await F.parse(deal()), empty = F.el['acc-details'].innerHTML; F.S.vault = [7n, A('токен'), 5n, 2n, 1n]; const closed = await F.parse(deal()); F.S.vault = 'сеть'; const net = await F.parse(deal());
    say(gone === 't_acc_novault|нельзя' && empty === '' && closed === 't_acc_novault|нельзя' && net === 'timeout|нельзя', 'сейфа уже нет или сеть молчит — подписывать не даём, прежние данные с экрана убраны', J([gone, empty, closed, net]));
    const K = accept({ key: 'ключ не годится' }), kt = await K.parse(deal()); say(kt === 'ключ не годится|нельзя', 'ключ, которым нельзя подписать, назван до подписи', kt);
    const G = accept(); G.S.mid = async () => { G.el['acc-in'].value = 'другое'; }; const swapped = await G.parse(deal()); G.S.mid = async () => { G.S.user = A('другой'); }; const left = await G.parse(deal());
    say(swapped === '|нельзя' && left === '|нельзя' && !G.S.accData, 'пока читали сеть, вставили другое или сменили кошелёк — прежний ответ не показан', J([swapped, left]));
  }

  // Вставленное не пропадает при уходе из раздела; вышли из кошелька — забыто всё.
  {
    const el = { page: { innerHTML: '' } }, S = { user: 'я', accData: { старое: 1 } }, w = {}, rd = run(fn('async function rTrAccept(){') + 'return rTrAccept;', { S, $: (i) => el[i], t: (k) => k, tip: () => '', nwc: () => 'войдите', location: { search: '' }, URLSearchParams, trBeep: () => {}, toast: () => {} });
    el['acc-in'] = field(); await rd(); el['acc-in'].type('данные'); el['acc-in'] = field(); await rd(); const back = el['acc-in'].value;
    S.trAdv = { подпись: 1 }; run(fn('function disco(quiet){') + 'return disco;', { S, window: w, forget: () => {}, netDotsEth: () => {}, headWallet: () => {}, $: () => null, log: () => {}, t: (k) => k, route: () => {} })();
    say(back === 'данные' && S.accData === null && S.accDraft === '' && S.trAdv === null, 'вставленные данные переживают уход из раздела; отключили кошелёк — данные и подпись забыты', J([back, S]));
    el['acc-in'] = field(); el.page.innerHTML = ''; await rd(); say(el.page.innerHTML === 'войдите', 'без кошелька раздел просит войти');
  }

  // ── 6. подпись получателя: о том, что на экране ──
  {
    const F = accept(); await F.parse(deal()); const done = await F.sign(), sig = F.el['acc-out'].value, dom = { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: A('контракт') };
    say(done === 'sign_ready_acc' && ethers.verifyTypedData(dom, { AcceptVaultTransfer: T712.AcceptVaultTransfer }, deal(), sig) === me.address && F.asked[0].includes('"сумма":"5"'), 'согласие подписано ровно о присланных данных, сумма названа в вопросе', J([done, F.asked]));
    const B = accept(); await B.parse(deal()); B.S.vault = [7n, A('токен'), 4n, 0n, 1n]; const less = await B.sign();
    say(less === 't_acc_changed' && !B.asked.length && B.el['acc-details'].innerHTML.includes('"сумма":"4"') && !B.el['acc-out'].value, 'сумму в сейфе уменьшили — сначала новые цифры, потом подпись', J([less, B.asked, B.el['acc-details'].innerHTML.slice(0, 80)]));
    const D = accept(); await D.parse(deal()); D.S.late = 43200; const late = await D.sign(); D.S.late = 0; D.S.user = A('другой'); const alien = await D.sign();
    say(late === 't_acc_expired' && alien === 't_acc_not_you' && !D.asked.length, 'срок вышел или кошелёк другой — подписи нет', J([late, alien]));
    const H = accept(); await H.parse(deal()); H.S.mid2 = () => { H.S.accData = {}; }; const moved = await H.sign();
    say(moved === 'sign_form_gone' && !H.el['acc-out'].value, 'пока подписывали, данные сменились — подпись в форму не попала', moved);
    const refusals = []; for (const no of [{ code: 'CANCELLED', message: 'Отменено' }, { code: 4001, message: 'x' }, { code: 'ACTION_REJECTED', message: 'y' }, { message: 'User rejected the request' }, { message: 'op_cancelled' }, { message: 'сбой' }]) { const X = accept(); await X.parse(deal()); X.S.no = Object.assign(new Error(no.message), no); refusals.push(await X.sign()); }
    say(refusals.slice(0, 5).every((x) => x.endsWith('(спокойно)')) && refusals[5] === 'сбой', 'человек передумал — сказано спокойно; сбой остаётся сбоем', J(refusals));
  }

  // ── 7. ответ получателя сверен до оплаты ──
  {
    const dom = { name: 'AnchorVaultCoin', version: '45', chainId: 1, verifyingContract: A('контракт') }, own = A('отправитель'), dl = BigInt(NOW + 43200), f = { to: me.address, newMainKey: A('к1'), newRecoveryKey: A('к2'), dl, sig: '0xsig', n: 1 };
    const ty = { AcceptVaultTransfer: T712.AcceptVaultTransfer }, m = { from: own, vaultId: '7', to: f.to, newMainKey: f.newMainKey, newRecoveryKey: f.newRecoveryKey, deadline: String(dl) };
    const go = async (asig, o = {}) => { const said = [], sent = [], w = {}, S = { user: own, vd: { token: 'т' }, trAdv: { есть: 1 }, vlt: { transferVault: (...a) => sent.push(a) } };
      run(base + win('window.dTr=async function(vid){'), { window: w, S, ethers, T712, t: (k) => k, toast: (x) => said.push(x), perr: (e) => e.message, fld: () => asig, formOf: () => f, curTok: () => ({}), rcpReady: async () => true, rcpBox: async () => '', cdlg: async () => true, doneGo: async () => {}, buildDom: async () => { if (o.net) throw quiet(); return dom; }, txc: async (_n, p) => { p(); return o.fail ? null : {}; } });
      await w.dTr('7'); return `${said.join()}|${sent.length}|${S.trAdv ? 'хранится' : 'забыта'}`; };
    const right = await go(await me.signTypedData(dom, ty, m)), thief = await go(await ethers.Wallet.createRandom().signTypedData(dom, ty, m)), stale = await go(await me.signTypedData(dom, ty, { ...m, deadline: String(dl - 60n) })), junk = await go('0x' + '11'.repeat(65)), net = await go(await me.signTypedData(dom, ty, m), { net: 1 }), lost = await go(await me.signTypedData(dom, ty, m), { fail: 1 });
    say(right === '|1|забыта' && lost === '|1|хранится', 'подпись получателя верна — операция ушла; не прошла — форма остаётся', J([right, lost]));
    say([thief, stale, junk].every((x) => x === 't_acc_other|0|хранится') && net === 'timeout|0|хранится', 'подписал не получатель или не эти данные — денег за отказ сеть не берёт; связь пропала — не называем это чужой подписью', J([thief, stale, junk, net]));
  }

  // ── 8. подпись отправителя: форма та же, данные для получателя переживают уход из раздела ──
  {
    const src = base + cut('const sigMark=', '\n') + '\n' + cut('const okAddr=', '\n') + '\n' + fn('function newOwner(a,b,c){') + cut('function watchSig(op){', 'window.signOp=async function(op){') + win('window.signOp=async function(op){') + cut('const gaveUp=', '\n') + '\nreturn { keepAdv, backAdv, watchSig };';
    const mk = (S0 = {}) => {
      const el = {}, said = [], w = {}, docs = [], S = { user: giver, vid: 7n, vd: { nonce: 3n }, mode: 'wc', ...S0 };
      const form = () => { for (const id of ['tto', 'tnm', 'tnr', 'tsg', 'tdl', 'tasg', 'tr-payload', 'tr-handoff']) el[id] = field(); el['tr-handoff'].style.display = 'none'; };
      form(); S.sign = { signTypedData: async () => { if (S.mid) S.mid(); if (S.no) throw S.no; return '0xПОДПИСЬ' + (S.k = (S.k || 0) + 1); } };
      S.vlt = { getVaultAuth: async () => [S.vd.nonce, A('о'), A('з')], getVaultCore: async () => [7n, A('т'), 5n, 0n, 0n], getVaultTimings: async () => [1n, 0n, 0n] };
      const env = { window: w, document: { addEventListener: (_k, f) => docs.push(f) }, S, ethers, T712, $: (id) => el[id] || null, t: (k) => k, toast: (m, k) => said.push(m + (k === 'info' ? '(спокойно)' : '')), perr: (e) => e.message, log: () => {}, emNo: (a) => !a, chainNow: () => NOW + (S.late || 0), netClock: async () => {}, whyShut: () => '', keyTrouble: async () => '', signNote: () => '', opHtml: async () => '', cdlg: async () => true, quorumGuard: async () => true, buildDom: async () => ({}), attachSigBadge: () => {}, adrHint: async (i) => { i.hint = i.value; }, vlCancelled: (e) => e.code === 'CANCELLED', swKeyFor: async () => '', emHere: async () => true, setTimeout: (f) => f(),
        SIGN_WATCH: { TransferVault: ['tto', 'tnm', 'tnr'] } };
      env.SIGN_CFG = { TransferVault: { key: 'main', sig: 'tsg', dl: 'tdl', build: () => run(base + cut('const okAddr=', '\n') + '\n' + fn('function newOwner(a,b,c){') + 'return newOwner("tto","tnm","tnr");', env) } };
      const P = run(src, env), type = (id, v) => { el[id].type(v); docs.forEach((f) => f({ target: { id } })); };
      return { S, el, said, form, type, ...P, fill: () => { type('tto', me.address); type('tnm', A('к1')); type('tnr', A('к2')); }, sign: async () => { said.length = 0; await w.signOp('TransferVault'); return said.join(); } };
    };
    const F = mk(); F.fill(); F.el.tasg.value = 'прежний ответ'; const done = await F.sign(), pay = JSON.parse(F.el['tr-payload'].value);
    say(done === 'sign_ready_tr' && F.el.tasg.value === '' && F.el['tr-handoff'].style.display === 'block' && pay.to === me.address && pay.from === giver && pay.newMainKey === A('к1') && pay.deadline === String(NOW + 43200), 'подпись готова: данные для получателя собраны, прежний его ответ стёрт', J([done, pay, F.el.tasg.value]));
    F.form(); F.backAdv(); const kept = F.el.tsg.value; F.type('tasg', '0xответ'); F.form(); F.backAdv();
    say(kept === '0xПОДПИСЬ1' && F.el.tsg.value === '0xПОДПИСЬ1' && F.el.tasg.value === '0xответ' && F.el['tr-handoff'].style.display === 'block' && F.el.tto.value === me.address && F.el.tto.hint === me.address && JSON.parse(F.el['tr-payload'].value).to === me.address, 'ушли в другой раздел и вернулись — форма, подпись и ответ получателя на месте', J(Object.entries(F.el).map(([k, v]) => [k, v.value])));
    const only = (G) => `${G.el.tto.value === me.address ? 'поля' : 'пусто'}|${G.el.tsg.value ? 'подпись' : 'без подписи'}|${G.el['tr-handoff'].style.display}`, back = (o) => { const keep = { user: F.S.user, vid: F.S.vid, vd: F.S.vd, late: F.S.late }; Object.assign(F.S, o); F.form(); F.backAdv(); const r = only(F); Object.assign(F.S, keep); return r; };
    const nonce = back({ vd: { nonce: 4n } }), late = back({ late: 43200 - 59 }), who = back({ user: A('другой') }), vid = back({ vid: 8n }), again = back({});
    say(nonce === 'поля|без подписи|none' && late === 'поля|без подписи|none' && who === 'пусто|без подписи|none' && vid === 'пусто|без подписи|none' && again === 'поля|подпись|block', 'сейф с тех пор подписывал другое или срок вышел — вернулись только поля; другому кошельку и другому сейфу чужая форма не показана', J([nonce, late, who, vid, again]));
    F.form(); F.backAdv(); F.said.length = 0; F.type('tnm', A('к9')); const dropped = [F.el.tsg.value, F.el['tr-handoff'].style.display, F.said.join()]; F.form(); F.backAdv();
    say(J(dropped) === J(['', 'none', 'sign_form_changed']) && only(F) === 'поля|без подписи|none' && F.el.tnm.value === A('к9'), 'поменяли ключ после подписи — подпись снята, данные для получателя спрятаны и сами не вернутся', J([dropped, only(F)]));
    const B = mk(); B.fill(); B.S.mid = () => { B.el.tto.value = A('другой'); }; const swapped = await B.sign(); B.S.mid = () => { B.S.vid = 9n; }; const other = await B.sign(); const Q = mk(); Q.fill(); Q.S.mid = () => { for (const k in Q.el) delete Q.el[k]; }; const closed = await Q.sign();
    say([swapped, other, closed].every((x) => x === 'sign_form_gone') && !B.el.tsg.value, 'пока подписывали, поменяли поле, сейф или закрыли раздел — подпись никуда не попала, и об этом сказано', J([swapped, other, closed]));
    const N = mk(); N.fill(); N.S.no = Object.assign(new Error('Отменено'), { code: 'CANCELLED' }); const no = await N.sign(); N.S.no = new Error('сбой'); const err = await N.sign();
    say(no === 'Отменено(спокойно)' && err === 'сбой', 'человек отказался подписывать — это не ошибка', J([no, err]));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('СБОЙ ПРОВЕРКИ', e); process.exit(1); });
