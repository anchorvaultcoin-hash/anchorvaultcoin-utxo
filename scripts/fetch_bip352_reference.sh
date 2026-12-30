#!/usr/bin/env bash
# Скачивает официальную эталонную реализацию BIP-352 из репозитория BIPs.
# Нужна для дифференциальной сверки: наша реализация на @noble/@scure против
# питоновского эталона на secp256k1lab — два независимых стека арифметики.
#
# Каталог задаётся через BIP352_REF_DIR (по умолчанию /tmp/bip352ref).
# В репозиторий эталон НЕ кладём: это чужой код со своей лицензией.
set -eu
DIR="${BIP352_REF_DIR:-$HOME/.av-tools/bip352ref}"
BASE="https://raw.githubusercontent.com/bitcoin/bips/master/bip-0352"
mkdir -p "$DIR/secp256k1lab/src/secp256k1lab"
for f in reference.py bech32m.py bitcoin_utils.py ripemd160.py; do
  curl -sSfL -o "$DIR/$f" "$BASE/$f"
done
for f in __init__.py bip340.py secp256k1.py util.py keys.py ecdh.py; do
  curl -sSfL -o "$DIR/secp256k1lab/src/secp256k1lab/$f" "$BASE/secp256k1lab/src/secp256k1lab/$f"
done
echo "эталон BIP-352 в $DIR"
