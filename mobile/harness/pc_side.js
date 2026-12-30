// СТЕНД: «компьютер» для страницы телефона. Настоящий сервис сейфов под паролем открывает сейф и показывает коды:
// сначала сам сейф, потом разрешение на вывод. Итог — файл для страницы стенда: node mobile/harness/pc_side.js <файл>
'use strict';
const fs = require('fs'), stand = require('../../test/password_stand.js');
const PL = require('../../desktop/lib/phone_link.js'), QR = require('../../desktop/lib/qr.js');
(async () => {
  const T = await stand(), link = {}, pc = T.make({ linkPhone: async (x) => link.act(x) }), out = {};
  const v = await pc.create({ ...T.BTC, level: 'SAFE', amount: '0.005' }); T.chain.mine();
  link.act = async (x) => { const c = PL.collector(); let o = null; for (const f of x.frames) o = c.add(f).obj || o; out.code = PL.codeOf(o.k, o.b.checksum); out.reserve = o.r.to; out.level = o.b.presigned.chain.levels[0];
    if (!x.check(out.code)) throw new Error('код не подошёл'); out.give = x.frames.map((f) => QR.encode(f)); };
  await pc.phoneGive({ id: v.id });
  link.act = async (x) => { out.start = x.frames.map((f) => QR.encode(f)); };
  await pc.start({ id: v.id });
  Object.assign(out, { id: v.id, address: v.address, net: T.NK, funding: T.chain.raw(out.level.from.txid) });
  fs.writeFileSync(process.argv[2], `window.PC_SIDE = ${JSON.stringify(out)};\n`); fs.rmSync(T.dir, { recursive: true, force: true }); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
