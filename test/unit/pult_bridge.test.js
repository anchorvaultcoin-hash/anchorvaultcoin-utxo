// МОСТ ТЕСТОВОГО ПУЛЬТА: проверка границ.
//
// Мост — это дверь из браузера в UTXO-модуль, поэтому проверяется не «работает
// ли», а ГРАНИЦЫ двери:
//   * секреты не проходят НИКОГДА (ни на верхнем уровне, ни во вложенных полях);
//   * неизвестные ручки не выполняются;
//   * статика отдаётся только из docs/ и только разрешённых типов, выход за
//     каталог невозможен;
//   * ответы модуля не «переписываются» мостом: что вернул verifyBundle — то и
//     видно, включая разделение «заявлено» (domainClaim) и «проверено»
//     (domainVerified) — иначе пульт покажет гарантию, которой нет.

require('../finish.js');
const fs = require('fs'), path = require('path');
const { server, routes, assertNoSecrets } = require('../../scripts/pult_bridge.js');

let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs/signet_rehearsal/bundle.json'), 'utf8'));

(async () => {
  console.log('── секреты через мост не проходят ──');
  for (const [label, body] of [
    ['приватный ключ на верхнем уровне', { priv: 'aa'.repeat(32) }],
    ['фраза во вложенном объекте', { keys: { mnemonic: 'abandon abandon' } }],
    ['seed глубоко в структуре', { a: { b: { c: { seedPhrase: 'x' } } } }],
    ['xprv', { wallet: { xprv: 'xprv9s21...' } }],
    ['scanPriv слоя депозита', { deposit: { scanPriv: '00' } }],
  ]) {
    let e = null;
    try { assertNoSecrets(body); } catch (x) { e = x; }
    say(e && e.code === 'SECRET_REJECTED', `отвергнут: ${label}`, e ? '' : 'ПРОПУЩЕН');
  }
  say((() => { try { assertNoSecrets({ bundle, rpcs: ['http://x'] }); return true; } catch { return false; } })(),
      'обычный запрос (bundle + узлы) проходит');

  console.log('\n── ручки ──');
  const health = await routes['GET /health']({});
  say(health.ok && health.mode === 'read-only' && health.networks.includes('btc-signet'),
      'GET /health отвечает и объявляет режим только чтения', JSON.stringify(health.networks));
  const v = await routes['POST /verify']({ bundle });
  say(v.ok && v.vault === bundle.vault.address && v.netKey === bundle.netKey,
      'POST /verify возвращает то, что проверил модуль', `${v.vault.slice(0, 18)}…`);
  say(v.domainClaim === true && v.domainVerified === false,
      'мост разделяет «заявлено в bundle» и «проверено здесь»', `claim=${v.domainClaim}, verified=${v.domainVerified}`);
  say(v.levels.length === bundle.presigned.chain.depth + 1 && v.levels[v.levels.length - 1].cancel === null,
      'уровни отданы полностью, у последнего отмены нет');
  {
    let e = null;
    try { await routes['POST /verify']({ bundle: { ...bundle, checksum: 'ff'.repeat(32) } }); } catch (x) { e = x; }
    say(e && e.code === 'CHECKSUM', 'битый bundle отвергается кодом модуля, а не «ок»', e && e.code);
  }
  const L0 = bundle.presigned.chain.levels[0];
  const d = await routes['POST /decode']({ raw: L0.cancel.raw, prevAmounts: [L0.transition.carried], netKey: bundle.netKey });
  say(d.ok && d.txid === L0.cancel.txid && String(d.fee) === String(L0.cancel.fee),
      'POST /decode считает комиссию ИЗ БАЙТОВ и она сходится с bundle', `fee=${d.fee}`);
  say(d.outputs.some(o => o.address === L0.cancel.to), 'получатель разобран из байтов и совпадает с отменой');
  // Якорь P2A — это витнес-программа v1 из двух байт: адрес у неё ЕСТЬ
  // (tb1pfees9rn5nz), и пульт обязан показать его как обычный выход, а не прятать.
  // Проверяем, что якорь виден отдельной строкой с номиналом из bundle.
  const anchorOut = d.outputs.find(o => String(o.amount) === String(L0.cancel.anchor));
  say(!!anchorOut && anchorOut.index === L0.cancel.anchorVout && anchorOut.address !== L0.cancel.to,
      'якорный выход виден отдельно, с номиналом из bundle и своим адресом',
      anchorOut ? `${anchorOut.address} · ${anchorOut.amount} сат` : 'не найден');
  {
    let e = null;
    try { await routes['POST /decode']({ raw: 'zz', netKey: bundle.netKey }); } catch (x) { e = x; }
    say(e && e.code === 'BAD_TX', 'мусор вместо транзакции — типизированный отказ', e && e.code);
    let e2 = null;
    try { await routes['POST /inspect']({ bundle, rpcs: [] }); } catch (x) { e2 = x; }
    say(e2 && e2.code === 'NO_RPC', 'обход сторожа без узлов — отказ, а не пустой ответ', e2 && e2.code);
  }
  // Раньше здесь стояло «у моста нет денежных ручек». Они появились — простые
  // переводы BTC/LTC, — поэтому проверяем то, что теперь и есть защита:
  //   * по умолчанию они ВЫКЛЮЧЕНЫ (мост, запущенный без флага, деньги не двигает);
  //   * ключей они всё равно не принимают (секреты отвергаются на входе);
  //   * подпись делает кошелёк узла, у моста её не просят и не хранят.
  say(health.allowSend === false && health.mode === 'read-only',
      'мост без флага честно объявляет себя режимом только чтения', `${health.mode}`);
  for (const route of ['POST /prepare-send', 'POST /broadcast']) {
    let e = null;
    try { await routes[route]({ netKey: 'btc-regtest', rpc: 'http://127.0.0.1:1/', toAddress: 'x', amount: 1, raw: 'aa' }); }
    catch (x) { e = x; }
    say(e && e.code === 'SEND_DISABLED', `${route} без флага --allow-send отказывает`, e && e.code);
  }
  {
    let e = null;
    try { assertNoSecrets({ netKey: 'btc-regtest', rpc: 'http://u:p@host/', toAddress: 'x', amount: 1, privkey: 'aa' }); }
    catch (x) { e = x; }
    say(e && e.code === 'SECRET_REJECTED', 'перевод с приватным ключом в теле отвергается целиком', e && e.code);
  }

  console.log('\n── переводы на адреса СЕЙФА не уходят ──');
  {
    // Адрес сейфа выглядит как обычный (bc1p…), но монета, отправленная туда
    // обычным переводом, оттуда не выйдет никогда. Страница уже сверяет адрес с
    // загруженным паспортом, но полагаться на браузер в таком вопросе нельзя.
    const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'signet_rehearsal', 'bundle.json'), 'utf8'));
    process.argv.push('--allow-send', '--vault', path.join(__dirname, '..', '..', 'docs', 'signet_rehearsal'));
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const guarded = require('../../scripts/pult_bridge.js');
    guarded.loadVaultAddresses();
    say(guarded.VAULT_ADDRESSES.size >= 2, 'мост прочитал адреса сейфа из его каталога', `${guarded.VAULT_ADDRESSES.size} адресов`);
    const vaultAddr = [...guarded.VAULT_ADDRESSES.keys()][0];
    let code = null;
    try { await guarded.routes['POST /wallet/prepare']({ toAddress: vaultAddr, amount: '0.001' }); }
    catch (e) { code = e.code; }
    say(code === 'VAULT_ADDRESS', 'перевод на адрес сейфа отвергается по существу, а не из-за состояния кошелька', String(code));
    // Обычный адрес при этом проходит дальше — до требования кошелька.
    let other = null;
    try { await guarded.routes['POST /wallet/prepare']({ toAddress: 'bcrt1qt0vxw5duhupq6qmfq9leh6zdvtkwxyvzw9eq5d', amount: '0.001' }); }
    catch (e) { other = e.code; }
    say(other !== 'VAULT_ADDRESS', 'обычный адрес не путается с адресом сейфа', String(other));
    process.argv.splice(process.argv.indexOf('--allow-send'), 3);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
  }

  console.log('\n── статика: только docs/, только свои типы ──');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, len: (await r.text()).length }; };
  const pult = await get('/pulse_test_utxo.html');
  say(pult.status === 200 && pult.len > 100000, 'тестовый пульт отдаётся мостом (тот же origin — CORS не нужен)', `${pult.len} байт`);
  say((await get('/ethers.min.js')).status === 200, 'его зависимость отдаётся тоже');
  say((await get('/REPORT_27_PREFINAL_HARDENING.md')).status === 404, 'файл неразрешённого типа не отдаётся');
  say((await get('/../package.json')).status === 404, 'выход за каталог docs/ невозможен');
  say((await get('/signet_rehearsal/bundle.json')).status === 200, 'архивный bundle доступен для загрузки в пульт');

  console.log('\n── тело запроса: байты, а не куски текста (R8-12) ──');
  {
    const http = require('http');
    // Запрос уходит ДВУМЯ кусками, и граница проходит посреди буквы (в UTF-8
    // кириллица занимает два байта). Раньше каждый кусок превращался в текст
    // отдельно, и буква на границе портилась: мост получал не те данные, что ему
    // отправили. Проверяем по ответу: название сети возвращается в тексте отказа.
    const sendRaw = (bufs, extra = {}) => new Promise((resolve) => {
      const total = bufs.reduce((n, b) => n + b.length, 0);
      const req = http.request({ host: '127.0.0.1', port, path: '/decode', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': total, ...extra } }, (res) => {
        let t = ''; res.setEncoding('utf8'); res.on('data', d => { t += d; });
        res.on('end', () => resolve({ status: res.statusCode, text: t }));
      });
      req.on('error', (e) => resolve({ status: 0, text: String(e.code || e.message) }));
      (async () => { for (const b of bufs) { req.write(b); await new Promise(r => setTimeout(r, 40)); } req.end(); })();
    });
    const name = 'сеть-которой-нет-Ж';
    const whole = Buffer.from(JSON.stringify({ netKey: name, raw: '00' }), 'utf8');
    const cut = whole.indexOf(Buffer.from('Ж', 'utf8')) + 1;         // посреди двухбайтной буквы
    const r = await sendRaw([whole.subarray(0, cut), whole.subarray(cut)]);
    say(r.status === 400 && r.text.includes(name),
        'R8-12: буква на границе кусков тела не портится — мост получает то, что отправлено', `${r.status} ${r.text.slice(0, 90)}`);
    // Слишком большое тело: обещанный ответ 413, а не оборванное соединение.
    const big = Buffer.alloc(9 * 1024 * 1024, 0x20);
    const r2 = await sendRaw([big]);
    say(r2.status === 413 && /TOO_BIG/.test(r2.text), 'R8-12: тело больше предела получает ответ 413, а не обрыв связи', `${r2.status} ${r2.text.slice(0, 60)}`);
    // И мост после этого жив.
    say((await get('/health')).status === 200, 'после слишком большого тела мост продолжает отвечать');
  }

  console.log('\n── чужая страница до моста не дотягивается ──');
  {
    // Находка внешнего ревью, воспроизведённая на живом мосту: `access-control-
    // allow-origin: *` позволял ЛЮБОМУ открытому сайту сделать
    // POST /wallet/prepare {sendAll:true} и получить подписанные байты — дальше
    // их можно опубликовать хоть своим узлом. CORS не запрещает отправку
    // запроса, он лишь решает, читать ли ответ, а звёздочка читать разрешала.
    const post = async (p, body, headers = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      let j = null; try { j = JSON.parse(await r.text()); } catch {}
      return { status: r.status, code: j && j.code, acao: r.headers.get('access-control-allow-origin') };
    };
    const evil = { origin: 'https://evil.example' };
    const mine = { origin: `http://127.0.0.1:${port}` };

    const a = await post('/wallet/prepare', { toAddress: 'x', sendAll: true }, evil);
    say(a.status === 403 && a.code === 'CROSS_ORIGIN', 'подготовка перевода с чужого сайта отвергается', `${a.status} ${a.code}`);
    const b = await post('/wallet/send', { raw: 'aa' }, evil);
    say(b.status === 403 && b.code === 'CROSS_ORIGIN', 'отправка с чужого сайта — тоже');
    const c = await post('/wallet/balance', {}, evil);
    say(c.status === 403 && c.code === 'CROSS_ORIGIN', 'и даже баланс чужому сайту не показывается');
    say(a.acao === null && c.acao === null, 'чужому origin ответ читать не разрешается (нет allow-origin)');

    const own = await post('/decode', { raw: '00', netKey: 'btc-regtest' }, mine);
    say(own.status !== 403, 'своя страница по-прежнему работает', String(own.status));

    // Простой кросс-origin запрос идёт БЕЗ предварительной проверки браузера,
    // поэтому тело без application/json не принимается вовсе.
    const plain = await fetch(`http://127.0.0.1:${port}/wallet/balance`, { method: 'POST', body: '{}' });
    const pj = await plain.json().catch(() => ({}));
    say(plain.status === 415 && pj.code === 'BAD_CONTENT_TYPE', 'тело без content-type: application/json отвергается', `${plain.status} ${pj.code}`);

    // Запрос, помеченный браузером как пришедший с другого сайта.
    const sf = await post('/wallet/balance', {}, { 'sec-fetch-site': 'cross-site' });
    say(sf.status === 403 && sf.code === 'CROSS_ORIGIN', 'браузерная пометка cross-site тоже отвергается');

    // Адрес узла из запроса — это SSRF: мост ходил бы куда скажут.
    const ssrf = await post('/inspect', { bundle: {}, rpcs: ['http://169.254.169.254/latest/meta-data/'] }, mine);
    say(ssrf.code === 'REMOTE_RPC', 'нелокальный адрес узла в запросе отвергается', String(ssrf.code));

    // DNS rebinding: атакующий домен указывает на 127.0.0.1, и у запроса Origin
    // совпадает с Host — «origin равен host» такую страницу пропускала. Поэтому
    // проверяется сам Host: он обязан быть локальным именем.
    // Заголовок Host через fetch не подменить (браузерный API его запрещает),
    // поэтому запрос собирается вручную — ровно так, как это сделал бы браузер
    // после подмены DNS.
    const rawRequest = (method, path, headers = {}, body = null) => new Promise((resolve, reject) => {
      const req = require('http').request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = ''; res.on('data', (c) => { text += c; });
        res.on('end', () => { let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, code: j && j.code }); });
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
    const rebind = await rawRequest('POST', '/wallet/balance',
      { host: `evil.example:${port}`, origin: `http://evil.example:${port}`, 'content-type': 'application/json' }, '{}');
    say(rebind.status === 403 && rebind.code === 'BAD_HOST',
        'запрос на чужое имя, ведущее в 127.0.0.1, отвергается', `${rebind.status} ${rebind.code}`);
    const rebindGet = await rawRequest('GET', '/wallet', { host: `evil.example:${port}` });
    say(rebindGet.status === 403 && rebindGet.code === 'BAD_HOST',
        'и даже без Origin: состояние кошелька чужому имени не отдаётся', `${rebindGet.status} ${rebindGet.code}`);
    const normal = await rawRequest('GET', '/health', { host: `127.0.0.1:${port}` });
    say(normal.status === 200, 'обычный локальный запрос работает как прежде', String(normal.status));

    // Обходы проверки Host, которые стоит закрыть строже (все проверены сырым HTTP).
    const line = (text) => new Promise((resolve) => {
      const sock = require('net').connect(port, '127.0.0.1', () => sock.write(text));
      let out = ''; sock.on('data', (d) => { out += d; });
      const done = () => resolve({ first: (out.split('\r\n')[0] || '').trim(), code: (out.match(/"code":"([A-Z_]+)"/) || [])[1] || '' });
      sock.on('end', done); sock.on('error', done);
      setTimeout(() => { sock.destroy(); done(); }, 3000);
    });
    const body = '{}';
    const head = (extra) => `Host: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n${extra}Content-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
    const abs = await line(`POST http://evil.example/wallet/balance HTTP/1.1\r\n${head('')}`);
    say(abs.code === 'BAD_REQUEST_TARGET', 'запрос в абсолютной форме не принимается', abs.first);
    const dup = await line(`POST /wallet/balance HTTP/1.1\r\nHost: evil.example\r\n${head('')}`);
    say(dup.code === 'BAD_HOST', 'два заголовка Host — отказ', dup.first);
    const noHost = await line(`POST /wallet/balance HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    say(noHost.code === 'BAD_HOST', 'запрос вовсе без Host — отказ', noHost.first);
    const atSign = await line(`POST /wallet/balance HTTP/1.1\r\nHost: 127.0.0.1:${port}@evil.example\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    say(atSign.code === 'BAD_HOST', 'Host с чужим именем после @ — отказ', atSign.first);
    const ctDup = await line(`POST /wallet/balance HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: text/plain\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    say(ctDup.code === 'BAD_CONTENT_TYPE', 'два разных content-type — отказ', ctDup.first);
    const ctCharset = await line(`POST /wallet/balance HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    say(ctCharset.code !== 'BAD_CONTENT_TYPE' && ctCharset.code !== 'BAD_HOST', 'обычный json с charset проходит', ctCharset.first);

    // Кривая percent-кодировка роняла ВЕСЬ процесс моста.
    const broken = await fetch(`http://127.0.0.1:${port}/%`);
    say(broken.status === 400, 'кривой адрес даёт 400, а не падение процесса', String(broken.status));
    say((await get('/pulse_test_utxo.html')).status === 200, 'мост после этого жив и продолжает отдавать пульт');

    // Секрет, завёрнутый в тринадцать объектов, раньше проходил молча.
    let deep = { privkey: 'aa'.repeat(32) };
    for (let i = 0; i < 13; i++) deep = { wrap: deep };
    const d = await post('/decode', deep, mine);
    say(['TOO_DEEP', 'SECRET_REJECTED'].includes(d.code), 'глубоко спрятанный секрет не проходит', String(d.code));

    // Учётные данные умеют прятаться в значении, а не в имени поля.
    const creds = await post('/decode', { node: 'http://user:pass@127.0.0.1:18443/' }, mine);
    say(creds.code === 'SECRET_REJECTED', 'адрес с логином и паролем в значении отвергается', String(creds.code));
  }
  await new Promise(r => server.close(r));

  // ── R-35: публикация не берётся со слов узла ────────────────────────────────
  // У моста два пути в сеть: /wallet/send (встроенный кошелёк) и /broadcast
  // (кошелёк узла). Второй возвращал txid, который НАЗВАЛ узел, и не проверял,
  // что перевод вообще опубликован. Узел, ответивший чужим txid, отправлял
  // человека к несуществующей транзакции в обозревателе. Теперь правила общие.
  console.log('\n── ответ узла читается с потолком ──');
  {
    // Матрица атак утверждает: узел «не может уронить модуль». Без потолка это
    // было неверно — 200 МБ ответа съедали 400 МБ памяти. Теперь у ответа есть
    // конечный размер, и превышение — типизированный отказ, а не падение.
    const http = require('http');
    const { makeRpc } = require('../../scripts/pult_bridge.js');
    const flood = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"result":"');
      const chunk = 'A'.repeat(1024 * 1024);
      let n = 0;
      const t = setInterval(() => {
        if (n++ >= 80) { clearInterval(t); try { res.end('","error":null,"id":1}'); } catch { /* закрыт */ } }
        else { try { res.write(chunk); } catch { clearInterval(t); } }
      }, 0);
    });
    await new Promise(r => flood.listen(0, '127.0.0.1', r));
    const before = process.memoryUsage().heapUsed;
    let err = null;
    try { await makeRpc(`http://127.0.0.1:${flood.address().port}/`)('getblockcount'); }
    catch (e) { err = e.message; }
    const grewMb = (process.memoryUsage().heapUsed - before) / 1048576;
    say(err !== null && /больше \d+ МБ/.test(err), 'огромный ответ узла отвергается по размеру', String(err).slice(0, 50));
    say(grewMb < 100, 'и память на нём не растёт неограниченно', `+${grewMb.toFixed(0)} МБ`);
    await new Promise(r => flood.close(r));
  }

  console.log('\n── адрес узла с паролем можно не светить в списке процессов ──');
  {
    // /proc/<pid>/cmdline на Linux читают ВСЕ пользователи машины, поэтому
    // `--rpc http://user:pass@…` показывает пароль от узла постороннему.
    const fsx = require('fs'), osx = require('os'), pathx = require('path');
    const f = pathx.join(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'av-rpcf-')), 'rpc.txt');
    fsx.writeFileSync(f, 'http://av:avtest@127.0.0.1:18443/\n', { mode: 0o600 });
    const saved = [...process.argv];
    process.argv.push('--rpc-file', f);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const b = require('../../scripts/pult_bridge.js');
    const st = await b.routes['GET /health']({});
    say(st.ok === true, 'мост поднимается с адресом узла ИЗ ФАЙЛА, а не из аргументов');
    process.argv.length = 0; process.argv.push(...saved);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    require('../../scripts/pult_bridge.js');
    fsx.rmSync(pathx.dirname(f), { recursive: true, force: true });
  }

  console.log('\n── подтверждение человека спрашивается по умолчанию ──');
  {
    // Класс «действие без подписи второй стороны». У горячего кошелька
    // вторая сторона — человек. Раньше его подтверждение включалось флагом, то
    // есть по умолчанию любая программа на этой машине двигала деньги молча.
    const { confirmSendsFrom } = require('../../scripts/pult_bridge.js');
    say(confirmSendsFrom([], true) === true, 'есть терминал — подтверждение спрашивается само');
    say(confirmSendsFrom([], false) === false, 'нет терминала — спрашивать некого, но и молча не запрещаем');
    say(confirmSendsFrom(['--confirm'], false) === true, 'явное включение сильнее отсутствия терминала');
    say(confirmSendsFrom(['--no-confirm'], true) === false, 'выключить можно, но только осознанно');
    say(confirmSendsFrom(['--confirm', '--no-confirm'], true) === false, 'при споре флагов побеждает ВЫКЛЮЧЕНО — тише, но честнее');
  }

  console.log('\n── в терминале одновременно ждёт только ОДИН перевод ──');
  {
    // Терминал один. Два перевода, пришедшие одновременно, открывали два чтения
    // одного stdin: два вопроса вперемешку, а введённое «да» доставалось тому,
    // кто первым перехватил строку. Человек мог подтвердить не тот перевод,
    // который читал.
    const bridge = require('../../scripts/pult_bridge.js');
    let release; const held = new Promise(r => { release = r; });
    const first = bridge.withConfirmLock(() => held);
    let second = null;
    try { await bridge.withConfirmLock(async () => 'не должно случиться'); }
    catch (e) { second = e.code; }
    say(second === 'CONFIRM_BUSY', 'второй перевод получает отказ, пока первый ждёт ответа в терминале', String(second));
    release('да');
    say(await first === 'да', 'первый перевод доводится до ответа человека');
    // Замок обязан сняться, иначе мост «залипнет» навсегда после первого же перевода.
    say(await bridge.withConfirmLock(async () => 'свободно') === 'свободно',
        'после ответа замок снят — следующий перевод подтверждается как обычно');
    // И снимается даже если подтверждение провалилось.
    try { await bridge.withConfirmLock(async () => { throw new Error('отказ'); }); } catch { /* ожидаемо */ }
    say(await bridge.withConfirmLock(async () => 'снова свободно') === 'снова свободно',
        'замок снимается и после отказа, а не только после успеха');
  }

  console.log('\n── публикация проверяется, а не принимается на слово ──');
  {
    const http = require('http');
    // Поддельный узел: отвечает тем, что ему велят, — так и проверяется доверие.
    let behave = 'честный', sentToNode = 0;
    const fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let m = '', id = 0;
        try { const j = JSON.parse(body); m = j.method; id = j.id; } catch {}
        const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ...o, id })); };
        // Сеть узла сверяется по нулевому блоку ДО публикации (R8-6).
        if (m === 'getblockhash')
          return reply({ result: behave === 'другая сеть' ? '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206'
                                                          : require('../../src/vault/network_rules/networks.js').NETWORKS[bundle.netKey].genesis, error: null });
        if (m === 'sendrawtransaction') {
          sentToNode++;
          return reply({ result: behave === 'чужой txid' ? 'ff'.repeat(32) : L0.cancel.txid, error: null });
        }
        if (behave === 'молчит о переводе')
          return reply({ result: null, error: { code: -5, message: 'No such mempool transaction' } });
        if (m === 'getmempoolentry') return reply({ result: { fee: 0.00001 }, error: null });
        return reply({ result: null, error: { code: -32601, message: 'нет такого метода' } });
      });
    });
    await new Promise(r => fake.listen(0, '127.0.0.1', r));
    const fakeUrl = `http://127.0.0.1:${fake.address().port}/`;
    process.env.AV_PULT_RPC = fakeUrl;
    process.argv.push('--allow-send');
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const sendable = require('../../scripts/pult_bridge.js').routes;
    const call = async (raw) => {
      try { return await sendable['POST /broadcast']({ netKey: bundle.netKey, raw }); }
      catch (e) { return { code: e.code, message: e.message }; }
    };

    behave = 'чужой txid';
    const lied = await call(L0.cancel.raw);
    say(lied.code === 'BROADCAST_UNCONFIRMED', 'узел ответил ЧУЖИМ txid — это не публикация', String(lied.code));

    behave = 'молчит о переводе';
    const blind = await call(L0.cancel.raw);
    say(blind.code === 'BROADCAST_UNCONFIRMED', 'узел сказал «принято», но перевода у себя не показывает', String(blind.code));

    behave = 'честный';
    const good = await call(L0.cancel.raw);
    say(good.ok === true && good.txid === L0.cancel.txid,
        'честный узел: txid сходится с посчитанным ИЗ БАЙТОВ', String(good.txid).slice(0, 16) + '…');

    const junk = await call('00');
    say(junk.code === 'BAD_TX', 'мусорные байты отвергаются до узла', String(junk.code));

    // R8-6. Узел в ДРУГОЙ сети, чем названа в запросе: публикации быть не должно.
    // Раньше сеть нигде не сверялась с узлом, и всё, что решается по её имени
    // (запрет боевой сети, вид адресов на экране подтверждения), решалось по
    // слову страницы: назови тестовую сеть — боевой узел опубликует.
    behave = 'другая сеть';
    const before = sentToNode;
    const wrongNet = await call(L0.cancel.raw);
    say(wrongNet.code === 'NODE_NETWORK_MISMATCH' && sentToNode === before,
        'R8-6: узел в другой сети — /broadcast останавливается ДО публикации', `${wrongNet.code}, отправок ${sentToNode - before}`);
    behave = 'честный';
    await new Promise(r => fake.close(r));
  }

  console.log('\n── строгость пути «перевод через кошелёк узла» ──');
  {
    // Эти проверки жили ТОЛЬКО в test/integration/pult_send.regtest.js, а шлюз
    // мутаций его не запускает: в полном прогоне на 167 мутантов ВЫЖИЛИ M163
    // (сумма снова разбирается числом) и M164 (адрес снова не собирается
    // обратно). Код был верен, но не защищён ничем — возврат тех строк не
    // заметил бы никто. Обе проверки стоят ДО первого обращения к узлу, поэтому
    // здесь они закрываются без сети: узел указан на заведомо глухой порт.
    const vb = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'signet_rehearsal', 'bundle.json'), 'utf8'));
    const prevRpc = process.env.AV_PULT_RPC;
    process.env.AV_PULT_RPC = 'http://127.0.0.1:1/';
    process.argv.push('--allow-send', '--vault', path.join(__dirname, '..', '..', 'docs', 'signet_rehearsal'));
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
    const N = require('../../scripts/pult_bridge.js');
    N.loadVaultAddresses();
    const netKey = vb.netKey;
    const addr = 'tb1qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcr7mrzn4';
    const ask = async (body) => {
      try { const r = await N.routes['POST /prepare-send']({ netKey, toAddress: addr, amount: '0.001', ...body }); return { ok: true, r }; }
      catch (e) { return { code: e.code || null, message: e.message }; }
    };

    // M163: сумма разбирается СТРОКОЙ, точно до сатоши.
    for (const [amount, why] of [
      ['1e-7', 'запись через степень: числом это десять сатоши, строкой — не сумма'],
      ['0.123456789', 'девять знаков после точки: у сатоши их восемь'],
      ['0.0000000000000001', 'знаков больше, чем есть у монеты'],
      ['1,5', 'запятая вместо точки'],
      ['0x10', 'шестнадцатеричная запись'],
      ['0.00 1', 'пробел ВНУТРИ суммы'],
      ['+0.001', 'знак перед числом'],
      ['.001', 'точка без целой части'],
      ['Infinity', 'бесконечность'],
    ]) {
      const got = await ask({ amount });
      say(got.code === 'BAD_AMOUNT', `сумма «${amount}» отвергнута: ${why}`, String(got.code));
    }

    // Нормальная сумма мимо этой проверки проходит — иначе предыдущий пункт
    // проверял бы не строгость, а поломку.
    const fine = await ask({ amount: '0.001' });
    say(fine.code !== 'BAD_AMOUNT', 'обычная сумма 0.001 через проверку суммы проходит', String(fine.code));
    // Пробелы ПО КРАЯМ суммы — это скопированная сумма, а не ошибка: они
    // обрезаются, и сумма разбирается ТОЧНО. Внутренний пробел отвергается выше.
    const padded = await ask({ amount: '  0.001  ' });
    say(padded.code !== 'BAD_AMOUNT', 'сумма с пробелами по краям принята', String(padded.code));
    const { btcToSats } = require('../../src/vault/wallet/embedded.js');
    say(btcToSats('  0.001  ') === 100000n && btcToSats('0.00000001') === 1n && btcToSats('21000000') === 2100000000000000n,
        'сумма разбирается до сатоши точно, а не через число с плавающей точкой',
        `${btcToSats('  0.001  ')} / ${btcToSats('0.00000001')} / ${btcToSats('21000000')}`);

    // M164 и NEW-27: адрес нормализуется ОДИНАКОВО на обоих путях денег.
    // Заглавная запись bech32 по BIP-173 допустима — так её пишут QR-коды.
    const up = await ask({ toAddress: addr.toUpperCase() });
    say(up.code !== 'WRONG_NETWORK' && up.code !== 'BAD_ADDRESS',
        'адрес ЗАГЛАВНЫМИ (запись QR-кодов, BIP-173) принят, а не объявлен чужой сетью', String(up.code));
    const spaced = await ask({ toAddress: `  ${addr} ` });
    say(spaced.code !== 'WRONG_NETWORK' && spaced.code !== 'BAD_ADDRESS',
        'адрес с пробелами по краям принят: скопированный адрес — это верный адрес', String(spaced.code));
    // Смешанный регистр остаётся запрещённым: BIP-173 требует отвергать, иначе
    // контрольная сумма перестаёт защищать от опечатки.
    const mixed = await ask({ toAddress: 'TB1Qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcr7mrzn4' });
    say(mixed.code === 'WRONG_NETWORK', 'адрес СМЕШАННЫМ регистром отвергнут (BIP-173)', String(mixed.code));
    // Чужая сеть по-прежнему не проходит.
    const wrong = await ask({ toAddress: 'bcrt1qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrzxs7ej' });
    say(wrong.code === 'WRONG_NETWORK', 'адрес другой сети отвергнут', String(wrong.code));

    // NEW-28: запрет «не переводить в свой сейф» больше не зависит от регистра.
    // Раньше адрес сейфа ЗАГЛАВНЫМИ этот запрет не срабатывал, и спасала только
    // обратная сборка — то есть защиту держал совсем другой дефект. Стоило
    // разрешить заглавную запись (а по BIP-173 она допустима), и монета ушла бы
    // в сейф навсегда.
    const vaultAddr = [...N.VAULT_ADDRESSES.keys()].find(a => a.startsWith('tb1'));
    say(!!vaultAddr, 'адрес сейфа для проверки найден', String(vaultAddr).slice(0, 18) + '…');
    for (const [variant, label] of [
      [vaultAddr, 'как есть'],
      [vaultAddr.toUpperCase(), 'ЗАГЛАВНЫМИ'],
      [`  ${vaultAddr.toUpperCase()}  `, 'ЗАГЛАВНЫМИ и с пробелами'],
    ]) {
      const got = await ask({ toAddress: variant });
      say(got.code === 'VAULT_ADDRESS', `перевод на адрес СЕЙФА (${label}) отвергнут`, String(got.code));
    }

    // Запрет сейфа обязан стоять САМ, без опоры на нормализацию: на пути
    // /wallet/prepare он проверяет адрес ДО открытия кошелька (и потому до
    // нормализации сетью) — там заглавный адрес сейфа раньше проходил насквозь.
    for (const [variant, label] of [
      [vaultAddr, 'как есть'],
      [vaultAddr.toUpperCase(), 'ЗАГЛАВНЫМИ'],
      [`  ${vaultAddr.toUpperCase()} `, 'ЗАГЛАВНЫМИ и с пробелами'],
    ]) {
      let code = null;
      try { await N.routes['POST /wallet/prepare']({ toAddress: variant, amount: '0.001' }); }
      catch (e) { code = e.code; }
      say(code === 'VAULT_ADDRESS', `/wallet/prepare: адрес СЕЙФА (${label}) отвергнут до всего остального`, String(code));
    }

    // ТРЕТИЙ ПУТЬ: публикация готовых байтов. Запрета на адрес сейфа здесь не
    // было вовсе — считалось, что хватит метки на экране подтверждения, а её нет
    // при запуске без терминала (служба, nohup). Законный переход самого сейфа
    // при этом платит НА адрес сейфа, и он обязан проходить: отличаем по txid,
    // который известен заранее из паспорта.
    {
      const btcs = require('@scure/btc-signer');
      const { hex } = require('@scure/base');
      const { NETWORKS } = require('../../src/vault/network_rules/networks.js');
      const card = NETWORKS[netKey];
      const payTo = (address) => {
        const t = new btcs.Transaction({ allowUnknownOutputs: true });
        t.addInput({ txid: new Uint8Array(32).fill(1), index: 0, sequence: 0xffffffff });
        t.addOutput({ script: btcs.OutScript.encode(btcs.Address(card).decode(address)), amount: 10_000n });
        return hex.encode(t.toBytes(true, true));
      };
      let code = null;
      try { await N.routes['POST /broadcast']({ netKey, raw: payTo(vaultAddr) }); }
      catch (e) { code = e.code; }
      say(code === 'VAULT_ADDRESS', 'публикация обычных байтов с выходом на адрес СЕЙФА отвергнута', String(code));
      // Тот же адрес заглавными — запрет не обходится сменой регистра.
      let up = null;
      try { await N.routes['POST /broadcast']({ netKey, raw: payTo(vaultAddr.toUpperCase()) }); }
      catch (e) { up = e.code; }
      say(up === 'VAULT_ADDRESS', 'то же самое, если адрес сейфа набран ЗАГЛАВНЫМИ', String(up));
      // Обычный чужой адрес через этот запрет проходит (дальше упрётся в узел).
      let other = null;
      try { await N.routes['POST /broadcast']({ netKey, raw: payTo(addr) }); }
      catch (e) { other = e.code; }
      say(other !== 'VAULT_ADDRESS', 'обычный адрес публикацию не блокирует', String(other));
      // И законный предподписанный переход сейфа НЕ запрещён: его txid известен.
      const vb2 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'signet_rehearsal', 'bundle.json'), 'utf8'));
      const cancel = vb2.presigned.chain.levels[0].cancel;
      let legit = null;
      try { await N.routes['POST /broadcast']({ netKey, raw: cancel.raw }); }
      catch (e) { legit = e.code; }
      say(legit !== 'VAULT_ADDRESS',
          'законная предподписанная ОТМЕНА сейфа публикуется: она платит на адрес сейфа по замыслу', String(legit));

      // R8-6. Запрет сравнивает СКРИПТЫ, а не адреса в алфавите сети из запроса.
      // С чужим названием сети тот же выход сейфа записывался бы с другим
      // префиксом (ltc1…, bcrt1… вместо tb1…), в таблицу адресов не попадал — и
      // запрет молчал. Перебираем все сети, которые мост вообще знает.
      const rawToVault = payTo(vaultAddr);
      const leaked = [];
      for (const other of Object.keys(NETWORKS).filter(k => k !== netKey && NETWORKS[k].chain !== 'main')) {
        let c = null;
        try { await N.routes['POST /broadcast']({ netKey: other, raw: rawToVault }); } catch (e) { c = e.code; }
        if (c !== 'VAULT_ADDRESS') leaked.push(`${other}:${c}`);
      }
      say(leaked.length === 0, 'R8-6: чужое название сети в запросе запрет «не платить в сейф» НЕ отключает',
          leaked.join(', ') || 'все сети отвергнуты');
      // То же правило доступно всем путям публикации одной функцией.
      let direct = null;
      try { N.assertNoVaultOutputs(rawToVault); } catch (e) { direct = e.code; }
      say(direct === 'VAULT_ADDRESS', 'R8-6: проверка выходов по скриптам отвергает перевод в сейф', String(direct));
      let directLegit = 'прошла';
      try { N.assertNoVaultOutputs(cancel.raw); } catch (e) { directLegit = e.code; }
      say(directLegit === 'прошла', 'R8-6: та же проверка пропускает предподписанную отмену сейфа', directLegit);
      // И экран подтверждения помечает выход в сейф при ЛЮБОМ названии сети.
      const marked = Object.keys(NETWORKS).filter(k => NETWORKS[k].chain !== 'main' && NETWORKS[k].bech32)
        .filter(k => !N.confirmLines(cancel.raw, null, k).some(l => /АДРЕС СЕЙФА/.test(l)));   // отмена платит в сейф следующего уровня
      say(marked.length === 0, 'R8-6: метка «АДРЕС СЕЙФА» на экране подтверждения не зависит от названия сети',
          marked.join(', ') || 'есть при всех');
    }

    // Личность узла: одинаковые адреса обязаны склеиваться, разные — нет.
    // По этой метке сторож считает узлы РАЗНЫМИ узлами, а не строками списка.
    const idOf = (u) => N.makeRpc(u).nodeId;
    say(idOf('http://127.0.0.1:8332/') === idOf('http://localhost:8332')
        && idOf('http://127.0.0.1:8332') === idOf('http://user:pass@LOCALHOST:8332/')
        && idOf('http://127.0.0.1:8332') === idOf('http://[::1]:8332'),
        'localhost, 127.0.0.1 и ::1 — один и тот же узел', idOf('http://localhost:8332'));
    say(idOf('http://127.0.0.1:8332') !== idOf('http://127.0.0.1:18443'),
        'разные порты — разные узлы', `${idOf('http://127.0.0.1:8332')} / ${idOf('http://127.0.0.1:18443')}`);

    process.env.AV_PULT_RPC = prevRpc;
    process.argv.splice(process.argv.indexOf('--allow-send'), 3);
    delete require.cache[require.resolve('../../scripts/pult_bridge.js')];
  }

  console.log('\n── узел не может увести мост на другой хост ──');
  {
    // Обещание кода — «мост ходит только на 127.0.0.1». Оно держалось на
    // assertLocalRpc, который проверяет ПЕРВЫЙ адрес, а fetch по умолчанию идёт
    // по перенаправлению куда угодно, сохраняя метод и тело. Проверено на
    // стенде: мост уходил на 127.0.0.2 — хост, который assertLocalRpc ОТВЕРГАЕТ.
    const http = require('http');
    const { makeRpc } = require('../../scripts/pult_bridge.js');
    let hitFar = false;
    const far = http.createServer((q, r) => { hitFar = true; r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ result: 'увели', error: null })); });
    await new Promise(r => far.listen(0, '127.0.0.1', r));
    const near = http.createServer((q, r) => { r.writeHead(307, { location: `http://127.0.0.1:${far.address().port}/` }); r.end(); });
    await new Promise(r => near.listen(0, '127.0.0.1', r));
    let err = null, res = null;
    try { res = await makeRpc(`http://127.0.0.1:${near.address().port}/`)('getblockcount'); }
    catch (e) { err = e.message; }
    say(res === null && /перенаправлен/i.test(String(err)), 'узел, ответивший перенаправлением, получает типизированный отказ', String(err).slice(0, 70));
    say(hitFar === false, 'мост по перенаправлению НЕ пошёл: второй хост не получил ни одного запроса');
    await new Promise(r => near.close(r));
    await new Promise(r => far.close(r));
  }

  console.log('\n── /inspect: работа, заказанная страницей, ограничена ──');
  {
    // Список адресов узлов приходит со страницы, и потолка не было: сторож
    // опрашивает их ВСЕ разом, а мост однопоточный. Тот же класс, что NEW-23.
    const { routes: R2 } = require('../../scripts/pult_bridge.js');
    const many = Array.from({ length: 9 }, (_, i) => `http://127.0.0.1:${18443 + i}/`);
    let code = null;
    try { await R2['POST /inspect']({ bundle, rpcs: many }); } catch (e) { code = e.code; }
    say(code === 'TOO_MANY_RPC', 'девять адресов узлов отвергнуты потолком', String(code));
    let far = null;
    try { await R2['POST /inspect']({ bundle, rpcs: ['http://8.8.8.8:8332/'] }); } catch (e) { far = e.code; }
    say(far === 'REMOTE_RPC', 'нелокальный адрес узла отвергнут', String(far));
  }

  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
