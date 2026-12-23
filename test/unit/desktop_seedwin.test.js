// ОКНО ФРАЗ НАСТОЛЬНОГО ПУЛЬТА: фразы не попадают в страницу пульта.
//
// Electron с окном в тестах не запускается, поэтому здесь настоящие обработчики
// (desktop/lib/handlers.js) работают вместе с НАСТОЯЩИМ скриптом окна
// (desktop/seed_window.js) на маленьком поддельном DOM: «человек» нажимает
// кнопки и вводит слова, а тест смотрит, что получила страница пульта, что
// легло в хранилище и что осталось на экране.
//
// Главное:
//   * страница пульта не получает фразу ни в одном ответе и не может её прислать;
//   * ключ сохраняется только после верной проверки записи; закрыл окно — ничего;
//   * неверное слово подсвечивается; фраза с опечаткой не импортируется;
//   * вставка фразы другой длины не обрезается молча;
//   * окно одно; каналы окна и каналы пульта не пересекаются.

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

// Тест обязан дойти до итога. Ожидание, которое никогда не завершится, иначе
// закончилось бы тихим выходом с кодом 0 — то есть «всё прошло».
let FINISHED = false;
process.on('exit', (code) => { if (!FINISHED && code === 0) { console.log('FAIL тест оборвался, не дойдя до итога (зависшее ожидание)'); process.exitCode = 1; } });
let ok = 0, fail = 0;
const say = (g, l, d = '') => { g ? ok++ : fail++; console.log(`${g ? 'OK  ' : 'FAIL'} ${l}`); if (d) console.log(`       ${d}`); };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

const ROOT = path.join(__dirname, '..', '..');
const D = path.join(ROOT, 'desktop');
const { createHandlers, CHANNELS, SEED_CHANNELS, CANCELLED, SEED_BUSY, PHRASE_FROM_PAGE } = require('../../desktop/lib/handlers.js');
const { createWalletStore } = require('../../desktop/lib/wallet_store.js');
const seeds = require('../../desktop/lib/seeds.js');
const L = require('../../desktop/lib/seed_logic.js');
const SCRIPT = fs.readFileSync(path.join(D, 'seed_window.js'), 'utf8');
const HTML = fs.readFileSync(path.join(D, 'seed_window.html'), 'utf8');

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-seedwin-'));
const HARDHAT = 'test test test test test test test test test test test junk';
const HH_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ABANDON24 = Array(23).fill('abandon').concat('art').join(' ');

// ── поддельный DOM: ровно то, чем пользуется seed_window.js ──
class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.textContent = ''; this.className = ''; this.value = ''; this.disabled = false; }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'class') this.className = v; if (k === 'disabled') this.disabled = true; if (k === 'value') this.value = v; }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  focus() {}
  fire(ev, extra = {}) { const e = { target: this, prevented: false, preventDefault() { e.prevented = true; }, ...extra }; for (const fn of this.listeners[ev] || []) fn(e); return e; }
  all(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) c.all(pred, out); return out; }
  get text() { return [this.textContent, ...this.children.map(c => c.text)].filter(Boolean).join(' | '); }
}

const backend = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('E:' + Buffer.from(s).toString('base64')), decryptString: (b) => Buffer.from(b.toString().slice(2), 'base64').toString() };

