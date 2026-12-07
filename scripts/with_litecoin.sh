#!/usr/bin/env bash
# Поднимает Litecoin regtest, прогоняет тесты, гасит узел.
#
# Две особенности LTC, из-за которых нужен отдельный сценарий:
#  * CSV (BIP-68/112) — buried-деплой с порога 432, до него относительные
#    таймлоки не работают вовсе;
#  * BIP-65/66 включаются на 1351/1251 — майним заведомо выше;
#  * MWEB на regtest ломает сборку блока: на высоте активации (432, она же
#    высота активации CSV) шаблон получает HogEx-транзакцию с пустым входом, и
#    CreateNewBlock падает с bad-txns-vin-empty. Блок 432 не собирается ни
#    generatetoaddress, ни generateblock. MWEB к taproot-сейфу отношения не
#    имеет, поэтому на regtest он выключается через -vbparams (см. ниже).
#    Это ограничение УЗЛА, а не нашей конструкции.
set -u
BIN="${LTC_BIN:-$HOME/.av-tools/ltc/bin}"
DATA="${LTC_REGTEST_DIR:-$HOME/.av-tools/ltc-regtest}"
# Порт настраиваемый, как и у биткоинового скрипта: иначе второй прогон на
# той же машине молча стучится в узел первого. Тесты читают ту же
# переменную (AV_REGTEST_PORT) — раньше настройка была только в скрипте, а
# тесты держали порт жёстко, и «изолированный» прогон изолированным не был.
PORT="${AV_REGTEST_PORT:-19443}"
# Тесты берут адрес узла отсюда, а не из карточки сети: иначе настройка порта
# ничего не решает и параллельный прогон стучится в чужой узел.
export AV_RPC_URL="${AV_RPC_URL:-http://127.0.0.1:$PORT/}"
CLI="$BIN/litecoin-cli -datadir=$DATA -rpcport=$PORT"

cleanup() { $CLI stop >/dev/null 2>&1 || true; wait_gone "litecoind -datadir=$DATA" || true; }

# Узел обязан ПОЛНОСТЬЮ завершиться, прежде чем поднимать следующий.
# Иначе новый демон не займёт порт и молча умрёт, а клиент продолжит говорить
# со старым — со старой цепью и старыми параметрами. Это стоило часа отладки:
# симптом выглядел как случайное поведение активации софтфорка.
# Только свой узел (по datadir) — см. with_regtest.sh.
wait_gone() {
  for _ in $(seq 1 40); do pgrep -f "$1" >/dev/null || return 0; sleep 0.5; done
  echo "процесс $1 не завершился" >&2; return 1
}

# Состояние проекта в тестах — СВОЁ, не домашнее. Иначе прогон оставляет следы
# в настоящем реестре сейфов пользователя: тесты создают сейфы во временных
# каталогах, каталоги исчезают, а записи о них остаются и потом сыплют
# предупреждениями при каждом запуске моста. Ровно это и случилось.
export AV_HOME="${AV_HOME:-$(mktemp -d)/av-home}"

trap cleanup EXIT

if [ ! -x "$BIN/litecoind" ]; then
  echo "litecoind не найден в $BIN." >&2
  echo "скачать: ./scripts/fetch_litecoin.sh   (или задайте LTC_BIN)" >&2; exit 3
fi

mkdir -p "$DATA"
cat > "$DATA/litecoin.conf" <<CONF
regtest=1
server=1
txindex=1
listen=0
rpcuser=av
rpcpassword=avtest
fallbackfee=0.0002
[regtest]
rpcport=$PORT
CONF

# ВНИМАНИЕ, две ловушки, каждая стоила отладки:
#  1. -vbparams действует ТОЛЬКО из командной строки; в конфиге под [regtest]
#     он молча игнорируется.
#  2. У формы из трёх полей (mweb:0:0) поля start_height/timeout_height
#     остаются НЕинициализированными — узел подставляет мусор, и от запуска к
#     запуску MWEB то активируется на 432, то нет. Нужны все пять полей:
#     deployment:start:timeout:start_height:timeout_height.
pkill -f "litecoind -datadir=$DATA" 2>/dev/null || true
wait_gone "litecoind -datadir=$DATA"
"$BIN/litecoind" -datadir="$DATA" -vbparams=mweb:0:0:1000000:1000001 -daemon >/dev/null
$CLI -rpcwait getblockcount >/dev/null

$CLI createwallet av >/dev/null 2>&1 || $CLI loadwallet av >/dev/null 2>&1 || true
ADDR=$($CLI -rpcwallet=av getnewaddress)
H=$($CLI getblockcount)
NEED=1500
if [ "$H" -lt "$NEED" ]; then $CLI -rpcwallet=av generatetoaddress $((NEED - H)) "$ADDR" >/dev/null; fi
$CLI -rpcwallet=av generatetoaddress 20 "$ADDR" >/dev/null

ACT=$($CLI getblockchaininfo | python3 -c "import sys,json;d=json.load(sys.stdin);s=d['softforks'];print('csv=%s taproot=%s' % (s['csv']['active'], s['taproot']['active']))")
echo "litecoin regtest: высота $($CLI getblockcount), баланс $($CLI -rpcwallet=av getbalance), $ACT"
echo

RC=0
for T in "$@"; do
  echo "───────── $T"
  AV_NETKEY=ltc-regtest node "$T" || RC=1
  echo
done
echo "общий результат: $([ $RC -eq 0 ] && echo ВСЁ ПРОЙДЕНО || echo ЕСТЬ ПРОВАЛЫ)"
exit $RC
