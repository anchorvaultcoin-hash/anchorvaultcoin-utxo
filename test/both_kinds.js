// ДЛЯ ОБОИХ ВИДОВ СЕЙФА. Новые сейфы — P2WSH, но прежние (Taproot) пульт обслуживает по-прежнему, поэтому проверки
// службы сейфов проходят дважды. Файл, подключивший этот модуль, без AV_KIND запускает сам себя на каждый вид и
// складывает итоги; с AV_KIND=wsh или tr — работает как обычно, с одним видом.
'use strict';
const { spawnSync } = require('child_process');
module.exports = (file) => {
  if (process.env.AV_KIND) return process.env.AV_KIND;
  let ok = 0, bad = 0, code = 0;
  for (const [kind, name] of [['wsh', 'нынешний (P2WSH)'], ['tr', 'прежний (Taproot)']]) {
    console.log(`\n══ вид сейфа: ${name} ══`);
    const r = spawnSync(process.execPath, [file, ...process.argv.slice(2)], { env: { ...process.env, AV_KIND: kind }, encoding: 'utf8', maxBuffer: 64 << 20 });
    process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
    const sum = /ИТОГ: (\d+) пройдено, (\d+) провалено/.exec(String(r.stdout || '').split('\n').filter((x) => x.includes('ИТОГ:')).at(-1) || '');
    if (r.status !== 0 || !sum) { code = 1; if (!sum) { bad++; console.log(`FAIL вид «${name}»: проверка не дошла до итога (код ${r.status})`); } }
    if (sum) { ok += Number(sum[1]); bad += Number(sum[2]); }
  }
  console.log(`\nИТОГ: ${ok} пройдено, ${bad} провалено.`);
  process.exit(code || (bad ? 1 : 0));
};
