// СЕЙФЫ И КОШЕЛЁК BTC/LTC В ПРИЛОЖЕНИИ НА ТЕЛЕФОНЕ.
//
// Это тот же интерфейс, что preload.js даёт пульту в настольном приложении:
// window.SecureUtxo и window.SecureVault. За ним — те же сервисы
// (desktop/lib/utxo_service.js, vault_service.js) и тот же движок src/vault,
// собранные в vault_mobile.js. Различия с настольной версией:
//   • хранилище: файлы движка держатся в памяти и целиком сохраняются нативным
//     плагином VaultBox (AES-256-GCM, ключ в Android Keystore);
//   • окна подтверждения и фраз — свои, внутри приложения; перед подписью телефон проверяет, что это вы;
//   • сторож: пока приложение открыто — обход раз в минуту, а в фоне — нативный
//     сторож Android (JobScheduler); планы сейфов приложение передаёт ему само.
(function () {
  'use strict';
  const A = window.AVM;
  if (!A || !window.Capacitor || !window.Capacitor.registerPlugin) return;
  const Box = window.Capacitor.registerPlugin('VaultBox');
  const Tower = window.Capacitor.registerPlugin('Watchtower');
  const Dev = window.Capacitor.registerPlugin('DeviceSecurity');
  const ROOT = '/av';
  const FS = A.memfs;
  // Подписанты переходов — Web Worker'ы (shims/child_process.js); путь — для проверки движка.
  A.E.setupSigner.configureSpawn({ script: '/setup_signer_worker.js' });

  // ── хранилище ──────────────────────────────────────────────────────────────
  let saveTimer = null, saving = Promise.resolve(), saveWarnAt = 0;
  // Сбой записи нельзя прятать в консоль: человек должен знать, что данные не сохранились на телефоне
  // (иначе после перезапуска он не найдёт сейф). Действие при этом не «откатывается» — деньги могли уже
  // уйти в сеть, поэтому — предупреждение на экране (не чаще раза в минуту) и запасная копия файлом.
  function persistNow() {
    const data = JSON.stringify({ v: 1, files: FS.snapshot(ROOT) });
    const p = saving.then(() => Box.save({ data }));
    saving = p.catch((e) => {
      console.error('[VaultBox]', e && e.message);
      if (Date.now() - saveWarnAt > 60000) {
        saveWarnAt = Date.now();
        try { if (typeof toast === 'function') toast(L('Данные не сохранились на телефоне: ', 'Data was not saved on the phone: ', '数据未能保存到手机：') + String(e && e.message || e) +
          L('. Не закрывайте приложение и сделайте копию сейфов.', '. Do not close the app and make a vault backup.', '。请勿关闭应用，并备份保险库。'), 'error', 0); } catch (_) {}
      }
    });
    return saving;
  }
  FS.setOnChange(() => { clearTimeout(saveTimer); saveTimer = setTimeout(persistNow, 50); });
  async function flush() { clearTimeout(saveTimer); await persistNow(); }
  // Перед отправкой денег в сейф: данные ОБЯЗАНЫ лежать на телефоне. Ошибка здесь не глотается — она
  // отменяет пополнение, пока сейф ещё пуст.
  async function persistStrict() {
    clearTimeout(saveTimer);
    const data = JSON.stringify({ v: 1, files: FS.snapshot(ROOT) });
    const p = saving.then(() => Box.save({ data }));
    saving = p.catch(() => {});
    await p;
  }

  // Ключи в файле — под шифрованием VaultBox; внутри файла бэкенд прозрачный.
  const backend = { isEncryptionAvailable: () => true, encryptString: (s) => new TextEncoder().encode('p:' + s),
    decryptString: (b) => { const s = new TextDecoder().decode(b); if (!s.startsWith('p:')) throw new Error('неверная запись'); return s.slice(2); } };

  // ── окна ───────────────────────────────────────────────────────────────────
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Язык пульта: S — общая переменная страницы (видна всем скриптам), иначе — сохранённый выбор.
  const lang = () => { try { const l = (typeof S !== 'undefined' && S && S.lang) || localStorage.getItem('av45l') || 'ru'; return ['ru', 'en', 'zh'].includes(l) ? l : 'en'; } catch (_) { return 'ru'; } };
  const L = (ru, en, zh) => ({ ru, en, zh }[lang()] || en);
  // Тренировка (тестовые сети): монеты ничего не стоят — окна терпимее к человеку.
  const training = () => { try { return typeof AV_NET !== 'undefined' && AV_NET === 'test'; } catch (_) { return false; } };
  function modal(html) {
    const wrap = document.createElement('div');
    wrap.dataset.win = '1';      // верхнее окно: пульт не считает нажатия в нём нажатиями под окном
    wrap.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:12px';
    wrap.innerHTML = `<div style="background:#12161d;border:1px solid #2a3347;border-radius:12px;max-width:520px;width:100%;max-height:92vh;overflow:auto;padding:14px;color:#e2e8f0;font-size:13px;line-height:1.45">${html}</div>`;
    document.body.appendChild(wrap);
    // Тренировка: экран не гаснет, пока открыто окно (фразы, подтверждения): иначе Android засыпает и окно теряется.
    let lock = null;
    try { if (training() && navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => { lock = l; if (!wrap.isConnected) l.release().catch(() => {}); }).catch(() => {}); } catch (_) {}
    return { el: wrap, q: (s) => wrap.querySelector(s), close: () => { try { if (lock) lock.release().catch(() => {}); } catch (_) {} wrap.remove(); } };
  }
  const btn = (id, text, gold) => `<button id="${id}" style="flex:1;padding:10px;border-radius:8px;border:${gold ? '0' : '1px solid #2a3347'};background:${gold ? '#d4af37' : '#1b2230'};color:${gold ? '#111' : '#e2e8f0'};font-weight:700">${esc(text)}</button>`;

  // ── «это вы?» ──────────────────────────────────────────────────────────────
  // Перед каждой подписью телефон просит палец, лицо или код. Ключи Ethereum живут в самом телефоне, и окно открывает их
  // хранилище (securewallet/IdentityCheck); ключи BTC/LTC работают здесь, поэтому для них то же окно просим мы.
  // Нет ответа «да» — нет подписи. Отказ человека равен «Отмене»; остальное — словами: что случилось, где деньги, что сделать.
  const WHY = {
    busy: () => L('Телефон уже спрашивает, вы ли это. Ответьте в том окне и нажмите кнопку ещё раз.', 'The phone is already asking if it is you. Answer in that window, then press the button again.', '手机正在确认是否为您本人。请先在该窗口中完成，然后再次点击按钮。'),
    lost: () => L('Проверка прервалась. Подписи нет, деньги на месте. Нажмите кнопку ещё раз.', 'The check was interrupted. Nothing was signed, your money is in place. Press the button again.', '验证中断。未签名，资金仍在原处。请再次点击按钮。'),
    timeout: () => L('Время проверки вышло. Подписи нет, деньги на месте. Нажмите кнопку ещё раз.', 'The check timed out. Nothing was signed, your money is in place. Press the button again.', '验证超时。未签名，资金仍在原处。请再次点击按钮。'),
    lockout: () => L('Телефон остановил проверку после нескольких неудач. Деньги на месте. Погасите экран, разблокируйте телефон кодом и нажмите кнопку ещё раз.',
      'The phone stopped the check after several failed tries. Your money is in place. Lock the phone, unlock it with your code, press the button again.', '多次失败后手机已停止验证。资金仍在原处。请锁屏并用密码解锁，然后再次点击按钮。'),
    error: () => L('Телефон не смог проверить, что это вы. Подписи нет, деньги на месте. Нажмите кнопку ещё раз.', 'The phone could not check that it is you. Nothing was signed, your money is in place. Press the button again.', '手机无法确认是您本人。未签名，资金仍在原处。请再次点击按钮。'),
  };
  WHY.away = WHY.lost;
  let toldNoLock = false, waiting = 0;
  async function itsYou(job) {
    let r; waiting++;
    try { r = await job; }
    catch (e) {
      if (e && e.code === 'CANCELLED') throw cancelled();
      if (e && e.code === 'IDENTITY') throw Object.assign(new Error((Object.prototype.hasOwnProperty.call(WHY, e.message) ? WHY[e.message] : WHY.error)()), { code: 'IDENTITY' });
      throw e;
    } finally { waiting--; }
    // Спросить было нечем: на телефоне нет ни отпечатка, ни кода. Денег из-за этого не запираем, но один раз скажем.
    if (r && r.asked === false && !toldNoLock) {
      toldNoLock = true;
      try { if (typeof toast === 'function') toast(L('На телефоне нет ни отпечатка, ни кода, поэтому проверить вас перед подписью нельзя. Поставьте блокировку экрана в настройках телефона.',
        'This phone has no fingerprint and no code, so it cannot check you before signing. Set a screen lock in the phone settings.', '此手机未设置指纹或密码，因此签名前无法确认是您本人。请在手机设置中设置屏幕锁。'), 'warning', 12000); } catch (_) {}
    }
    return r;
  }
  // Окно сервисов BTC/LTC: сначала условия, потом «это вы?». sign: false ставит сам сервис там, где подписи нет: готовая
  // отмена вывода должна уйти и без пальца, а вопрос об аварийном адресе идёт перед пополнением, где телефон спросит.
  async function approve(title, message, detail, okLabel, what) {
    if (!(await confirm(title, message, detail, okLabel))) return false;
    if (what && what.sign === false) return true;
    try { await itsYou(Dev.identity({ what: tr(title), text: tr(message), lang: lang() })); }
    catch (e) { if (e && e.code === 'CANCELLED') return false; throw e; }
    return true;
  }

  // Тексты окон и ошибок пишут движок и сервисы по-русски; перевод — общий с настольным приложением
  // (desktop/lib/texts.js). Числа, адреса и суммы не трогаются.
  const tr = (text) => A.texts.trWindow(text, lang());
  async function confirm(title, message, detail, okLabel) {
    // Окно пополнения сейфа: паспорт и ключи нового сейфа уже записаны — копия должна
    // содержать его ДО того, как деньги уйдут (сбой сразу после отправки ничего не теряет).
    if (title === 'Пополнение сейфа') { try { await saveBackup(); } catch (_) {} }
    title = tr(title); message = tr(message); detail = tr(detail); okLabel = tr(okLabel);
    return new Promise((res) => {
      const m = modal(`<div style="font-weight:800;font-size:15px;margin-bottom:6px">${esc(title)}</div>
        <div style="margin-bottom:8px">${esc(message)}</div>
        <pre style="white-space:pre-wrap;word-break:break-all;font-size:11px;background:#0b0d11;border:1px solid #2a3347;border-radius:8px;padding:8px;margin:0 0 12px">${esc(detail || '')}</pre>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', okLabel || 'OK', true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); res(false); };
      m.q('#m-ok').onclick = () => { m.close(); res(true); };
    });
  }

  function grid(words) {
    return `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:8px 0">${words.map((w, i) =>
      `<div style="background:#0b0d11;border:1px solid #2a3347;border-radius:6px;padding:6px;font-family:monospace;font-size:12px"><span style="color:#64748b">${i + 1}.</span> ${esc(w)}</div>`).join('')}</div>`;
  }
  // Одна фраза: показать → «записал» → проверить три случайных слова. Ответ — проверена ли запись.
  function showOne(title, note, phrase) {
    return new Promise((res, rej) => {
      const words = phrase.split(' ');
      const m = modal(`<div style="font-weight:800;font-size:15px">${esc(title)}</div>
        <div style="color:#fbbf24;margin:6px 0;word-break:break-all">${esc(note)}</div>${grid(words)}
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px">${esc(L('Запишите слова на бумагу по порядку. Не фотографируйте и не копируйте.',
          'Write the words on paper in order. Do not take photos or copy them.', '请按顺序把单词抄在纸上。不要拍照或复制。'))}</div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', L('Записал', 'Written down', '已抄写'), true)}</div>`);
      m.el.dataset.hold = '1';     // слова на экране: кнопка «Назад» телефона окно не закроет
      m.q('#m-no').onclick = () => { m.close(); rej(cancelled()); };
      m.q('#m-ok').onclick = () => {
        delete m.el.dataset.hold;
        // три разных случайных места (равномерно, без перекоса остатка)
        const idx = [], u = new Uint32Array(1), lim = Math.floor(0x100000000 / words.length) * words.length;
        while (idx.length < 3) { crypto.getRandomValues(u); if (u[0] >= lim) continue; const r = u[0] % words.length; if (!idx.includes(r)) idx.push(r); }
        idx.sort((a, b) => a - b);
        m.el.firstChild.innerHTML = `<div style="font-weight:800;font-size:15px;margin-bottom:8px">${esc(L('Проверка', 'Check', '核对'))}</div>
          ${idx.map((i) => `<label style="display:block;margin:6px 0">${esc(L('Слово', 'Word', '单词'))} №${i + 1}
            <input data-i="${i}" autocomplete="off" autocapitalize="off" spellcheck="false" style="width:100%;box-sizing:border-box;padding:8px;background:#0b0d11;border:1px solid #2a3347;border-radius:6px;color:#e2e8f0;font-family:monospace"></label>`).join('')}
          <div id="m-err" style="color:#fca5a5;min-height:18px"></div>
          <div style="display:flex;gap:8px">${btn('m-back', L('Назад', 'Back', '返回'))}${btn('m-chk', L('Проверить', 'Check', '核对'), true)}</div>
          ${training() ? `<div style="margin-top:8px">${btn('m-skip', L('Пропустить проверку (тренировка)', 'Skip the check (training)', '跳过核对（练习）'))}</div>` : ''}`;
        m.q('#m-back').onclick = () => { m.close(); showOne(title, note, phrase).then(res, rej); };
        const skip = m.q('#m-skip'); if (skip) skip.onclick = () => { m.close(); res(false); };
        m.q('#m-chk').onclick = () => {
          const ok = [...m.el.querySelectorAll('input[data-i]')].every((x) => x.value.trim().toLowerCase() === words[+x.dataset.i]);
          if (!ok) { m.q('#m-err').textContent = L('Слова не совпадают — проверьте запись.', 'Words do not match — check what you wrote.', '单词不匹配，请检查记录。'); return; }
          m.close(); res(true);
        };
      };
    });
  }
  // ── актуальность версии ────────────────────────────────────────────────────
  // Подписанный список выпусков читает Android (update/VersionGate). Версия, которую он назвал неактуальной,
  // новых сейфов не открывает; вывод, отмена, аварийный вывод и сторож работают в любой.
  let oldVersion = null;
  async function appInfo() {
    const i = (await Dev.appInfo()) || {};
    oldVersion = i.outdated === true ? String(i.version || '?') : null;
    return { version: i.version, code: i.code, store: i.store === true, outdated: i.outdated === true };
  }

  // ── защита экрана фраз ─────────────────────────────────────────────────────
  // Основная сеть: пока на экране фразы — снимки и запись экрана запрещены (FLAG_SECURE).
  // Тренировка (тестовые сети) — без запрета: монеты ничего не стоят.
  let shieldN = 0;
  async function shielded(fn) {
    if (training()) return fn();
    shieldN++;
    try {
      let on = true;
      if (shieldN === 1) { try { await Dev.secure({ on: true }); } catch (_) { on = false; } }
      // Запрет не включился — молча фразу не показываем: решает человек.
      if (!on && !(await confirm(L('Экран не защищён', 'The screen is not protected', '屏幕未受保护'),
        L('Телефон не дал запретить снимки экрана. Другое приложение может подсмотреть фразу.', 'The phone did not allow blocking screenshots. Another app could see the phrase.', '手机未允许禁止截屏。其他应用可能会看到助记词。'),
        L('Лучше закройте приложение, откройте его снова и повторите.', 'Better close the app, open it again and retry.', '建议关闭应用后重新打开再试。'),
        L('Всё равно продолжить', 'Continue anyway', '仍然继续')))) throw cancelled();
      return await fn();
    } finally { if (--shieldN === 0) { try { await Dev.secure({ on: false }); } catch (_) {} } }
  }
  // То, через что фразы подсматривают: подменённая копия приложения, root, службы
  // специальных возможностей (видят экран), сторонняя клавиатура (видит, что печатают).
  function devRisks(d, typing) {
    const out = [];
    if (!d) return out;
    if (d.sig && d.sig.ok === false) out.push(L('подпись приложения не оригинальная — эту копию могли подменить', 'the app signature is not the original one — this copy may have been tampered with', '应用签名不是原版——此副本可能被篡改'));
    if (Array.isArray(d.root) && d.root.length) out.push(L('на телефоне признаки root', 'the phone shows signs of root', '手机有 root 迹象'));
    for (const a of (Array.isArray(d.a11y) ? d.a11y : [])) if (a && !a.sys) out.push(L(`«${a.name}» видит экран и может нажимать кнопки (специальные возможности)`, `“${a.name}” can see the screen and press buttons (accessibility)`, `“${a.name}”可以看到屏幕并点击按钮（无障碍服务）`));
    for (const a of (Array.isArray(d.admins) ? d.admins : [])) if (a && !a.sys) out.push(L(`«${a.name}» — администратор устройства: может блокировать и стирать телефон`, `“${a.name}” is a device administrator: it can lock and wipe the phone`, `“${a.name}”是设备管理员：可以锁定并清除手机`));
    if (typing && d.ime && !d.ime.sys) out.push(L(`клавиатура «${d.ime.name}» не системная — она видит всё, что вы печатаете`, `the “${d.ime.name}” keyboard is not a system one — it sees everything you type`, `“${d.ime.name}”键盘不是系统键盘——它能看到您输入的一切`));
    return out;
  }
  let warnedAt = 0;
  async function phraseWarn(typing) {
    if (Date.now() - warnedAt < 10 * 60 * 1000) return;   // уже предупредили в этом действии
    let d = null; try { d = await Dev.scan(); } catch (_) { return; }
    const items = devRisks(d, typing);
    if (!items.length) return;
    await new Promise((res, rej) => {
      const m = modal(`<div style="font-weight:800;font-size:15px;margin-bottom:6px">⚠ ${esc(L('Осторожно: фразы могут подсмотреть', 'Careful: the phrases could be spied on', '注意：助记词可能被窥视'))}</div>
        <div style="margin-bottom:6px">${esc(L('Проверка телефона нашла:', 'The phone check found:', '手机检查发现：'))}</div>
        <ul style="margin:0 0 8px 18px;padding:0">${items.map((x) => `<li style="margin:3px 0">${esc(x)}</li>`).join('')}</ul>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px">${esc(L('Не ставили это сами — отмените, отключите в настройках и удалите приложение. Подробности и кнопки настроек — «🛡 Проверка телефона» в разделе сейфов.',
          'If you did not install it yourself — cancel, turn it off in Settings and remove the app. Details and settings buttons are in “🛡 Phone check” in the vaults section.',
          '如果不是您自己安装的——请取消，在设置中关闭并卸载该应用。详情和设置按钮见保险库部分的“🛡 手机检查”。'))}</div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', L('Всё равно продолжить', 'Continue anyway', '仍然继续'), true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); rej(cancelled()); };
      m.q('#m-ok').onclick = () => { m.close(); warnedAt = Date.now(); res(); };
    });
  }
  function showPhrases(a) { return shielded(async () => { await phraseWarn(true); return showPhrasesRaw(a); }); }
  function showPhrase(title, note, phrase) { return shielded(async () => { await phraseWarn(true); return showOne(title, note, phrase); }); }
  function askPhrase(title, note, check) { return shielded(async () => { await phraseWarn(true); return askPhraseRaw(title, note, check); }); }
  // Новый сейф: строка восстановления, основная фраза, запасная. Строка первой: её отправляют с телефона, а некоторые телефоны
  // закрывают приложение, пока человек в почте, — тогда ещё нечего терять. У сейфа, который уже есть, показывается только то,
  // чего у человека нет. Ответ — что сохранено на самом деле.
  async function showPhrasesRaw({ owner, revault, file, address }) {
    const all = [file, owner, revault].filter(Boolean).length, out = { core: false, owner: false }; let at = 0;
    const step = () => { at++; return all > 1 ? L(`Шаг ${at} из ${all}. `, `Step ${at} of ${all}. `, `第 ${at}/${all} 步：`) : ''; };
    if (file) out.core = await sendCore(step() + L('Строка восстановления сейфа', 'Vault recovery string', '保险库恢复字符串'), file, address);
    if (owner) out.owner = await showOne(step() + L('Основная фраза сейфа', 'Main phrase', '主助记词'),
      L('Ею выводят деньги, и с ней сейф возвращают на новый телефон. Адрес сейфа: ', 'It is used to withdraw and to bring the vault back on a new phone. Vault address: ', '用于提款，以及在新手机上恢复保险库。保险库地址：') + address, owner);
    if (revault) await showOne(step() + L('Запасная фраза', 'Backup phrase', '备用助记词'),
      L('Храните отдельно от первой. Приложение её НЕ сохраняет.', 'Keep it apart from the first one. The app does NOT store it.', '请与第一个分开保管。应用不会保存它。'), revault);
    return out;
  }
  // Строка должна оказаться вне телефона: человек отправляет файл себе и вводит проверочные знаки, а они есть только в файле.
  // Телефон закрыл приложение во время отправки (это видно по записи) — строку можно сохранить потом: сейф о ней напоминает.
  const CORE_SENT = 'av-core-share';
  function sendCore(title, file, address) {
    return new Promise((res, rej) => {
      let broke = false; try { broke = localStorage.getItem(CORE_SENT) === '1'; } catch (_) {}
      const m = modal(`<div style="font-weight:800;font-size:15px">${esc(title)}</div>
        <div style="color:#fbbf24;margin:6px 0;word-break:break-all">${esc(L('Адрес сейфа: ', 'Vault address: ', '保险库地址：') + address)}</div>
        <div style="margin-bottom:8px">${esc(L('Если телефон пропадёт, сейф вернёт только эта строка вместе с основной фразой. Отправьте файл с ней туда, где он не пропадёт вместе с телефоном: на компьютер, в почту или себе в мессенджер.',
          'If the phone is lost, only this string together with the main phrase brings the vault back. Send the file with it to a place that will not be lost with the phone: a computer, your mail or a chat with yourself.',
          '如果手机丢失，只有此字符串加上主助记词才能恢复保险库。请把包含它的文件发送到不会随手机一起丢失的地方：电脑、邮箱或发给自己的聊天。'))}</div>
        <div style="display:flex;margin-bottom:8px">${btn('m-send', L('📤 Отправить файл себе', '📤 Send the file to myself', '📤 把文件发给自己'), true)}</div>
        <label style="display:block;margin:6px 0">${esc(L('Откройте отправленный файл и введите проверочные знаки из него', 'Open the file you sent and enter its check characters', '打开已发送的文件，输入其中的核对字符'))}
          <input id="m-tail" maxlength="8" autocomplete="off" autocapitalize="characters" spellcheck="false" style="width:100%;box-sizing:border-box;padding:8px;background:#0b0d11;border:1px solid #2a3347;border-radius:6px;color:#e2e8f0;font-family:monospace"></label>
        <div id="m-err" style="color:#fca5a5;min-height:18px"></div>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px">${esc(L('Строка запечатана: без фразы с бумаги она никому ничего не даёт. Сами фразы рядом с ней не храните.',
          'The string is sealed: without a phrase from paper it is useless to anyone. Do not keep the phrases next to it.',
          '字符串已加密封存：没有纸上的助记词，它对任何人都毫无用处。不要把助记词和它放在一起。'))}</div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', L('Дальше', 'Next', '下一步'), true)}</div>
        <div id="m-late" style="margin-top:8px"></div>`);
      m.el.dataset.hold = '1';     // возврат из почты кнопкой «Назад» не должен закрыть это окно
      const mark = (on) => { try { if (on) localStorage.setItem(CORE_SENT, '1'); else localStorage.removeItem(CORE_SENT); } catch (_) {} };
      const end = (fn, x) => { mark(false); m.close(); fn(x); };
      const late = () => {
        m.q('#m-late').innerHTML = (training() ? '' : `<div style="font-size:12px;color:#fbbf24;margin-bottom:6px">${esc(L('Не получается отправить? Сохраните строку сразу после создания сейфа: приложение напомнит.', 'Cannot send it? Save the string right after the vault is created: the app will remind you.', '无法发送？请在创建保险库后立即保存字符串：应用会提醒您。'))}</div>`)
          + btn('m-skip', training() ? L('Пропустить (тренировка)', 'Skip (training)', '跳过（练习）') : L('Сохранить позже', 'Save later', '稍后保存'));
        m.q('#m-skip').onclick = () => end(res, false);
      };
      if (training() || broke) late();
      m.q('#m-no').onclick = () => end(rej, cancelled());
      m.q('#m-send').onclick = async () => {
        mark(true); m.q('#m-err').textContent = '';
        try { await Backup.share({ data: file.text, name: file.name, title: L('Строка восстановления сейфа AnchorVaultCoin', 'AnchorVaultCoin vault recovery string', 'AnchorVaultCoin 保险库恢复字符串') }); }
        catch (e) { m.q('#m-err').textContent = trErr(e.message, e.code); late(); }
      };
      m.q('#m-ok').onclick = () => {
        if (m.q('#m-tail').value.replace(/\s/g, '').toUpperCase() === file.tail.toUpperCase()) return end(res, true);
        m.q('#m-err').textContent = L('Знаки не совпали. Они в отправленном файле, в строке «Проверочные знаки».', 'The characters do not match. They are in the file you sent, in the line “Check characters”.', '字符不匹配。它们在已发送文件的“核对字符”一行。');
      };
    });
  }
  function askPhraseRaw(title, note, check) {
    return new Promise((res, rej) => {
      const m = modal(`<div style="font-weight:800;font-size:15px;margin-bottom:6px">${esc(title)}</div>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:8px">${esc(note)}</div>
        <textarea id="m-ph" rows="4" autocomplete="off" autocapitalize="off" spellcheck="false" style="width:100%;box-sizing:border-box;padding:8px;background:#0b0d11;border:1px solid #2a3347;border-radius:6px;color:#e2e8f0;font-family:monospace"></textarea>
        <div id="m-err" style="color:#fca5a5;min-height:18px"></div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', 'OK', true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); rej(cancelled()); };
      m.q('#m-ok').onclick = async () => {
        const ph = m.q('#m-ph').value.trim().toLowerCase().split(/\s+/).join(' ');
        try { if (check && (await check(ph)) !== true) throw new Error(L('Это не та фраза', 'That is not the right phrase', '助记词不正确')); }
        catch (e) { m.q('#m-err').textContent = trErr(e.message, e.code); return; }
        m.q('#m-ph').value = ''; m.close(); res(ph);
      };
    });
  }

  // ── сервисы (как в desktop/main.js) ───────────────────────────────────────
  let svc = null;
  const ready = (async () => {
    try { const r = await Box.load(); if (r && r.data) FS.restore(ROOT, JSON.parse(r.data).files || {}); }
    catch (e) { console.error('[VaultBox] load', e && e.message); throw e; }
    const utxoStore = A.createWalletStore({ dir: ROOT, backend, platform: 'android', fileName: 'utxo_wallet.json',
      addressRe: /^[0-9a-f]{8}$/, keyRe: /^0x[0-9a-f]{128}$/, addressHint: 'отпечаток кошелька', keyHint: 'сид кошелька' });
    const vaultKeys = A.createWalletStore({ dir: ROOT, backend, platform: 'android', fileName: 'vault_keys.json',
      addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/, addressHint: 'адрес сейфа', keyHint: 'ключи сейфа' });
    const chains = new Map();
    const chainFor = (k) => { if (!chains.has(k)) chains.set(k, A.createChain({ netKey: k, genesis: A.NETWORKS[k] && A.NETWORKS[k].genesis, fetch: (...a) => fetch(...a) })); return chains.get(k); };
    let vaultRef = null;
    const utxo = A.createUtxoService({ store: utxoStore, chainFor, confirm: approve, vaultAddresses: () => (vaultRef ? vaultRef.ownAddresses() : new Set()), coinsFile: ROOT + '/utxo_coins.json' });
    const rpcCache = new Map();
    const rpcsFor = (k) => { if (!rpcCache.has(k)) rpcCache.set(k, A.rpc.explorerRpcs(k, { fetch: (...a) => fetch(...a) })); return rpcCache.get(k); };
    const vault = A.createVaultService({
      outdated: () => oldVersion,
      dir: ROOT + '/utxo-vaults', keyStore: vaultKeys, wallet: utxo, rpcsFor, confirm: approve, showPhrases, persist: persistStrict,
      askRevault: ({ check }) => askPhrase(L('Запасная фраза', 'Backup phrase', '备用助记词'),
        L('Для вывода из сейфа FORTRESS нужна запасная фраза (раньше она называлась «фраза revault»). Приложение её не сохраняет.',
          'A FORTRESS withdrawal needs the backup phrase (it used to be called the “revault phrase”). The app does not store it.', 'FORTRESS 提款需要备用助记词（以前称为“revault 助记词”）。应用不会保存它。'), check).then((phrase) => ({ phrase })),
      askOwner: ({ about, check }) => askPhrase(L('Основная фраза сейфа', 'Main phrase', '主助记词'), `${[about.amount, about.level, about.address].filter(Boolean).join(' · ')}. `
        + L('Введите основную фразу этого сейфа с бумаги. Запасную не вводите.', 'Enter the main phrase of this vault from paper. Do not enter the backup one.', '请输入纸上此保险库的主助记词。不要输入备用助记词。'), check).then((phrase) => ({ phrase })),
      addressUtxos: async (k, addr) => {
        const per = await chainFor(k).utxos(addr); const good = per.filter((r) => r.ok);
        if (!good.length) throw new Error('обозреватели не отвечают');
        const m = new Map(); for (const r of good) for (const u of r.value) m.set(`${u.txid}:${u.vout}`, { txid: u.txid, vout: u.vout, amount: u.value });
        return [...m.values()];
      },
      // Свой вывод: фоновый сторож узнаёт о разрешении до публикации, иначе он спросил бы «Это вы?».
      // Вывод не дошёл до сети — разрешение снимается.
      onPermit: ({ id, trans, mine }) => Tower.owner({ id, trans, mine: mine !== false }),
      // И наоборот: «Это я» в уведомлении — приложение тоже не спорит с этим выводом.
      ownerSaid: async (id) => { const e = ((await Tower.list()).vaults || []).find((x) => x && x.id === id); return (e && Array.isArray(e.mine) && e.mine) || []; },
    });
    vaultRef = vault;
    svc = { utxo, vault, utxoStore, vaultKeys };
    if (window.__STAND__) window.__AV_SVC = { svc, FS, A };   // только стенд проверки (в APK флага нет)
    syncTower().then(() => ensureBackground(false)).catch(() => {});
    // Причина последнего сбоя приложения (записана при падении) — в консоль пульта, один раз на каждый новый сбой.
    const reportNative = async () => {
      try {
        const st = await Tower.status();
        const items = [[st && st.crash, L('Приложение недавно закрылось из-за сбоя: ', 'The app recently closed because of a crash: ', '应用最近因崩溃而关闭：')],
          [st && st.lastError, L('Ошибка фонового сторожа: ', 'Background watcher error: ', '后台守护程序出错：')],
          [st && st.failing ? (st.lastError || '—') : null, L('Фоновый сторож уже несколько часов не может проверить сейфы — проверьте интернет: ', 'The background watcher has not been able to check your vaults for hours — check your internet: ', '后台守护程序已数小时无法检查保险库——请检查网络：')],
          [st && Array.isArray(st.corrupt) && st.corrupt.length ? String(st.corrupt.length) : null, L('Фоновый сторож не может прочитать планы сейфов (откройте приложение — они восстановятся): ', 'The background watcher cannot read vault plans (open the app to restore them): ', '后台守护程序无法读取保险库计划（打开应用即可恢复）：')]];
        for (const [msg, head] of items) {
          if (!msg) continue;
          const key = 'av-seen-' + head.length; let seen = ''; try { seen = localStorage.getItem(key) || ''; } catch (_) {}
          if (seen === msg) continue;
          try { localStorage.setItem(key, msg); } catch (_) {}
          setTimeout(() => { try { if (typeof log === 'function') log(head + msg); } catch (_) {} try { if (typeof toast === 'function') toast(L('Приложение недавно упало — подробности в консоли внизу', 'The app crashed recently — details in the console below', '应用最近崩溃——详情见下方控制台'), 'warning', 12000); } catch (_) {} }, 2500);
        }
      } catch (_) {}
    };
    reportNative();
    setTimeout(() => { saveBackup().then(() => { try { if (typeof vlBackupPaint === 'function') vlBackupPaint(); } catch (_) {} }); }, 4000);
    // Сторож в приложении: раз в минуту, сам. О каждом действии — на экран и в журнал.
    // Слова — общие с компьютером (desktop/lib/vault_notes.js); журнал перерисовывается при смене языка.
    const tell = A.createTeller();
    const tick = async () => {
      reportNative();
      let r; try { r = await vault.watchAll(); } catch (e) { r = { events: [{ id: '*', kind: 'ALERT_UNPROTECTED', error: String((e && e.message) || e) }] }; }
      let changed = false;
      for (const m of tell((r && r.events) || [])) {
        const line = () => `${m.title(lang())}. ${m.body(lang())}`, kind = m.urgent ? 'error' : 'warning';
        try { if (typeof toast === 'function') toast(line(), kind, m.urgent ? 0 : 12000); } catch (_) {}
        try { if (typeof log === 'function') log(line, kind); } catch (_) {}
        if (m.money) changed = true;
      }
      if (changed) { try { await flush(); } catch (_) {} try { if (typeof vlRefresh === 'function') vlRefresh(); } catch (_) {} }
    };
    setTimeout(tick, 5_000);
    setInterval(tick, 60_000);
    return svc;
  })();

  // Фон без участия человека: если Android запрещает уведомления или режет фоновую
  // работу, приложение само открывает системный запрос (не чаще раза в сутки).
  async function ensureBackground(force) {
    try {
      const st = await Tower.status();
      if (!st || st.ok || !st.vaults) return;
      let last = 0; try { last = Number(localStorage.getItem('av-bg-asked') || 0); } catch (_) {}
      if (!force && Date.now() - last < 24 * 3600_000) return;
      try { localStorage.setItem('av-bg-asked', String(Date.now())); } catch (_) {}
      await Tower.fix();
    } catch (e) { console.error('[Watchtower] фон:', e && e.message); }
  }

  // Сейф Ethereum: за аварийным адресом следит страница, а когда приложение закрыто — сторож Android.
  // Страница говорит, чей кошелёк, какой адрес человек признал своим и есть ли сейфы; повторы не передаются.
  let ethSaid = '';
  window.EthGuard = {
    set(o) {
      const g = o && o.vaults > 0 ? { user: o.user, em: o.em || '', next: o.next || '', vaults: o.vaults } : {}, s = JSON.stringify(g);
      if (s === ethSaid) return;
      ethSaid = s;
      Tower.eth(g).then(() => (g.user ? ensureBackground(false) : 0)).catch((e) => { ethSaid = ''; console.error('[Watchtower] ETH:', e && e.message); });
    },
  };

  // Фоновый сторож Android получает план каждого сейфа сам — без строк и кодов.
  async function syncTower() {
    const s = await ready;
    const ids = new Set();
    for (const v of await s.vault.list({})) {
      if (!v.id) continue;
      ids.add(v.id);                                     // сейф с ошибкой чтения — всё ещё сейф: его план в фоне остаётся
      if (v.error) continue;
      try {
        // Сначала — какие выводы разрешил владелец: добавление плана сразу запускает проверку.
        for (const trans of s.vault.ownStarts({ id: v.id })) await Tower.owner({ id: v.id, trans, keep: true });
        await Tower.add({ text: s.vault.watchPlan({ id: v.id, own: true }).text, own: true });
      } catch (e) { console.error('[Watchtower]', e && e.message); }
    }
    // Испорченный план сейфа выше уже переписан заново; испорченный план без сейфа — мусор, убрать.
    try {
      const st = await Tower.status();
      for (const id of (st && Array.isArray(st.corrupt) ? st.corrupt : [])) if (!ids.has(id)) { try { await Tower.remove({ id }); } catch (_) {} }
    } catch (_) {}
  }

  const coinArgs = (a) => { if (a.coin !== 'btc' && a.coin !== 'ltc') throw new Error(L('Монета: только BTC или LTC', 'Coin: only BTC or LTC', '币种：仅支持 BTC 或 LTC')); return { coin: a.coin, mainnet: a.mainnet === true }; };
  const vid = (a) => { if (typeof a.id !== 'string' || !/^[0-9a-f]{16}$/.test(a.id)) throw new Error(L('Неверный номер сейфа', 'Invalid vault number', '保险库编号无效')); return a.id; };
  let chain = Promise.resolve();
  // Операции идут по одной. Человек нажал новую кнопку, а прежняя операция ждёт «это вы?» — телефон проверит, есть ли ещё это окно.
  const serial = (fn) => (a) => { if (waiting) Dev.sweep().catch(() => {}); const r = chain.then(() => fn(a || {})); chain = r.catch(() => {}); return r; };

  const trErr = (msg, code) => A.texts.trError(msg, code, lang());
  // Отказ человека — не сбой: по коду пульт отличает его от неудачи и молчит.
  function cancelled() { return Object.assign(new Error(trErr('', 'CANCELLED')), { code: 'CANCELLED' }); }
  const withErr = (obj) => { for (const key of Object.keys(obj)) { const f = obj[key]; if (typeof f !== 'function') continue;
    obj[key] = async (...a) => { try { return await f(...a); } catch (e) { if (e && typeof e.message === 'string') { try { e.message = trErr(e.message, e.code); } catch (_) {} } throw e; } }; } return obj; };
  window.SecureUtxo = {
    status: async () => (await ready).utxo.status(),
    login: serial(async () => {
      const s = await ready;
      const phrase = await askPhrase(L('Вход в кошелёк BTC/LTC', 'Sign in to BTC/LTC wallet', '登录 BTC/LTC 钱包'),
        L('Введите фразу своего кошелька (12 или 24 слова).', 'Enter your wallet phrase (12 or 24 words).', '输入您的钱包助记词（12 或 24 个单词）。'),
        async (ph) => { await A.W.init(); A.W.seedFromMnemonic(ph).fill(0); return true; });
      const r = await s.utxo.login(phrase); await flush(); return r;
    }),
    logout: serial(async () => { const r = await (await ready).utxo.logout(); await flush(); return r; }),
    balance: async (a) => (await ready).utxo.scan({ ...coinArgs(a || {}), index: a && a.index }),
    // Адрес для приёма сам не меняется: основной (№0) или выбранный человеком дополнительный (1..10) —
    // тот же, что в обзоре кошелька. Считается из сида — виден, даже если сеть не отвечает.
    receive: async (a) => {
      const s = await ready, c = coinArgs(a || {});
      const w = s.utxoStore.list().find((x) => x.walletId === 'utxo'); if (!w) return { receive: null };
      return s.utxo.receive({ ...c, index: a && a.index });
    },
    // Связь с сетью монеты — для значка в углу пульта (без входа и ключей).
    health: async (a) => (await ready).utxo.health(coinArgs(a || {})),
    // История операций кошелька — только чтение из обозревателей (без ключей и подписей).
    history: async (a) => (await ready).utxo.history(coinArgs(a || {})),
    prepare: serial(async (a) => (await ready).utxo.prepare({ ...coinArgs(a), to: a.to, amount: a.amount, feeRate: a.feeRate })),
    send: serial(async (a) => (await ready).utxo.send({ id: a.id })),
  };
  // Новый кошелёк BTC/LTC: фраза показывается один раз и проверяется, затем приложение
  // сразу входит в этот кошелёк. Страница получает только адреса.
  window.SecureSeed = Object.assign(window.SecureSeed || {}, {
    createWalletSeed: serial(async (a) => {
      const s = await ready;
      const words = Number(a.wordCount) === 24 ? 24 : 12;
      const phrase = A.E.keys.newMnemonic(words);
      await showPhrase(L('Фраза кошелька BTC/LTC', 'BTC/LTC wallet phrase', 'BTC/LTC 钱包助记词'),
        L('По ней кошелёк восстанавливается в любом кошельке BIP-39.', 'It restores the wallet in any BIP-39 wallet.', '可在任何 BIP-39 钱包中恢复。'), phrase);
      const r = await s.utxo.login(phrase); await flush();
      // адреса — в сети, выбранной в пульте (в тренировке — тестовые)
      const main = (typeof AV_NET === 'undefined' || AV_NET !== 'test');
      if (main) return { btc: r.btc, ltc: r.ltc, fingerprint: r.fingerprint };
      const sd = A.W.seedFromMnemonic(phrase);
      try { return { btc: A.W.makeWatch(sd, A.W.netKeyOf('btc', false)).at(84, 0, 0).address, ltc: A.W.makeWatch(sd, A.W.netKeyOf('ltc', false)).at(84, 0, 0).address, fingerprint: r.fingerprint }; }
      finally { sd.fill(0); }
    }),
  });

  // ОДНА ФРАЗА — ВСЕ КОШЕЛЬКИ. Кошелёк Ethereum (owner, m/44'/60'/0'/0/0) и
  // кошелёк BTC/LTC (84/86/49/44) выводятся из одной фразы. Основной и запасной ключи
  // сейфов (main/recovery) — свои фразы: контракт требует, чтобы они отличались от owner.
  async function loginUtxoSilently(phrase) {
    try { const s = await ready; await s.utxo.login(phrase); await flush(); } catch (e) { console.error('[BTC/LTC] вход по фразе owner:', e && e.message); }
  }
  // ФРАЗЫ КЛЮЧЕЙ ETHEREUM — как на компьютере: показывает и принимает их окно приложения (запрет снимков
  // экрана, проверка телефона), пульту достаётся только адрес. Новый ключ ложится в хранилище после проверки
  // записи; существующий без вопроса не заменяется; кошелёк, основной и запасной ключ — всегда разные.
  const ETH_PATH = "m/44'/60'/0'/0/0";
  const KEY_NAME = { owner: ['Кошелёк Ethereum', 'Ethereum wallet', '以太坊钱包'], main: ['Основной ключ', 'Main key', '主密钥'], recovery: ['Запасной ключ', 'Backup key', '备用密钥'] };
  const keyName = (id) => L(...KEY_NAME[id]);
  let putKey = null;   // запись ключа в хранилище телефона (importWallet самого плагина)
  function ethKeys(SW) {
    const same = (x, y) => String(x || '').toLowerCase() === String(y || '').toLowerCase();
    const idOf = (a) => {
      const id = a && a.walletId;
      if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(KEY_NAME, id)) throw new Error(L('Неизвестный ключ', 'Unknown key', '未知密钥'));
      if ('mnemonic' in a) throw new Error(L('Секретная фраза от страницы не принимается: она вводится только в окне приложения', 'A secret phrase is not accepted from the page: it is typed only in the app window', '不接受来自页面的助记词：只能在应用窗口中输入'));
      return id;
    };
    const ethOf = (phrase) => window.ethers.HDNodeWallet.fromPhrase(phrase, undefined, ETH_PATH).address;
    // Ключ есть, но не читается (сбой хранилища телефона) — это не «ключа нет»: о замене всё равно спросим.
    const addrAt = async (id) => { try { return ((await SW.getAddress({ walletId: id })) || {}).address || ''; } catch (_) { return L('(не читается)', '(unreadable)', '（无法读取）'); } };
    async function guard(id, address) {
      const old = await addrAt(id);
      // Прежние версии для телефона подключали 'main' как кошелёк Ethereum — его фраза и есть нужная.
      let legacy = false; try { legacy = id === 'owner' && !old && !localStorage.getItem('av-owner-migrated'); } catch (_) {}
      for (const other of Object.keys(KEY_NAME)) {
        if (other === id || (legacy && other === 'main')) continue;
        if (same(await addrAt(other), address)) throw new Error(L(`Эта фраза уже стоит как «${keyName(other)}». Кошелёк, основной и запасной ключ должны быть разными.`,
          `This phrase is already used as “${keyName(other)}”. The wallet, the main key and the backup key must differ.`, `该助记词已用作“${keyName(other)}”。钱包、主密钥和备用密钥必须各不相同。`));
      }
      if (!old || same(old, address)) return;
      const ok = await confirm(L('Замена существующего ключа', 'Replace an existing key', '替换现有密钥'),
        L(`Ключ «${keyName(id)}» уже есть в приложении`, `“${keyName(id)}” is already in the app`, `应用中已有“${keyName(id)}”`),
        L(`Сейчас: ${old}\n\nНовый ключ заменит его безвозвратно. Если на этом адресе есть деньги или сейфы, а фраза не записана — доступ к ним пропадёт навсегда.`,
          `Now: ${old}\n\nThe new key replaces it for good. If this address holds money or vaults and its phrase is not written down, access to them is lost forever.`,
          `当前：${old}\n\n新密钥将永久替换它。如果该地址上有资金或保险库，而助记词未抄写，将永远失去访问权限。`),
        L('Заменить ключ', 'Replace the key', '替换密钥'));
      if (!ok) throw cancelled();
    }
    async function save(id, phrase) {
      const address = ethOf(phrase), r = await putKey({ walletId: id, mnemonic: phrase });
      if (!r || !same(r.address, address)) throw new Error(L('Телефон записал не тот ключ — не пользуйтесь им и сообщите нам.', 'The phone stored a different key — do not use it and tell us.', '手机保存了错误的密钥——请勿使用并告知我们。'));
      if (id === 'owner') await loginUtxoSilently(phrase);
      return { address: r.address };
    }
    return {
      create: serial(async (a) => {
        const id = idOf(a), phrase = A.E.keys.newMnemonic(Number(a.wordCount) === 24 ? 24 : 12);
        await guard(id, ethOf(phrase));
        await showPhrase(L('Секретная фраза: ', 'Secret phrase: ', '助记词：') + keyName(id),
          L('Показывается один раз. Потеряете фразу — потеряете доступ к деньгам. Адрес: ', 'It is shown once. Lose the phrase and you lose access to the money. Address: ', '只显示一次。丢失助记词即失去资金访问权限。地址：') + ethOf(phrase), phrase);
        return save(id, phrase);
      }),
      restore: serial(async (a) => {
        const id = idOf(a);
        const phrase = await askPhrase(L('Восстановить: ', 'Restore: ', '恢复：') + keyName(id),
          L('Введите записанную фразу (12 или 24 слова).', 'Enter the phrase you wrote down (12 or 24 words).', '输入您抄写的助记词（12 或 24 个单词）。'),
          async (ph) => { await A.W.init(); A.W.seedFromMnemonic(ph).fill(0); return true; });
        await guard(id, ethOf(phrase));
        return save(id, phrase);
      }),
    };
  }
  window.AVBridgeWrap = function () {
    // Плагин Capacitor — Proxy: на любое неизвестное имя он отвечает функцией, поэтому сравнение — строго с true.
    const SW = window.SecureWallet; if (!SW || SW.ownWindow === true) return;
    putKey = SW.importWallet.bind(SW);
    const keys = ethKeys(SW), wrapped = Object.create(SW);
    wrapped.createWallet = keys.create; wrapped.importWallet = keys.restore;
    for (const name of ['signTypedData', 'signTransaction']) wrapped[name] = (a) => itsYou(SW[name]({ ...a, lang: lang() }));
    withErr(wrapped);
    wrapped.ownWindow = true;   // пульт видит: фразы показывает и принимает окно приложения
    window.SecureWallet = wrapped;
  };
  // «Проверить фразу» кошелька BTC/LTC: ввод — в окне приложения, наружу — только адреса.
  window.SecureSeed.checkWalletSeed = serial(async () => {
    await ready;
    const phrase = await askPhrase(L('Проверка фразы кошелька BTC/LTC', 'Check the BTC/LTC wallet phrase', '核对 BTC/LTC 钱包助记词'),
      L('Введите записанную фразу (12 или 24 слова). Приложение покажет адреса этого кошелька и ничего не сохранит.',
        'Enter the phrase you wrote down (12 or 24 words). The app shows the wallet addresses and saves nothing.', '输入您抄写的助记词（12 或 24 个单词）。应用将显示该钱包地址，不保存任何内容。'),
      async (ph) => { await A.W.init(); A.W.seedFromMnemonic(ph).fill(0); return true; });
    await A.W.init();
    const seed = A.W.seedFromMnemonic(phrase);
    try {
      const main = (typeof AV_NET === 'undefined' || AV_NET !== 'test');
      return { checked: true, btc: A.W.makeWatch(seed, A.W.netKeyOf('btc', main)).at(84, 0, 0).address, ltc: A.W.makeWatch(seed, A.W.netKeyOf('ltc', main)).at(84, 0, 0).address };
    } finally { seed.fill(0); }
  });

  window.SecureSeed.restoreAll = serial(async () => {
    const s = await ready, SW = window.SecureWallet;
    if (!SW || !putKey || !window.ethers) throw new Error(L('Кошелёк Ethereum недоступен', 'The Ethereum wallet is unavailable', '以太坊钱包不可用'));
    const phrase = await askPhrase(L('Вход по фразе', 'Sign in with phrase', '用助记词登录'),
      L('Одна фраза (12 или 24 слова) откроет кошелёк Ethereum (ANCR, ETH, токены) и кошелёк BTC/LTC.',
        'One phrase (12 or 24 words) opens your Ethereum wallet (ANCR, ETH, tokens) and your BTC/LTC wallet.', '一个助记词（12 或 24 个单词）即可打开以太坊钱包（ANCR、ETH、代币）和 BTC/LTC 钱包。'),
      async (ph) => { await A.W.init(); A.W.seedFromMnemonic(ph).fill(0); return true; });
    const eth = window.ethers.HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address;
    // Прежние версии для телефона подключали 'main' как кошелёк Ethereum: его фраза —
    // это и есть нужная, её принимаем (адрес и сейфы остаются теми же).
    const ownerNow = await SW.getAddress({ walletId: 'owner' }).catch(() => ({}));
    let legacy = false; try { legacy = !(ownerNow && ownerNow.address) && !localStorage.getItem('av-owner-migrated'); } catch (_) {}
    for (const id of legacy ? ['recovery'] : ['main', 'recovery']) {
      const a = await SW.getAddress({ walletId: id }).catch(() => ({}));
      if (a && a.address && a.address.toLowerCase() === eth.toLowerCase())
        throw new Error(L('Это фраза ключа сейфа, а не кошелька Ethereum.', 'This is the phrase of a vault key, not of the Ethereum wallet.', '这是保险库密钥的助记词，不是以太坊钱包的。'));
    }
    const old = await SW.getAddress({ walletId: 'owner' }).catch(() => ({}));
    const oldFp = s.utxo.status().fingerprint;
    const lines = [];
    if (old && old.address && old.address.toLowerCase() !== eth.toLowerCase()) lines.push(`Ethereum: ${old.address} → ${eth}`);
    if (lines.length || oldFp) {
      const ok = await confirm(L('Замена кошельков', 'Replace wallets', '替换钱包'), L('Вход заменит кошельки в приложении', 'Signing in replaces the wallets in the app', '登录将替换应用中的钱包'),
        lines.join('\n') + (oldFp ? `\nBTC/LTC: ${oldFp} → …` : '') + '\n\n' + L('Деньги останутся в сети, вернуться к прежним кошелькам можно только по их фразам.', 'Funds stay on-chain; old wallets can only be restored with their phrases.', '资金仍在链上，旧钱包只能用其助记词恢复。'), L('Заменить', 'Replace', '替换'));
      if (!ok) throw cancelled();
    }
    await putKey({ walletId: 'owner', mnemonic: phrase });
    const w = await s.utxo.login(phrase, { confirmed: true }); await flush();
    try { localStorage.setItem('av-owner-migrated', '1'); } catch (_) {}
    return { eth, fingerprint: w.fingerprint, btc: w.btc, ltc: w.ltc };
  });

  withErr(window.SecureUtxo);
  window.SecureVault = {
    list: async (a) => { const s = await ready; const c = a && a.coin !== undefined ? coinArgs(a) : null; return { vaults: (await s.vault.list(c ? { coin: c.coin, mainnet: c.mainnet } : {})).map((v) => A.texts.trVault(v, lang())) }; },
    create: serial(async (a) => {
      const s = await ready; const c = coinArgs(a); await appInfo().catch(() => {});
      const words = a.words === undefined ? 24 : Number(a.words);
      // Аварийный адрес страница не передаёт: он берётся из вкладки «Аварийный адрес», где его подтвердил человек.
      if (a.reserve !== undefined && a.reserve !== null) throw new Error(L('Аварийный адрес задаётся только во вкладке «Аварийный адрес»', 'The emergency address is set only in the «Emergency address» tab', '紧急地址只能在「紧急地址」页面设置'));
      let r;
      try { r = await s.vault.create({ ...c, level: a.level, amount: String(a.amount), lang: lang(), words }); }
      catch (e) { saveBackup(true).catch(() => {}); throw e; }
      await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {});
      backupAfter(true);
      return r;
    }),
    start: serial(async (a) => { const r = await (await ready).vault.start({ id: vid(a), lang: lang() }); await flush(); backupAfter(false); return r; }),
    finish: serial(async (a) => { const r = await (await ready).vault.finish({ id: vid(a), to: a.to, feeRate: a.feeRate, again: a.again === true, lang: lang() }); await flush(); backupAfter(false); return r; }),
    cancel: serial(async (a) => { const r = await (await ready).vault.cancel({ id: vid(a) }); await flush(); backupAfter(false); return r; }),
    reservePreview: async (a) => (await ready).vault.reservePreview({ id: vid(a) }),
    // Аварийный адрес монеты (вкладка «Аварийный адрес»): один на сеть, без него сейф не открыть.
    reserveAddress: async (a) => (await ready).vault.reserveAddress(coinArgs(a)),
    setReserveAddress: serial(async (a) => {
      const r = await (await ready).vault.setReserveAddress({ ...coinArgs(a), address: String(a.address || '').slice(0, 120) });
      await flush(); backupAfter(false); return r;
    }),
    cancelReserveAddress: serial(async (a) => { const r = await (await ready).vault.cancelReserveAddress(coinArgs(a)); await flush(); backupAfter(false); return r; }),
    // Аварийный вывод: если переход опубликовали мы (из покоя), фоновый сторож узнаёт, что он свой.
    // Переход вора своим не помечается — застрянет аварийный перевод, сторож отменит вывод.
    reserve: serial(async (a) => {
      const r = await (await ready).vault.reserve({ id: vid(a), tail: String(a.tail || '') }); await flush();
      if (r.ownTrans) { try { await Tower.owner({ id: a.id, trans: r.transTxid }); } catch (e) { console.error('[Watchtower]', e && e.message); } }
      backupAfter(false);
      return r;
    }),
    core: async (a) => (await ready).vault.core({ id: vid(a) }),
    // Строку восстановления (и не записанную раньше основную фразу) — человеку; возврат сейфа по строке из файла.
    saveCore: serial(async (a) => { const r = await (await ready).vault.saveCore({ id: vid(a), lang: lang() }); await flush(); backupAfter(false); return r; }),
    pickCore: async () => { const f = await Backup.pick(); return { text: String((f && f.data) || '').slice(0, 200000) }; },
    restore: serial(async (a) => {
      const r = await (await ready).vault.restore({ text: String((a && a.text) || '').slice(0, 200000), mainnet: !!a && a.mainnet === true, lang: lang() });
      await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {}); backupAfter(true);
      return r;
    }),
    addPhrase: serial(async (a) => {
      const r = await (await ready).vault.addPhrase({ id: vid(a), lang: lang() });
      await flush(); syncTower().catch(() => {}); backupAfter(false);
      return r;
    }),
    // Код с экрана компьютера: сейф, который доверяют телефону, или разрешение на вывод. Принятый сейф сразу под фоновым сторожем.
    scan: serial(async (a) => {
      const r = await (await ready).vault.scan({ text: String((a && a.text) || '').slice(0, 1000), lang: lang() });
      if (r.kind) { await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {}); backupAfter(r.kind === 'give'); }
      return r;
    }),
    watchPlan: async (a) => (await ready).vault.watchPlan({ id: vid(a) }),
  };
  withErr(window.SecureVault);

  // ── РЕЗЕРВНАЯ КОПИЯ СЕЙФОВ ─────────────────────────────────────────────────
  // Один файл со всеми сейфами: паспорта, ключи сейфов, разрешения сторожу. Запасной фразы в нём нет — её приложение
  // не хранит, — и нет основной, если она у человека на бумаге: иначе файл и фраза кошелька открывали бы сейф. Шифр AES-256-GCM, ключ выводится
  // из сида кошелька BTC/LTC (той же фразы, по которой человек входит): без фразы файл
  // бесполезен, поэтому хранить его можно где угодно — «Загрузки», Telegram, почта.
  // ── ядро копии (проверяется тестом test/unit/mobile_backup.test.js) ──
  const BK_MAGIC = 'AVCB1';
  // Папка сейфов — та же, что у сервиса сейфов ниже (dir: ROOT + '/utxo-vaults'); тест сверяет их.
  const BK_DIR = 'utxo-vaults/';
  const bkEnc = (s) => new TextEncoder().encode(s);
  const bkB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const bkUnB64 = (s) => { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  async function bkKey(seedHex, subtle) {
    const hex = String(seedHex || '').replace(/^0x/, '');
    if (!/^[0-9a-f]{128}$/.test(hex)) throw new Error('NO_WALLET');
    const seed = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
    const hk = await subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    seed.fill(0);
    const raw = new Uint8Array(await subtle.sign('HMAC', hk, bkEnc('AnchorVaultCoin vault backup v1')));
    const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    raw.fill(0);
    return key;
  }
  function bkCollect(fs, root) {
    const all = fs.snapshot(root), files = {};
    for (const k of Object.keys(all)) if (k === 'vault_keys.json' || k.startsWith(BK_DIR)) files[k] = all[k];
    return files;
  }
  // Ключи сейфов — в том виде, в каком им можно покинуть телефон: guardKey(id) отдаёт запись без основной фразы, null —
  // запись идёт как есть.
  function bkLighten(files, fs, root, makeStore, guardKey) {
    if (!files['vault_keys.json']) return files;
    const tmp = root + '/.backup', clean = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} };
    clean();
    try {
      fs.restore(tmp, { 'vault_keys.json': files['vault_keys.json'] });
      const st = makeStore(tmp);
      for (const w of st.list()) {
        const k = /^v[0-9a-f]{16}$/.test(w.walletId) ? guardKey(w.walletId.slice(1)) : null;
        if (k) st.put(w.walletId, w.address, k);
      }
      return { ...files, 'vault_keys.json': fs.snapshot(tmp)['vault_keys.json'] };
    } finally { clean(); }
  }
  async function bkEncode(files, seedHex, subtle, rnd, at) {
    const key = await bkKey(seedHex, subtle), iv = rnd(12);
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bkEnc(BK_MAGIC) }, key,
      bkEnc(JSON.stringify({ v: 1, at, files }))));
    return `${BK_MAGIC}.${bkB64(iv)}.${bkB64(ct)}`;
  }
  async function bkDecode(text, seedHex, subtle) {
    const p = String(text || '').trim().split('.');
    if (p.length !== 3 || p[0] !== BK_MAGIC) throw new Error('BAD_BACKUP');
    const key = await bkKey(seedHex, subtle);
    let plain;
    try { plain = await subtle.decrypt({ name: 'AES-GCM', iv: bkUnB64(p[1]), additionalData: bkEnc(BK_MAGIC) }, key, bkUnB64(p[2])); }
    catch (_) { throw new Error('WRONG_PHRASE'); }
    const o = JSON.parse(new TextDecoder().decode(plain));
    if (!o || o.v !== 1 || !o.files || typeof o.files !== 'object') throw new Error('BAD_BACKUP');
    return o;
  }
  // Влить копию в приложение: файлы сейфов — только те, которых нет; ключи — по одному,
  // через хранилище ключей (чужие и уже имеющиеся записи не трогаются).
  // damaged — сейфы, которые приложение прочитать не может: их файлы берутся из копии. Иначе восстановление
  // отвечало бы «готово», а испорченный сейф так и оставался бы испорченным. Сколько сейфов вернулось — ответ.
  function bkMerge(o, fs, root, liveKeys, makeStore, damaged = new Set()) {
    const back = new Set();
    for (const k of Object.keys(o.files)) {
      const seg = k.split('/');
      // аварийный адрес сети (вкладка «Аварийный адрес») — utxo-vaults/<сеть>/reserve-address.json
      const raddr = seg.length === 3 && /^[a-z0-9-]+$/.test(seg[1]) && seg[2] === 'reserve-address.json';
      if (k.slice(0, BK_DIR.length) !== BK_DIR || (!raddr && (seg.length < 4 || !/^[a-z0-9-]+$/.test(seg[1]) || !/^[0-9a-f]{16}$/.test(seg[2])
        || seg.slice(3).some((x) => x === '.' || x === '..' || !/^[A-Za-z0-9._-]+$/.test(x))))) continue;
      const mend = !raddr && damaged.has(seg[2]);
      if (!mend && fs.existsSync(root + '/' + k)) continue;
      if (mend) { fs.rmSync(root + '/' + k, { recursive: true, force: true }); back.add(seg[2]); }
      fs.restore(root, { [k]: o.files[k] });
    }
    if (o.files['vault_keys.json']) {
      const tmp = root + '/.restore';
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      fs.restore(tmp, { 'vault_keys.json': o.files['vault_keys.json'] });
      try {
        const src = makeStore(tmp), have = new Set(liveKeys.list().map((w) => w.walletId));
        for (const w of src.list()) {
          if (!/^v[0-9a-f]{16}$/.test(w.walletId) || have.has(w.walletId)) continue;
          liveKeys.put(w.walletId, w.address, src.getKey(w.walletId)); back.add(w.walletId.slice(1));
        }
      } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
    }
    return back.size;
  }
  // ── конец ядра копии ──

  const Backup = window.Capacitor.registerPlugin('VaultBackup');
  // Имя файла своё у каждой фразы: вход по другой фразе не должен затирать копию сейфов прежней.
  const bkName = async () => {
    const s = await ready, h = new Uint8Array(await crypto.subtle.digest('SHA-256', bkEnc('AnchorVaultCoin backup name v1|' + s.utxoStore.getKey('utxo'))));
    return 'AnchorVaultCoin-backup-' + [...h.slice(0, 4)].map((x) => x.toString(16).padStart(2, '0')).join('') + '.avc';
  };
  const BK_STATE = 'av-backup-state';
  const makeStore = (dir) => A.createWalletStore({ dir, backend, platform: 'android', fileName: 'vault_keys.json',
    addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/, addressHint: 'адрес сейфа', keyHint: 'ключи сейфа' });
  const noVaults = () => new Error(L('Сейфов нет — копировать нечего', 'There are no vaults — nothing to back up', '没有保险库——无需备份'));
  async function backupText(allowEmpty) {
    const s = await ready; const files = bkLighten(bkCollect(FS, ROOT), FS, ROOT, makeStore, s.vault.guardKey);
    if (!Object.keys(files).some((k) => k.startsWith(BK_DIR)) && !allowEmpty) return null;
    return bkEncode(files, s.utxoStore.getKey('utxo'), crypto.subtle, (n) => crypto.getRandomValues(new Uint8Array(n)), new Date().toISOString());
  }
  // allowEmpty: после сорванного создания — перезаписать прежнюю копию и без сейфов (если она была).
  async function saveBackup(allowEmpty) {
    try {
      let had = false; try { had = !!localStorage.getItem(BK_STATE); } catch (_) {}
      const text = await backupText(allowEmpty && had); if (!text) return null;
      const r = await Backup.save({ data: text, name: await bkName() });
      const st = { at: Date.now(), where: (r && r.downloads) || '' };
      try { localStorage.setItem(BK_STATE, JSON.stringify(st)); } catch (_) {}
      return st;
    } catch (e) { console.error('[backup]', e && e.message); return null; }
  }
  // После каждого действия с сейфом копия обновляется сама; человеку — короткое сообщение.
  function backupAfter(tell) {
    saveBackup().then((st) => {
      try { if (typeof vlBackupPaint === 'function') vlBackupPaint(); } catch (_) {}
      if (!st || !tell) return;
      try { if (typeof toast === 'function') toast(L('Копия сейфов сохранена: ', 'Vault backup saved: ', '保险库备份已保存：') + (st.where || L('в приложении', 'in the app', '在应用内')), 'success', 8000); } catch (_) {}
    });
  }
  // Сейф с компьютера: строка из него («Сторож на телефоне») даёт телефону право только отменять вывод.
  window.SecureTower = {
    add: async ({ text }) => { const r = await Tower.add({ text: String(text || '').trim() }); await ensureBackground(true); return { coin: r.coin, id: r.id }; },
  };
  withErr(window.SecureTower);
  window.SecureBackup = {
    status: async () => { try { return JSON.parse(localStorage.getItem(BK_STATE) || 'null'); } catch (_) { return null; } },
    save: serial(async () => { const st = await saveBackup(); if (!st) throw noVaults(); return st; }),
    share: serial(async () => {
      const text = await backupText(); if (!text) throw noVaults();
      await Backup.share({ data: text, name: await bkName(), title: L('Копия сейфов AnchorVaultCoin', 'AnchorVaultCoin vault backup', 'AnchorVaultCoin 保险库备份') });
      return true;
    }),
    restore: serial(async () => {
      const s = await ready;
      let seed; try { seed = s.utxoStore.getKey('utxo'); } catch (_) { seed = null; }
      if (!seed) throw new Error(L('Сначала войдите по фразе кошелька: копия открывается ею.', 'Sign in with your wallet phrase first: the backup opens with it.', '请先用钱包助记词登录：备份需用它打开。'));
      const f = await Backup.pick();
      let o;
      try { o = await bkDecode(f && f.data, seed, crypto.subtle); }
      catch (e) {
        throw new Error(e.message === 'WRONG_PHRASE'
          ? L('Эта копия сделана с другой фразой кошелька — войдите по той фразе, с которой создавали сейфы.', 'This backup was made with a different wallet phrase — sign in with the phrase you created the vaults with.', '此备份来自另一个钱包助记词——请用创建保险库时的助记词登录。')
          : L('Это не файл копии сейфов или он повреждён.', 'This is not a vault backup file, or it is damaged.', '这不是保险库备份文件，或已损坏。'));
      }
      const added = bkMerge(o, FS, ROOT, s.vaultKeys, makeStore, new Set(s.vault.damaged()));
      await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {});
      // Сейфы уже под охраной. Для вывода каждому нужна основная фраза с бумаги; «Отмена» — ввести её можно потом, у сейфа.
      for (const id of s.vault.guarded()) { try { await s.vault.addPhrase({ id, lang: lang() }); } catch (_) { break; } }
      await flush(); backupAfter(false);
      return { restored: added, at: o.at, need: s.vault.guarded().length };
    }),
  };
  withErr(window.SecureBackup);

  // ── проверка телефона: для раздела «🛡 Проверка телефона» ─────────────────
  window.SecureDevice = {
    scan: async () => Dev.scan(),
    open: async ({ what, pkg } = {}) => { await Dev.open({ what: String(what || ''), pkg: String(pkg || '') }); return true; },
    appInfo,
    // В сборке для магазина обновления ставит магазин: ответ «store», пульт говорит об этом словами.
    checkUpdate: async () => { const i = await appInfo(); if (i.store) return { status: 'store', version: '' }; const r = await Dev.checkUpdate(); await appInfo(); return r; },
  };
  withErr(window.SecureDevice);
  appInfo().catch(() => {});
})();
