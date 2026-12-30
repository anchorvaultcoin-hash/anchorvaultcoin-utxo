// Страница приложения для телефона = страница настольного приложения (docs/pulse_test_utxo.html)
// + мост Capacitor, движок сейфов BTC/LTC (vault_mobile.js) и vault_bridge.js.
// node mobile/make_page.js <папка www телефона>
'use strict';
const fs = require('fs'), path = require('path');
const { applyCspMeta, CSP_MOBILE, META_RE } = require('../desktop/lib/csp.js');
const ROOT = path.join(__dirname, '..');
const out = process.argv[2];
const TEST = process.argv.includes('--test');   // тестовая сборка «AVC Test»: по умолчанию тренировка
if (!out) throw new Error('укажите папку www');
let s = fs.readFileSync(path.join(ROOT, 'docs', 'pulse_test_utxo.html'), 'utf8');
const marker = /<!-- Веб-версия: моста Capacitor здесь нет[\s\S]*?-->/;
if (!marker.test(s)) throw new Error('нет места для моста Capacitor');
s = s.replace(marker, '<script src="capacitor.js"></script>\n<script src="vault_mobile.js"></script>\n<script src="vault_bridge.js"></script>');
// В интерфейсе — BTC/LTC, без слова UTXO.
const R = [['UTXO (BTC, LTC)', 'BTC, LTC'], ['UTXO（BTC、LTC）', 'BTC、LTC'], ['UTXO-сейфов', 'сейфов BTC/LTC'], ['UTXO-сейфа', 'сейфа BTC/LTC'],
  ['UTXO-сейф', 'сейф BTC/LTC'], ['UTXO vaults', 'BTC/LTC vaults'], ['UTXO vault', 'BTC/LTC vault'], ['UTXO 保险库', 'BTC/LTC 保险库'], ['UTXO-СЕЙФЫ', 'СЕЙФЫ BTC/LTC'], ['UTXO VAULTS', 'BTC/LTC VAULTS']];
for (const [a, b] of R) s = s.split(a).join(b);
const must = (a, b) => { if (!s.includes(a)) throw new Error('не найдено место правки: ' + a.slice(0, 60)); s = s.split(a).join(b); };
// Одна фраза → и Ethereum, и BTC/LTC: обёртка плагина сразу после его регистрации.
must("window.SecureWallet = window.Capacitor.registerPlugin('SecureWallet');",
     "window.SecureWallet = window.Capacitor.registerPlugin('SecureWallet'); if(window.AVBridgeWrap) window.AVBridgeWrap();");
// Прежние версии для телефона подключали кошелёк 'main' как владельца: его адрес и сейфы
// не должны «пропасть» после обновления, пока человек не вошёл по фразе кошелька Ethereum.
must("const wRes = await window.SecureWallet.getAddress({walletId:'owner'});",
     "let wRes = await window.SecureWallet.getAddress({walletId:'owner'}); let OWN='owner';\n      if(!wRes.address){ let mig=null; try{ mig=localStorage.getItem('av-owner-migrated'); }catch(e){} const lg=mig?null:await window.SecureWallet.getAddress({walletId:'main'}).catch(()=>null); if(lg&&lg.address){ wRes=lg; OWN='main'; } }");
must("new SecureWalletSigner(node, wRes.address, 'owner')", "new SecureWalletSigner(node, wRes.address, OWN)");
// Сторож на телефоне работает и при закрытом приложении (фоновая проверка Android).
{
  const i = s.indexOf('  vl_watch:{'); if (i < 0) throw new Error('нет строки vl_watch');
  const j = s.indexOf('\n', i);
  s = s.slice(0, i) + '  vl_watch:{ru:"Сторож работает сам: пока приложение открыто — каждую минуту, в фоне — каждые 15 минут, даже когда приложение закрыто. Если вывод начат не в этом приложении, сторож спросит «Это вы?» и без ответа отменит его сам.",en:"The watcher works on its own: every minute while the app is open, and every 15 minutes in the background, even when the app is closed. If a withdrawal was not started in this app, it asks “Was it you?” and cancels it itself if there is no answer.",zh:"守护程序自动运行：应用打开时每分钟检查一次，后台每 15 分钟检查一次，即使应用已关闭。如果提款不是在本应用中发起的，守护程序会询问“是您吗？”，无回应时将自动取消。"},' + s.slice(j);
}
if (TEST) {
  must("const AV_NET = (()=>{ try{ return localStorage.getItem('av-net')==='test' ? 'test' : 'main'; }catch(e){ return 'main'; } })();",
       "const AV_NET = (()=>{ try{ return localStorage.getItem('av-net')==='main' ? 'main' : 'test'; }catch(e){ return 'test'; } })();");
  must('<title>AnchorVaultCoin — Пульт управления</title>', '<title>AVC Test — тренировка</title>');
}
// Странице можно ходить только на известные узлы, обозреватели и курсы — как в настольном приложении.
// Прежний тег стоит ниже подключённых мостов, а политика действует только на то, что после неё: тег ставится заново, первым.
s = applyCspMeta(s.replace(META_RE, ''), CSP_MOBILE);
fs.writeFileSync(path.join(out, 'pulse.html'), s);
for (const f of ['vault_mobile.js', 'setup_signer_worker.js']) fs.copyFileSync(path.join(__dirname, 'dist', f), path.join(out, f));
fs.copyFileSync(path.join(__dirname, 'vault_bridge.js'), path.join(out, 'vault_bridge.js'));
const eth = s.match(/<script src="(ethers[^"]*)"><\/script>/);
if (eth && !fs.existsSync(path.join(out, eth[1]))) fs.copyFileSync(path.join(ROOT, 'docs', eth[1]), path.join(out, eth[1]));
// WalletConnect (телефон — кошелёк для пульта на компьютере) и разбор QR — грузятся страницей по нажатию.
for (const f of ['walletconnect-provider.min.js', 'jsqr.min.js']) fs.copyFileSync(path.join(ROOT, 'docs', f), path.join(out, f));
console.log('pulse.html (' + s.length + ' байт) + движок BTC/LTC →', out);
