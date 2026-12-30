// Обёртка над изолированным setup-signer.
// Родительский процесс видит только публичный ключ и подписи.

const { fork } = require('child_process');
const path = require('path');

class SignerError extends Error {
  constructor(code, msg) { super(msg); this.name = 'SignerError'; this.code = code; }
}

class SetupSigner {
  constructor(child, pub, pub33) {
    this.child = child; this.pub = pub; this.pub33 = pub33;     // один ключ: x-only для прежнего вида сейфа, сжатый — для нынешнего
    this.alive = true; this.seq = 0; this.pending = new Map();
    child.on('message', (m) => {
      if (m.type === 'sig' || m.type === 'error') {
        const p = this.pending.get(m.id);
        if (p) {
          this.pending.delete(m.id); clearTimeout(p.timer);
          m.type === 'sig' ? p.resolve(m) : p.reject(new SignerError('SIGN_FAILED', m.message));
        }
      }
    });
    // РАУНД 4 (R4-05): смерть подписанта обязана ОТКЛОНИТЬ ожидающие запросы.
    // Раньше здесь стояло только `alive = false`: если дочерний процесс погибал
    // после отправки запроса и до ответа (OOM-killer, SIGKILL, падение в
    // обработчике, обрыв IPC), промис не завершался НИКОГДА — createVault
    // останавливался насмерть, без ошибки и без возможности повторить. Тот же
    // класс, что «ответ без id» в setup_signer_child.js: подписант молчит —
    // родитель ждёт вечно. Ошибка лучше зависания: эфемерный ключ всё равно
    // уничтожен вместе с процессом, повторять нужно с новым подписантом.
    child.on('exit', () => { this.alive = false; this.failPending('DEAD', 'setup-signer завершился, не ответив на запрос'); });
    child.on('error', (e) => { this.alive = false; this.failPending('IPC_FAILED', `канал с setup-signer оборван: ${e.message}`); });
  }

  failPending(code, msg) {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) { clearTimeout(p.timer); p.reject(new SignerError(code, msg)); }
  }

  // AV-R2-01: подписывается ОПИСАНИЕ перехода, не сырой sighash. Подписант
  // строит транзакцию сам; вернуть он может только подпись под ней.
  // timeoutMs — R4-05: зависший (а не умерший) подписант тоже не должен
  // останавливать setup навсегда. Подпись — это миллисекунды счёта, поэтому
  // потолок заведомо щедрый; сработал — запрос снят, ключ считается потерянным.
  signTransition(template, { timeoutMs = 30_000 } = {}) {
    if (!this.alive) return Promise.reject(new SignerError('DEAD', 'setup-signer уже завершён'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new SignerError('TIMEOUT', `setup-signer не ответил за ${timeoutMs} мс`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      // P-15 (предфинальный проход): между проверкой `alive` и отправкой есть
      // окно, в котором процесс успевает умереть, и тогда `send` бросает
      // синхронно (EPIPE / ERR_IPC_CHANNEL_CLOSED). Раньше промис отклонялся
      // сырой ошибкой, а запись в pending оставалась — мусор в карте и
      // невнятный тип ошибки у вызывающего.
      try { this.child.send({ type: 'signTransition', id, template }); }
      catch (e) {
        this.pending.delete(id); clearTimeout(timer);
        reject(new SignerError('IPC_FAILED', `не удалось отправить запрос подписанту: ${e.message}`));
      }
    });
  }

  // Завершение обязательно и проверяемо: возвращаем факт выхода процесса.
  terminate() {
    if (!this.alive) return Promise.resolve({ alreadyDead: true });
    return new Promise((resolve) => {
      this.child.once('exit', (code) => { this.alive = false; resolve({ exitCode: code }); });
      // P-15: если канал уже закрыт, просьбу о завершении не доставить — тогда
      // не ждём таймаута, а убиваем сразу: процесс с ключом не должен жить дольше.
      try { this.child.send({ type: 'terminate' }); }
      catch { try { this.child.kill('SIGKILL'); } catch {} }
      // В браузере (телефон) таймер — число, unref у него нет: без проверки просьба о завершении падала.
      const t = setTimeout(() => { if (this.alive) { this.child.kill('SIGKILL'); } }, 3000);
      if (t.unref) t.unref();
    });
  }
}

// Где лежит процесс-подписант и с каким окружением его запускать. По умолчанию —
// рядом с этим файлом, обычным node. Настольное приложение (Electron) собирает
// модуль в один файл и запускает подписанта своим бинарником в режиме node
// (ELECTRON_RUN_AS_NODE=1) — для этого и нужна настройка. Изоляция та же:
// отдельный процесс, один ключ, одна подпись.
const SPAWN = { script: null, env: null };
function configureSpawn({ script = null, env = null } = {}) {
  if (script !== null && (typeof script !== 'string' || !path.isAbsolute(script)))
    throw new SignerError('BAD_SPAWN', 'путь к подписанту должен быть абсолютным');
  SPAWN.script = script;
  SPAWN.env = env && typeof env === 'object' ? { ...env } : null;
}

function spawnSetupSigner() {
  return new Promise((resolve, reject) => {
    const opts = { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] };
    if (SPAWN.env) opts.env = { ...process.env, ...SPAWN.env };
    const child = fork(SPAWN.script || path.join(__dirname, 'setup_signer_child.js'), [], opts);
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new SignerError('TIMEOUT', 'setup-signer не ответил')); }, 5000);
    child.once('message', (m) => {
      clearTimeout(t);
      if (m.type !== 'ready') { child.kill('SIGKILL'); return reject(new SignerError('BAD_HANDSHAKE', 'нет ready')); }
      resolve(new SetupSigner(child, m.pub, m.pub33));
    });
    child.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

// Единственный рекомендованный способ использования: ключ гарантированно
// получает команду на уничтожение, что бы ни случилось внутри fn.
async function withSetupSigner(fn) {
  const signer = await spawnSetupSigner();
  try { return await fn(signer); }
  finally { await signer.terminate(); }
}

// Несколько изолированных подписантов сразу — по одному на уровень цепочки
// отмен. Каждый со своим процессом и своим ключом; все гарантированно
// завершаются, что бы ни случилось внутри fn.
async function withSetupSigners(n, fn) {
  const signers = [];
  try {
    for (let i = 0; i < n; i++) signers.push(await spawnSetupSigner());
    return await fn(signers);
  } finally {
    for (const s of signers) { try { await s.terminate(); } catch {} }
  }
}

module.exports = { spawnSetupSigner, withSetupSigner, withSetupSigners, configureSpawn, SetupSigner, SignerError };
