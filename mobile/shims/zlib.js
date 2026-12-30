'use strict';
const pako = require('pako');
const { Buffer } = require('buffer');
// Предел размера (maxOutputLength) обязателен, как в Node: короткая строка резерва может разворачиваться в гигабайты,
// и телефон останавливался бы на ней.
function inflateRawSync(d, o) {
  const max = o && o.maxOutputLength ? o.maxOutputLength : Infinity, z = new pako.Inflate({ raw: true });
  let n = 0;
  z.onData = (c) => {
    n += c.length;
    if (n > max) throw Object.assign(new RangeError(`Cannot create a Buffer larger than ${max} bytes`), { code: 'ERR_BUFFER_TOO_LARGE' });
    z.chunks.push(c);
  };
  z.push(d, true);
  if (z.err || !z.result) throw new Error(z.msg || 'данные не распаковываются');
  return Buffer.from(z.result);
}
module.exports = {
  deflateRawSync: (d, o) => Buffer.from(pako.deflateRaw(d, { level: (o && o.level) || 9 })),
  inflateRawSync,
};
