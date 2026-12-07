// РЕЕСТР СЕЙФОВ ЭТОЙ МАШИНЫ.
//
// Зачем он есть. Адрес сейфа и адрес кошелька выглядят одинаково (оба bc1p…), но
// монета, отправленная на сейф ОБЫЧНЫМ переводом, оттуда не выйдет никогда:
// выходы сейфа тратятся только заранее подписанными транзакциями, а для новой
// монеты их не существует. Мост такой перевод останавливает — но раньше он знал
// адреса сейфов только из флага `--vault <каталог>`. Забыл флаг — и защита
// осталась лишь в браузере, то есть там, где полагаться на неё нельзя.
//
// Поэтому каждый созданный (или восстановленный) сейф записывает СВОЙ КАТАЛОГ
// сюда, а мост читает реестр сам. Секретов в файле нет: только пути.
//
// Записи реестра НЕ фатальны: каталог могли перенести, переименовать или удалить,
// и это не повод не запускать мост. Фатален только каталог, названный человеком
// в `--vault`: там он явно сказал, чего хочет.

const fs = require('fs');
const os = require('os');
const path = require('path');

// AV_HOME задаётся тестами и теми, кто держит состояние не в домашнем каталоге.
function homeDir() {
  return process.env.AV_HOME && process.env.AV_HOME.trim()
    ? process.env.AV_HOME.trim()
    : path.join(os.homedir(), '.anchorvaultcoin');
}
function registryFile() { return path.join(homeDir(), 'vaults.json'); }

// Читает реестр и ЧЕСТНО говорит, что с ним. Разница между «файла нет» и «файл
// есть, но прочитать его нельзя» — решающая: в первом случае сейфов просто не
// записано, во втором мы НЕ ЗНАЕМ, что там было. Молча принять второй случай за
// пустой список — значит тихо снять запрет на перевод в сейф, а такой перевод
// не вернуть. Поэтому наружу идёт признак `ok`, и тот, кто на реестре строит
// защиту, обязан его смотреть.
function readRegistryStatus() {
  let text;
  try { text = fs.readFileSync(registryFile(), 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { vaults: [], ok: true, reason: null };   // нормальный случай
    return { vaults: [], ok: false, reason: `файл не читается: ${e.message}` };
  }
  let j;
  try { j = JSON.parse(text); } catch (e) { return { vaults: [], ok: false, reason: `это не JSON: ${e.message}` }; }
  if (!j || typeof j !== 'object' || !Array.isArray(j.vaults))
    return { vaults: [], ok: false, reason: 'в файле нет списка сейфов' };
  const list = j.vaults.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  return { vaults: list, ok: true, reason: null };
}

function readRegistry() {
  // Испорченный реестр не должен ронять ни сейф, ни мост: для записи он лишь
  // подсказка. Решения на его основе принимает тот, кто смотрит `ok`.
  return { v: 1, vaults: readRegistryStatus().vaults };
}

// Каталоги сейфов, о которых знает эта машина. Пути приводятся к абсолютным и
// раздваиваться не должны: один и тот же сейф, записанный дважды, дал бы две
// проверки одного адреса и лишний шум в выводе.
// То же, что knownVaults, но с признаком «реестр прочитан честно».
function knownVaultsStatus() {
  const st = readRegistryStatus();
  const out = [];
  for (const d of st.vaults) {
    const abs = path.resolve(d);
    if (!out.includes(abs)) out.push(abs);
  }
  return { vaults: out, ok: st.ok, reason: st.reason };
}

function knownVaults() {
  const out = [];
  for (const d of readRegistry().vaults) {
    const abs = path.resolve(d);
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

// Запоминает каталог. Возвращает путь к реестру или null, если записать не
// удалось: сейф к этому моменту уже создан, и падать из-за подсказки нельзя.
// Испорченный файл нельзя молча перезаписать: в нём могли быть записи о других
// сейфах, и поверх них лёг бы список из одной строки. Сохраняем копию рядом —
// человек сможет достать оттуда пути, а мы не сделаем вид, что ничего не было.
function keepBrokenCopy() {
  const f = registryFile();
  for (let n = 1; n <= 20; n++) {
    const bak = `${f}.испорчен-${n}`;
    if (fs.existsSync(bak)) continue;
    try { fs.copyFileSync(f, bak); console.error(`реестр сейфов был испорчен — прежний файл сохранён как ${bak}`); }
    catch { /* не вышло — это не повод не записать новый сейф */ }
    return;
  }
}

function rememberVault(dir) {
  if (!dir || typeof dir !== 'string') return null;
  const abs = path.resolve(dir);
  try {
    const st = readRegistryStatus();
    if (!st.ok) keepBrokenCopy();
    const cur = { v: 1, vaults: [...st.vaults] };
    if (!cur.vaults.map((x) => path.resolve(x)).includes(abs)) cur.vaults.push(abs);
    fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
    const tmp = registryFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, vaults: cur.vaults }, null, 2) + '\n', { mode: 0o600 });
    // mode действует только при создании: оставшийся от прошлого раза tmp с
    // правами 644 сделал бы реестр открытым для чтения. Поджимаем явно.
    try { fs.chmodSync(tmp, 0o600); } catch { /* права не наши — не беда, ключей тут нет */ }
    fs.renameSync(tmp, registryFile());   // замена целиком: половины файла не бывает
    return registryFile();
  } catch { return null; }
}

function forgetVault(dir) {
  if (!dir) return false;
  const abs = path.resolve(dir);
  try {
    const st = readRegistryStatus();
    if (!st.ok) keepBrokenCopy();
    const cur = { v: 1, vaults: [...st.vaults] };
    const left = cur.vaults.filter((x) => path.resolve(x) !== abs);
    if (left.length === cur.vaults.length) return false;
    fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
    const tmp = registryFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, vaults: left }, null, 2) + '\n', { mode: 0o600 });
    // mode действует только при создании: оставшийся от прошлого раза tmp с
    // правами 644 сделал бы реестр открытым для чтения. Поджимаем явно.
    try { fs.chmodSync(tmp, 0o600); } catch { /* права не наши — не беда, ключей тут нет */ }
    fs.renameSync(tmp, registryFile());
    return true;
  } catch { return false; }
}

module.exports = { registryFile, knownVaults, knownVaultsStatus, rememberVault, forgetVault };
