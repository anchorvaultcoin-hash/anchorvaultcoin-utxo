// СЕЙФЫ И КОШЕЛЁК BTC/LTC В ПРИЛОЖЕНИИ НА ТЕЛЕФОНЕ.
//
// Это тот же интерфейс, что preload.js даёт пульту в настольном приложении:
// window.SecureUtxo и window.SecureVault. За ним — те же сервисы
// (desktop/lib/utxo_service.js, vault_service.js) и тот же движок src/vault,
// собранные в vault_mobile.js. Различия с настольной версией:
//   • хранилище: файлы движка держатся в памяти и целиком сохраняются нативным
//     плагином VaultBox (AES-256-GCM, ключ в Android Keystore);
//   • окна подтверждения и фраз — свои, внутри приложения;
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
    wrap.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:12px';
    wrap.innerHTML = `<div style="background:#12161d;border:1px solid #2a3347;border-radius:12px;max-width:520px;width:100%;max-height:92vh;overflow:auto;padding:14px;color:#e2e8f0;font-size:13px;line-height:1.45">${html}</div>`;
    document.body.appendChild(wrap);
    // Тренировка: экран не гаснет, пока открыто окно (фразы, подтверждения): иначе Android засыпает и окно теряется.
    let lock = null;
    try { if (training() && navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => { lock = l; if (!wrap.isConnected) l.release().catch(() => {}); }).catch(() => {}); } catch (_) {}
    return { el: wrap, q: (s) => wrap.querySelector(s), close: () => { try { if (lock) lock.release().catch(() => {}); } catch (_) {} wrap.remove(); } };
  }
  const btn = (id, text, gold) => `<button id="${id}" style="flex:1;padding:10px;border-radius:8px;border:${gold ? '0' : '1px solid #2a3347'};background:${gold ? '#d4af37' : '#1b2230'};color:${gold ? '#111' : '#e2e8f0'};font-weight:700">${esc(text)}</button>`;

  // Тексты окон подтверждения пишет движок по-русски; на английском и китайском —
  // перевод по таблице (шаблоны с подстановками). Числа, адреса и суммы не трогаются.
  const CONF_TR = [
    [/^Резервный адрес$/g, 'Reserve address', '备用地址'],
    [/^Смена резервного адреса$/g, 'Changing the reserve address', '更改备用地址'],
    [/Задать резервный адрес (.+?)\?/g, 'Set the $1 reserve address?', '设置 $1 备用地址？'],
    [/Поменять резервный адрес (.+?)\?/g, 'Change the $1 reserve address?', '更改 $1 备用地址？'],
    [/^Адрес: /g, 'Address: ', '地址：'],
    [/Сюда одной кнопкой уйдут деньги сейфов этой сети при опасности \(комиссия проекта 10 %\)\. Это должен быть ваш другой кошелёк — не этот и не биржа\./g,
      'In danger, one button sends the money of this network\'s vaults here (project fee 10%). It must be your other wallet — not this one and not an exchange.',
      '遇到危险时，一键即可将该网络保险库的资金转到这里（项目手续费 10%）。必须是您的另一个钱包——不是本钱包，也不是交易所。'],
    [/Поменять потом можно только через 7 дней ожидания\./g, 'It can be changed later only after a 7-day wait.', '之后只能在等待 7 天后更改。'],
    [/Сейчас: /g, 'Now: ', '当前：'],
    [/Новый адрес вступит в силу через 7 дней — для новых сейфов\. Уже открытые сейфы выводят на адрес, заданный при их открытии\./g,
      'The new address takes effect in 7 days — for new vaults. Vaults already open withdraw to the address set when they were opened.',
      '新地址 7 天后生效——仅适用于新保险库。已开设的保险库仍提款到开设时设置的地址。'],
    [/^Задать$/g, 'Set', '设置'],
    [/^Запросить смену$/g, 'Request the change', '申请更改'],
    [/Резервный вывод/g, 'Reserve withdrawal', '备用提款'],
    [/Отправить (\S+ \S+) на резервный адрес\?/g, 'Send $1 to the reserve address?', '将 $1 发送到备用地址？'],
    [/Резервный адрес: /g, 'Reserve address: ', '备用地址：'],
    [/Сначала публикуется заранее подписанный переход, сразу за ним — резервный перевод\./g, 'The pre-signed transition is published first, the reserve transfer right after it.', '先发布预签名的过渡交易，紧接着发布备用转账。'],
    [/Сейф после этого закрывается\. Перевод необратим\./g, 'The vault closes after this. The transfer is irreversible.', '此后保险库关闭。转账不可撤销。'],
    [/^Отправить на резерв$/g, 'Send to reserve', '发送到备用地址'],
    [/Пополнение сейфа/g, 'Fund the vault', '为保险库充值'],
    [/Положить (\S+ \S+) в сейф\?/g, 'Put $1 into the vault?', '将 $1 存入保险库？'],
    [/Положить в сейф/g, 'Put into the vault', '存入保险库'],
    [/Сеть: /g, 'Network: ', '网络：'],
    [/Уровень: (\S+) — обычный вывод через (\d+) блоков \(~([\d.]+) ч\)/g, 'Level: $1 — normal withdrawal after $2 blocks (~$3 h)', '级别：$1 — 正常提款需 $2 个区块（约 $3 小时）'],
    [/Адрес сейфа: /g, 'Vault address: ', '保险库地址：'],
    [/Пополнение \(из байтов транзакции\):/g, 'Funding (from the transaction bytes):', '充值（来自交易字节）：'],
    [/ \(сдача себе\)/g, ' (change to you)', '（找零给您）'],
    [/ \(сейф\)/g, ' (vault)', '（保险库）'],
    [/комиссия сети: /gi, 'network fee: ', '网络手续费：'],
    [/ сат\/вБ/g, ' sat/vB', ' 聪/vB'],
    [/Обе фразы записаны\? После отправки деньги выводятся только через сейф\./g, 'Both phrases written down? After sending, the money can only leave through the vault.', '两个助记词都抄好了吗？发送后，资金只能通过保险库取出。'],
    [/Начать вывод из сейфа/g, 'Start a withdrawal from the vault', '从保险库发起提款'],
    [/Начать вывод (\S+ \S+)\?/g, 'Start withdrawing $1?', '开始提取 $1？'],
    [/Начать вывод/g, 'Start withdrawal', '开始提款'],
    [/Сейф: /g, 'Vault: ', '保险库：'],
    [/Сейчас публикуется заранее подписанный переход\. Завершить вывод можно будет через (\d+) блоков \(~([\d.]+) ч\)\./g, 'A pre-signed transition is being published now. The withdrawal can be completed after $1 blocks (~$2 h).', '正在发布预签名的过渡交易。$1 个区块后（约 $2 小时）可完成提款。'],
    [/ВНИМАНИЕ: это последний уровень цепочки — заранее подписанной отмены у него нет\./g, 'WARNING: this is the last level of the chain — it has no pre-signed cancellation.', '警告：这是链的最后一级——没有预签名的取消交易。'],
    [/До этого вывод можно отменить — деньги вернутся в сейф\./g, 'Until then the withdrawal can be cancelled — the money returns to the vault.', '在此之前可以取消提款——资金将退回保险库。'],
    [/Сейф FORTRESS: дальше понадобится аварийная фраза revault с бумаги\./g, 'FORTRESS vault: next you will need the emergency revault phrase from paper.', 'FORTRESS 保险库：接下来需要纸上的应急 revault 助记词。'],
    [/Если вы видите это окно, а вывод не начинали, — нажмите «Отмена»\./g, 'If you see this window but did not start a withdrawal, tap “Cancel”.', '如果您看到此窗口但并未发起提款，请点“取消”。'],
    [/Завершить вывод из сейфа/g, 'Complete the withdrawal from the vault', '完成保险库提款'],
    [/Вывести (\S+ \S+)\?/g, 'Withdraw $1?', '提取 $1？'],
    [/Получатель: /g, 'Recipient: ', '收款人：'],
    [/Выходы транзакции \(из её байтов\):/g, 'Transaction outputs (from its bytes):', '交易输出（来自其字节）：'],
    [/ ← комиссия проекта/g, ' ← project fee', ' ← 项目手续费'],
    [/\(нестандартный выход\)/g, '(non-standard output)', '（非标准输出）'],
    [/Перевод необратим\./g, 'The transfer is irreversible.', '转账不可撤销。'],
    [/^Вывести$/g, 'Withdraw', '提取'],
    [/Отменить вывод из сейфа\?/g, 'Cancel the withdrawal from the vault?', '取消保险库提款？'],
    [/Отменить вывод/g, 'Cancel withdrawal', '取消提款'],
    [/Деньги вернутся в сейф следующего уровня: /g, 'The money returns to the next-level vault: ', '资金将退回下一级保险库：'],
    [/Ключи для этого не нужны — отмена подписана заранее\./g, 'No keys are needed — the cancellation is pre-signed.', '无需密钥——取消交易已预先签名。'],
    [/Отправка (\S+)/g, 'Send $1', '发送 $1'],
    [/Отправить (\S+ \S+)\?/g, 'Send $1?', '发送 $1？'],
    [/^Отправить$/g, 'Send', '发送'],
    [/Сумма: /g, 'Amount: ', '金额：'],
    [/Комиссия сети: /g, 'Network fee: ', '网络手续费：'],
    [/Всего спишется: /g, 'Total to be debited: ', '共扣除：'],
    [/получателю: /g, 'to recipient: ', '给收款人：'],
    [/сдача себе: /g, 'change to you: ', '找零给您：'],
    [/Перевод в сети необратим\. Отправляйте только то, что запустили сами\./g, 'Network transfers are irreversible. Send only what you started yourself.', '链上转账不可撤销。只发送您自己发起的转账。'],
    [/Замена кошелька BTC\/LTC/g, 'Replace the BTC/LTC wallet', '替换 BTC/LTC 钱包'],
    [/В приложении уже есть другой кошелёк BTC\/LTC/g, 'The app already has another BTC/LTC wallet', '应用中已有另一个 BTC/LTC 钱包'],
    [/Отпечаток текущего: /g, 'Current fingerprint: ', '当前指纹：'],
    [/Отпечаток нового: /g, 'New fingerprint: ', '新指纹：'],
    [/Текущий будет стёрт из приложения\. Деньги на его адресах останутся в сети, но войти в него снова можно будет только по его фразе\. Фраза записана\?/g, 'The current one will be erased from the app. Funds on its addresses stay on-chain, but you can only sign in again with its phrase. Is the phrase written down?', '当前钱包将从应用中删除。其地址上的资金仍在链上，但只能用其助记词重新登录。助记词抄好了吗？'],
    [/^Заменить$/g, 'Replace', '替换'],
    [/Выход из кошелька BTC\/LTC/g, 'Sign out of the BTC/LTC wallet', '退出 BTC/LTC 钱包'],
    [/Стереть кошелёк BTC\/LTC из приложения\?/g, 'Erase the BTC/LTC wallet from the app?', '从应用中删除 BTC/LTC 钱包？'],
    [/Отпечаток: /g, 'Fingerprint: ', '指纹：'],
    [/Деньги останутся в сети на ваших адресах\. Войти снова можно только по вашей фразе — если она не записана, доступ пропадёт навсегда\./g, 'The money stays on-chain on your addresses. You can only sign in again with your phrase — if it is not written down, access is lost forever.', '资金仍在链上您的地址中。只能用您的助记词重新登录——如果没有抄写，将永久失去访问权。'],
    [/^Стереть$/g, 'Erase', '删除'],
  ];
  const tr = (text) => {
    const l = lang(); if (l === 'ru' || !text) return text;
    const k = l === 'zh' ? 2 : 1;
    return String(text).split('\n').map((line) => { let m = line; for (const r of CONF_TR) m = m.replace(r[0], r[k]); return m; }).join('\n');
  };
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
  // Одна фраза: показать → «записал» → проверить три случайных слова.
  function showOne(title, note, phrase) {
    return new Promise((res, rej) => {
      const words = phrase.split(' ');
      const m = modal(`<div style="font-weight:800;font-size:15px">${esc(title)}</div>
        <div style="color:#fbbf24;margin:6px 0;word-break:break-all">${esc(note)}</div>${grid(words)}
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px">${esc(L('Запишите слова на бумагу по порядку. Не фотографируйте и не копируйте.',
          'Write the words on paper in order. Do not take photos or copy them.', '请按顺序把单词抄在纸上。不要拍照或复制。'))}</div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', L('Записал', 'Written down', '已抄写'), true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); rej(new Error(L('Отменено пользователем', 'Cancelled by user', '用户已取消'))); };
      m.q('#m-ok').onclick = () => {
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
        const skip = m.q('#m-skip'); if (skip) skip.onclick = () => { m.close(); res(); };
        m.q('#m-chk').onclick = () => {
          const ok = [...m.el.querySelectorAll('input[data-i]')].every((x) => x.value.trim().toLowerCase() === words[+x.dataset.i]);
          if (!ok) { m.q('#m-err').textContent = L('Слова не совпадают — проверьте запись.', 'Words do not match — check what you wrote.', '单词不匹配，请检查记录。'); return; }
          m.close(); res();
        };
      };
    });
  }
  // ── защита экрана фраз ─────────────────────────────────────────────────────
  // Основная сеть: пока на экране фразы — снимки и запись экрана запрещены (FLAG_SECURE).
  // Тренировка (тестовые сети) — без запрета: монеты ничего не стоят.
  let shieldN = 0;
  async function shielded(fn) {
    if (training()) return fn();
    if (shieldN++ === 0) { try { await Dev.secure({ on: true }); } catch (_) {} }
    try { return await fn(); } finally { if (--shieldN === 0) { try { await Dev.secure({ on: false }); } catch (_) {} } }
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
      m.q('#m-no').onclick = () => { m.close(); rej(new Error(L('Отменено пользователем', 'Cancelled by user', '用户已取消'))); };
      m.q('#m-ok').onclick = () => { m.close(); warnedAt = Date.now(); res(); };
    });
  }
  function showPhrases(a) { return shielded(async () => { await phraseWarn(true); return showPhrasesRaw(a); }); }
  function askPhrase(title, note, check) { return shielded(async () => { await phraseWarn(true); return askPhraseRaw(title, note, check); }); }
  async function showPhrasesRaw({ owner, revault, address }) {
    // Фраза сейфа уходит в зашифрованную копию сейфов (её открывает фраза кошелька):
    // записывать её не обязательно. Аварийную revault приложение не хранит — она на бумаге.
    const skip = await new Promise((res, rej) => {
      const m = modal(`<div style="font-weight:800;font-size:15px">${esc(L('Фраза 1 из 2 — фраза сейфа', 'Phrase 1 of 2 — vault phrase', '助记词 1/2 — 保险库助记词'))}</div>
        <div style="color:#fbbf24;margin:6px 0;word-break:break-all">${esc(L('Адрес сейфа: ', 'Vault address: ', '保险库地址：') + address)}</div>
        <div style="font-size:12px;color:#cbd5e1;margin-bottom:10px">${esc(L('Её записывать не нужно: она хранится в зашифрованной копии сейфов, которую открывает ваша фраза кошелька. Копия сама сохранится в «Загрузках».',
          'You do not need to write it down: it is kept in the encrypted vault backup, which opens with your wallet phrase. The backup is saved to Downloads by itself.',
          '无需抄写：它保存在加密的保险库备份中，用您的钱包助记词即可打开。备份会自动保存到“下载”。'))}</div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-show', L('Показать', 'Show', '显示'))}${btn('m-ok', L('Дальше', 'Next', '下一步'), true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); rej(new Error(L('Отменено пользователем', 'Cancelled by user', '用户已取消'))); };
      m.q('#m-show').onclick = () => { m.close(); res(false); };
      m.q('#m-ok').onclick = () => { m.close(); res(true); };
    });
    if (!skip) await showOne(L('Фраза 1 из 2 — фраза сейфа', 'Phrase 1 of 2 — vault phrase', '助记词 1/2 — 保险库助记词'),
      L('Ею выводят деньги из сейфа. Адрес сейфа: ', 'It is used to withdraw from the vault. Vault address: ', '用于从保险库提款。保险库地址：') + address, owner);
    await showOne(L('Фраза 2 из 2 — revault (аварийная)', 'Phrase 2 of 2 — revault (emergency)', '助记词 2/2 — revault（应急）'),
      L('Храните отдельно от первой. Приложение её НЕ сохраняет.', 'Keep it apart from the first one. The app does NOT store it.', '请与第一个分开保管。应用不会保存它。'), revault);
  }
  function askPhraseRaw(title, note, check) {
    return new Promise((res, rej) => {
      const m = modal(`<div style="font-weight:800;font-size:15px;margin-bottom:6px">${esc(title)}</div>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:8px">${esc(note)}</div>
        <textarea id="m-ph" rows="4" autocomplete="off" autocapitalize="off" spellcheck="false" style="width:100%;box-sizing:border-box;padding:8px;background:#0b0d11;border:1px solid #2a3347;border-radius:6px;color:#e2e8f0;font-family:monospace"></textarea>
        <div id="m-err" style="color:#fca5a5;min-height:18px"></div>
        <div style="display:flex;gap:8px">${btn('m-no', L('Отмена', 'Cancel', '取消'))}${btn('m-ok', 'OK', true)}</div>`);
      m.q('#m-no').onclick = () => { m.close(); rej(new Error(L('Отменено пользователем', 'Cancelled by user', '用户已取消'))); };
      m.q('#m-ok').onclick = async () => {
        const ph = m.q('#m-ph').value.trim().toLowerCase().split(/\s+/).join(' ');
        try { if (check && (await check(ph)) !== true) throw new Error(L('Это не та фраза', 'That is not the right phrase', '助记词不正确')); }
        catch (e) { m.q('#m-err').textContent = e.message; return; }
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
    const utxo = A.createUtxoService({ store: utxoStore, chainFor, confirm });
    const rpcCache = new Map();
    const rpcsFor = (k) => { if (!rpcCache.has(k)) rpcCache.set(k, A.rpc.explorerRpcs(k, { fetch: (...a) => fetch(...a) })); return rpcCache.get(k); };
    const ETH_RPC = { 1: 'https://ethereum-rpc.publicnode.com', 11155111: 'https://ethereum-sepolia-rpc.publicnode.com' };
    const ethRpcFor = (k) => {
      const p = A.E.fee.FEE_POLICY[k]; const url = p && ETH_RPC[p.ethChainId];
      if (!url) return null;
      let id = 0;
      return async (method, params = []) => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
        const j = await r.json(); if (j.error) throw new Error(`${method}: ${j.error.message}`); return j.result;
      };
    };
    const vault = A.createVaultService({
      dir: ROOT + '/utxo-vaults', keyStore: vaultKeys, wallet: utxo, rpcsFor, ethRpcFor, confirm, showPhrases,
      askRevault: ({ check }) => askPhrase(L('Фраза revault', 'Revault phrase', 'revault 助记词'),
        L('Для вывода из сейфа FORTRESS нужна аварийная фраза revault. Приложение её не сохраняет.',
          'A FORTRESS withdrawal needs the emergency revault phrase. The app does not store it.', 'FORTRESS 提款需要应急 revault 助记词。应用不会保存它。'), check).then((phrase) => ({ phrase })),
      addressUtxos: async (k, addr) => {
        const per = await chainFor(k).utxos(addr); const good = per.filter((r) => r.ok);
        if (!good.length) throw new Error('обозреватели не отвечают');
        const m = new Map(); for (const r of good) for (const u of r.value) m.set(`${u.txid}:${u.vout}`, { txid: u.txid, vout: u.vout, amount: u.value });
        return [...m.values()];
      },
    });
    svc = { utxo, vault, utxoStore, vaultKeys };
    if (window.__STAND__) window.__AV_SVC = { svc, FS, A };   // только стенд проверки (в APK флага нет)
    syncTower().then(() => ensureBackground(false)).catch(() => {});
    // Причина последнего сбоя приложения (записана при падении) — в консоль пульта, один раз на каждый новый сбой.
    const reportNative = async () => {
      try {
        const st = await Tower.status();
        const items = [[st && st.crash, L('Приложение недавно закрылось из-за сбоя: ', 'The app recently closed because of a crash: ', '应用最近因崩溃而关闭：')],
          [st && st.lastError, L('Ошибка фонового сторожа: ', 'Background watchtower error: ', '后台看守者出错：')],
          [st && Array.isArray(st.corrupt) && st.corrupt.length ? String(st.corrupt.length) : null, L('Фоновый сторож не может прочитать планы сейфов (откройте приложение — они восстановятся): ', 'The background watchtower cannot read vault plans (open the app to restore them): ', '后台看守者无法读取保险库计划（打开应用即可恢复）：')]];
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
    const told = new Set();
    // ru/en/zh — журнал внизу перерисуется на новом языке при переключении
    const say = (ru, en, zh, kind) => { try { if (typeof toast === 'function') toast(L(ru, en, zh), kind, kind === 'error' ? 0 : 9000); } catch (_) {} try { if (typeof log === 'function') log(() => L(ru, en, zh), kind); } catch (_) {} };
    const tick = async () => {
      reportNative();
      let r; try { r = await vault.watchAll(); } catch (_) { return; }
      let changed = false;
      for (const ev of (r && r.events) || []) {
        const key = `${ev.id}|${ev.kind}|${ev.cancelTxid || ev.level}`;
        if (told.has(key)) continue;
        const coin = String(ev.netKey || '').startsWith('ltc') ? 'LTC' : 'BTC';
        if (ev.kind === 'cancel-published' || ev.kind === 'cancel-already-published') {
          told.add(key); changed = true;
          say(`Сторож отменил чужой вывод из сейфа ${coin}: деньги возвращаются в сейф.`, `The watcher cancelled a foreign withdrawal from your ${coin} vault: the money is returning to the vault.`, `守护程序已取消您 ${coin} 保险库的他人提款：资金正在退回保险库。`, 'warning');
        } else if (ev.kind === 'ALERT_TERMINAL') {
          told.add(key); changed = true;
          say(`Тревога: вывод с последнего уровня сейфа ${coin}, отмены нет. Если это не вы — нужна фраза revault.`, `Alert: withdrawal from the last level of your ${coin} vault, no cancel left. If it wasn't you, you need the revault phrase.`, `警报：您 ${coin} 保险库最后一级正在提款，已无法取消。如果不是您，需要 revault 助记词。`, 'error');
        } else if (/^ALERT_/.test(ev.kind) && !['ALERT_NODE_DOWN', 'ALERT_NO_EVIDENCE'].includes(ev.kind)) {
          // NO_EVIDENCE — сейф уже выведен до конца (или не пополнен): это не сбой отмены.
          told.add(key);
          say(`Сторож: не удалось отменить вывод из сейфа ${coin} — ${ev.error || ev.kind}. Повтор через минуту.`, `Watcher: could not cancel the withdrawal from your ${coin} vault — ${ev.error || ev.kind}. Retrying in a minute.`, `守护程序：无法取消您 ${coin} 保险库的提款——${ev.error || ev.kind}。一分钟后重试。`, 'error');
        }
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

  // Фоновый сторож Android получает план каждого сейфа сам — без строк и кодов.
  async function syncTower() {
    const s = await ready;
    const ids = new Set();
    for (const v of await s.vault.list({})) {
      if (!v.id || v.error) continue;
      ids.add(v.id);
      try { await Tower.add({ text: s.vault.watchPlan({ id: v.id }).text }); } catch (e) { console.error('[Watchtower]', e && e.message); }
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
  const serial = (fn) => (a) => { const r = chain.then(() => fn(a || {})); chain = r.catch(() => {}); return r; };

  // Ошибки движка и сервисов пишутся по-русски у источника; здесь они переводятся на язык пульта.
  // Сначала точные шаблоны (числа, адреса и суммы подставляются как есть), затем общие тексты по
  // коду ошибки; русский показываем только русскоязычному пользователю.
  // [шаблон, русский, английский, китайский]
  const ERR_TR = [
    // ── комиссия и суммы ──
    [/^сеть сейчас просит (\S+) сат\/вБ — больше предела (\d+)\. Это защита от переплаты: подождите, пока комиссии снизятся$/,
      'Сеть сейчас просит $1 сат/вБ — больше предела $2. Это защита от переплаты: подождите, пока комиссии снизятся.',
      'The network is asking $1 sat/vB right now — above the $2 limit. This protects you from overpaying: wait until fees come down.',
      '网络当前要求 $1 聪/vB——超过 $2 的上限。这是防止多付的保护：请等待手续费回落。'],
    [/^комиссия (\d+) превышает 5% от суммы (\d+)$/,
      'Сумма слишком мала: комиссия заранее подписанного перехода ($1 сат) больше 5% суммы ($2 сат). Увеличьте сумму сейфа (в тестовом signet — примерно от 0.00011 BTC).',
      'The amount is too small: the pre-signed transition fee ($1 sat) is more than 5% of the amount ($2 sat). Increase the vault amount (on test signet about 0.00011 BTC or more).',
      '金额太小：预签名过渡交易的手续费（$1 聪）超过金额（$2 聪）的 5%。请增加保险库金额（测试网 signet 上约 0.00011 BTC 起）。'],
    [/^комиссия (\d+) превышает жёсткий потолок (\d+)$/,
      'Комиссия $1 сат больше жёсткого потолка $2 сат.',
      'The fee of $1 sat is above the hard ceiling of $2 sat.',
      '手续费 $1 聪超过 $2 聪的硬性上限。'],
    [/^комиссия (\S+) выше потолка (\S+) — уменьшите ставку$/,
      'Комиссия $1 выше потолка $2 — уменьшите ставку.',
      'The fee $1 is above the ceiling $2 — lower the fee rate.',
      '手续费 $1 超过上限 $2——请降低费率。'],
    [/^комиссия (\S+) больше 5 % суммы (\S+) — отправьте больше или снизьте ставку$/,
      'Комиссия $1 больше 5 % суммы $2 (защита от переплаты). Отправьте сумму побольше или подберите её так, чтобы остаток после комиссии не терялся.',
      'The fee $1 is more than 5% of the amount $2 (overpay protection). Send a larger amount, or pick one so the leftover after the fee is not lost.',
      '手续费 $1 超过金额 $2 的 5%（防止多付）。请发送更大的金额，或调整金额以免余额在扣除手续费后被吞掉。'],
    [/^не хватает средств: доступно (\S+), нужно (\S+) и комиссия$/,
      'Не хватает средств: на кошельке $1, нужно $2 и комиссия сети.',
      'Not enough funds: the wallet has $1, you need $2 plus the network fee.',
      '资金不足：钱包有 $1，需要 $2 加网络手续费。'],
    [/^не хватает на комиссию: доступно (\S+), нужно (\S+)$/,
      'Не хватает на комиссию: доступно $1, нужно $2.',
      'Not enough to cover the fee: $1 available, $2 needed.',
      '不足以支付手续费：可用 $1，需要 $2。'],
    [/^нет подтверждённых монет для отправки$/,
      'Нет подтверждённых монет для отправки.', 'There are no confirmed coins to send.', '没有可发送的已确认币。'],
    [/^сумма требует больше (\d+) монет — отправьте её частями$/,
      'Сумма требует больше $1 монет — отправьте её частями.', 'This amount would need more than $1 coins — send it in parts.', '该金额需要超过 $1 个币——请分批发送。'],
    [/^монет больше (\d+) — «всё» одной транзакцией не отправить, отправьте частями$/,
      'Монет больше $1 — «всё» одной транзакцией не отправить, отправьте частями.',
      'There are more than $1 coins — “send all” does not fit one transaction, send in parts.',
      '币超过 $1 个——无法用一笔交易发送“全部”，请分批发送。'],
    [/^сумма (\S+) меньше порога пыли сети — её не примут$/,
      'Сумма $1 меньше порога пыли сети — её не примут.', 'The amount $1 is below the network dust limit — it would be rejected.', '金额 $1 低于网络粉尘阈值——将被拒绝。'],
    [/^ставка комиссии: от (\S+) до (\S+) сат\/вБ$/,
      'Ставка комиссии: от $1 до $2 сат/вБ.', 'The fee rate must be between $1 and $2 sat/vB.', '手续费率须在 $1 至 $2 聪/vB 之间。'],
    [/^ставка ниже 1 сат\/вБ — сеть не примет$/,
      'Ставка ниже 1 сат/вБ — сеть не примет.', 'The fee rate is below 1 sat/vB — the network would reject it.', '费率低于 1 聪/vB——网络将拒绝。'],
    [/^не удалось подобрать комиссию$/,
      'Не удалось подобрать комиссию.', 'Could not work out the fee.', '无法确定手续费。'],
    [/^сумма — строкой, например 0\.001$/,
      'Сумма — строкой, например 0.001.', 'Enter the amount as text, for example 0.001.', '金额请以文本输入，例如 0.001。'],
    [/^сумма: число, не больше 8 знаков после точки$/,
      'Сумма: число, не больше 8 знаков после точки.', 'The amount must be a number with at most 8 decimal places.', '金额须为数字，小数点后最多 8 位。'],
    [/^сумма должна быть больше нуля$/,
      'Сумма должна быть больше нуля.', 'The amount must be greater than zero.', '金额必须大于零。'],
    [/^сумма больше, чем монет существует$/,
      'Сумма больше, чем монет существует.', 'The amount is larger than the total supply of the coin.', '金额超过该币的总供应量。'],
    // ── лимиты основной сети ──
    [/^сумма сейфа (\S+ \S+) меньше наименьшей (\S+): комиссии переходов съедят заметную часть$/,
      'Сумма сейфа $1 меньше наименьшей $2: комиссии переходов съедят заметную часть.',
      'The vault amount $1 is below the minimum $2: transition fees would eat a noticeable part of it.',
      '保险库金额 $1 低于最小值 $2：过渡交易手续费会吃掉相当一部分。'],
    [/^сумма сейфа (\S+ \S+) больше лимита (\S+) на один сейф\. Лимит стоит потому, что проект новый: это наибольшее, чем стоит рисковать в одном сейфе$/,
      'Сумма сейфа $1 больше лимита $2 на один сейф. Лимит стоит потому, что проект новый: это наибольшее, чем стоит рисковать в одном сейфе.',
      'The vault amount $1 is above the per-vault limit of $2. The limit exists because the project is new: it is the most worth risking in one vault.',
      '保险库金额 $1 超过单个保险库的上限 $2。设置上限是因为项目尚新：这是单个保险库值得承担的最大风险。'],
    [/^для боевой сети (\S+) не задан лимит вклада: без лимита сейф не создаётся$/,
      'Для боевой сети $1 не задан лимит вклада: без лимита сейф не создаётся.',
      'No deposit limit is set for the live network $1: a vault is not created without a limit.',
      '主网 $1 未设置存款上限：没有上限则不创建保险库。'],
    [/^сеть (\S+) боевая: этот модуль в майнет не выпущен$/,
      'Сеть $1 боевая: этот модуль в основной сети не выпущен.', 'Network $1 is a live network: this module is not released on mainnet.', '网络 $1 为主网：该模块尚未在主网发布。'],
    [/^отправка в основной сети (.+?) пока закрыта — работает просмотр баланса; проверьте перевод в тестовой сети$/,
      'Отправка в основной сети $1 пока закрыта — работает просмотр баланса; проверьте перевод в тестовой сети.',
      'Sending on the $1 mainnet is closed for now — balance viewing works; try the transfer on the test network.',
      '主网 $1 上的发送暂未开放——可查看余额；请先在测试网验证转账。'],
    [/^отправка в основной сети пока закрыта$/,
      'Отправка в основной сети пока закрыта.', 'Sending on mainnet is closed for now.', '主网发送暂未开放。'],
    // ── сеть, обозреватели, публикация ──
    [/^обозреватели не отвечают(.*)$/s,
      'Обозреватели блокчейна не отвечают$1', 'Blockchain explorers are not responding$1', '区块链浏览器无响应$1'],
    [/^пополнение сейфа: сеть не приняла транзакцию — (.*)$/s,
      'Пополнение сейфа: сеть не приняла транзакцию — $1', 'Vault funding: the network did not accept the transaction — $1', '保险库充值：网络未接受该交易——$1'],
    [/^переход VAULT → UNVAULT: сеть не приняла транзакцию — (.*)$/s,
      'Начало вывода: сеть не приняла транзакцию — $1', 'Withdrawal start: the network did not accept the transaction — $1', '发起提款：网络未接受该交易——$1'],
    [/^вывод: сеть не приняла транзакцию — (.*)$/s,
      'Вывод: сеть не приняла транзакцию — $1', 'Withdrawal: the network did not accept the transaction — $1', '提款：网络未接受该交易——$1'],
    [/^отмена: сеть не приняла транзакцию — (.*)$/s,
      'Отмена вывода: сеть не приняла транзакцию — $1', 'Withdrawal cancellation: the network did not accept the transaction — $1', '取消提款：网络未接受该交易——$1'],
    [/^(\S+): сеть не приняла транзакцию — (.*)$/s,
      '$1: сеть не приняла транзакцию — $2', '$1: the network did not accept the transaction — $2', '$1：网络未接受该交易——$2'],
    [/^кошелёк приложения не работает в сети (\S+)$/,
      'Кошелёк приложения не работает в сети $1.', 'The app wallet does not work on the $1 network.', '应用钱包不支持 $1 网络。'],
    [/^(?:сеть (\S+) кошельку не известна|неизвестная сеть: (\S+))$/,
      'Неизвестная сеть.', 'Unknown network.', '未知网络。'],
    // ── кошелёк и адреса ──
    [/^в хранилище повреждён сид кошелька$/,
      'В хранилище повреждён сид кошелька.', 'The wallet seed in storage is damaged.', '存储中的钱包种子已损坏。'],
    [/^кошелёк BTC\/LTC не подключён — войдите по своей фразе$/,
      'Кошелёк BTC/LTC не подключён — войдите по своей фразе.', 'The BTC/LTC wallet is not connected — sign in with your phrase.', 'BTC/LTC 钱包未连接——请用您的助记词登录。'],
    [/^кошелёк BTC\/LTC не инициализирован \(init\)$/,
      'Кошелёк BTC/LTC ещё не готов — повторите через секунду.', 'The BTC/LTC wallet is not ready yet — try again in a second.', 'BTC/LTC 钱包尚未就绪——请稍后重试。'],
    [/^у кошелька использовано больше (\d+) адресов одного вида — такой кошелёк приложение пока не обслуживает$/,
      'У кошелька использовано больше $1 адресов одного вида — такой кошелёк приложение пока не обслуживает.',
      'The wallet has used more than $1 addresses of one kind — the app does not support such a wallet yet.',
      '该钱包已使用超过 $1 个同类地址——应用暂不支持这样的钱包。'],
    [/^на кошельке больше (\d+) монет — такой кошелёк приложение пока не обслуживает$/,
      'На кошельке больше $1 монет — такой кошелёк приложение пока не обслуживает.',
      'The wallet holds more than $1 coins — the app does not support such a wallet yet.',
      '钱包中的币超过 $1 个——应用暂不支持这样的钱包。'],
    [/^фраза — 12, 15, 18, 21 или 24 слова$/,
      'Фраза — 12, 15, 18, 21 или 24 слова.', 'The phrase must be 12, 15, 18, 21 or 24 words.', '助记词必须为 12、15、18、21 或 24 个单词。'],
    [/^фраза не проходит проверку BIP-39 — опечатка в слове или не тот порядок$/,
      'Фраза не проходит проверку BIP-39 — опечатка в слове или не тот порядок.',
      'The phrase fails the BIP-39 check — a typo in a word or the wrong order.',
      '助记词未通过 BIP-39 校验——单词拼写有误或顺序不对。'],
    [/^монета: только btc или ltc$/i,
      'Монета: только BTC или LTC.', 'Coin: only BTC or LTC.', '币种：仅支持 BTC 或 LTC。'],
    [/^адрес получателя не указан$/,
      'Адрес получателя не указан.', 'The recipient address is missing.', '未填写收款地址。'],
    [/^адрес не подходит для сети (.+?): проверьте монету и сеть \((.*)\)$/s,
      'Адрес не подходит для сети $1: проверьте монету и сеть ($2).',
      'The address does not fit the $1 network: check the coin and the network ($2).',
      '该地址不适用于 $1 网络：请检查币种和网络（$2）。'],
    [/^адрес вида «(.+?)» не поддерживается$/,
      'Адрес вида «$1» не поддерживается.', 'The address type “$1” is not supported.', '不支持地址类型“$1”。'],
    [/^подготовка устарела — подготовьте перевод заново$/,
      'Подготовка устарела — подготовьте перевод заново.', 'The preparation has expired — prepare the transfer again.', '准备已过期——请重新准备转账。'],
    [/^(?:сначала подготовьте перевод заново|подготовка сменилась, пока было открыто окно — подготовьте заново)$/,
      'Сначала подготовьте перевод заново.', 'Prepare the transfer again first.', '请先重新准备转账。'],
    [/^кошелёк сменился — подготовьте перевод заново$/,
      'Кошелёк сменился — подготовьте перевод заново.', 'The wallet was changed — prepare the transfer again.', '钱包已更换——请重新准备转账。'],
    [/^монета ещё не подтверждена$/,
      'Монета ещё не подтверждена.', 'The coin is not confirmed yet.', '该币尚未确认。'],
    [/^награда за блок тратится только через 100 блоков$/,
      'Награда за блок тратится только через 100 блоков.', 'A block reward can be spent only after 100 blocks.', '区块奖励需等待 100 个区块后才能花费。'],
    // ── файл копии (ответы нативного плагина) ──
    [/^файл не выбран$/, 'Файл не выбран.', 'No file was chosen.', '未选择文件。'],
    [/^файл не открылся$/, 'Файл не открылся.', 'The file could not be opened.', '无法打开该文件。'],
    [/^файл слишком большой$/, 'Файл слишком большой — это не копия сейфов.', 'The file is too large — it is not a vault backup.', '文件过大——这不是保险库备份。'],
    [/^нет доступа к «Загрузкам»$/, 'Нет доступа к «Загрузкам» — копия сохранена в приложении.', 'No access to Downloads — the backup is saved inside the app.', '无法访问“下载”——备份已保存在应用内。'],
    [/^нет папки для отправки$/, 'Не удалось подготовить файл для отправки.', 'Could not prepare the file for sharing.', '无法准备要分享的文件。'],
    // ── проверка телефона (ответы нативного плагина) ──
    [/^проверка телефона не удалась: (.*)$/, 'Проверка телефона не удалась: $1', 'The phone check failed: $1', '手机检查失败：$1'],
    [/^не удалось открыть настройки$/, 'Не удалось открыть настройки — откройте их вручную.', 'Could not open Settings — open them manually.', '无法打开设置——请手动打开。'],
    [/^нет окна приложения$/, 'Окно приложения ещё не готово — повторите.', 'The app window is not ready yet — try again.', '应用窗口尚未就绪——请重试。'],
    [/^не удалось защитить экран: (.*)$/, 'Не удалось защитить экран: $1', 'Could not protect the screen: $1', '无法保护屏幕：$1'],
    // ── резервный вывод ──
    [/^у этого сейфа нет резервного адреса — резервный вывод недоступен$/,
      'У этого сейфа нет резервного адреса — резервный вывод недоступен.', 'This vault has no reserve address — reserve withdrawal is not available.', '此保险库没有备用地址——无法进行备用提款。'],
    [/^на этом уровне сейфа резервного перевода нет: сумма мала для комиссии сети$/,
      'На этом уровне сейфа резервного перевода нет: сумма мала для комиссии сети.', 'There is no reserve transfer at this vault level: the amount is too small for the network fee.', '保险库的这一级没有备用转账：金额不足以支付网络手续费。'],
    [/^не удалось подтвердить, дошло ли пополнение до сети \((.*)\) — сейф и его ключи сохранены: не удаляйте сейф и через несколько минут проверьте его в списке$/,
      'Не удалось подтвердить, дошло ли пополнение до сети ($1). Сейф и его ключи сохранены — не удаляйте сейф и через несколько минут проверьте его в списке.',
      'Could not confirm that the funding reached the network ($1). The vault and its keys are kept — do not delete the vault; check it in the list in a few minutes.',
      '无法确认充值是否已到达网络（$1）。保险库及其密钥已保留——请勿删除该保险库，几分钟后在列表中查看。'],
    [/^сначала задайте резервный адрес (.+) во вкладке «Аварийный адрес»$/,
      'Сначала задайте резервный адрес $1 во вкладке «Аварийный адрес».', 'First set the $1 reserve address in the «Emergency address» tab.', '请先在「紧急地址」页面设置 $1 备用地址。'],
    [/^этот резервный адрес уже задан$/, 'Этот резервный адрес уже задан.', 'This reserve address is already set.', '该备用地址已设置。'],
    [/^резервный адрес не из сети (.+): проверьте монету и сеть$/,
      'Резервный адрес не из сети $1: проверьте монету и сеть.', 'The reserve address is not from the $1 network: check the coin and the network.', '备用地址不属于 $1 网络：请检查币种和网络。'],
    [/^резервный адрес совпал с адресом сейфа$/,
      'Резервный адрес совпал с адресом сейфа.', 'The reserve address is the same as the vault address.', '备用地址与保险库地址相同。'],
    [/^последние 4 символа резервного адреса не совпали — вывод не начат$/,
      'Последние 4 символа резервного адреса не совпали — вывод не начат.', 'The last 4 characters of the reserve address did not match — nothing was sent.', '备用地址的最后 4 个字符不匹配——未发送任何内容。'],
    [/^резервный перевод не совпал с ожидаемым — вывод остановлен$/,
      'Резервный перевод не совпал с ожидаемым — вывод остановлен.', 'The reserve transfer did not match what was expected — the withdrawal was stopped.', '备用转账与预期不符——提款已中止。'],
    [/^резервный вывод: переход: сеть не приняла транзакцию — (.*)$/s,
      'Резервный вывод (переход): сеть не приняла транзакцию — $1', 'Reserve withdrawal (transition): the network did not accept the transaction — $1', '备用提款（过渡）：网络未接受该交易——$1'],
    [/^резервный вывод: сеть не приняла транзакцию — (.*)$/s,
      'Резервный вывод: сеть не приняла транзакцию — $1', 'Reserve withdrawal: the network did not accept the transaction — $1', '备用提款：网络未接受该交易——$1'],
    // ── отмены ──
    [/^Отменено пользователем$/, 'Отменено.', 'Cancelled by user.', '用户已取消。'],
    [/^Перевод отменён$/, 'Перевод отменён.', 'The transfer was cancelled.', '转账已取消。'],
    [/^Пополнение отменено — сейф не создан$/,
      'Пополнение отменено — сейф не создан.', 'Funding cancelled — the vault was not created.', '充值已取消——未创建保险库。'],
    [/^Вывод не начат: фраза revault не введена$/,
      'Вывод не начат: фраза revault не введена.', 'Withdrawal not started: the revault phrase was not entered.', '未发起提款：未输入 revault 助记词。'],
    // ── сейфы ──
    [/^ключи сейфа в хранилище повреждены$/,
      'Ключи сейфа в хранилище повреждены.', 'The vault keys in storage are damaged.', '存储中的保险库密钥已损坏。'],
    [/^неверный номер сейфа$/i,
      'Неверный номер сейфа.', 'Invalid vault number.', '保险库编号无效。'],
    [/^паспорт сейфа не сходится с ключами приложения — сейф не обслуживается$/,
      'Паспорт сейфа не сходится с ключами приложения — сейф не обслуживается.',
      'The vault passport does not match the app keys — the vault is not served.',
      '保险库护照与应用密钥不符——不会为该保险库提供服务。'],
    [/^сейф создан, но не сверяется с ключами — пополнение не отправлено$/,
      'Сейф создан, но не сверяется с ключами — пополнение не отправлено.',
      'The vault was built but does not match its keys — funding was not sent.',
      '保险库已创建，但与其密钥不符——未发送充值。'],
    [/^файл разрешений сторожу испорчен$/,
      'Файл разрешений сторожу испорчен.', 'The watchtower permissions file is damaged.', '看守者许可文件已损坏。'],
    [/^сейф уже создаётся — дождитесь конца$/,
      'Сейф уже создаётся — дождитесь конца.', 'A vault is already being created — wait until it finishes.', '已有保险库正在创建——请等待完成。'],
    [/^уровень: SAFE, VAULT или FORTRESS$/,
      'Уровень: SAFE, VAULT или FORTRESS.', 'The level must be SAFE, VAULT or FORTRESS.', '级别须为 SAFE、VAULT 或 FORTRESS。'],
    [/^фразы сейфа — 12 или 24 слова$/,
      'Фразы сейфа — 12 или 24 слова.', 'Vault phrases are 12 or 24 words long.', '保险库助记词为 12 或 24 个单词。'],
    [/^обозреватели не видят выходов этого сейфа: выводить нечего \(или пополнение ещё не дошло\)$/,
      'Обозреватели не видят выходов этого сейфа: выводить нечего (или пополнение ещё не дошло).',
      'The explorers do not see any outputs of this vault: nothing to withdraw (or the funding has not arrived yet).',
      '浏览器看不到该保险库的任何输出：无可提取（或充值尚未到账）。'],
    [/^вывод уже начат — дождитесь окончания ожидания и завершите его$/,
      'Вывод уже начат — дождитесь окончания ожидания и завершите его.',
      'A withdrawal has already started — wait for the delay to end and complete it.',
      '提款已发起——请等待等待期结束后再完成。'],
    [/^для сейфа FORTRESS нужен ввод фразы revault — он недоступен$/,
      'Для сейфа FORTRESS нужен ввод фразы revault — он недоступен.',
      'A FORTRESS vault needs the revault phrase to be entered — that is unavailable.',
      'FORTRESS 保险库需要输入 revault 助记词——当前无法输入。'],
    [/^это не фраза revault этого сейфа — вывод не начат$/,
      'Это не фраза revault этого сейфа — вывод не начат.',
      'This is not the revault phrase of this vault — the withdrawal was not started.',
      '这不是该保险库的 revault 助记词——提款未发起。'],
    [/^разрешение не прошло собственную проверку — вывод не начат$/,
      'Разрешение не прошло собственную проверку — вывод не начат.',
      'The permission failed its own check — the withdrawal was not started.',
      '许可未通过自身校验——提款未发起。'],
    [/^вывод не начат: сначала «Начать вывод»$/,
      'Вывод не начат: сначала нажмите «Начать вывод».', 'The withdrawal has not started: press “Start withdrawal” first.', '提款尚未发起：请先点“开始提款”。'],
    [/^ожидание ещё идёт: осталось (\d+) блоков \(~(\S+) ч\)$/,
      'Ожидание ещё идёт: осталось $1 блоков (~$2 ч).', 'The delay is still running: $1 blocks left (~$2 h).', '等待期仍在进行：还剩 $1 个区块（约 $2 小时）。'],
    [/^укажите адрес, на который вывести$/,
      'Укажите адрес, на который вывести.', 'Enter the address to withdraw to.', '请输入提款目标地址。'],
    [/^адрес получателя не из сети (.+)$/,
      'Адрес получателя не из сети $1.', 'The recipient address is not from the $1 network.', '收款地址不属于 $1 网络。'],
    [/^получатель — адрес этого же сейфа: деньги оттуда не выйдут$/,
      'Получатель — адрес этого же сейфа: деньги оттуда не выйдут.',
      'The recipient is this vault’s own address: the money would not get out.',
      '收款方就是该保险库自身的地址：资金将无法转出。'],
    [/^адрес комиссии совпал с адресом сейфа — вывод остановлен$/,
      'Адрес комиссии совпал с адресом сейфа — вывод остановлен.',
      'The fee address matches the vault address — the withdrawal was stopped.',
      '手续费地址与保险库地址相同——提款已中止。'],
    [/^быстрый вывод сейчас оплачивается в ANCR — в приложении это пока не поддерживается; используйте vault_withdraw или медленный путь$/,
      'Быстрый вывод сейчас оплачивается в ANCR — приложение пока это не поддерживает; используйте обычный (медленный) вывод.',
      'Fast withdrawal is currently paid in ANCR — the app does not support that yet; use the normal (slow) withdrawal.',
      '快速提款目前以 ANCR 支付——应用暂不支持；请使用普通（慢速）提款。'],
    [/^собранная транзакция платит не только получателю и комиссии проекта — вывод остановлен$/,
      'Собранная транзакция платит не только получателю и комиссии проекта — вывод остановлен.',
      'The built transaction pays more than the recipient and the project fee — the withdrawal was stopped.',
      '构建的交易除收款人和项目手续费外还支付了其他方——提款已中止。'],
    [/^отменять нечего: вывод не начат$/,
      'Отменять нечего: вывод не начат.', 'Nothing to cancel: no withdrawal has started.', '无可取消：尚未发起提款。'],
    [/^это последний уровень цепочки: заранее подписанной отмены нет\. Вернуть деньги в сейф можно только ключом revault$/,
      'Это последний уровень цепочки: заранее подписанной отмены нет. Вернуть деньги в сейф можно только ключом revault.',
      'This is the last level of the chain: there is no pre-signed cancellation. The money can be returned to the vault only with the revault key.',
      '这是链的最后一级：没有预先签名的取消交易。只能用 revault 密钥将资金退回保险库。'],
  ];
  // Общие тексты по коду — когда точного шаблона нет (внутренние сбои, редкие случаи).
  const ERR_CODE = {
    VERIFY: ['The built transaction failed its safety check — nothing was sent.', '构建的交易未通过安全检查——未发送任何内容。'],
    SOURCE_LIED: ['A block explorer returned data that does not match the blockchain — the operation was stopped for safety.', '区块浏览器返回的数据与区块链不符——为安全起见已中止操作。'],
    BAD_UTXO: ['A coin could not be processed because the explorer data is inconsistent — try again later.', '浏览器数据不一致，无法处理某个币——请稍后重试。'],
    BAD_PREV_TX: ['A coin could not be processed because the explorer data is inconsistent — try again later.', '浏览器数据不一致，无法处理某个币——请稍后重试。'],
    BAD_FUNDING: ['The funding transaction is described incorrectly — nothing was sent.', '充值交易描述有误——未发送任何内容。'],
    FUNDING_REPLACEABLE: ['The funding transaction could be replaced (RBF), which would invalidate the vault — it was not sent.', '充值交易可被替换（RBF），会使保险库失效——未发送。'],
    BAD_SEED: ['Internal error: the wallet seed is invalid.', '内部错误：钱包种子无效。'],
    BAD_PURPOSE: ['Internal error: invalid address type.', '内部错误：地址类型无效。'],
    BAD_CHAIN: ['Internal error: invalid address branch.', '内部错误：地址分支无效。'],
    BAD_INDEX: ['Internal error: invalid address index.', '内部错误：地址序号无效。'],
    BAD_AMOUNT: ['The amount is invalid.', '金额无效。'],
    BAD_ADDRESS: ['The address is invalid.', '地址无效。'],
    BAD_NETWORK: ['Unknown or unsupported network.', '未知或不支持的网络。'],
    NO_FUNDS: ['Not enough funds.', '资金不足。'],
    CANCELLED: ['Cancelled.', '已取消。'],
    TOO_MANY: ['The wallet is too large for the app to serve.', '钱包过大，应用暂无法处理。'],
    NOT_BOUND: ['The vault does not match its keys — it is not served.', '保险库与其密钥不符——不予处理。'],
    TX_DRIFT: ['The built transaction differs from what was intended — the operation was stopped.', '构建的交易与预期不符——操作已中止。'],
  };
  const ERR_GENERIC = ['Something went wrong. Please try again; if it repeats, report it.', '出现问题。请重试；如果反复出现，请反馈。'];
  const trErr = (msg, code) => {
    const k = { ru: 1, en: 2, zh: 3 }[lang()] || 2;
    msg = String(msg);
    for (const r of ERR_TR) if (r[0].test(msg)) return msg.replace(r[0], r[k]);
    if (k === 1) return msg;
    const c = code && ERR_CODE[code]; if (c) return c[k - 2];
    return /[А-Яа-яЁё]/.test(msg) ? ERR_GENERIC[k - 2] : msg;
  };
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
      await showOne(L('Фраза кошелька BTC/LTC', 'BTC/LTC wallet phrase', 'BTC/LTC 钱包助记词'),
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

  // ОДНА ФРАЗА — ВСЕ КОШЕЛЬКИ. Кошелёк владельца Ethereum (owner, m/44'/60'/0'/0/0) и
  // кошелёк BTC/LTC (84/86/49/44) выводятся из одной фразы. Рабочий и запасной ключи
  // сейфов (main/recovery) — свои фразы: контракт требует, чтобы они отличались от owner.
  async function loginUtxoSilently(phrase) {
    try { const s = await ready; await s.utxo.login(phrase); await flush(); } catch (e) { console.error('[BTC/LTC] вход по фразе owner:', e && e.message); }
  }
  window.AVBridgeWrap = function () {
    const SW = window.SecureWallet; if (!SW || SW.__avWrapped) return;
    const create = SW.createWallet.bind(SW), imp = SW.importWallet.bind(SW);
    const wrapped = Object.create(SW);
    wrapped.__avWrapped = true;
    wrapped.createWallet = async (a) => { const r = await create(a); if (a && a.walletId === 'owner' && r && r.mnemonic) await loginUtxoSilently(r.mnemonic); return r; };
    wrapped.importWallet = async (a) => { const r = await imp(a); if (a && a.walletId === 'owner' && a.mnemonic) await loginUtxoSilently(String(a.mnemonic).trim().toLowerCase().split(/\s+/).join(' ')); return r; };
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
    if (!SW || !window.ethers) throw new Error(L('Кошелёк Ethereum недоступен', 'The Ethereum wallet is unavailable', '以太坊钱包不可用'));
    const phrase = await askPhrase(L('Вход по фразе', 'Sign in with phrase', '用助记词登录'),
      L('Одна фраза (12 или 24 слова) откроет кошелёк Ethereum (ANCR, ETH, токены) и кошелёк BTC/LTC.',
        'One phrase (12 or 24 words) opens your Ethereum wallet (ANCR, ETH, tokens) and your BTC/LTC wallet.', '一个助记词（12 或 24 个单词）即可打开以太坊钱包（ANCR、ETH、代币）和 BTC/LTC 钱包。'),
      async (ph) => { await A.W.init(); A.W.seedFromMnemonic(ph).fill(0); return true; });
    const eth = window.ethers.HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address;
    // Прежние версии для телефона подключали 'main' как кошелёк владельца: его фраза —
    // это и есть фраза владельца, её принимаем (адрес и сейфы остаются теми же).
    const ownerNow = await SW.getAddress({ walletId: 'owner' }).catch(() => ({}));
    let legacy = false; try { legacy = !(ownerNow && ownerNow.address) && !localStorage.getItem('av-owner-migrated'); } catch (_) {}
    for (const id of legacy ? ['recovery'] : ['main', 'recovery']) {
      const a = await SW.getAddress({ walletId: id }).catch(() => ({}));
      if (a && a.address && a.address.toLowerCase() === eth.toLowerCase())
        throw new Error(L('Это фраза ключа сейфа (Main/Recovery), а не кошелька владельца.', 'This is a vault key phrase (Main/Recovery), not the owner wallet.', '这是保险库密钥（Main/Recovery）的助记词，不是所有者钱包。'));
    }
    const old = await SW.getAddress({ walletId: 'owner' }).catch(() => ({}));
    const oldFp = s.utxo.status().fingerprint;
    const lines = [];
    if (old && old.address && old.address.toLowerCase() !== eth.toLowerCase()) lines.push(`Ethereum: ${old.address} → ${eth}`);
    if (lines.length || oldFp) {
      const ok = await confirm(L('Замена кошельков', 'Replace wallets', '替换钱包'), L('Вход заменит кошельки в приложении', 'Signing in replaces the wallets in the app', '登录将替换应用中的钱包'),
        lines.join('\n') + (oldFp ? `\nBTC/LTC: ${oldFp} → …` : '') + '\n\n' + L('Деньги останутся в сети, вернуться к прежним кошелькам можно только по их фразам.', 'Funds stay on-chain; old wallets can only be restored with their phrases.', '资金仍在链上，旧钱包只能用其助记词恢复。'), L('Заменить', 'Replace', '替换'));
      if (!ok) throw new Error(L('Отменено пользователем', 'Cancelled by user', '用户已取消'));
    }
    await SW.importWallet({ walletId: 'owner', mnemonic: phrase });
    const w = await s.utxo.login(phrase, { confirmed: true }); await flush();
    try { localStorage.setItem('av-owner-migrated', '1'); } catch (_) {}
    return { eth, fingerprint: w.fingerprint, btc: w.btc, ltc: w.ltc };
  });

  withErr(window.SecureUtxo);
  window.SecureVault = {
    list: async (a) => { const s = await ready; const c = a && a.coin !== undefined ? coinArgs(a) : null; return { vaults: await s.vault.list(c ? { coin: c.coin, mainnet: c.mainnet } : {}) }; },
    create: serial(async (a) => {
      const s = await ready; const c = coinArgs(a);
      const words = a.words === undefined ? 24 : Number(a.words);
      let r;
      try { r = await s.vault.create({ ...c, level: a.level, amount: String(a.amount), lang: lang(), words, reserve: a.reserve || null }); }
      catch (e) { saveBackup(true).catch(() => {}); throw e; }
      await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {});
      backupAfter(true);
      return r;
    }),
    // Свой вывод: фоновый сторож узнаёт о разрешении сразу, иначе он спросил бы «Это вы?».
    start: serial(async (a) => {
      const r = await (await ready).vault.start({ id: vid(a), lang: lang() }); await flush();
      try { await Tower.owner({ id: a.id, trans: r.txid }); } catch (e) { console.error('[Watchtower]', e && e.message); }
      backupAfter(false);
      return r;
    }),
    finish: serial(async (a) => { const r = await (await ready).vault.finish({ id: vid(a), to: a.to, feeRate: a.feeRate }); await flush(); backupAfter(false); return r; }),
    cancel: serial(async (a) => { const r = await (await ready).vault.cancel({ id: vid(a) }); await flush(); backupAfter(false); return r; }),
    reservePreview: async (a) => (await ready).vault.reservePreview({ id: vid(a) }),
    // Резервный адрес монеты (вкладка «Аварийный адрес»): один на сеть, без него сейф не открыть.
    reserveAddress: async (a) => (await ready).vault.reserveAddress(coinArgs(a)),
    setReserveAddress: serial(async (a) => {
      const r = await (await ready).vault.setReserveAddress({ ...coinArgs(a), address: String(a.address || '').slice(0, 120) });
      await flush(); backupAfter(false); return r;
    }),
    cancelReserveAddress: serial(async (a) => { const r = await (await ready).vault.cancelReserveAddress(coinArgs(a)); await flush(); backupAfter(false); return r; }),
    // Резервный вывод: если переход опубликовали мы (из покоя), фоновый сторож узнаёт, что он свой.
    // Переход вора своим не помечается — застрянет резервный перевод, сторож отменит вывод.
    reserve: serial(async (a) => {
      const r = await (await ready).vault.reserve({ id: vid(a), tail: String(a.tail || '') }); await flush();
      if (r.ownTrans) { try { await Tower.owner({ id: a.id, trans: r.transTxid }); } catch (e) { console.error('[Watchtower]', e && e.message); } }
      backupAfter(false);
      return r;
    }),
    core: async (a) => (await ready).vault.core({ id: vid(a) }),
    watchPlan: async (a) => (await ready).vault.watchPlan({ id: vid(a) }),
  };
  withErr(window.SecureVault);

  // ── РЕЗЕРВНАЯ КОПИЯ СЕЙФОВ ─────────────────────────────────────────────────
  // Один файл со всеми сейфами: паспорта, ключи сейфов, разрешения сторожу. Аварийной
  // фразы revault в нём нет — её приложение не хранит. Шифр AES-256-GCM, ключ выводится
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
  function bkMerge(o, fs, root, liveKeys, makeStore) {
    let added = 0;
    for (const k of Object.keys(o.files)) {
      const seg = k.split('/');
      // резервный адрес сети (вкладка «Аварийный адрес») — utxo-vaults/<сеть>/reserve-address.json
      const raddr = seg.length === 3 && /^[a-z0-9-]+$/.test(seg[1]) && seg[2] === 'reserve-address.json';
      if (k.slice(0, BK_DIR.length) !== BK_DIR || (!raddr && (seg.length < 4 || !/^[a-z0-9-]+$/.test(seg[1]) || !/^[0-9a-f]{16}$/.test(seg[2])
        || seg.slice(3).some((x) => x === '.' || x === '..' || !/^[A-Za-z0-9._-]+$/.test(x))))) continue;
      if (!fs.existsSync(root + '/' + k)) fs.restore(root, { [k]: o.files[k] });
    }
    if (o.files['vault_keys.json']) {
      const tmp = root + '/.restore';
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      fs.restore(tmp, { 'vault_keys.json': o.files['vault_keys.json'] });
      try {
        const src = makeStore(tmp), have = new Set(liveKeys.list().map((w) => w.walletId));
        for (const w of src.list()) {
          if (!/^v[0-9a-f]{16}$/.test(w.walletId) || have.has(w.walletId)) continue;
          liveKeys.put(w.walletId, w.address, src.getKey(w.walletId)); added++;
        }
      } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
    }
    return added;
  }
  // ── конец ядра копии ──

  const Backup = window.Capacitor.registerPlugin('VaultBackup');
  const BK_NAME = 'AnchorVaultCoin-backup.avc', BK_STATE = 'av-backup-state';
  const makeStore = (dir) => A.createWalletStore({ dir, backend, platform: 'android', fileName: 'vault_keys.json',
    addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/, addressHint: 'адрес сейфа', keyHint: 'ключи сейфа' });
  const noVaults = () => new Error(L('Сейфов нет — копировать нечего', 'There are no vaults — nothing to back up', '没有保险库——无需备份'));
  async function backupText(allowEmpty) {
    const s = await ready; const files = bkCollect(FS, ROOT);
    if (!Object.keys(files).some((k) => k.startsWith(BK_DIR)) && !allowEmpty) return null;
    return bkEncode(files, s.utxoStore.getKey('utxo'), crypto.subtle, (n) => crypto.getRandomValues(new Uint8Array(n)), new Date().toISOString());
  }
  // allowEmpty: после сорванного создания — перезаписать прежнюю копию и без сейфов (если она была).
  async function saveBackup(allowEmpty) {
    try {
      let had = false; try { had = !!localStorage.getItem(BK_STATE); } catch (_) {}
      const text = await backupText(allowEmpty && had); if (!text) return null;
      const r = await Backup.save({ data: text, name: BK_NAME });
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
  window.SecureBackup = {
    status: async () => { try { return JSON.parse(localStorage.getItem(BK_STATE) || 'null'); } catch (_) { return null; } },
    save: serial(async () => { const st = await saveBackup(); if (!st) throw noVaults(); return st; }),
    share: serial(async () => {
      const text = await backupText(); if (!text) throw noVaults();
      await Backup.share({ data: text, name: BK_NAME, title: L('Копия сейфов AnchorVaultCoin', 'AnchorVaultCoin vault backup', 'AnchorVaultCoin 保险库备份') });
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
      const added = bkMerge(o, FS, ROOT, s.vaultKeys, makeStore);
      await flush(); syncTower().then(() => ensureBackground(true)).catch(() => {});
      return { restored: added, at: o.at };
    }),
  };
  withErr(window.SecureBackup);

  // ── проверка телефона: для раздела «🛡 Проверка телефона» ─────────────────
  window.SecureDevice = {
    scan: async () => Dev.scan(),
    open: async ({ what, pkg } = {}) => { await Dev.open({ what: String(what || ''), pkg: String(pkg || '') }); return true; },
    appInfo: async () => Dev.appInfo(),
    checkUpdate: async () => Dev.checkUpdate(),
  };
  withErr(window.SecureDevice);
})();
