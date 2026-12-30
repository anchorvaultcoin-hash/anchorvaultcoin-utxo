module.exports = { env: {}, pid: 1, platform: 'browser', versions: {}, argv: [], exit() {}, on() {}, kill() { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
  nextTick: (f, ...a) => Promise.resolve().then(() => f(...a)), cwd: () => '/', hrtime: { bigint: () => BigInt(Math.round(performance.now() * 1e6)) } };
