#!/usr/bin/env bash
# Поднимает локальный regtest-узел для проверок сейфа.
# Никаких реальных средств: своя цепь, свои монеты из воздуха.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/.regtest"
BIN="$ROOT/bin"

mkdir -p "$DATA"
cat > "$DATA/bitcoin.conf" <<CONF
regtest=1
server=1
txindex=1
rpcuser=av
rpcpassword=avtest
fallbackfee=0.0002
[regtest]
rpcport=18443
CONF

"$BIN/bitcoind" -datadir="$DATA" -daemon
"$BIN/bitcoin-cli" -datadir="$DATA" -rpcwait getblockcount >/dev/null

"$BIN/bitcoin-cli" -datadir="$DATA" createwallet av 2>/dev/null \
  || "$BIN/bitcoin-cli" -datadir="$DATA" loadwallet av 2>/dev/null || true

ADDR=$("$BIN/bitcoin-cli" -datadir="$DATA" -rpcwallet=av getnewaddress)
"$BIN/bitcoin-cli" -datadir="$DATA" -rpcwallet=av generatetoaddress 200 "$ADDR" >/dev/null

echo "regtest поднят. Высота: $("$BIN/bitcoin-cli" -datadir="$DATA" getblockcount)"
echo "Остановить: $BIN/bitcoin-cli -datadir=$DATA stop"
