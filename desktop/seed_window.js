// Окно фраз: показ новой фразы, проверка записи, ввод фразы с подсветкой слов.
//
// Всё строится через createElement и textContent — ни одной вставки разметки
// строкой. Фразу окно получает от главного процесса (window.seedUI) и держит
// только на экране: уходя с экрана показа, слова убираются из окна.

(function () {
  'use strict';
  const L = window.SeedLogic, ui = window.seedUI, app = document.getElementById('app');
  let lang = 'ru';
  const T = (key, vars) => L.tr(lang, key, vars);

  function el(tag, props, kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'text') e.textContent = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids || []) if (c) e.appendChild(c);
    return e;
  }
  const show = (...nodes) => { app.replaceChildren(...nodes.filter(Boolean)); };
  const field = (label, value, hint) => el('div', { class: 'field' }, [
    el('div', { class: 'l', text: label }), el('div', { class: 'v', text: value }), hint ? el('div', { class: 'hint', text: hint }) : null]);
  const fail = (e) => T('err', { m: (e && e.message ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (Error: )?/, '') });
  const cancelBtn = () => el('button', { text: T('btn_cancel'), on: { click: () => ui.cancel().catch(() => window.close()) } });

  // Поле слова: номер + ввод, без автозаполнения и проверки орфографии.
  function wordInput(label) {
    const input = el('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    const cell = el('div', { class: 'cell' }, [el('span', { class: 'n', text: label }), input]);
    return { cell, input, paint(state) { cell.className = 'cell' + (state === 'empty' ? '' : ' ' + state); } };
  }

  // ── создание: показать фразу → проверить запись → (UTXO) сохранить в файл ──
  async function showPhrase() {
    const t = await ui.task();
    if (t.kind === 'vault-phrases') return t.file ? fileStage(t) : vaultPhrase(t);
    const utxo = t.kind === 'create-utxo', wallet = t.kind === 'create-wallet';
    const words = el('div', { class: 'grid' }, t.words.map((w, i) =>
      el('div', { class: 'cell' }, [el('span', { class: 'n', text: (i + 1) + '.' }), el('span', { class: 'w', text: w })])));
    show(
      el('h1', { text: wallet ? T('title_create_wallet') : utxo ? T('title_create_utxo') : T('title_create_eth', { name: L.keyName(lang, t.walletId) }) }),
      el('div', { class: 'warn', text: T('warn_write') }),
      utxo ? el('div', { class: 'note', text: T('utxo_about') }) : null,
      wallet ? el('div', { class: 'note', text: T('wallet_about') }) : null,
      words,
      wallet ? el('div', {}, [field(T('lbl_btc'), t.addresses.btc[0]), field(T('lbl_ltc'), t.addresses.ltc[0], T('wallet_addr_hint'))])
        : utxo ? field(T('lbl_fp'), t.fingerprint, T('fp_hint')) : field(T('lbl_address'), t.address),
      el('div', { class: 'row', style: 'margin-top:14px' }, [
        el('button', { class: 'gold grow', text: T('btn_written'), on: { click: () => verifyStage(t.kind).catch(showError) } }),
        cancelBtn()]));
  }

  // Новый сейф BTC/LTC: две фразы по очереди — основная фраза сейфа (ключи вывода) и
  // запасная фраза (аварийный ключ, хранить ОТДЕЛЬНО). Каждая — с проверкой записи.
  function vaultPhrase(t) {
    const owner = t.role === 'owner';
    const words = el('div', { class: 'grid' }, t.words.map((w, i) =>
      el('div', { class: 'cell' }, [el('span', { class: 'n', text: (i + 1) + '.' }), el('span', { class: 'w', text: w })])));
    show(
      el('h1', { text: T(owner ? 'title_vault_owner' : 'title_vault_revault') }),
      el('div', { class: 'warn', text: T('warn_write') }),
      el('div', { class: 'note', text: T(owner ? 'vault_owner_about' : 'vault_revault_about') }),
      words,
      field(T('lbl_vault_addr'), t.address),
      el('div', { class: 'row', style: 'margin-top:14px' }, [
        el('button', { class: 'gold grow', text: T('btn_written'), on: { click: () => verifyStage(t.kind, t.role).catch(showError) } }),
        cancelBtn()]));
  }

  // Строка восстановления: пока её нет вне этого компьютера, сейф держится на одном диске. Дальше — только после записи файла.
  function fileStage(t) {
    const status = el('div', { class: 'status' }), save = el('button', { class: 'grow', text: T('btn_save') });
    const done = el('button', { class: 'gold grow', text: T('btn_file_done'), disabled: true, on: { click: () => ui.done().catch(showError) } });
    const ready = (p) => { status.className = 'status green'; status.textContent = T('file_saved', { p }); done.disabled = false; };
    save.addEventListener('click', async () => {
      save.disabled = true;
      try { ready((await ui.save()).path); }
      catch (e) { status.className = 'status red'; status.textContent = fail(e); }
      save.disabled = false;
    });
    show(
      el('h1', { text: T(t.total ? 'title_vault_file_last' : 'title_vault_file') }),
      el('div', { class: 'warn', text: T('vault_file_why') }),
      el('div', { class: 'note', text: T('vault_file_where') }),
      field(T('lbl_vault_addr'), t.address),
      status,
      el('div', { class: 'row', style: 'margin-top:14px' }, [save, done, cancelBtn()]));
    if (t.saved) ready(t.saved);
  }

  async function verifyStage(kind, role = null) {
    const utxo = kind === 'create-utxo', wallet = kind === 'create-wallet', vault = kind === 'vault-phrases';
    const { positions } = await ui.challenge();
    const status = el('div', { class: 'status' });
    const set = new Set(WORDS);
    const rows = positions.map(p => ({ p, ...wordInput(T('word_n', { n: p })) }));
    const check = el('button', { class: 'gold grow', text: T('btn_check'), disabled: true });
    const repaint = () => {
      let ready = true;
      for (const r of rows) {
        const st = L.wordState(r.input.value, set, WORDS);
        r.paint(st);
        if (st !== 'ok') ready = false;
      }
      check.disabled = !ready;
      status.className = 'status'; status.textContent = '';
    };
    rows.forEach(r => r.input.addEventListener('input', repaint));
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        const answers = {};
        rows.forEach(r => { answers[r.p] = r.input.value; });
        const res = await ui.verify({ answers });
        if (res.ok) { if (res.next) { showPhrase().catch(showError); return; } if (!res.closed) (wallet ? walletDoneStage() : savedStage()); return; }
        rows.forEach(r => { if (res.wrong.includes(r.p)) r.paint('bad'); });
        status.className = 'status red';
        status.textContent = T('verify_wrong', { n: L.nums(lang, res.wrong) });
      } catch (e) { status.className = 'status red'; status.textContent = fail(e); }
      check.disabled = false;
    });
    show(
      el('h1', { text: vault ? T(role === 'owner' ? 'title_vault_owner' : 'title_vault_revault') : wallet ? T('title_create_wallet') : utxo ? T('title_create_utxo') : T('btn_check') }),
      el('div', { class: 'note', text: T('verify_hint') }),
      el('div', { class: 'grid' }, rows.map(r => r.cell)),
      status,
      el('div', { class: 'row' }, [check, el('button', { text: T('btn_again'), on: { click: () => showPhrase().catch(showError) } }), cancelBtn()]));
    rows[0].input.focus();
  }

  // Кошелёк BTC/LTC: запись проверена — адреса и «готово». В файл фраза не пишется.
  async function walletDoneStage() {
    const t = await ui.task();
    show(
      el('h1', { text: T('title_create_wallet') }),
      el('div', { class: 'ok', text: T('verify_ok_wallet') }),
      field(T('lbl_btc'), t.addresses.btc[0]),
      field(T('lbl_ltc'), t.addresses.ltc[0], T('wallet_addr_hint')),
      el('div', { class: 'row', style: 'margin-top:14px' }, [el('button', { class: 'gold grow', text: T('btn_done'), on: { click: () => ui.done().catch(showError) } })]));
  }

  function savedStage() {
    const status = el('div', { class: 'status grey' });
    const save = el('button', { text: T('btn_save') });
    save.addEventListener('click', async () => {
      save.disabled = true;
      try { const r = await ui.save(); status.className = 'status green'; status.textContent = T('saved', { p: r.path }); }
      catch (e) { status.className = 'status red'; status.textContent = fail(e); }
      save.disabled = false;
    });
    show(
      el('h1', { text: T('title_create_utxo') }),
      el('div', { class: 'ok', text: T('verify_ok_utxo') }),
      el('div', { class: 'hint', text: T('save_hint') }),
      status,
      el('div', { class: 'row' }, [save, el('button', { class: 'gold grow', text: T('btn_done'), on: { click: () => ui.done().catch(showError) } })]));
  }

  // ── ввод фразы: импорт ключа ETH или проверка фразы UTXO ──
  function enterStage(t, n, preset) {
    const utxo = false;                                       // фраза UTXO — 12 или 24 слова, как у ключей
    const check = t.kind === 'check-utxo' || t.kind === 'check-wallet';   // проверка, а не восстановление ключа
    const checkUtxo = t.kind === 'check-utxo';
    const vo = t.kind === 'vault-revault' && !!t.owner;       // основная фраза: восстановить сейф
    const vr = t.kind === 'vault-revault' && !vo, vb = vr && t.back === true;   // запасная фраза: вывод из FORTRESS; vb — телефон потерян
    const vp = t.kind === 'vault-password';                   // основная фраза сейфа вместо забытого пароля
    const restoreAll = t.kind === 'restore-all';              // одна фраза → кошелёк Ethereum + BTC/LTC
    const login = t.kind === 'import-utxo' || restoreAll;     // вход в свой кошелёк: 12–24 слова
    const LENGTHS = login ? [12, 15, 18, 21, 24] : [12, 24];
    const set = new Set(WORDS);
    const status = el('div', { class: 'status grey' });
    const extra = el('div');
    const submit = el('button', { class: 'gold grow', text: T(vp ? 'btn_pass_go' : vb ? 'btn_vault_back' : vr ? 'btn_sign_revault' : check ? 'btn_done' : login ? 'btn_login' : 'btn_restore'), disabled: true });
    const rows = Array.from({ length: n }, (_, i) => wordInput((i + 1) + '.'));
    let gen = 0;                       // поколение ввода: устаревший ответ проверки отбрасывается

    const refresh = async () => {
      const my = ++gen;
      submit.disabled = true;
      extra.replaceChildren();
      const states = rows.map(r => L.wordState(r.input.value, set, WORDS));
      rows.forEach((r, i) => r.paint(states[i]));
      const s = L.summary(states);
      if (s.kind === 'bad') { status.className = 'status red'; status.textContent = T('st_bad', { n: L.nums(lang, s.nums) }); return; }
      if (s.kind === 'count') { status.className = 'status grey'; status.textContent = T('st_count', { k: s.k, n: s.n }); return; }
      if (s.kind === 'partial') { status.className = 'status yellow'; status.textContent = T('st_partial', { n: L.nums(lang, s.nums) }); return; }
      status.className = 'status grey'; status.textContent = T('st_checking');
      let res;
      try { res = await ui.validate({ words: rows.map(r => r.input.value) }); }
      catch (e) { if (my === gen) { status.className = 'status red'; status.textContent = fail(e); } return; }
      if (my !== gen) return;          // пока шла проверка, человек изменил слово
      if (!res.ok) { status.className = 'status red'; status.textContent = T('st_cs_bad'); return; }
      if ((vp || vo) && res.match !== true) { status.className = 'status red'; status.textContent = T('st_vault_phrase_wrong'); return; }
      if (vr && res.match !== true) { status.className = 'status red'; status.textContent = T('st_revault_wrong'); return; }
      status.className = 'status green'; status.textContent = T(vp || vo ? 'st_vault_phrase_ok' : vr ? 'st_revault_ok' : 'st_ok');
      if (res.address) extra.replaceChildren(field(T('lbl_address'), res.address));
      if (res.fingerprint) extra.replaceChildren(field(T('lbl_fp'), res.fingerprint, T('fp_hint')));
      if (res.wallet) extra.replaceChildren(
        ...(res.eth ? [field(T('lbl_eth_owner'), res.eth)] : []),
        field(T('lbl_wallet_fp'), res.wallet.fingerprint),
        ...res.wallet.btc.map(a => field(T('lbl_btc'), a)),
        ...res.wallet.ltc.map(a => field(T('lbl_ltc'), a)),
        el('div', { class: 'hint', text: T('utxo_found') }));
      if (res.addresses) extra.replaceChildren(...[['lbl_btc', res.addresses.btc], ['lbl_ltc', res.addresses.ltc]].flatMap(([k, list]) =>
        list.map((a, i) => field(T(k) + (i ? ' · ' + T('lbl_addr_n', { n: i + 1 }) : ''), a))));
      submit.disabled = false;
    };

    rows.forEach(r => r.input.addEventListener('input', () => { refresh(); }));
    rows[0].input.addEventListener('paste', (e) => {
      const p = L.parsePaste(e.clipboardData.getData('text'), n, utxo ? false : LENGTHS);
      if (p.kind === 'single') return;
      e.preventDefault();
      if (p.kind === 'fill') { p.words.forEach((w, i) => { rows[i].input.value = w; }); refresh(); return; }
      if (p.kind === 'resize') { enterStage(t, p.words.length, p.words); return; }
      status.className = 'status red';
      status.textContent = utxo ? T('paste_len_fixed', { k: p.count, n }) : T(login ? 'paste_len_any' : 'paste_len', { k: p.count });
    });
    submit.addEventListener('click', async () => {
      submit.disabled = true;
      try { const r = await ui.submit({ words: rows.map(x => x.input.value) }); if (r && r.next === 'set') passStage({ ...t, stage: 'set' }); }
      catch (e) { status.className = 'status red'; status.textContent = fail(e); submit.disabled = false; }
    });

    const len = utxo ? null : el('select', { on: { change: (e) => enterStage(t, Number(e.target.value)) } }, LENGTHS.map(v =>
      el('option', { value: String(v), selected: v === n, text: T('len_' + v) })));
    show(
      el('h1', { text: vo ? T('title_vault_restore') : vp ? T('title_vault_pass_phrase') : vb ? T('title_vault_back') : vr ? T('title_vault_revault_enter') : t.kind === 'check-wallet' ? T('title_check_wallet') : checkUtxo ? T('title_check') : restoreAll ? T('title_restore_all') : login ? T('title_import_utxo') : T('title_import', { name: L.keyName(lang, t.walletId) }) }),
      t.kind === 'import-eth' && t.replaces ? el('div', { class: 'warn', text: T('replaces', { name: L.keyName(lang, t.walletId), a: t.replaces }) }) : null,
      t.kind === 'import-utxo' && t.replaces ? el('div', { class: 'warn', text: T('utxo_replaces', { a: t.replaces }) }) : null,
      restoreAll && (t.replacesEth || t.replacesUtxo) ? el('div', { class: 'warn', text: T('restore_replaces', { a: [t.replacesEth, t.replacesUtxo].filter(Boolean).join(', ') }) }) : null,
      vo ? field(T('lbl_vault_what'), [t.owner.amount, t.owner.level].filter(Boolean).join(' · ')) : null,
      vo ? field(T('lbl_vault_addr'), t.owner.address) : null,
      el('div', { class: 'note', text: T(vo ? 'vault_restore_hint' : vp ? 'vault_pass_phrase_hint' : vb ? 'vault_back_hint' : vr ? 'vault_revault_enter_hint' : t.kind === 'check-wallet' ? 'wallet_check_hint' : restoreAll ? 'restore_all_hint' : login ? 'import_utxo_hint' : 'import_hint') }),
      vb ? el('div', { class: 'warn', text: T('vault_back_warn') }) : null,
      len,
      el('div', { class: 'grid' }, rows.map(r => r.cell)),
      el('div', { class: 'hint', text: T('legend') }),
      status, extra,
      el('div', { class: 'row' }, [submit, cancelBtn()]));
    if (preset) preset.forEach((w, i) => { rows[i].input.value = w; });
    refresh();
    rows[0].input.focus();
  }

  // ── пароль сейфов: придумать, ввести, сменить ──
  function passField(label) {
    const input = el('input', { type: 'password', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', maxlength: '200' });
    return { input, box: el('div', { class: 'field' }, [el('div', { class: 'l', text: label }), input]) };
  }
  function passStage(t) {
    if (t.stage === 'phrase') { enterStage(t, 24); return; }
    const set = t.stage === 'set', first = passField(T(set ? 'lbl_pass_new' : 'lbl_pass')), again = set ? passField(T('lbl_pass_again')) : null;
    const inputs = [first, again].filter(Boolean).map(x => x.input), status = el('div', { class: 'status' });
    const go = el('button', { class: 'gold grow', text: T(set ? 'btn_pass_save' : 'btn_pass_go'), disabled: true });
    const eye = el('button', { text: T('btn_pass_show') });
    let busy = false;
    const paint = (cls, text) => { status.className = 'status ' + cls; status.textContent = text; };
    const ready = () => { go.disabled = busy || !inputs.every(i => i.value.trim()); };
    const send = async () => {
      if (go.disabled) return;
      busy = true; ready(); paint('grey', T('pass_checking'));
      inputs.forEach(i => { i.disabled = true; });
      try {
        const r = await ui.password({ password: first.input.value, repeat: again ? again.input.value : '' });
        if (r.closed) return;
        if (r.ok) { inputs.forEach(i => { i.value = ''; }); passStage({ ...t, stage: r.next }); return; }
        paint('red', T('pass_' + r.why));
      } catch (e) { paint('red', fail(e)); }
      busy = false;
      inputs.forEach(i => { i.disabled = false; });
      ready(); first.input.focus(); first.input.select();
    };
    eye.addEventListener('click', () => {
      const open = first.input.getAttribute('type') === 'text';
      inputs.forEach(i => i.setAttribute('type', open ? 'password' : 'text'));
      eye.textContent = T(open ? 'btn_pass_show' : 'btn_pass_hide');
    });
    inputs.forEach((i, n) => {
      i.addEventListener('input', () => { status.textContent = ''; ready(); });
      i.addEventListener('keydown', (e) => { if (e.key !== 'Enter') return; if (inputs[n + 1]) inputs[n + 1].focus(); else send(); });
    });
    go.addEventListener('click', send);
    const forgot = !set && t.forgot ? el('button', { text: T('btn_pass_forgot'), on: { click: async () => {
      try { await ui.forgot(); passStage({ ...t, stage: 'phrase' }); } catch (e) { paint('red', fail(e)); } } } }) : null;
    show(
      el('h1', { text: T(t.mode === 'change' ? 'title_vault_pass_change' : set ? 'title_vault_pass_new' : 'title_vault_pass_enter') }),
      t.about ? el('div', { class: 'field' }, [el('div', { class: 'l', text: T('lbl_pass_do') }), el('div', { class: 'v', text: T('pass_do_' + t.about.do, t.about) })]) : null,
      el('div', { class: 'note', text: T(set ? 'vault_pass_new_about' : 'vault_pass_enter_about') }),
      set ? el('div', { class: 'warn', text: T('vault_pass_rules') }) : null,
      first.box, again && again.box,
      set ? el('div', { class: 'hint', text: T('vault_pass_lost_hint') }) : null,
      status,
      el('div', { class: 'row' }, [go, eye, forgot, cancelBtn()]));
    first.input.focus();
  }

  // Код для телефона: части сменяются по кругу, телефон собирает их в любом порядке.
  function phoneStage(t) {
    const give = t.mode === 'give', side = 1200, cv = el('canvas', { class: 'qr' }), part = el('div', { class: 'part' }), status = el('div', { class: 'status' });
    cv.width = side; cv.height = side;
    let n = 0;
    const draw = () => {
      const rows = t.codes[n], cx = cv.getContext('2d'), px = Math.floor(side / (rows.length + 8)), at = Math.floor((side - px * rows.length) / 2);
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, side, side); cx.fillStyle = '#000';
      rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) if (r[x] === '1') cx.fillRect(at + x * px, at + y * px, px, px); });
      part.textContent = t.codes.length > 1 ? T('phone_part', { i: n + 1, n: t.codes.length }) : '';
      n = (n + 1) % t.codes.length;
    };
    draw();
    const timer = t.codes.length > 1 ? setInterval(draw, 450) : null;
    const code = give ? passField(T('lbl_phone_code')) : null, go = el('button', { class: 'gold grow', text: T(give ? 'btn_phone_ok' : 'btn_phone_done'), disabled: give });
    const send = async () => {
      if (go.disabled) return;
      go.disabled = true;
      try {
        const r = await ui.phone({ code: code ? code.input.value : '' });
        if (r.closed) { clearInterval(timer); return; }
        status.className = 'status red'; status.textContent = T('phone_wrong', { n: r.left });
      } catch (e) { status.className = 'status red'; status.textContent = fail(e); }
      if (code) { code.input.value = ''; code.input.focus(); } else go.disabled = false;
    };
    if (code) {
      code.input.setAttribute('type', 'text'); code.input.setAttribute('inputmode', 'numeric'); code.input.setAttribute('maxlength', '9');
      code.input.addEventListener('input', () => { status.textContent = ''; go.disabled = code.input.value.replace(/\s/g, '').length !== 6; });
      code.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
    }
    go.addEventListener('click', send);
    show(
      el('h1', { text: T(give ? 'title_phone_give' : 'title_phone_start') }),
      t.about && !give ? el('div', { class: 'field' }, [el('div', { class: 'l', text: T('lbl_pass_do') }), el('div', { class: 'v', text: T('pass_do_' + t.about.do, t.about) })]) : null,
      el('div', { class: 'note', text: T(give ? 'phone_give_about' : 'phone_start_about') }),
      give ? el('div', { class: 'warn', text: T('phone_give_warn') }) : null,
      cv, part, code && code.box, status,
      el('div', { class: 'row' }, [go, cancelBtn()]));
  }

  function showError(e) {
    show(el('h1', { text: 'AnchorVaultCoin' }), el('div', { class: 'warn', text: fail(e) }), el('div', { class: 'row' }, [cancelBtn()]));
  }

  let WORDS = [];
  (async () => {
    const t = await ui.task();
    lang = t.lang || 'ru';
    document.documentElement.lang = lang;
    WORDS = await ui.wordlist();
    if (t.kind === 'vault-password') passStage(t);
    else if (t.kind === 'vault-phone') phoneStage(t);
    else if (t.kind === 'vault-phrases') await showPhrase();
    else if (t.kind === 'create-eth' || t.kind === 'create-utxo' || t.kind === 'create-wallet') {
      if (t.verified) (t.kind === 'create-wallet' ? await walletDoneStage() : savedStage()); else await showPhrase();
    }
    else enterStage(t, (t.kind === 'check-utxo' || t.kind === 'vault-revault') ? 24 : 12);
  })().catch(showError);
})();
