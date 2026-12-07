#!/usr/bin/env bash
# Свой прогонщик: тот же regtest, но с реалистичным порогом ретрансляции.
# Репозиторий не трогаем — это файл в /tmp.
set -u
ROOT="$HOME/mnt/AnchorVaultCoinBTC"
DATA="$HOME/.av-regtest-floor"
BIN="$ROOT/bin"
CLI="$BIN/bitcoin-cli -datadir=$DATA"
FLOOR="${BTC_MIN_RELAY:-0.00005}"          # 5 сат/вБ
wait_gone() { for _ in $(seq 1 40); do pgrep -x "$1" >/dev/null || return 0; sleep 0.5; done; return 1; }
cleanup() { $CLI stop >/dev/null 2>&1 || true; wait_gone bitcoind || true; }
trap cleanup EXIT
mkdir -p "$DATA"
cat > "$DATA/bitcoin.conf" <<CONF
regtest=1
server=1
txindex=1
rpcuser=av
rpcpassword=avtest
fallbackfee=0.0002
minrelaytxfee=$FLOOR
blockmintxfee=$FLOOR
[regtest]
rpcport=18443
CONF
pkill -x bitcoind 2>/dev/null || true
wait_gone bitcoind
"$BIN/bitcoind" -datadir="$DATA" -daemon >/dev/null
$CLI -rpcwait getblockcount >/dev/null
$CLI createwallet av >/dev/null 2>&1 || $CLI loadwallet av >/dev/null 2>&1 || true
ADDR=$($CLI -rpcwallet=av getnewaddress)
H=$($CLI getblockcount)
if [ "$H" -lt 200 ]; then $CLI -rpcwallet=av generatetoaddress 200 "$ADDR" >/dev/null; fi
$CLI -rpcwallet=av generatetoaddress 20 "$ADDR" >/dev/null
echo "btc regtest: высота $($CLI getblockcount), порог ретрансляции $FLOOR ($(echo "$FLOOR" | awk '{printf "%.1f", $1*1e8/1000}') сат/вБ)"
echo
RC=0
for T in "$@"; do echo "───────── $T"; node "$T" || RC=1; echo; done
exit $RC
