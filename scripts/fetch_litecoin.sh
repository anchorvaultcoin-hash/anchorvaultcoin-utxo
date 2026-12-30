#!/usr/bin/env bash
# Скачивает Litecoin Core 0.21.4 для прогона attack suite на живом LTC-узле.
# Каталог задаётся через LTC_TOOLS_DIR (по умолчанию ~/.av-tools).
set -eu
DIR="${LTC_TOOLS_DIR:-$HOME/.av-tools}"
VER=0.21.4
mkdir -p "$DIR"
if [ -x "$DIR/ltc/bin/litecoind" ]; then echo "уже есть: $DIR/ltc/bin"; exit 0; fi
curl -sSfL -o "$DIR/ltc.tar.gz" \
  "https://github.com/litecoin-project/litecoin/releases/download/v$VER/litecoin-$VER-x86_64-linux-gnu.tar.gz"
mkdir -p "$DIR/ltc"
tar xzf "$DIR/ltc.tar.gz" -C "$DIR/ltc" --strip-components=1
rm -f "$DIR/ltc.tar.gz"
"$DIR/ltc/bin/litecoind" -version | head -1
