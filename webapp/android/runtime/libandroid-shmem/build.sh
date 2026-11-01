#!/usr/bin/env bash
# 构建 Android aarch64 的 SysV 共享内存适配层（替换 Termux 的 libandroid-shmem.so）。
#
# Android 内核可能没有 CONFIG_SYSVIPC；PostgreSQL 的主共享段依赖 shmget/shmctl/shmat/shmdt。
# Termux 的 PostgreSQL 二进制被 patch 成直接调用 libandroid_shm*（见 readelf UND 符号），
# 所以这里导出同名 libandroid_shm* 包装，作为 libandroid-shmem.so 提供。
#
# 必须用 -Wl,-z,max-page-size=16384：Android 15 的 16KB page 设备无法加载 4KB 对齐的 .so。
set -euo pipefail

cd "$(dirname "$0")"
NDK="${ANDROID_NDK_HOME:-${ANDROID_HOME:-$HOME/opt/android-sdk}/ndk/27.1.12297006}"
CC="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android28-clang"
if [ ! -x "$CC" ]; then
  echo "NDK clang not found: $CC" >&2
  exit 1
fi

"$CC" -shared -fPIC -O2 -Wall -Wextra -Wl,-z,max-page-size=16384 -o libandroid-shmem.so sysvshm.c

aligns=$(readelf -lW libandroid-shmem.so | awk '/LOAD/ {print $NF}' | sort -u)
echo "LOAD align: $aligns"
if [ "$aligns" != "0x4000" ]; then
  echo "expected 16KB page alignment (0x4000)" >&2
  exit 1
fi
ls -l libandroid-shmem.so
