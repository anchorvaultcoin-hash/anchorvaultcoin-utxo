// Расшифровка транзакции для окна подтверждения — в главном процессе.
//
// Страница живёт в WebView и при компрометации пришлёт на подпись что угодно.
// Раньше окно показывало calldata сырым hex с вырезанной серединой: ключи и
// сумма openVault, получатель withdrawFromVault в окно не попадали, а адрес
// назначения ничем не ограничивался. Здесь calldata разбирается по известному
// ABI и выдаётся построчно ПОЛНОСТЬЮ (адреса целиком, суммы в токенах и сырым
// числом). Чего приложение само не отправляет — отказ до окна.
//
// Разрешено:
//   * контракт сейфов — только его функции, меняющие состояние;
//   * известный токен — approve контракту сейфов (для ANCR ещё метке
//     переключателя комиссии UTXO) и transfer (для ANCR ещё с 32 байтами
//     идентификатора сейфа — оплата быстрого вывода UTXO);
//   * токен не из списка (человек вписал адрес сам или Creator добавил его в
//     контракт позже) — те же approve контракту сейфов и transfer, но с
//     предупреждением: ни названия, ни знаков после запятой окно не знает;
//   * пустые данные — перевод ETH на любой адрес.

'use strict';

/* Функции контракта сейфов, меняющие состояние. Источник — const ABI в
   docs/pulse_test_utxo.html, сверено с AnchorVaultCoin.sol (имена параметров —
   оттуда же, на селектор они не влияют). burn(uint256) из ABI пульта — функция
   токена ANCR, в контракте сейфов её нет. Совпадение селекторов с пультом
   проверяет test/unit/desktop_handlers.test.js. */
const VAULT_ABI = Object.freeze([
  'function acceptCreatorship()',
  'function acceptGuardianship()',
  'function addSupportedToken(address token)',
  'function cancelCreatorshipTransfer()',
  'function cancelCreatorWithdraw(address token)',
  'function cancelGlobalEmergencyChange()',
  'function cancelGuardianshipTransfer()',
  'function cancelPauseRequest()',
  'function cancelReserveWithdraw(address token)',
  'function cancelSecureTransfer(uint256 transferId)',
  'function confirmGlobalEmergencyChange()',
  'function confirmSecureTransfer(uint256 transferId)',
  'function depositToVault(uint256 vid, uint256 amount)',
  'function donateToRewardPool(address token, uint256 amount)',
  'function earlyClose(uint256 vid, uint256 deadline, bytes sig)',
  'function emergencyPause()',
  'function emergencyWithdrawToAny(uint256 vid, address to, uint256 deadline, bytes sig)',
  'function executePause()',
  'function initSecureTransfer(uint256 vid, address to, address newMainKey, address newRecoveryKey, uint256 deadline, bytes sig)',
  'function openVault(address token, (address mainAuthKey, address recoveryAuthKey, uint256 amount) p, uint8 level_)',
  'function panicWithdraw(uint256 vid)',
  'function proposeGlobalEmergencyChange(address emergency)',
  'function reclaimExpiredTransfer(uint256 transferId)',
  'function recoverToSafe(uint256 vid, uint256 deadline, bytes sig)',
  'function rejectIncomingTransfer(uint256 transferId)',
  'function removeSupportedToken(address token)',
  'function requestCreatorWithdraw(address token, address to, uint256 amount)',
  'function requestPause()',
  'function requestReserveWithdraw(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to, uint256 amount)',
  'function rotateAuthKeys(uint256 vid, address newMainKey, address newRecoveryKey, uint256 deadline, bytes sig)',
  'function setGlobalEmergency(address emergency)',
  'function setTimelock(uint256 vid, uint256 hoursVal, uint256 deadline, bytes sig)',
  'function setVoluntaryLock(uint256 vid, uint256 lockUntilTimestamp, uint256 deadline, bytes sig)',
  'function setWelcomeBonus(uint256 amount, uint256 maxClaims)',
  'function transferCreatorship(address newCreator)',
  'function transferGuardianship(address newGuardian)',
  'function transferVault(uint256 vid, address to, address newMainKey, address newRecoveryKey, uint256 deadline, bytes sig, bytes acceptSig)',
  'function unpause()',
  'function withdrawCreatorFees(address token)',
  'function withdrawFromVault(uint256 vid, uint256 amount, address to, uint256 deadline, bytes sig)',
  'function withdrawStrategicReserve(address token)',
]);

