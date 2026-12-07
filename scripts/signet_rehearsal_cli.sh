#!/usr/bin/env bash
# РЕПЕТИЦИЯ НА SIGNET КОМАНДАМИ ВЛАДЕЛЬЦА.
#
# scripts/live_rehearsal.js репетирует библиотеку. Здесь репетируется то, чем
# будет пользоваться человек в боевой сети: те же три команды, тем же порядком,
# на публичной сети с настоящими задержками блоков.
#
#   день 1 (этот сценарий):
#     создать сейф → сторож видит спокойный сейф → «вор» публикует переход →
#     сторож отменяет его (с разгоном) → деньги снова в сейфе → владелец
#     начинает СВОЙ вывод → сторож его НЕ отменяет → завершить раньше срока нельзя
#   день 2 (вручную, через 144 блока):
#     vault_withdraw finish — команда записана в файл NEXT.txt
#
# Нужен запущенный узел signet (~/.av-signet) с кошельком «av» и тестовыми
# монетами. Сценарий сам дождётся синхронизации узла. Всё пишется в журнал
# $W/log.txt; секретные фразы ТЕСТОВОГО сейфа — в отдельные файлы с правами 600.
#
#   ./scripts/signet_rehearsal_cli.sh           # каталог репетиции ~/signet-rehearsal

set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
DATA="${AV_SIGNET_DIR:-$HOME/.av-signet}"
CLI="$ROOT/bin/bitcoin-cli -datadir=$DATA"
WALLET="${AV_SIGNET_WALLET:-av}"
WCLI="$CLI -rpcwallet=$WALLET"
export AV_RPC_WALLET="$WALLET"
W="${AV_REHEARSAL_DIR:-$HOME/signet-rehearsal}"
LOG="$W/log.txt"
NET=btc-signet
AMOUNT=0.0005
AMOUNT_SHOWN=0.00050000
NEED=0.001
mkdir -p "$W" && chmod 700 "$W"

OK=0; BAD=0
say()  { echo "$(date '+%F %T')  $*" | tee -a "$LOG"; }
good() { OK=$((OK+1)); say "OK    $*"; }
bad()  { BAD=$((BAD+1)); say "FAIL  $*"; }
finish() { say "РЕПЕТИЦИЯ: ИТОГ — $1 (проверок пройдено $OK, провалено $BAD)"; exit "$2"; }
stop() { bad "$*"; finish "ОСТАНОВЛЕНА" 1; }
# check "что проверяем" "регулярное выражение" "текст"
check() { if echo "$3" | grep -Eq "$2"; then good "$1"; else bad "$1"; say "      получено: $(echo "$3" | tail -3 | tr '\n' ' ' | cut -c1-300)"; fi; }

say "════ репетиция на signet командами владельца, каталог $W ════"

# ── 0. узел ──────────────────────────────────────────────────────────────────
say "жду синхронизацию узла signet…"
for i in $(seq 1 360); do
  INFO="$($CLI getblockchaininfo 2>&1)"
  if echo "$INFO" | grep -q '"initialblockdownload": false'; then break; fi
  [ "$i" = 360 ] && stop "узел не синхронизировался за три часа: $(echo "$INFO" | tr '\n' ' ' | cut -c1-200)"
  [ $((i % 10)) = 1 ] && say "   блоков $(echo "$INFO" | grep -o '"blocks": [0-9]*' | grep -o '[0-9]*') из $(echo "$INFO" | grep -o '"headers": [0-9]*' | grep -o '[0-9]*')"
  sleep 30
done
good "узел signet синхронизирован, высота $($CLI getblockcount)"
$CLI loadwallet "$WALLET" >/dev/null 2>&1 || true
# Монет мало — не останавливаемся, а ЖДЁМ: тестовые монеты берутся с крана, и
# человек может пополнить адрес позже (до полутора суток).
ADDR=""
for i in $(seq 1 2160); do
  BAL="$($WCLI getbalance 2>&1)"
  if awk -v b="$BAL" -v n="$NEED" 'BEGIN { exit !(b + 0 >= n + 0) }'; then break; fi
  if [ -z "$ADDR" ]; then
    ADDR="$($WCLI getnewaddress faucet bech32m 2>&1)"
    echo "$ADDR" > "$W/NEED_COINS.txt"
    say "НУЖНЫ ТЕСТОВЫЕ МОНЕТЫ signet: не меньше $NEED на кошельке «$WALLET». Адрес для крана: $ADDR"
    say "жду подтверждённые монеты (проверка раз в минуту)…"
  fi
  [ "$i" = 2160 ] && stop "за полтора суток монеты так и не пришли (баланс $BAL)"
  sleep 60
