// Стенд проверок пароля сейфов: настоящий движок, маленькая цепь в памяти, «окно пароля», которое отвечает за человека.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..');
const E = require(path.join(ROOT, 'desktop', 'lib', 'vendor', 'vault_engine.js'));
const W = require(path.join(ROOT, 'desktop', 'lib', 'utxo_wallet.js'));
const VF = require(path.join(ROOT, 'desktop', 'lib', 'vault_files.js'));
const { createWalletStore } = require(path.join(ROOT, 'desktop', 'lib', 'wallet_store.js'));
const { createVaultService } = require(path.join(ROOT, 'desktop', 'lib', 'vault_service.js'));
const fileHelper = require('./vault_file_helper.js');
const NK = 'btc-signet', NET = E.networks.NETWORKS[NK], BTC = { coin: 'btc', mainnet: false }, L = E.lifecycle;
const LOOSE = { allowUnknownInputs: true, allowUnknownOutputs: true, allowLegacyWitnessUtxo: true, disableScriptCheck: true };

function miniChain() {
  const txs = new Map(), spent = new Map();
  const add = (raw, conf = 0) => { const t = E.btc.Transaction.fromRaw(E.hex.decode(raw), LOOSE), outs = [];
    for (let i = 0; i < t.outputsLength; i++) outs.push(t.getOutput(i).amount);
    for (let i = 0; i < t.inputsLength; i++) { const n = t.getInput(i); spent.set(`${E.hex.encode(n.txid)}:${n.index}`, t.id); }
    txs.set(t.id, { raw, outs, conf }); return t.id; };
  const rpc = async (m, p = []) => {
    const x = txs.get(p[0]);
    if (m === 'gettxout') return !x || p[1] >= x.outs.length || spent.has(`${p[0]}:${p[1]}`) ? null : { confirmations: x.conf, value: Number(x.outs[p[1]]) / 1e8 };
    if (m === 'getmempoolentry') { if (x && x.conf === 0) return { vsize: 200, fees: { base: 0.00002 } }; throw new Error('Transaction not in mempool'); }
    if (m === 'getrawtransaction') { if (x) return x.raw; throw new Error('No such mempool or blockchain transaction'); }
    if (m === 'sendrawtransaction') { const id = E.btc.Transaction.fromRaw(E.hex.decode(p[0]), LOOSE).id; if (txs.has(id)) throw new Error('txn-already-in-mempool'); return add(p[0]); }
    if (m === 'help') return 'help: unknown command';
    if (m === 'getspender') { const by = spent.get(`${p[0]}:${p[1]}`); if (!by) return null; const t = E.btc.Transaction.fromRaw(E.hex.decode(txs.get(by).raw), LOOSE); let top = t.getOutput(0);
      for (let i = 1; i < t.outputsLength; i++) if (t.getOutput(i).amount > top.amount) top = t.getOutput(i); return { txid: by, to: E.btc.Address(NET).encode(E.btc.OutScript.decode(top.script)) }; }
    if (m === 'estimatesmartfee') return { feerate: 0.00002 };
    throw new Error('нет метода ' + m);
  };
  return { add, rpc, has: (id) => txs.has(id), raw: (id) => (txs.get(id) || {}).raw, mine: (n = 1) => { for (const x of txs.values()) x.conf += n; } };
}

