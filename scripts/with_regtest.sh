#!/usr/bin/env bash
# Поднимает regtest, прогоняет переданный тест, гасит узел.
# Нужно потому, что фоновые процессы не переживают между вызовами оболочки:
# узел и тест обязаны жить в одном запуске.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Датадир НЕ в репозитории: примонтированная папка запрещает удаление файлов,
# из-за чего bitcoind не может убрать свой pid-файл и следующий запуск падает.
# Цепь regtest — служебные данные, в репозитории им и не место.
DATA="${AV_REGTEST_DIR:-$HOME/.av-regtest}"
# Порт настраиваемый: иначе на машине нельзя поднять второй regtest, а значит
# нельзя гонять интеграционные тесты параллельно с мутационным прогоном (он
# занимает узел на часы). Датадир и порт задаются вместе.
PORT="${AV_REGTEST_PORT:-18443}"
BIN="$ROOT/bin"
CLI="$BIN/bitcoin-cli -datadir=$DATA -rpcport=$PORT"

cleanup() { $CLI stop >/dev/null 2>&1 || true; wait_gone "bitcoind -datadir=$DATA" || true; }

# Узел обязан ПОЛНОСТЬЮ завершиться, прежде чем поднимать следующий.
# Иначе новый демон не займёт порт и молча умрёт, а клиент продолжит говорить
# со старым — со старой цепью и старыми параметрами. Это стоило часа отладки:
# симптом выглядел как случайное поведение активации софтфорка.
# Ищем ТОЛЬКО свой узел (по datadir): на той же машине может жить узел
# signet/mainnet, и убивать его прогоном тестов нельзя.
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

mkdir -p "$DATA"
cat > "$DATA/bitcoin.conf" <<CONF
regtest=1
server=1
txindex=1
rpcuser=av
rpcpassword=avtest
fallbackfee=0.0002
[regtest]
rpcport=$PORT
CONF

pkill -f "bitcoind -datadir=$DATA" 2>/dev/null || true
wait_gone "bitcoind -datadir=$DATA"
"$BIN/bitcoind" -datadir="$DATA" -daemon >/dev/null
$CLI -rpcwait getblockcount >/dev/null

$CLI createwallet av >/dev/null 2>&1 || $CLI loadwallet av >/dev/null 2>&1 || true
ADDR=$($CLI -rpcwallet=av getnewaddress)
H=$($CLI getblockcount)
if [ "$H" -lt 200 ]; then $CLI -rpcwallet=av generatetoaddress 200 "$ADDR" >/dev/null; fi
# запас зрелых монет на все прогоны
$CLI -rpcwallet=av generatetoaddress 20 "$ADDR" >/dev/null

echo "regtest: высота $($CLI getblockcount), баланс $($CLI -rpcwallet=av getbalance)"
echo

RC=0
export AV_RPC_URL="${AV_RPC_URL:-http://127.0.0.1:$PORT/}"
for T in "$@"; do
  echo "───────── $T"
  node "$T" || RC=1
  echo
done
echo "общий результат: $([ $RC -eq 0 ] && echo ВСЁ ПРОЙДЕНО || echo ЕСТЬ ПРОВАЛЫ)"
exit $RC
