#!/usr/bin/env bash
# 组装双进程原型 APK：:server（前台服务 + Server VM）与 :db（PGlite + HTTP 桥）。
#
# 需要:
#   ANDROID_NDK_ROOT  r27c
#   BUN_LIB           含 libbun.so 的目录（deploy/libbun/build.sh 产物）
#   APP_SRC           Server bundle 目录（bin/server.js、node_modules/、drizzle/）
#   SEED_DIR          js/seed.mjs 产出的已迁移 PGlite 数据目录
#
# app 树打进 assets/app.zip（单条目），Java 首次启动解到 files/app；运行时数据
# （pgdata/logs/runtime/backups/artifacts/attachments）不会被新版本覆盖。
set -euo pipefail
cd "$(dirname "$0")"

: "${ANDROID_NDK_ROOT:?set ANDROID_NDK_ROOT (r27c)}"
: "${BUN_LIB:?set BUN_LIB to the dir containing libbun.so}"
: "${APP_SRC:?set APP_SRC to the server bundle dir}"
: "${SEED_DIR:?set SEED_DIR to a seeded pgdata dir}"
SDK="${ANDROID_HOME:-$HOME/opt/android-sdk}"
BT="$SDK/build-tools/35.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"
CC="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android28-clang"
SYSROOT="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/sysroot"
BUILD_ID="${BUILD_ID:-$(date +%Y%m%d%H%M%S)}"
OUT=out

rm -rf "$OUT" classes stage assets
mkdir -p "$OUT/lib/arm64-v8a" "$OUT/dex" classes assets
mkdir -p stage/app/bin stage/app/node_modules/pg stage/app/runtime stage/app/logs

cp ../js/dbbridge.js ../js/server-main.js stage/app/bin/
cp "$APP_SRC/bin/server.js" stage/app/bin/
cp -R "$APP_SRC/node_modules/." stage/app/node_modules/
cp -R "$APP_SRC/drizzle" stage/app/drizzle
cp ../js/pg-http.js stage/app/node_modules/pg/index.js
printf '{"name":"pg","version":"8.0.0-http","main":"index.js"}\n' > stage/app/node_modules/pg/package.json
mkdir -p stage/app/seed
cp -R "$SEED_DIR" stage/app/seed/pgdata

( cd stage && zip -q -r ../assets/app.zip app )
printf '%s' "$BUILD_ID" > assets/app.version

javac -source 8 -target 8 -classpath "$PLATFORM" -d classes java/com/beecodeai/prodcore/*.java

"$CC" -shared -fPIC -O2 -o "$OUT/lib/arm64-v8a/libcorehost.so" \
  -I"$SYSROOT/usr/include" \
  -Wl,-soname,libcorehost.so \
  jni/nativehost.c -L"$BUN_LIB" -lbun -llog -landroid

cp "$BUN_LIB/libbun.so" "$OUT/lib/arm64-v8a/libbun.so"

"$BT/d8" --min-api 28 --output "$OUT/dex" $(find classes -name '*.class')

"$BT/aapt2" link -o "$OUT/base.apk" -I "$PLATFORM" \
  --manifest AndroidManifest.xml --min-sdk-version 28 --target-sdk-version 34 \
  -A assets

( cd "$OUT/dex" && zip -q ../base.apk classes.dex )
( cd "$OUT" && zip -q -0 -r base.apk lib )

"$BT/zipalign" -f -P 16 4 "$OUT/base.apk" "$OUT/aligned.apk"

if [ ! -f debug.keystore ]; then
  keytool -genkeypair -keystore debug.keystore -alias d -storepass android \
    -keypass android -dname "CN=prodcore" -keyalg RSA -validity 10000 >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks debug.keystore --ks-pass pass:android --key-pass pass:android \
  --out "$OUT/prodcore.apk" "$OUT/aligned.apk"

ls -la "$OUT/prodcore.apk"
unzip -l "$OUT/prodcore.apk" | tail -8
