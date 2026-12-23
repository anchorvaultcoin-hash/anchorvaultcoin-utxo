#!/usr/bin/env bash
# Сборка APK: mobile/build_apk.sh main|test <имя файла>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; M="$ROOT/.android-work/mob"; W="$ROOT/.android-work"
MODE="$1"; OUT="$2"
node "$ROOT/mobile/build.js" >/dev/null
# Нативный код Android хранится в этом репозитории (mobile/android-src) и перед каждой
# сборкой кладётся в рабочую копию проекта Capacitor: источник правды один.
(cd "$ROOT/mobile/android-src" && find . -type f ! -name README.md) | while read -r f; do mkdir -p "$M/android/$(dirname "$f")"; cp "$ROOT/mobile/android-src/$f" "$M/android/$f"; done
if [ "$MODE" = test ]; then node "$ROOT/mobile/make_page.js" "$M/www" --test >/dev/null; else node "$ROOT/mobile/make_page.js" "$M/www" >/dev/null; fi
node -e "const s=require('fs').readFileSync('$M/www/pulse.html','utf8');let b=0;[...s.matchAll(/<script>([\s\S]*?)<\/script>/g)].forEach((x,i)=>{try{new Function(x[1])}catch(e){b++;console.log('script',i,e.message)}});if(b)process.exit(1)"
node --check "$M/www/vault_bridge.js"
cp "$M/www/pulse.html" "$M/www/vault_mobile.js" "$M/www/vault_bridge.js" "$M/www/setup_signer_worker.js" "$M/www/ethers.min.js" "$M/www/walletconnect-provider.min.js" "$M/www/jsqr.min.js" "$M/android/app/src/main/assets/public/"
G="$M/android/app/build.gradle"; STR="$M/android/app/src/main/res/values/strings.xml"
cp "$G" "$TMPDIR/bg.keep"; cp "$STR" "$TMPDIR/st.keep"
restore() { cp "$TMPDIR/bg.keep" "$G"; cp "$TMPDIR/st.keep" "$STR"; }
trap restore EXIT
if [ "$MODE" = test ]; then
  sed -i 's/applicationId "com.anchorvaultcoin.wallet"/applicationId "com.anchorvaultcoin.wallet.test"/' "$G"
  sed -i 's#<string name="app_name">AnchorVaultCoin</string>#<string name="app_name">AVC Test</string>#' "$STR"
fi
# Бережная сборка: 1 поток, каждый процесс Java ≤ 1 ГБ, низкий приоритет, без фонового Gradle.
# Сторож памяти: свободной памяти меньше 3 ГБ — сборка останавливается (16 ГБ однажды не хватило).
(cd "$M/android" && GRADLE_USER_HOME="$W/gradle-home" ANDROID_USER_HOME="$W/android-home" \
  JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=$TMPDIR -Xmx1g -XX:MaxMetaspaceSize=384m" \
  setsid nice -n 19 ionice -c3 ./gradlew --offline -q --no-daemon --max-workers=1 \
    -Dorg.gradle.jvmargs="-Xmx1g -XX:MaxMetaspaceSize=384m" -Pkotlin.compiler.execution.strategy=in-process \
    assembleShipping > "$TMPDIR/gradle.log" 2>&1 & echo $! > "$TMPDIR/gradle.pid"; wait $!) &
BUILD=$!
while kill -0 $BUILD 2>/dev/null; do
  AVAIL=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
  if [ "$AVAIL" -lt 3000 ]; then
    echo "СТОП: свободной памяти ${AVAIL} МБ — сборка остановлена" >&2
    G=$(cat "$TMPDIR/gradle.pid" 2>/dev/null); [ -n "$G" ] && kill -TERM -- -"$G" 2>/dev/null; pkill -f GradleWrapperMain 2>/dev/null; pkill -f GradleDaemon 2>/dev/null
    exit 9
  fi
  sleep 2
done
wait $BUILD || { echo "сборка не удалась:"; grep -iv "Picked up\|warning\|^Note" "$TMPDIR/gradle.log" | tail -20; exit 1; }
cp "$M/android/app/build/outputs/apk/shipping/app-shipping.apk" "$ROOT/$OUT"
echo "готово: $OUT ($(stat -c %s "$ROOT/$OUT") байт)"
