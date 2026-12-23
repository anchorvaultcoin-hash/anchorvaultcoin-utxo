'use strict';
const pako = require('pako');
const { Buffer } = require('buffer');
module.exports = {
  deflateRawSync: (d, o) => Buffer.from(pako.deflateRaw(d, { level: (o && o.level) || 9 })),
  inflateRawSync: (d) => Buffer.from(pako.inflateRaw(d)),
};
