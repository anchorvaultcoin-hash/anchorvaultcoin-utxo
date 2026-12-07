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
    if (t.kind === 'vault-phrases') return vaultPhrase(t);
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

  // Новый сейф BTC/LTC: две фразы по очереди — фраза сейфа (ключи вывода) и
  // фраза revault (аварийный ключ, хранить ОТДЕЛЬНО). Каждая — с проверкой записи.
  function vaultPhrase(t) {
    const owner = t.step === 0;
    const words = el('div', { class: 'grid' }, t.words.map((w, i) =>
      el('div', { class: 'cell' }, [el('span', { class: 'n', text: (i + 1) + '.' }), el('span', { class: 'w', text: w })])));
    show(
      el('h1', { text: T(owner ? 'title_vault_owner' : 'title_vault_revault') }),
      el('div', { class: 'warn', text: T('warn_write') }),
      el('div', { class: 'note', text: T(owner ? 'vault_owner_about' : 'vault_revault_about') }),
      words,
      field(T('lbl_vault_addr'), t.address),
      el('div', { class: 'row', style: 'margin-top:14px' }, [
        el('button', { class: 'gold grow', text: T('btn_written'), on: { click: () => verifyStage(t.kind, t.step).catch(showError) } }),
        cancelBtn()]));
  }

  async function verifyStage(kind, step = 0) {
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
      el('h1', { text: vault ? T(step === 0 ? 'title_vault_owner' : 'title_vault_revault') : wallet ? T('title_create_wallet') : utxo ? T('title_create_utxo') : T('btn_check') }),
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
    const vr = t.kind === 'vault-revault';                    // фраза revault для вывода из FORTRESS
    const restoreAll = t.kind === 'restore-all';              // одна фраза → Owner wallet (ETH) + BTC/LTC
    const login = t.kind === 'import-utxo' || restoreAll;     // вход в свой кошелёк: 12–24 слова
    const LENGTHS = login ? [12, 15, 18, 21, 24] : [12, 24];
    const set = new Set(WORDS);
    const status = el('div', { class: 'status grey' });
    const extra = el('div');
    const submit = el('button', { class: 'gold grow', text: T(vr ? 'btn_sign_revault' : check ? 'btn_done' : login ? 'btn_login' : 'btn_restore'), disabled: true });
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
      if (vr && res.match !== true) { status.className = 'status red'; status.textContent = T('st_revault_wrong'); return; }
      status.className = 'status green'; status.textContent = T(vr ? 'st_revault_ok' : 'st_ok');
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
      try { await ui.submit({ words: rows.map(r => r.input.value) }); }
      catch (e) { status.className = 'status red'; status.textContent = fail(e); submit.disabled = false; }
    });

    const len = utxo ? null : el('select', { on: { change: (e) => enterStage(t, Number(e.target.value)) } }, LENGTHS.map(v =>
      el('option', { value: String(v), selected: v === n, text: T('len_' + v) })));
    show(
      el('h1', { text: vr ? T('title_vault_revault_enter') : t.kind === 'check-wallet' ? T('title_check_wallet') : checkUtxo ? T('title_check') : restoreAll ? T('title_restore_all') : login ? T('title_import_utxo') : T('title_import', { name: L.keyName(lang, t.walletId) }) }),
      t.kind === 'import-eth' && t.replaces ? el('div', { class: 'warn', text: T('replaces', { name: L.keyName(lang, t.walletId), a: t.replaces }) }) : null,
      t.kind === 'import-utxo' && t.replaces ? el('div', { class: 'warn', text: T('utxo_replaces', { a: t.replaces }) }) : null,
      restoreAll && (t.replacesEth || t.replacesUtxo) ? el('div', { class: 'warn', text: T('restore_replaces', { a: [t.replacesEth, t.replacesUtxo].filter(Boolean).join(', ') }) }) : null,
      el('div', { class: 'note', text: T(vr ? 'vault_revault_enter_hint' : t.kind === 'check-wallet' ? 'wallet_check_hint' : restoreAll ? 'restore_all_hint' : login ? 'import_utxo_hint' : 'import_hint') }),
      len,
      el('div', { class: 'grid' }, rows.map(r => r.cell)),
      el('div', { class: 'hint', text: T('legend') }),
      status, extra,
      el('div', { class: 'row' }, [submit, cancelBtn()]));
    if (preset) preset.forEach((w, i) => { rows[i].input.value = w; });
    refresh();
    rows[0].input.focus();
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
    if (t.kind === 'vault-phrases') await showPhrase();
    else if (t.kind === 'create-eth' || t.kind === 'create-utxo' || t.kind === 'create-wallet') {
      if (t.verified) (t.kind === 'create-wallet' ? await walletDoneStage() : savedStage()); else await showPhrase();
    }
    else enterStage(t, (t.kind === 'check-utxo' || t.kind === 'vault-revault') ? 24 : 12);
  })().catch(showError);
})();
