// СТЕНД ДЛЯ ПРОВЕРКИ СТРАНИЦЫ ПРИЛОЖЕНИЯ В ОБЫЧНОМ БРАУЗЕРЕ (не входит в APK).
// Заглушки нативных плагинов: SecureWallet (ключи Ethereum — в localStorage стенда),
// VaultBox (хранилище сейфов — localStorage), Watchtower (запоминает планы сторожа),
// VaultBackup (копия — localStorage), DeviceSecurity (проверка телефона — подставной ответ).
(function () {
  window.__STAND__ = true;
  const ls = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  const W = () => window.ethers;
  const wallets = () => ls.get('mock.sw', {});
  const walletOf = (id) => { const w = wallets()[id]; if (!w) throw new Error('кошелёк ' + id + ' не найден'); return new (W().Wallet)(w.pk); };
  // «Это вы?»: обычно человек прикладывает палец. window.__finger = 'closed', 'lost', 'timeout'… — отказ; 'none' — на телефоне нет блокировки.
  window.__fingers = [];
  const finger = async (what) => {
    const f = window.__finger || 'yes'; window.__fingers.push(what); if (f === 'yes' || f === 'none') return f === 'yes';
    throw Object.assign(new Error(f), { code: f === 'closed' ? 'CANCELLED' : 'IDENTITY' });
  };
  const SecureWallet = {
    async getAddress({ walletId }) { const w = wallets()[walletId || 'main']; return { address: w ? w.address : null }; },
    async createWallet({ walletId, wordCount }) {
      const ent = W().randomBytes(Number(wordCount) === 24 ? 32 : 16);
      const m = W().Mnemonic.fromEntropy(ent);
      const hd = W().HDNodeWallet.fromMnemonic(m, "m/44'/60'/0'/0/0");
      const all = wallets(); all[walletId] = { pk: hd.privateKey, address: hd.address }; ls.set('mock.sw', all);
      return { address: hd.address, mnemonic: m.phrase };
    },
    async importWallet({ walletId, mnemonic }) {
      if (!mnemonic) throw new Error('mnemonic is required');
      const hd = W().HDNodeWallet.fromPhrase(String(mnemonic).trim().toLowerCase().split(/\s+/).join(' '), undefined, "m/44'/60'/0'/0/0");
      const all = wallets(); all[walletId] = { pk: hd.privateKey, address: hd.address }; ls.set('mock.sw', all);
      return { address: hd.address };
    },
    async listWallets() { return { wallets: Object.entries(wallets()).map(([walletId, w]) => ({ walletId, address: w.address })) }; },
    async signTypedData({ walletId, domain, primaryType, types, message }) {
      const asked = await finger(primaryType), t = { ...types }; delete t.EIP712Domain;
      return { signature: await walletOf(walletId).signTypedData(domain, t, message), asked };
    },
    async signTransaction(tx) {
      const asked = await finger('tx');
      const signedTx = await walletOf(tx.walletId).signTransaction({ type: 2, to: tx.to || null, value: BigInt(tx.value), data: tx.data,
        chainId: BigInt(tx.chainId), nonce: Number(tx.nonce), gasLimit: BigInt(tx.gasLimit), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas) });
      return { signedTx, asked };
    },
    async deleteWallet({ walletId }) { const all = wallets(); delete all[walletId]; ls.set('mock.sw', all); return { deleted: true }; },
  };
  const VaultBox = {
    async load() { return { data: localStorage.getItem('mock.vaultbox') || '' }; },
    async save({ data }) { localStorage.setItem('mock.vaultbox', data); },
  };
  window.__tower = { plans: {}, owner: [], fixes: 0 };
  const Watchtower = {
    async add({ text }) {
      if (!/^AVWATCH1\./.test(text)) throw new Error('это не строка для сторожа');
      const id = JSON.parse(atob(text.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).id; window.__tower.plans[id] = text; return { id, coin: 'BTC' };
    },
    async list() { return { vaults: Object.keys(window.__tower.plans).map((id) => ({ id, mine: window.__tower.owner.filter((o) => o.id === id).map((o) => o.trans) })) }; },
    async remove({ id }) { delete window.__tower.plans[id]; },
    async owner(a) { window.__tower.owner.push(a); },
    async eth(a) { window.__tower.eth = a; },
    async status() { const any = Object.keys(window.__tower.plans).length > 0; return { vaults: any, ok: true, scheduled: any, battery: true, notifications: true, restricted: false, stale: false, lastRun: 0, lastError: '', crash: '' }; },
    async fix() { window.__tower.fixes++; },
    async runNow() {},
  };
  const VaultBackup = {
    async save({ data, name }) { localStorage.setItem('mock.backup', data); return { downloads: 'Download/AnchorVaultCoin/' + name }; },
    async share(a) { localStorage.setItem('mock.share', String((a && a.data) || '')); return {}; },
    async pick() { return { data: localStorage.getItem('mock.backup') || '' }; },
  };
  // Проверка телефона: по умолчанию — телефон с замечаниями (видно все виды строк); window.__dev меняет ответ.
  window.__devOpened = []; window.__devSecure = [];
  const DeviceSecurity = {
    async scan() {
      return window.__dev || { sdk: 34, patch: '2023-02-01', lock: false, root: [], adb: true,
        a11y: [{ pkg: 'com.cleaner.fast', name: 'Fast Cleaner <b>', sys: false, known: true }, { pkg: 'com.google.android.marvin.talkback', name: 'TalkBack', sys: true, known: true }],
        admins: [], ime: { pkg: 'com.google.android.inputmethod.latin', name: 'Gboard', sys: true, known: true },
        sig: { ok: true, sha256: 'ca12f4453ca6c0927dae262dba373b9d8c5ff8b948a6611b2ddb8dff1cfd591f' }, overlay: true, play: true };
    },
    async open(a) { window.__devOpened.push(a); },
    async identity({ what }) { return { asked: await finger(what) }; },
    async sweep() {},
    // window.__app меняет ответ: { outdated: true } — неактуальная версия, { store: true } — сборка магазина.
    async appInfo() { return { version: '1.4.0', code: 13, store: false, outdated: false, ...(window.__app || {}) }; },
    async checkUpdate() { return window.__upd || { status: 'latest', version: '1.4.0' }; },
    async secure(a) { window.__devSecure.push(a); },
  };
  const P = { SecureWallet, VaultBox, Watchtower, VaultBackup, DeviceSecurity };
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', registerPlugin: (n) => {
    if (!P[n]) throw new Error('нет заглушки ' + n);
    // Как в настоящем Capacitor: плагин — Proxy, и на ЛЮБОЕ имя (даже незнакомое) он отвечает функцией (даже на then).
    return new Proxy({}, { get: (_, k) => (k === '$$typeof' ? undefined : k in P[n] ? P[n][k] : async () => { throw new Error(`"${n}.${String(k)}()" is not implemented on android`); }) });
  } };
})();
