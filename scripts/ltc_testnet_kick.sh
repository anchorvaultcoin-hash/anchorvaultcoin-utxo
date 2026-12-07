#!/usr/bin/env bash
# Litecoin testnet4 в сентябре 2026 почти мёртв: из 120 известных адресов
# TCP отвечают три, и те виснут (pingwait в сотни секунд). Litecoin Core 0.21
# выбирает ОДНОГО «синхронизирующего» пира и, если тот завис, ждёт вечно.
# Этот сторожок пинает узел: пиров без ответа на ping > 30 с отключает и
# заново подключает тех, кто отвечает. Работает, пока не кончится IBD.
set -u
DATA="${LTC_TESTNET_DIR:-$HOME/.av-ltc-testnet}"
CLI="${LTC_BIN:-$HOME/.av-tools/ltc/bin}/litecoin-cli -datadir=$DATA"
PEERS="${LTC_TESTNET_PEERS:-167.114.119.46:19335 44.234.105.255:19335 85.122.129.66:19335 44.200.32.195:19335 34.201.36.81:19335}"
last=0; lastreport=0
while true; do
  info=$($CLI getblockchaininfo 2>/dev/null) || { sleep 30; continue; }
  ibd=$(echo "$info" | grep initialblockdownload | grep -o 'true\|false')
  h=$(echo "$info" | grep '"headers"' | tr -dc 0-9); b=$(echo "$info" | grep '"blocks"' | tr -dc 0-9)
  [ "$ibd" = "false" ] && { echo "ltc-testnet4: СИНХРОНИЗИРОВАН blocks=$b"; exit 0; }
  # Зависшие пиры — вон.
  $CLI getpeerinfo 2>/dev/null | python3 -c '
import sys,json
for p in json.load(sys.stdin):
    if p.get("pingwait",0) > 30 or (p.get("synced_headers",-1) < 0 and p.get("conntime",0) and p.get("bytesrecv",0) < 5000 and p.get("minping",0)==0):
        print(p["id"])' | while read -r id; do $CLI disconnectnode "" "$id" >/dev/null 2>&1; done
  # Заголовки не растут — переподключаем отвечающих.
  if [ "$h" = "$last" ]; then
    for p in $PEERS; do $CLI addnode "$p" onetry >/dev/null 2>&1; done
  fi
  last=$h
  if [ $((h - lastreport)) -ge 100000 ] || [ $((b - lastreport)) -ge 100000 ]; then
    echo "ltc-testnet4: headers=$h blocks=$b peers=$($CLI getconnectioncount 2>/dev/null)"; lastreport=$h
  fi
  sleep 45
done