done
say "баланс кошелька узла «$WALLET»: $BAL"
rm -f "$W/NEED_COINS.txt"

# ── 1. фраза владельца (ТЕСТОВАЯ) и сейф ─────────────────────────────────────
if [ ! -f "$W/owner.txt" ]; then
  (umask 077; node -e "console.log(require('@scure/bip39').generateMnemonic(require('@scure/bip39/wordlists/english.js').wordlist, 256))" > "$W/owner.txt")
fi
V="$W/vault-$(date +%s)"
say "создаю сейф: $V"
(umask 077; node scripts/vault_new.js --dir "$V" --net $NET --amount $AMOUNT --depth 2 --mnemonic-file "$W/owner.txt" --fund-fee-rate 2 --yes > "$V.vault_new.out" 2>&1)
RC=$?
OUT="$(grep -vE '^│ +([a-z]+ ){2,}' "$V.vault_new.out")"          # без строк с фразами
[ $RC = 0 ] || { say "$(tail -5 "$V.vault_new.out")"; stop "vault_new завершился с кодом $RC"; }
check "сейф создан, пополнение отправлено" 'пополнение отправлено: [0-9a-f]{64}' "$OUT"
I1=$(grep -n 'ЗАПИШИТЕ НА БУМАГУ' "$V.vault_new.out" | head -1 | cut -d: -f1)
I2=$(grep -n 'пополнение отправлено' "$V.vault_new.out" | head -1 | cut -d: -f1)
if [ -n "$I1" ] && [ -n "$I2" ] && [ "$I1" -lt "$I2" ]; then good "секретные фразы показаны ДО отправки денег"; else bad "порядок: фразы должны быть показаны до отправки денег"; fi
[ -f "$V/bundle.json" ] && [ -f "$V/READY" ] && good "паспорт сейфа на месте и помечен READY" || stop "паспорта сейфа нет"
KM=$(stat -c '%a' "$V/watcher-anchor.key" 2>/dev/null)
[ "$KM" = 600 ] && good "ключ якоря сторожа закрыт (600)" || bad "права ключа якоря: $KM"

# ── 2. сторож: спокойный сейф, ключ и адрес комиссии ─────────────────────────
(umask 077; echo "http://av:avtest@127.0.0.1:38332/" > "$W/nodes.txt")
WATCH() { node scripts/watcher.js --rpc-file "$W/nodes.txt" --vault "$V" --state "$W/watcher-state" --fee-key "$W/fee.key" "$@" --once 2>&1; }
OUT="$(WATCH --init-fee-key)"; echo "$OUT" >> "$LOG"
check "сторож: спокойный сейф — действий нет" 'IDLE, действие none' "$OUT"
check "сторож: ключи владельца закреплены" 'ключи владельца ЗАКРЕПЛЕНЫ' "$OUT"
check "сторож: об одном узле сказано прямо" 'узел один' "$OUT"
FEEADDR="$(echo "$OUT" | grep -o 'адрес для комиссии разгона (btc-signet): [a-z0-9]*' | awk '{print $NF}')"
[ -n "$FEEADDR" ] && good "сторож назвал адрес для комиссии разгона: $FEEADDR" || stop "сторож не назвал адрес комиссии"
FT=""
for i in 1 2; do FT="$($WCLI -named sendtoaddress address="$FEEADDR" amount=0.00015 fee_rate=2 2>&1)"; done
echo "$FT" | grep -Eq '^[0-9a-f]{64}$' && good "на адрес комиссии отправлены две мелкие монеты" || stop "не удалось пополнить адрес комиссии: $FT"

# ── 3. ждём подтверждения пополнения сейфа и монет комиссии ──────────────────
say "жду блок с пополнением сейфа (на signet блок примерно раз в 10 минут)…"
for i in $(seq 1 240); do
  ST="$(node scripts/vault_withdraw.js status --dir "$V" 2>&1)"
  C="$($WCLI gettransaction "$FT" 2>/dev/null | grep -o '"confirmations": [0-9]*' | head -1 | grep -o '[0-9]*$')"
  if echo "$ST" | grep -Eq 'деньги В СЕЙФЕ.*подтверждений [1-9]' && [ "${C:-0}" -ge 1 ]; then break; fi
  [ "$i" = 240 ] && stop "пополнение не подтвердилось за два часа: $(echo "$ST" | tail -1)"
  sleep 30
done
check "status: деньги в сейфе, сумма названа" "деньги В СЕЙФЕ \\(уровень 0\\), $AMOUNT_SHOWN" "$ST"