module.exports = async () => {
  await W.init();
  E.setupSigner.configureSpawn({ script: path.join(ROOT, 'desktop', 'lib', 'vendor', 'setup_signer_child.js'), env: null });
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'av-pass-')), vaults = path.join(dir, 'utxo-vaults');
  const addr = () => E.btc.p2wpkh(E.secp256k1.getPublicKey(E.entropy.secureRandom(32), true), NET).address;
  const seed = W.seedFromMnemonic(E.keys.newMnemonic(12)), mineScr = Buffer.from(W.makeWatch(seed, NK).at(84, 0, 0).script, 'hex');
  const val = Buffer.alloc(8); val.writeBigUInt64LE(2900000n);
  const prevRaw = Buffer.concat([Buffer.from('0200000001' + '11'.repeat(32) + '00000000' + '0151' + 'ffffffff' + '01', 'hex'), val, Buffer.from([mineScr.length]), mineScr, Buffer.alloc(4)]).toString('hex');
  const prevId = E.btc.Transaction.fromRaw(E.hex.decode(prevRaw), LOOSE).id;
  const chain = miniChain(), phrases = [];
  let clock = Date.now(), answer = () => true;
  const wallet = {
    async fundingTx({ to, amountSats }) {
      const b = W.buildSend({ seed, netKey: NK, coins: [{ txid: prevId, vout: 0, value: 2900000n, height: 100, purpose: 84, chain: 0, index: 0, prevRaw }], tip: 200, to, amount: W.fmt(amountSats), feeRate: 2, rbf: false });
      return { txid: b.txid, vout: b.toVout, amount: BigInt(b.sentSats), raw: b.raw, preview: b };
    },
    async publishRaw(netKey, raw, txid) { if (L.isBlank(raw)) throw new Error('mandatory-script-verify-flag-failed (Invalid Schnorr signature)'); if (!chain.has(txid)) chain.add(raw); return { txid }; },
    ownsAddress: async () => false,
  };
  const backend = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('p:' + s), decryptString: (b) => b.toString().slice(2) };
  const newStore = (d = dir) => createWalletStore({ dir: d, backend, platform: 'test', fileName: 'vault_keys.json', addressRe: /^[a-z0-9]{20,100}$/, keyRe: /^0x[0-9a-f]{2,8192}$/ });
  // Окно пароля: что человек вводит (word) и что ему ответила программа.
  const windowOf = (o) => async (x) => {
    o.calls.push(x.mode); o.about = x.about;
    if (x.mode === 'new') return { password: o.word };
    if (o.phrase) { if (!x.checkPhrase || !(await x.checkPhrase(o.phrase))) throw new Error('фраза не та'); return { phrase: true, password: o.fresh }; }
    if (!(await x.check(o.word))) throw new Error('окно закрыли: пароль не подошёл');
    return { password: o.fresh || o.word };
  };
  const GOOD = 'тихая гавань 31', hand = { word: GOOD, calls: [] };
  const make = (x = {}) => createVaultService({ newKind: process.env.AV_KIND || 'wsh', dir: vaults, keyStore: newStore(), wallet, engine: E, now: () => clock, rpcsFor: () => [(m, p) => chain.rpc(m, p), (m, p) => chain.rpc(m, p)],
    showPhrases: async (p) => { phrases.push({ ...p, asked: hand.calls.length }); if (hand.onPhrases) hand.onPhrases(p); return 'saved' in hand ? hand.saved : { owner: true, core: true }; }, confirm: async (title, message, detail) => { if (hand.onConfirm) await hand.onConfirm(title); return answer(title, message, detail); }, askPassword: windowOf(hand), ...x });
  const files = fileHelper(vaults, newStore()), levels = (id) => files.read(NK, id, 'bundle.json').presigned.chain.levels;
  const kinds = async (s, id) => (await s.watchAll()).events.filter((e) => e.id === id).map((e) => e.kind);
  const svc = make(); await svc.setReserveAddress({ ...BTC, address: addr() });

  const opens = async (id, password) => { const t = fs.readFileSync(path.join(vaults, NK, id, 'locked.json'), 'utf8'); try { await VF.openBox(t, { password }, NK, id); return true; } catch { return false; } };
  const row = async (s, id) => (await s.list()).find((x) => x.id === id);
  return { E, L, LOOSE, VF, NK, BTC, dir, vaults, chain, phrases, hand, GOOD, make, files, levels, kinds, svc, addr, newStore, opens, row, tick: (ms) => { clock += ms; } };
};