let n = 0;
// Стенд: обработчики + окно. open() запускает настоящий скрипт окна; его seedUI
// зовёт обработчики 'seedui-*' — как preload в приложении.
function rig({ answers = [], dialog = null } = {}) {
  const dir = path.join(TMP, `r${++n}`), home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const store = createWalletStore({ dir: path.join(dir, 'cfg'), backend });
  const calls = [];
  const confirm = async (title, message, detail) => { calls.push({ title, message, detail }); return answers.length ? answers.shift() : false; };
  const saveDialog = async (opts) => (dialog ? dialog(opts, home) : { canceled: true });
  const win = { app: null, opened: 0, onClosed: null, closedCount: 0, seen: [] };
  const seedWindow = {
    open(onClosed) {
      win.opened++; win.onClosed = onClosed;
      win.app = new Node('div');
      const seedUI = {};
      for (const ch of SEED_CHANNELS) {
        const name = ch.replace('seedui-', '');
        seedUI[name] = async (a) => { const r = await h[ch](a); win.seen.push({ ch, a, r }); return r; };
      }
      const document = { getElementById: () => win.app, createElement: (t) => new Node(t), documentElement: {} };
      const window = { SeedLogic: L, seedUI, close() {} };
      vm.runInNewContext(SCRIPT, { window, document, Set, Array, Object, Number, String, Error, Promise, console });
    },
    close() { const f = win.onClosed; win.onClosed = null; win.app = null; if (f) { win.closedCount++; f(); } },
  };
  const h = createHandlers({ store, seeds, confirm, saveDialog, seedWindow, homedir: home, expectedChain: 1,
                             expectedContract: '0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929' });
  const q = {
    button: (re) => win.app.all(x => x.tag === 'button' && re.test(x.textContent))[0],
    inputs: () => win.app.all(x => x.tag === 'input'),
    cells: () => win.app.all(x => x.tag === 'div' && /^cell/.test(x.className)),
    shownWords: () => win.app.all(x => x.tag === 'span' && x.className === 'w').map(x => x.textContent),
    status: () => (win.app.all(x => /^status/.test(x.className))[0] || { className: '', textContent: '' }),
    text: () => win.app.text,
    labelOf: (input) => win.app.all(x => x.children.includes(input))[0].children[0].textContent,
    async click(re) { const b = q.button(re); if (!b) throw new Error('нет кнопки ' + re); if (b.disabled) throw new Error('кнопка выключена: ' + b.textContent); b.fire('click'); await tick(15); },
    async type(input, v) { input.value = v; input.fire('input'); await tick(15); },
    closeByUser() { seedWindow.close(); },        // «человек» закрывает окно крестиком
  };
  return { h, store, calls, win, q, home, answers };
}
// Всё, что ушло странице пульта, — значения без имён полей: «address» — слово
// словаря BIP-39 и имя поля ответа; по имени поля «утечка» была ложной.
const pageSees = (r) => JSON.stringify(r).replace(/"[A-Za-z_]+":/g, '');
// По целым словам: «vault» — слово словаря BIP-39 и часть «vault_new» в подсказке;
// поиск подстроки давал ложную «утечку» примерно раз на восемьдесят прогонов.
const leak = (s, phrase) => phrase.split(' ').filter(w => w.length > 4).some(w => new RegExp(`(^|[^a-z_])${w}([^a-z_]|$)`).test(s));
// Сообщение отказа; зависший вызов — «ЗАВИСЛО», а не вечное ожидание.
const msgOf = async (p) => {
  const r = await Promise.race([rejects(Promise.resolve().then(() => p)).then(e => (e || {}).message || ''), tick(300).then(() => 'ЗАВИСЛО')]);
  return r;
};

