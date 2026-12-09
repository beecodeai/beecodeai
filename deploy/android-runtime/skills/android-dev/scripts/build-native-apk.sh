#!/system/bin/sh
# 用 aapt2 + javac + d8 + apksigner 手工打一个原生 APK（不依赖 Gradle 和 SDK 管理器）。
# 用法：./build-native-apk.sh <工程目录>
#   工程目录需要：AndroidManifest.xml、src/ 下的 .java（或 .kt）、可选 res/
# 产出：<工程目录>/build/app-debug.apk
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PROJ=${1:?用法：build-native-apk.sh <工程目录>}
cd "$PROJ"
[ -f AndroidManifest.xml ] || { echo "缺少 AndroidManifest.xml：$PROJ" >&2; exit 2; }

# 环境（JDK 21、SDK、aapt2）由同目录的 env.sh 准备
. "$SCRIPT_DIR/env.sh"
ANDROID_JAR=${ANDROID_JAR:-$ANDROID_HOME/platforms/android-36/android.jar}
[ -f "$ANDROID_JAR" ] || {
  echo "找不到 android.jar：$ANDROID_JAR" >&2
  echo "先跑一次 build-capacitor-apk.sh 准备 SDK，或用 ANDROID_JAR=<路径> 指定" >&2
  exit 2
}

AAPT2=$(command -v aapt2)
JAVAC=$(command -v javac)
# d8 / apksigner 的 Termux 脚本里写死了假前缀的 jar 路径，glibc JVM 读不到；
# 直接用真实路径的 jar 调用（两个 jar 都是架构无关的 Java 程序）
JAR_DIR=${BEE_TERMUX_USER_PREFIX}/share/java
[ -f "$JAR_DIR/d8.jar" ] || JAR_DIR=$(dirname "$(dirname "$(command -v aapt2)")")/share/java
D8() { "$JAVA_HOME/bin/java" -cp "$JAR_DIR/d8.jar" com.android.tools.r8.D8 "$@"; }
APKSIGNER() { "$JAVA_HOME/bin/java" -jar "$JAR_DIR/apksigner.jar" "$@"; }

rm -rf build gen && mkdir -p build/dex gen

echo "== 1/6 编译资源"
RES_ARG=""
if [ -d res ]; then
  "$AAPT2" compile --dir res -o build/res.zip
  RES_ARG=build/res.zip
fi

echo "== 2/6 链接资源与清单"
# shellcheck disable=SC2086
"$AAPT2" link -o build/base.apk -I "$ANDROID_JAR" --manifest AndroidManifest.xml \
  --java gen --min-sdk-version 24 --target-sdk-version 35 $RES_ARG

echo "== 3/6 编译 Java/Kotlin"
find src gen -name '*.java' > build/sources.txt
"$JAVAC" -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d build/classes @build/sources.txt
if find src -name '*.kt' | grep -q .; then
  # Kotlin 源码：需要 pkg install kotlin
  # shellcheck disable=SC2046  # find 输出按空白分词，作为多个源文件参数
  kotlinc -classpath "$ANDROID_JAR:build/classes" -d build/classes $(find src -name '*.kt')
fi

echo "== 4/6 打 dex"
# shellcheck disable=SC2046  # find 输出按空白分词，作为多个 class 参数
D8 --lib "$ANDROID_JAR" --min-api 24 --output build/dex $(find build/classes -name '*.class')
cp build/dex/classes.dex build/classes.dex
cp build/base.apk build/unsigned.apk
( cd build && zip -q -u unsigned.apk classes.dex )

echo "== 5/6 生成调试签名"
if [ ! -f build/debug.jks ]; then
  keytool -genkeypair -keystore build/debug.jks -storepass android -keypass android \
    -alias androiddebugkey -dname "CN=Android Debug,O=Android,C=US" -keyalg RSA -keysize 2048 -validity 10000
fi

echo "== 6/6 签名"
APKSIGNER sign --ks build/debug.jks --ks-pass pass:android --key-pass pass:android \
  --min-sdk-version 24 --out build/app-debug.apk build/unsigned.apk
APKSIGNER verify build/app-debug.apk
ls -l build/app-debug.apk