# ── 4. «вор» публикует переход — сторож отменяет ─────────────────────────────
RAW="$(node -e "const b=require('$V/bundle.json');console.log(b.presigned.chain.levels[0].transition.raw)")"
CANCEL="$(node -e "const b=require('$V/bundle.json');console.log(b.presigned.chain.levels[0].cancel.txid)")"
T="$($CLI sendrawtransaction "$RAW" 2>&1)"
echo "$T" | grep -Eq '^[0-9a-f]{64}$' && good "чужой вывод начат (переход опубликован без разрешения владельца)" || stop "переход не принят узлом: $T"
ST="$(node scripts/vault_withdraw.js status --dir "$V" 2>&1)"
check "status: вывод начат БЕЗ разрешения — сказано прямо" 'разрешение сторожу: НЕТ' "$ST"
OUT="$(WATCH)"; echo "$OUT" >> "$LOG"
check "сторож: чужой вывод ОТМЕНЁН" "ЧУЖОЙ ВЫВОД ОТМЕНЁН, отмена $CANCEL" "$OUT"
check "сторож: отмена ушла ВМЕСТЕ с разгоном" 'разгон [0-9a-f]{64}' "$OUT"
$CLI getmempoolentry "$CANCEL" >/dev/null 2>&1 && good "отмена действительно в мемпуле узла" || bad "отмены нет в мемпуле узла"
BUMP="$(echo "$OUT" | grep -o 'разгон [0-9a-f]\{64\}' | awk '{print $2}')"
if [ -n "$BUMP" ]; then $CLI getmempoolentry "$BUMP" >/dev/null 2>&1 && good "разгон действительно в мемпуле узла" || bad "разгона нет в мемпуле узла"; fi
OUT="$(WATCH)"; echo "$OUT" >> "$LOG"
check "сторож: повторный обход второй разгон не строит" 'cancel-already-published.*разгон отправлен ранее' "$OUT"

say "жду блок с отменой…"
for i in $(seq 1 360); do
  ST="$(node scripts/vault_withdraw.js status --dir "$V" 2>&1)"
  if echo "$ST" | grep -Eq 'деньги В СЕЙФЕ \(уровень 1\).*подтверждений [1-9]'; then break; fi
  [ "$i" = 360 ] && stop "отмена не подтвердилась за три часа: $(echo "$ST" | tail -1)"
  sleep 30
done
good "после отмены деньги снова в сейфе — на следующем уровне цепочки"
say "      $(echo "$ST" | sed -n 2p)"

# ── 5. вывод владельца: сторож его не трогает ────────────────────────────────
OUT="$(node scripts/vault_withdraw.js start --dir "$V" --mnemonic-file "$W/owner.txt" --yes 2>&1)"; echo "$OUT" >> "$LOG"
check "start: вывод владельца начат" 'вывод начат: [0-9a-f]{64}' "$OUT"
[ "$(stat -c '%a' "$V/unvault-notes.json" 2>/dev/null)" = 600 ] && good "разрешение сторожу записано, файл закрыт (600)" || bad "файл разрешений не закрыт или отсутствует"
OUT="$(WATCH)"; echo "$OUT" >> "$LOG"
check "сторож: вывод владельца НЕ отменён, но о нём сообщено" 'С РАЗРЕШЕНИЕМ владельца' "$OUT"
if echo "$OUT" | grep -q 'ЧУЖОЙ ВЫВОД ОТМЕНЁН'; then bad "сторож отменил вывод самого владельца"; else good "отмены вывода владельца нет"; fi
DEST="$($WCLI getnewaddress "" bech32m 2>&1)"
OUT="$(node scripts/vault_withdraw.js finish --dir "$V" --to "$DEST" --mnemonic-file "$W/owner.txt" --yes 2>&1)"
check "finish раньше срока отвергнут ДО публикации" 'IMMATURE' "$OUT"
OUT="$(node scripts/vault_withdraw.js finish --dir "$V" --to "$(node -e "console.log(require('$V/bundle.json').vault.address)")" --mnemonic-file "$W/owner.txt" --yes 2>&1)"
check "finish на адрес самого сейфа отвергнут" 'VAULT_ADDRESS' "$OUT"

H="$($CLI getblockcount)"
{
  echo "# Завершить вывод можно после блока $((H + 145)) (сейчас $H; это около суток)."
  echo "cd $ROOT && node scripts/vault_withdraw.js status --dir $V"
  echo "cd $ROOT && node scripts/vault_withdraw.js finish --dir $V --to $DEST --mnemonic-file $W/owner.txt"
} > "$W/NEXT.txt"
say "завтра: команды завершения вывода записаны в $W/NEXT.txt"
[ "$BAD" = 0 ] && finish "ПЕРВЫЙ ДЕНЬ ПРОЙДЕН" 0 || finish "ЕСТЬ ПРОВАЛЫ" 1