(async () => {
  try {
    await seeds.init();
    const WORDS = seeds.wordlist();

    console.log('══ 1. чистая логика окна ══\n');
    {
      const set = new Set(WORDS);
      say(L.wordState('abandon', set, WORDS) === 'ok' && L.wordState(' Abandon ', set, WORDS) === 'ok', 'слово из словаря — ok (регистр и пробелы не мешают)');
      say(L.wordState('aban', set, WORDS) === 'partial', 'начало слова — partial: человек ещё пишет');
      say(L.wordState('qqq', set, WORDS) === 'bad' && L.wordState('abandonn', set, WORDS) === 'bad', 'такого слова нет — bad');
      say(L.wordState('', set, WORDS) === 'empty' && L.wordState(undefined, set, WORDS) === 'empty', 'пусто — empty');
      const w12 = Array(12).fill('test').join(' '), w24 = Array(24).fill('test').join('\n');
      say(L.parsePaste('test', 12, true).kind === 'single', 'одно слово — обычный ввод');
      say(L.parsePaste('  ' + w12.toUpperCase() + ' ', 12, true).kind === 'fill', '12 слов в сетку на 12 — разложить');
      say(L.parsePaste(w24, 12, true).kind === 'resize' && L.parsePaste(w12, 24, true).kind === 'resize', '24 слова в сетку на 12 (и наоборот) — сменить сетку, а не обрезать');
      say(L.parsePaste(w12, 24, false).kind === 'bad', 'сетку менять нельзя (фраза UTXO — только 24) — отказ');
      const p15 = L.parsePaste(Array(15).fill('test').join(' '), 12, true);
      say(p15.kind === 'bad' && p15.count === 15, '15 слов — отказ с числом слов, ничего не обрезается');
      const sm = L.summary(['ok', 'bad', 'empty', 'bad']);
      say(sm.kind === 'bad' && sm.nums.join() === '2,4', 'неверные слова называются по номерам');
      say(L.summary(['ok', 'empty', 'partial']).kind === 'count' && L.summary(['ok', 'partial', 'ok']).kind === 'partial' && L.summary(['ok', 'ok']).kind === 'full',
          'сначала «заполнено», потом «допишите», потом — на проверку контрольной суммы');
      const keys = Object.keys(L.TEXT.ru);
      const holes = ['en', 'zh'].flatMap(l => keys.filter(k => !L.TEXT[l][k]).concat(Object.keys(L.TEXT[l]).filter(k => !keys.includes(k))).map(k => l + ':' + k));
      say(holes.length === 0, `все ${keys.length} строк окна — на трёх языках`, holes.join(', '));
      const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
      say(keys.every(k => vars(L.TEXT.ru[k]) === vars(L.TEXT.en[k]) && vars(L.TEXT.ru[k]) === vars(L.TEXT.zh[k])), 'подстановки {…} одинаковы во всех языках');
      say(L.nums('ru', [3, 7]) === '№3, №7' && L.nums('en', [3, 7]) === '#3, #7' && L.tr('xx', 'btn_done') === 'Готово', 'номера — на языке окна; неизвестный язык — русский');
    }

    console.log('\n══ 2. создание ключа Ethereum ══\n');
    {
      const r = rig();
      const p = r.h['sw-createWallet']({ walletId: 'main', wordCount: 12, lang: 'ru' });
      await tick(20);
      const words = r.q.shownWords();
      say(r.win.opened === 1 && words.length === 12 && seeds.validateMnemonic(words.join(' ')), 'открылось окно фраз и показало 12 слов');
      const addr = seeds.ethFromMnemonic(words.join(' ')).address;
      say(r.q.text().includes(addr) && r.q.text().includes('Рабочий ключ'), 'в окне — адрес ключа и его название');
      say(r.store.list().length === 0, 'пока запись не проверена, ключ в хранилище НЕ лежит');

      await r.q.click(/Я записал/);
      say(r.q.shownWords().length === 0 && !leak(r.q.text(), words.join(' ')), 'на экране проверки слов фразы уже нет');
      const ins = r.q.inputs();
      say(ins.length === 3, 'проверка записи: три слова по номерам');
      const pos = ins.map(i => Number(r.q.labelOf(i).replace(/\D/g, '')));
      say(pos.every(x => x >= 1 && x <= 12) && new Set(pos).size === 3, 'номера разные и в пределах фразы', pos.join(','));
      // неверное слово из словаря
      const wrongWord = WORDS.find(w => w !== words[pos[0] - 1]);
      await r.q.type(ins[0], wrongWord); await r.q.type(ins[1], words[pos[1] - 1]); await r.q.type(ins[2], words[pos[2] - 1]);
      await r.q.click(/^Проверить$/);
      say(/cell bad/.test(r.q.cells()[0].className) && /red/.test(r.q.status().className) && r.q.status().textContent.includes('№' + pos[0]),
          'не то слово: поле красное, названо, какой номер не совпал', r.q.status().textContent);
      say(r.store.list().length === 0 && r.win.app !== null, 'ключ не сохранён, окно открыто');
      // слово не из словаря: кнопка «Проверить» выключена
      await r.q.type(ins[0], 'qqqq');
      say(r.q.button(/^Проверить$/).disabled === true && /cell bad/.test(r.q.cells()[0].className), 'слова нет в словаре — красное, проверить нельзя');
      await r.q.type(ins[0], words[pos[0] - 1].slice(0, 2));
      say(/cell partial/.test(r.q.cells()[0].className), 'недописанное слово — жёлтое');
      // показать ещё раз → та же фраза, проверка заново
      await r.q.click(/Показать фразу ещё раз/);
      say(r.q.shownWords().join(' ') === words.join(' '), '«показать ещё раз» возвращает ту же фразу');
      await r.q.click(/Я записал/);
      const ins2 = r.q.inputs(), pos2 = ins2.map(i => Number(r.q.labelOf(i).replace(/\D/g, '')));
      for (let i = 0; i < 3; i++) await r.q.type(ins2[i], ' ' + words[pos2[i] - 1].toUpperCase() + ' ');
      say(ins2.every((_, i) => /cell ok/.test(r.q.cells()[i].className)), 'верные слова — зелёные');
      await r.q.click(/^Проверить$/);
      const res = await p;
      say(res.address === addr && Object.keys(res).join() === 'address', 'странице пульта вернулся только адрес', pageSees(res));
      say(!leak(pageSees(res), words.join(' ')) && !('mnemonic' in res), 'фразы в ответе странице нет');
      say(r.store.has('main') && r.store.list()[0].address === addr && r.win.app === null && r.win.closedCount === 1, 'после верной проверки ключ сохранён, окно закрыто');
      say(r.calls.length === 0, 'для нового ключа вопроса о замене нет');
    }
    {
      // закрыл окно, не проверив запись, — ключа нет
      const r = rig();
      const p = r.h['sw-createWallet']({ walletId: 'owner', wordCount: 24 });
      await tick(20);
      say(r.q.shownWords().length === 24 && r.q.text().includes('Кошелёк владельца'), 'wordCount 24 — в окне 24 слова; ключ назван «Кошелёк владельца»');
      r.q.closeByUser();
      const e = await rejects(p);
      say(!!e && e.message === CANCELLED && r.store.list().length === 0, 'окно закрыто до проверки записи — отмена, ключ не создан');
      const p2 = r.h['sw-createWallet']({ walletId: 'owner' });
      await tick(20); await r.q.click(/^Отмена$/);
      say((await rejects(p2) || {}).message === CANCELLED && r.store.list().length === 0, 'кнопка «Отмена» в окне — то же самое');
      // замена существующего ключа — вопрос ДО окна
      const k = seeds.ethFromMnemonic(HARDHAT); r.store.put('owner', k.address, k.privateKey);
      const opened = r.win.opened;
      const e3 = await rejects(r.h['sw-createWallet']({ walletId: 'owner' }));
      say(!!e3 && e3.message === CANCELLED && r.win.opened === opened && r.calls.length === 1 && r.calls[0].detail.includes(HH_ADDR) && r.store.list()[0].address === HH_ADDR,
          'ключ уже есть: без согласия на замену окно фраз даже не открывается, прежний ключ цел');
      for (const wc of [15, 0, '12 слов'])
        say(/wordCount/.test(await msgOf(r.h['sw-createWallet']({ walletId: 'main', wordCount: wc }))), `wordCount ${JSON.stringify(wc)} — отказ`);
    }

    console.log('\n══ 3. импорт ключа Ethereum ══\n');
    {
      const r = rig();
      const eP = await msgOf(r.h['sw-importWallet']({ walletId: 'main', mnemonic: HARDHAT }));
      say(eP === PHRASE_FROM_PAGE && r.win.opened === 0 && r.store.list().length === 0, 'фраза, присланная страницей пульта, не принимается', eP);
      const eP2 = await msgOf(r.h['sw-createWallet']({ walletId: 'main', mnemonic: HARDHAT }));
      const eP3 = await msgOf(r.h['seed-createUtxo']({ mnemonic: ABANDON24 }));
      const eP4 = await msgOf(r.h['seed-checkUtxo']({ mnemonic: ABANDON24 }));
      say([eP2, eP3, eP4].every(m => m === PHRASE_FROM_PAGE), 'и ни в одном другом вызове страницы — тоже');

      const p = r.h['sw-importWallet']({ walletId: 'main', lang: 'en' });
      await tick(20);
      say(r.q.inputs().length === 12 && r.q.text().includes('Restore key: Everyday key'), 'окно ввода: 12 полей, язык — тот, что у пульта');
      say(r.q.button(/^Restore$/).disabled === true, 'пока фразы нет, «Восстановить» выключено');
      const hw = HARDHAT.split(' ');
      for (let i = 0; i < 12; i++) await r.q.type(r.q.inputs()[i], i === 11 ? 'junc' : hw[i]);
      say(/cell bad/.test(r.q.cells()[11].className) && /red/.test(r.q.status().className) && r.q.status().textContent.includes('#12') && r.q.button(/^Restore$/).disabled,
          'опечатка в слове: поле красное, номер назван, восстановить нельзя', r.q.status().textContent);
      // все слова из словаря, но фраза не та → контрольная сумма
      await r.q.type(r.q.inputs()[11], 'test'); await tick(20);
      say(/red/.test(r.q.status().className) && /checksum/.test(r.q.status().textContent) && r.q.button(/^Restore$/).disabled,
          'все слова из словаря, но контрольная сумма не сходится — восстановить нельзя', r.q.status().textContent);
      await r.q.type(r.q.inputs()[11], 'junk'); await tick(20);
      say(/green/.test(r.q.status().className) && r.q.text().includes(HH_ADDR) && !r.q.button(/^Restore$/).disabled, 'верная фраза: зелёный статус и адрес ключа для сверки');
      // гонка: слово испортили, пока шла проверка, — кнопка не должна открыться
      r.q.inputs()[0].value = 'test'; r.q.inputs()[0].fire('input'); r.q.inputs()[0].value = 'qqqq'; r.q.inputs()[0].fire('input');
      await tick(30);
      say(r.q.button(/^Restore$/).disabled && /red/.test(r.q.status().className), 'устаревший ответ проверки не открывает кнопку после порчи слова');
      await r.q.type(r.q.inputs()[0], 'test'); await tick(20);
      await r.q.click(/^Restore$/);
      const res = await p;
      say(res.address === HH_ADDR && Object.keys(res).join() === 'address' && r.store.has('main') && r.win.app === null, 'импорт: странице — только адрес; ключ сохранён; окно закрыто');
      say(r.store.getKey('main') === seeds.ethFromMnemonic(HARDHAT).privateKey, 'сохранён именно ключ этой фразы');
    }
    {
      // вставка целой фразы и смена длины сетки
      const r = rig();
      const p = r.h['sw-importWallet']({ walletId: 'recovery' });
      await tick(20);
      const paste = (text) => r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => text } });
      const ev = paste('  ' + HARDHAT.toUpperCase() + '\n'); await tick(25);
      say(ev.prevented && r.q.inputs().map(i => i.value).join(' ') === HARDHAT && /green/.test(r.q.status().className), 'вставка 12 слов в первое поле раскладывается по полям и сразу проверяется');
      paste(ABANDON24); await tick(25);
      say(r.q.inputs().length === 24 && r.q.inputs().every(i => i.value) && /green/.test(r.q.status().className), 'вставка 24 слов в сетку на 12 — сетка стала на 24, ничего не обрезано');
      paste(Array(15).fill('test').join(' ')); await tick(15);
      say(r.q.inputs().length === 24 && /red/.test(r.q.status().className) && r.q.status().textContent.includes('15'), '15 слов — сообщение, а не обрезка', r.q.status().textContent);
      r.q.closeByUser();
      say((await rejects(p) || {}).message === CANCELLED && r.store.list().length === 0, 'закрыл окно — импорт отменён');
      // замена существующего ключа другой фразой — нативный вопрос; «нет» оставляет окно и прежний ключ
      const k = seeds.ethFromMnemonic(ABANDON24); r.store.put('recovery', k.address, k.privateKey);
      const p2 = r.h['sw-importWallet']({ walletId: 'recovery' });
      await tick(20);
      say(r.q.text().includes(k.address), 'окно предупреждает, что ключ уже есть, и показывает его адрес');
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => HARDHAT } }); await tick(25);
      await r.q.click(/^Восстановить$/);
      say(r.calls.length === 1 && r.store.list()[0].address === k.address && r.win.app !== null && /red/.test(r.q.status().className), 'без согласия на замену прежний ключ цел, окно открыто');
      r.answers.push(true);
      await r.q.click(/^Восстановить$/);
      say((await p2).address === HH_ADDR && r.store.list()[0].address === HH_ADDR, 'с согласием — ключ заменён');
    }

    console.log('\n══ 4. фраза владельца UTXO-сейфа ══\n');
    {
      let saved = null;
      const r = rig({ answers: [true], dialog: (o, home) => { saved = path.join(home, 'owner.txt'); return { canceled: false, filePath: saved }; } });
      for (const w of [18, 15, 0]) say(/12 или 24 слова/.test(await msgOf(r.h['seed-createUtxo']({ words: w }))), `words: ${w} — отказ: фраза UTXO только из 12 или 24 слов`);
      const p = r.h['seed-createUtxo']({ words: 24, lang: 'ru' });
      await tick(20);
      const words = r.q.shownWords(), phrase = words.join(' ');
      const fp = seeds.utxoFingerprint(phrase);
      say(words.length === 24 && seeds.validateMnemonic(phrase) && r.q.text().includes(fp), 'окно показало 24 слова и отпечаток фразы');
      say(/Сначала проверьте запись/.test(await msgOf(r.h['seedui-save']())) && /Сначала проверьте запись/.test(await msgOf(r.h['seedui-done']())),
          'пока запись не проверена, фразу нельзя ни сохранить в файл, ни «закончить»');
      await r.q.click(/Я записал/);
      const ins = r.q.inputs(), pos = ins.map(i => Number(r.q.labelOf(i).replace(/\D/g, '')));
      for (let i = 0; i < 3; i++) await r.q.type(ins[i], words[pos[i] - 1]);
      await r.q.click(/^Проверить$/);
      say(/Запись проверена/.test(r.q.text()) && !leak(r.q.text(), phrase) && r.win.app !== null, 'после проверки — экран «сохранить / готово», фразы на нём нет');
      await r.q.click(/Сохранить в файл/); await tick(20);
      say(!!saved && fs.readFileSync(saved, 'utf8') === phrase + '\n' && (fs.statSync(saved).mode & 0o777) === 0o600, 'файл: ровно фраза и перевод строки, права 0600');
      say(r.calls[0].detail.includes(fp) && /открытым текстом/.test(r.calls[0].message), 'перед записью — нативное предупреждение с отпечатком фразы');
      r.answers.push(true);
      await r.q.click(/Сохранить в файл/); await tick(20);
      say(/уже существует/.test(r.q.status().textContent) && fs.readFileSync(saved, 'utf8') === phrase + '\n', 'существующий файл не перезаписывается');
      await r.q.click(/^Готово$/);
      const res = await p;
      say(res.fingerprint === fp && Object.keys(res).join() === 'fingerprint' && !leak(pageSees(res), phrase), 'странице пульта — только отпечаток, без фразы', pageSees(res));
      say(r.store.list().length === 0, 'фраза UTXO в хранилище ключей не попадает');
    }
    {
      // проверка записанной фразы UTXO
      const r = rig();
      const p = r.h['seed-checkUtxo']({ lang: 'ru' });
      await tick(20);
      say(r.q.inputs().length === 24 && r.win.app.all(x => x.tag === 'select').length === 1, 'проверка фразы UTXO: 24 поля, длину можно сменить на 12');
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => HARDHAT } }); await tick(15);
      say(/green/.test(r.q.status().className) && r.q.inputs().length === 12, 'вставка 12 слов — сетка стала на 12, фраза принята');
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => ABANDON24 } }); await tick(25);
      const fp = seeds.utxoFingerprint(ABANDON24);
      say(/green/.test(r.q.status().className) && r.q.text().includes(fp), 'верная фраза: зелёный статус и отпечаток');
      await r.q.click(/^Готово$/);
      const res = await p;
      say(res.checked === true && res.fingerprint === fp && !leak(pageSees(res), ABANDON24), 'странице — «проверено» и отпечаток');
      const p2 = r.h['seed-checkUtxo']({});
      await tick(20); r.q.closeByUser();
      say((await p2).checked === false, 'закрытое без проверки окно — «не проверено», а не ошибка');
    }
    {
      // фраза revault для вывода из FORTRESS (REPORT_36 N-2): окно ввода, страница фразы не видит
      const r = rig();
      const p = r.h.askVaultRevault({ lang: 'ru', check: (ph) => ph === ABANDON24 });
      await tick(20);
      say(r.q.inputs().length === 24 && r.win.app.all(x => x.tag === 'select').length === 1 && /revault/.test(r.q.text()), 'FORTRESS: окно ввода фразы revault, 24 поля, можно 12');
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => HARDHAT } }); await tick(25);
      say(/red/.test(r.q.status().className) && /не фраза revault/.test(r.q.status().textContent), 'чужая верная фраза — красный статус «не фраза revault этого сейфа»');
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => ABANDON24 } }); await tick(25);
      say(/green/.test(r.q.status().className), 'фраза revault этого сейфа — зелёный статус');
      await r.q.click(/Подтвердить вывод/);
      const res = await p;
      say(res && res.phrase === ABANDON24, 'фраза уходит только вызывающему коду (vault_service), не странице');
    }

    console.log('\n══ 4а. кошелёк BTC и LTC ══\n');
    {
      const r = rig();
      for (const wc of [15, 0, '12 слов']) say(/wordCount/.test(await msgOf(r.h['seed-createWallet']({ wordCount: wc }))), `wordCount ${JSON.stringify(wc)} — отказ`);
      say(await msgOf(r.h['seed-createWallet']({ mnemonic: HARDHAT })) === PHRASE_FROM_PAGE, 'фраза от страницы не принимается');
      for (const wc of [12, 24]) {
        const p = r.h['seed-createWallet']({ wordCount: wc, lang: 'ru' });
        await tick(20);
        const words = r.q.shownWords(), phrase = words.join(' ');
        const want = seeds.walletAddresses(phrase, 1);
        say(words.length === wc && seeds.validateMnemonic(phrase), `${wc} слов: окно показало фразу`);
        say(r.q.text().includes(want.btc[0]) && r.q.text().includes(want.ltc[0]) && r.q.text().includes('Кошелёк BTC и LTC'), `${wc} слов: в окне адреса BTC и LTC этой фразы`);
        say(/Сначала проверьте запись/.test(await msgOf(r.h['seedui-done']())), 'пока запись не проверена, «закончить» нельзя');
        say(/Нет активной/.test(await msgOf(r.h['seedui-save']())), 'сохранения в файл для кошелька нет — это фраза от денег (до проверки записи)');
        await r.q.click(/Я записал/);
        const ins = r.q.inputs(), pos = ins.map(i => Number(r.q.labelOf(i).replace(/\D/g, '')));
        await r.q.type(ins[0], WORDS.find(w => w !== words[pos[0] - 1]));
        await r.q.type(ins[1], words[pos[1] - 1]); await r.q.type(ins[2], words[pos[2] - 1]);
        await r.q.click(/^Проверить$/);
        say(/cell bad/.test(r.q.cells()[0].className) && r.win.app !== null, 'не то слово — красное, окно открыто');
        for (let i = 0; i < 3; i++) await r.q.type(ins[i], words[pos[i] - 1]);
        await r.q.click(/^Проверить$/);
        say(/Запись проверена/.test(r.q.text()) && r.q.text().includes(want.btc[0]) && !leak(r.q.text(), phrase), 'верные слова — экран «готово» с адресами, фразы на нём нет');
        say(/Нет активной/.test(await msgOf(r.h['seedui-save']())) && r.calls.length === 0 && r.win.app !== null, 'и после проверки записи в файл фразу сохранить нельзя — окна вопроса о файле нет');
        await r.q.click(/^Готово$/);
        const res = await p;
        say(res.btc === want.btc[0] && res.ltc === want.ltc[0] && Object.keys(res).sort().join() === 'btc,ltc' && !leak(pageSees(res), phrase), `${wc} слов: странице пульта — только два адреса, без фразы`, pageSees(res));
        say(r.store.list().length === 0 && r.win.app === null, 'в хранилище ключей ничего не появилось, окно закрыто');
      }
      // закрыл окно до проверки — ничего не отдано
      const p2 = r.h['seed-createWallet']({}); await tick(20); r.q.closeByUser();
      say((await rejects(p2) || {}).message === CANCELLED, 'окно закрыто до проверки записи — отмена');

      // проверка записанной фразы: 12 и 24 слова, подсветка, адреса
      const c = r.h['seed-checkWallet']({ lang: 'ru' }); await tick(20);
      say(r.q.inputs().length === 12 && r.win.app.all(x => x.tag === 'select').length === 1, 'проверка: сетка на 12 слов с выбором 12/24 (как у ключа Ethereum)');
      const hw = HARDHAT.split(' ');
      for (let i = 0; i < 12; i++) await r.q.type(r.q.inputs()[i], i === 11 ? 'junc' : hw[i]);
      say(/cell bad/.test(r.q.cells()[11].className) && r.q.button(/^Готово$/).disabled, 'опечатка — красное слово, «Готово» выключено');
      await r.q.type(r.q.inputs()[11], 'junk'); await tick(20);
      const a3 = seeds.walletAddresses(HARDHAT, 3);
      say(/green/.test(r.q.status().className) && [...a3.btc, ...a3.ltc].every(a => r.q.text().includes(a)), 'верная фраза: зелёный статус и по три адреса BTC и LTC для сверки');
      await r.q.click(/^Готово$/);
      const cr = await c;
      say(cr.checked === true && cr.btc === a3.btc[0] && cr.ltc === a3.ltc[0] && !leak(pageSees(cr), HARDHAT), 'странице — «проверено» и первые адреса');
      const c2 = r.h['seed-checkWallet']({}); await tick(20);
      r.q.inputs()[0].fire('paste', { clipboardData: { getData: () => ABANDON24 } }); await tick(25);
      say(r.q.inputs().length === 24 && /green/.test(r.q.status().className), '24 слова вставкой — сетка стала на 24, фраза принята');
      r.q.closeByUser();
      say((await c2).checked === false, 'закрыто без проверки — «не проверено»');
      const c3 = r.h['seed-checkWallet']({}); await tick(20);
      say(/Фраза не принята/.test(await msgOf(r.h['seedui-submit']({ words: hw.slice(0, 11).concat(['test']) }))), 'неверная контрольная сумма — отказ на отправке');
      r.q.closeByUser(); await c3;
    }

    console.log('\n══ 5. одно окно, свои каналы ══\n');
    {
      const r = rig();
      const p = r.h['sw-createWallet']({ walletId: 'main' });
      await tick(20);
      const busy = await Promise.all([r.h['sw-createWallet']({ walletId: 'owner' }), r.h['sw-importWallet']({ walletId: 'owner' }),
                                      r.h['seed-createUtxo']({}), r.h['seed-checkUtxo']({})].map(rejects));
      say(busy.every(e => !!e && e.message === SEED_BUSY) && r.win.opened === 1, 'пока окно открыто, второй запрос к нему отвергается сразу — стопки окон не будет');
      say(!!(await msgOf(r.h['seedui-submit']({ words: HARDHAT.split(' ') }))) && !!(await msgOf(r.h['seedui-validate']({ words: [] }))), 'в сеансе создания каналы ввода фразы не работают');
      say(/Сначала запросите номера/.test(await msgOf(r.h['seedui-verify']({ answers: {} }))), 'проверка записи без запроса номеров — отказ');
      r.q.closeByUser(); await rejects(p);
      for (const ch of SEED_CHANNELS)
        say(!!(await msgOf(r.h[ch]({ words: HARDHAT.split(' '), answers: {} }))), `нет открытого окна — канал ${ch} ничего не делает`);
      say(r.store.list().length === 0, 'и в хранилище ничего не появилось');
      const p2 = r.h['sw-importWallet']({ walletId: 'main' });
      await tick(20);
      say(!!(await msgOf(r.h['seedui-challenge']())) && !!(await msgOf(r.h['seedui-save']())), 'в сеансе импорта каналы показа фразы не работают');
      r.q.closeByUser(); await rejects(p2);
    }
    {
      // Проверка записи отвечает только номерами — слов фразы в ответах нет
      const r = rig();
      const p = r.h['sw-createWallet']({ walletId: 'main' });
      await tick(20);
      const words = r.q.shownWords();
      await r.q.click(/Я записал/);
      for (const i of r.q.inputs()) await r.q.type(i, WORDS.find(w => !words.includes(w)));
      await r.q.click(/^Проверить$/);
      const others = r.win.seen.filter(x => x.ch !== 'seedui-task' && x.ch !== 'seedui-wordlist');
      // Имена полей — код, не данные (в BIP-39 есть слова вроде «wrong»): проверяются только значения.
      say(others.length >= 2 && others.every(x => !leak(JSON.stringify(x.r).replace(/"[A-Za-z_]+":/g, ''), words.join(' '))), 'ответы на проверку записи не содержат слов фразы — только номера');
      r.q.closeByUser(); await rejects(p);
    }

    console.log('\n══ 6. страница окна и мосты ══\n');
    {
      const csp = (HTML.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
      say(/default-src 'none'/.test(csp) && /script-src 'self'(;|$)/.test(csp) && /connect-src 'none'/.test(csp) && /base-uri 'none'/.test(csp) && /form-action 'none'/.test(csp),
          'CSP окна: по умолчанию ничего, скрипты только свои, сети нет', csp);
      say(!/script-src[^;]*unsafe/.test(csp) && !/https?:|wss?:/.test(csp), 'в CSP нет unsafe для скриптов и нет ни одного сетевого адреса');
      const scripts = [...HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      say(scripts.length === 2 && scripts.every(m => /\bsrc="(lib\/seed_logic\.js|seed_window\.js)"/.test(m[1]) && m[2].trim() === ''), 'в странице два скрипта, оба — отдельными файлами, встроенных нет');
      say(!/\son[a-z]+\s*=/i.test(HTML) && !/https?:\/\//.test(HTML) && !/javascript:/i.test(HTML), 'нет on*-обработчиков в разметке и нет внешних адресов');
      say(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(SCRIPT), 'скрипт окна не вставляет разметку строкой и не исполняет строки');
      say(!/fetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|navigator\.clipboard/.test(SCRIPT), 'скрипт окна не ходит в сеть, ничего не хранит и не пишет в буфер обмена');
      const pre = fs.readFileSync(path.join(D, 'seed_preload.js'), 'utf8');
      const exposed = [...pre.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(m => m[1]).sort();
      say(JSON.stringify(exposed) === JSON.stringify([...SEED_CHANNELS].sort()) && (pre.match(/exposeInMainWorld/g) || []).length === 1,
          'мост окна фраз: ровно каналы seedui-*, один объект seedUI');
      const pultPre = fs.readFileSync(path.join(D, 'preload.js'), 'utf8');
      const pult = [...pultPre.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(m => m[1]).sort();
      say(JSON.stringify(pult) === JSON.stringify([...CHANNELS, 'upd-check', 'upd-offer', 'upd-state'].sort()) && !/seedui-/.test(pultPre) && !/saveUtxoSeedFile/.test(pultPre),
          'мост страницы пульта: ровно каналы пульта, ни одного канала окна фраз');
      const pkg = JSON.parse(fs.readFileSync(path.join(D, 'package.json'), 'utf8'));
      say(['seed_window.html', 'seed_window.js', 'seed_preload.js'].every(f => pkg.build.files.includes(f)) && pkg.build.files.includes('lib/**/*'), 'файлы окна фраз входят в сборку');
    }

    FINISHED = true;
  console.log(`\nИТОГ: ${ok} пройдено, ${fail} провалено.`);
    process.exit(fail ? 1 : 0);
  } catch (e) { console.error(e); process.exit(2); }
})();
