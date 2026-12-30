// Сборка движка сейфов для телефона: node mobile/build.js → mobile/dist/{vault_mobile.js,setup_signer_worker.js}
'use strict';
const path = require('path');
const esbuild = require(path.join(__dirname, '..', 'desktop', 'node_modules', 'esbuild'));
const S = (f) => path.join(__dirname, 'shims', f);
const NM = path.join(__dirname, 'nm');
const common = {
  bundle: true, platform: 'browser', format: 'iife', target: ['chrome90'], logLevel: 'warning', legalComments: 'none',
  nodePaths: [NM, path.join(__dirname, '..', 'node_modules'), path.join(__dirname, '..', 'desktop', 'node_modules')],
  alias: { fs: S('fs.js'), path: S('path.js'), crypto: S('crypto.js'), zlib: S('zlib.js'), child_process: S('child_process.js'),
           os: S('empty.js'), util: S('empty.js'), electron: S('empty.js') },
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis', __dirname: '"/"', __filename: '"/index.js"' },
  inject: [path.join(__dirname, 'shims', 'globals.js')],
  // Телефоны, чей системный браузер (WebView) остался на версии ниже 93: библиотека кривых зовёт Object.hasOwn при загрузке.
  banner: { js: "if(!Object.hasOwn)Object.defineProperty(Object,'hasOwn',{value:function(o,k){return Object.prototype.hasOwnProperty.call(o,k)},configurable:true,writable:true});" },
};
esbuild.buildSync({ ...common, entryPoints: [path.join(__dirname, 'entry.js')], globalName: 'AVM', outfile: path.join(__dirname, 'dist', 'vault_mobile.js') });
esbuild.buildSync({ ...common, inject: [S('worker_process.js'), S('globals.js')], entryPoints: [path.join(__dirname, '..', 'src', 'vault', 'signer', 'setup_signer_child.js')], outfile: path.join(__dirname, 'dist', 'setup_signer_worker.js') });
console.log('mobile/dist: vault_mobile.js, setup_signer_worker.js');