const ERC20_ABI = Object.freeze([
  'function approve(address spender, uint256 value)',
  'function transfer(address to, uint256 amount)',
]);

// DEPLOY.TOKENS пульта: адреса Ethereum Mainnet и decimals (сверяет тест)
const TOKENS = Object.freeze({
  ANCR:   { address: '0x52FBd42e9c9CBD3E1CED969EE4245C0e6ED9219B', decimals: 18 },
  WETH:   { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
  USDC:   { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  USDT:   { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  WBTC:   { address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 },
  DAI:    { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
  UNI:    { address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', decimals: 18 },
  AAVE:   { address: '0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9', decimals: 18 },
  stETH:  { address: '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84', decimals: 18 },
  wstETH: { address: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', decimals: 18 },
  rETH:   { address: '0xae78736Cd615f374D3085123A210448E74Fc6393', decimals: 18 },
  RPL:    { address: '0xD33526068D116cE69F19A9ee46F0bd304F21A51f', decimals: 18 },
  USDe:   { address: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3', decimals: 18 },
  LINK:   { address: '0x514910771AF9Ca656af840dff83E8264EcF986CA', decimals: 18 },
});

/* Метки переключателя комиссии UTXO (src/vault/fee_control/ancr_fee.js).
   approve ANCR метке — положение переключателя, а не разрешение кому-то
   тратить: ключа от метки нет ни у кого. */
const FEE_SWITCH_MARKS = Object.freeze({
  btc: '0x1648d6711dac983449f5cddc016f9defbd085f5c',
  ltc: '0xc965f3c2466cd33cda65c20daf1ebda431f34c96',
});
const FEE_SWITCH_MAX_RATE = 10n ** 30n;    // выше — программа вывода считает курс ошибкой

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_SHOWN = 300;                     // длиннее — отказ, а не обрезка в окне
const NOT_LISTED = 'адрес/функция не из списка приложения';
const SINK = 'Получатель — контракт, а не кошелёк: отправленное туда не вернуть';
// Метки для сумм, которые контракт считает не в токене из аргументов
const AMOUNT_TOKEN = Object.freeze({ setWelcomeBonus: 'ANCR' });

// Уровни сейфа Ethereum — порядок enum контракта
const LEVELS = Object.freeze(['SAFE', 'VAULT', 'FORTRESS']);

const lc = (s) => String(s).toLowerCase();
const notListed = (why) => new Error(`${NOT_LISTED}: ${why}`);

// Целиком, без округления: 1500000 при 6 знаках → «1.5»
function fmtUnits(n, dec) {
  const s = n.toString().padStart(dec + 1, '0');
  const frac = s.slice(s.length - dec).replace(/0+$/, '');
  return frac ? `${s.slice(0, s.length - dec)}.${frac}` : s.slice(0, s.length - dec);
}

// Срок подписи и добровольный замок — секунды Unix; дата читается легче
function fmtTime(n) {
  if (n <= 0n || n > 253402300799n) return '';
  return ' (' + new Date(Number(n) * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') + ')';
}

// Токены Sepolia (режим тренировки): в учебной сети приложение работает только
// с тестовым ANCR контракта сейфов Sepolia.
const SEPOLIA_TOKENS = Object.freeze({
  ANCR: { address: '0xa867828b458B35060e6241919e9DA77bA59471Da', decimals: 18 },
});

function tokenByAddress(addr, table = TOKENS) {
  const a = lc(addr);
  for (const [symbol, t] of Object.entries(table)) if (lc(t.address) === a) return { symbol, ...t };
  return null;
}

function createDecoder(ethers) {
  if (!ethers || typeof ethers.Interface !== 'function') throw new Error('ethers недоступен — расшифровка невозможна');
  const vault = new ethers.Interface(VAULT_ABI);
  const erc20 = new ethers.Interface(ERC20_ABI);

  /* Разбор с проверкой канонической кодировки: ethers молча отбрасывает
     лишние байты в конце и маскирует «грязные» старшие байты (uint8 0x0103
     читается как 3). Перекодируем разобранное и сравниваем с присланным —
     тогда в окне ровно то, что уйдёт в сеть. extra — сколько байт разрешено
     дописать после аргументов (0 или 32). */
  function decodeCall(iface, data, extras) {
    const f = data.length >= 10 ? iface.getFunction(data.slice(0, 10)) : null;
    if (!f) return null;
    let args;
    try { args = iface.decodeFunctionData(f, data); }
    catch (_) { throw notListed(`данные ${f.name} не разбираются по ABI`); }
    const canon = iface.encodeFunctionData(f, args);
    if (lc(data.slice(0, canon.length)) !== lc(canon))
      throw notListed(`данные ${f.name} закодированы не канонически`);
    const extra = (data.length - canon.length) / 2;
    if (!extras.includes(extra))
      throw notListed(`после аргументов ${f.name} лишние байты (${extra})`);
    return { f, args, tail: data.slice(canon.length) };
  }

  return function decodeTx({ to, data, value = 0n, contract = '', labels = {}, tokens = TOKENS }) {
    const tokenByAddr = (a) => tokenByAddress(a, tokens);
    try { ethers.getAddress(to); } catch (_) { throw new Error('Некорректный адрес получателя: не сходится контрольная сумма'); }
    const toL = lc(to);
    const isVault = !!contract && toL === lc(contract);
    const label = (addr) => {
      const a = lc(addr);
      if (contract && a === lc(contract)) return ' — контракт сейфов AnchorVaultCoin';
      const t = tokenByAddr(a);
      if (t) return ` — токен ${t.symbol}`;
      for (const [coin, m] of Object.entries(FEE_SWITCH_MARKS))
        if (a === m) return ` — метка переключателя комиссии ${coin.toUpperCase()}`;
      return labels[a] ? ` — ${labels[a]}` : '';
    };
    const addr = (a) => ethers.getAddress(a) + label(a);
    // Токены, попавшие на контракт сейфов обычным переводом или на контракт токена, не достать никому.
    const noSink = (a) => { if ((contract && lc(a) === lc(contract)) || lc(a) === toL || tokenByAddr(a)) throw new Error(SINK); };
    const head = [`Куда: ${addr(to)}`];

    if (data === '0x') {
      const eth = fmtUnits(value, 18);
      return { summary: `Перевод ${eth} ETH`, lines: [...head, `Сумма: ${eth} ETH (${value} wei)`] };
    }
    // Ни одна функция сейфа и токена не принимает ETH: перевод вместе с
    // вызовом сгорел бы в откате или ушёл туда, куда человек не собирался.
    if (value !== 0n) throw notListed(`вызов контракта с отправкой ${fmtUnits(value, 18)} ETH`);

    const amountIn = (v, tok) => tok
      ? `${fmtUnits(v, tok.decimals)} ${tok.symbol} (сырое число ${v})`
      : `${v} (сырое число: единицы токена сейфа)`;

    if (isVault) {
      const r = decodeCall(vault, data, [0]);
      if (!r) throw notListed(`функция ${data.slice(0, 10)} — не функция контракта сейфов`);
      const { f, args } = r;
      if (f.name === 'withdrawFromVault' || f.name === 'emergencyWithdrawToAny') noSink(args.to);
      const tokArg = f.inputs.findIndex(p => p.name === 'token');
      const tok = AMOUNT_TOKEN[f.name] ? { symbol: AMOUNT_TOKEN[f.name], ...TOKENS[AMOUNT_TOKEN[f.name]] }
                : tokArg >= 0 ? tokenByAddr(args[tokArg]) : null;
      const lines = [...head, `Функция: ${f.name}`];
      const put = (name, p, v) => {
        let s;
        if (p.baseType === 'tuple') { p.components.forEach((c, i) => put(`${name}.${c.name}`, c, v[i])); return; }
        if (p.baseType === 'address') s = addr(v);
        else if (/^u?int/.test(p.baseType)) {
          if (/amount/i.test(p.name)) s = (tokArg >= 0 && !tok) ? `${v} (сырое число: единицы токена ${ethers.getAddress(args[tokArg])})` : amountIn(v, tok);
          else if (/deadline|until|timestamp/i.test(p.name)) s = `${v}${fmtTime(v)}`;
          else if (p.name === 'hoursVal') s = `${v} ч`;
          else if (p.name === 'level_') s = `${v}${LEVELS[v] ? ` (${LEVELS[v]})` : ''}`;
          else s = String(v);
        } else s = String(v);
        if (s.length > MAX_SHOWN) throw notListed(`аргумент ${name} длиннее ${MAX_SHOWN} символов`);
        lines.push(`  ${name}: ${s}`);
      };
      f.inputs.forEach((p, i) => put(p.name || `#${i}`, p, args[i]));
      return { summary: `Контракт сейфов: ${f.name}`, lines, vaultFn: f.name };
    }

    const tok = tokenByAddr(toL);
    const isAncr = !!tok && tok.symbol === 'ANCR';
    const r = decodeCall(erc20, data, isAncr ? [0, 32] : [0]);
    if (!r) throw notListed(tok ? `функция ${data.slice(0, 10)} токена ${tok.symbol} — приложение вызывает только approve и transfer`
      : `${ethers.getAddress(to)} — не контракт сейфов и не известный токен`);
    const { f, args, tail } = r;
    const v = args[1];
    const name = tok ? tok.symbol : 'Токен не из списка';
    const sum = tok ? amountIn(v, tok) : `${v} (сырое число: единицы токена ${ethers.getAddress(to)})`;
    const lines = [...head, `Функция: ${f.name}`];
    if (!tok) lines.unshift('⚠ Этого токена нет в списке приложения: его названия и суммы в монетах оно не знает. Сверьте адрес токена.');

    if (f.name === 'approve') {
      const spender = lc(args[0]);
      if (tail) throw notListed('после аргументов approve лишние байты');
      if (contract && spender === lc(contract)) {
        if (v === MAX_UINT256) lines.splice(lines.length - 1, 0, '⚠ БЕЗЛИМИТНОЕ РАЗРЕШЕНИЕ: контракт сможет списать весь баланс токена');
        lines.push(`  spender (кому разрешено): ${addr(args[0])}`,
                   `  value: ${v === MAX_UINT256 ? `безлимитное разрешение (2^256−1 = ${v})` : sum}`);
        return { summary: `${name}: ${v === MAX_UINT256 ? 'безлимитное ' : ''}разрешение контракту сейфов`, lines };
      }
      const coin = isAncr && Object.keys(FEE_SWITCH_MARKS).find(c => FEE_SWITCH_MARKS[c] === spender);
      if (coin) {
        const C = coin.toUpperCase();
        let pos;
        if (v === 0n) pos = `комиссия в ${C} (в монете)`;
        else if (v === 1n) pos = 'комиссия в ANCR по рынку (авто)';
        else if (v > FEE_SWITCH_MAX_RATE)
          pos = `⚠ ${v === MAX_UINT256 ? 'безлимитное разрешение: ' : ''}число больше потолка 10^30 — программа вывода сочтёт его ошибкой и возьмёт комиссию в ${C}`;
        else pos = `комиссия в ANCR по фиксированному курсу ${fmtUnits(v, 18)} ANCR за 1 ${C}`;
        lines.push(`  Переключатель комиссии UTXO-сейфов ${C}: ${pos}`,
                   `  spender (метка, ключа от неё нет ни у кого): ${addr(args[0])}`,
                   `  value: ${v}`);
        return { summary: `Переключатель комиссии ${C}: ${v === 0n ? 'в монете' : 'ANCR'}`, lines };
      }
      throw notListed(`approve токена ${tok ? tok.symbol : ethers.getAddress(to)} адресу ${ethers.getAddress(args[0])} — разрешение выдаётся только контракту сейфов`);
    }

    // transfer
    noSink(args[0]);
    lines.push(`  to (получатель): ${addr(args[0])}`, `  amount: ${sum}`);
    if (tail) {
      lines.push(`  идентификатор операции: ${lc(tail)}`);
      // Назначение в заголовок не пишется: окно не знает, кому на самом деле
      // идёт перевод. «Оплата» над переводом на чужой адрес выглядела бы
      // подтверждением, что платёж законный.
      lines.push('  ⚠ Оплата быстрого вывода UTXO засчитывается, только если получатель — адрес Creator');
      lines.push('    контракта сейфов. Сверьте получателя выше, прежде чем отправлять.');
      return { summary: `Перевод ${fmtUnits(v, 18)} ANCR с идентификатором операции`, lines };
    }
    return { summary: tok ? `Перевод ${fmtUnits(v, tok.decimals)} ${tok.symbol}` : 'Перевод токена не из списка', lines };
  };
}

module.exports = { createDecoder, VAULT_ABI, ERC20_ABI, TOKENS, SEPOLIA_TOKENS, FEE_SWITCH_MARKS, FEE_SWITCH_MAX_RATE, MAX_SHOWN, NOT_LISTED, fmtUnits };
