#!/bin/sh
# 安卓开发环境：准备 JDK 21（glibc）与 Android SDK，并导出 PATH / JAVA_HOME / ANDROID_HOME。
# 被 build-native-apk.sh / build-capacitor-apk.sh 引用（. 方式），也可以单独 source 进交互 shell。
#
# 首次执行会下载约 350MB（JDK 210MB + platform 66MB + build-tools 64MB）；之后复用。

CORE=$(cd "$(dirname "$(command -v linux-run)")/.." && pwd)   # 运行时核心前缀
export CORE
# Termux 的 shell 会把 HOME 改成 /data/data/com.termux/files/home（bionic 假前缀），
# glibc 程序只认真实路径；这里统一换回真实 HOME。
case "$HOME" in
  /data/data/com.termux/files/*) HOME="$(cd "$CORE/../.." && pwd)/data/home" ;;
esac
export HOME
CACHE=${ANDROID_CACHE:-$HOME/.cache/beecodeai/android-build}
SDK=$CACHE/sdk
JDK=$CACHE/jdk21
mkdir -p "$CACHE" "$HOME/.android-user"

USER_BIN=${BEE_TERMUX_USER_PREFIX:-/data/data/com.termux/files/usr}/bin

# 1) JDK 21：官方 Zulu glibc 版（JIT 可用；Termux 的 bionic JDK 只能 -Xint，慢一倍）。
#    glibc 程序在本运行时里直接按路径执行即可，不需要包装脚本。
if [ ! -x "$JDK/bin/java" ]; then
  echo "== 下载 JDK 21（Zulu linux-aarch64）==" >&2
  curl -sSL --max-time 900 -o "$CACHE/zulu21.tar.gz" \
    https://cdn.azul.com/zulu/bin/zulu21.54.201-ca-jdk21.0.13.1-linux_aarch64.tar.gz
  tar xzf "$CACHE/zulu21.tar.gz" -C "$CACHE"
  mv "$CACHE"/zulu21*-linux_aarch64 "$JDK"
fi

# 2) Android SDK：platform-36 + build-tools 35.0.0（AGP 8.13 要 35.0.0）+ licenses
if [ ! -f "$SDK/platforms/android-36/android.jar" ]; then
  echo "== 下载 platform-36 ==" >&2
  curl -sSL --max-time 600 -o "$CACHE/platform-36.zip" \
    https://dl.google.com/android/repository/platform-36_r02.zip
  mkdir -p "$SDK/platforms"
  unzip -q -o "$CACHE/platform-36.zip" -d "$SDK/platforms"
fi
if [ ! -f "$SDK/build-tools/35.0.0/core-lambda-stubs.jar" ]; then
  echo "== 下载 build-tools 35.0.0 ==" >&2
  curl -sSL --max-time 600 -o "$CACHE/bt35.zip" \
    https://dl.google.com/android/repository/build-tools_r35_linux.zip
  unzip -q -o "$CACHE/bt35.zip" -d "$CACHE/bt"
  mkdir -p "$SDK/build-tools"
  cp -r "$CACHE"/bt/android-* "$SDK/build-tools/35.0.0"
  rm -rf "$CACHE/bt"
fi
# build-tools 的原生二进制是 x86_64；aapt2 换成 Termux 的 arm64 版（AGP 用 aapt2FromMavenOverride 调它）
AAPT2_SRC=$USER_BIN/aapt2
cp "$AAPT2_SRC" "$SDK/build-tools/35.0.0/aapt2"
mkdir -p "$SDK/licenses"
printf '24333f8a63b6825ea9c5514f83c2829b004d1fee\n' > "$SDK/licenses/android-sdk-license"
printf '84831b9409646a918e30573bab4c9c91346d8abd\n' > "$SDK/licenses/android-sdk-preview-license"

# 3) 导出给构建用
# Gradle 的用户目录：放缓存，避免每次去 services.gradle.org 重新拉发行包
export GRADLE_USER_HOME=${GRADLE_USER_HOME:-$HOME/.gradle-home}
export ANDROID_HOME=$SDK
export ANDROID_SDK_ROOT=$SDK
export JAVA_HOME=$JDK
export PATH="$JAVA_HOME/bin:$USER_BIN:$PATH"
export AAPT2_MANIFEST_OVERRIDE=$SDK/build-tools/35.0.0/aapt2
