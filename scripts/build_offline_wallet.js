#!/usr/bin/env node
// Собирает tools/offline_wallet.html: страница-шаблон + ethers (docs/ethers.min.js)
// внутри одного файла. Так файл работает без интернета и без установки.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'tools', 'offline_wallet.src.html'), 'utf8');
const lib = fs.readFileSync(path.join(root, 'docs', 'ethers.min.js'), 'utf8');
if (/<\/script/i.test(lib)) throw new Error('в ethers.min.js есть </script — вставить внутрь страницы нельзя');
if (src.split('/*@@ETHERS@@*/').length !== 2) throw new Error('в шаблоне нет ровно одной метки /*@@ETHERS@@*/');
const out = src.replace('/*@@ETHERS@@*/', () => lib);
fs.writeFileSync(path.join(root, 'tools', 'offline_wallet.html'), out);
console.log('tools/offline_wallet.html', out.length, 'байт, sha256', crypto.createHash('sha256').update(out).digest('hex'));
