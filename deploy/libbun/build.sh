#!/usr/bin/env bash
# 构建 Android arm64 的 libbun.so（Bun 1.4.5 + embed 补丁）。
#
# 这是「运行时可复现」的唯一入口：补丁、Bun commit、LLVM/NDK/Zig/Rust 版本都在
# toolchain.lock.json 里钉死；产物再走 verify.mjs 校验。APK 打包只消费这里产出的
# libbun.so.zst + sha256，不在打包时重编 Bun。
#
# 用法:
#   BUN_TOOLCHAIN_LLVM=<LLVM-23.1.7 解包目录> \
#   ANDROID_NDK_ROOT=<android-ndk-r27c> \
#   bash deploy/libbun/build.sh
#
# 可选环境变量:
#   BUN_SRC     已 checkout 的 Bun 源码目录（默认 .work/bun，不存在则按 tag 克隆）
#   OUT         产物目录（默认 deploy/libbun/dist）
#   JOBS        并行度（默认 8）
#   BUN/BUN_TAG/BUN_COMMIT/RUSTUP_TOOLCHAIN/ZIG 见 toolchain.lock.json
#
# 只支持 Linux x86_64 宿主：补丁只在这个宿主上验证过；Android 目标本身强制 -fPIC，
# 这是能链出 .so 的前提（Linux glibc 目标不行）。
set -euo pipefail
cd "$(dirname "$0")"

REPO_ROOT=$(cd ../.. && pwd)
OUT=${OUT:-$PWD/dist}
BUN_SRC=${BUN_SRC:-$PWD/.work/bun}
BUN_TAG=${BUN_TAG:-bun-v1.4.5}
BUN_COMMIT=${BUN_COMMIT:-a7733435cf40429e3b35c36072769df2052b80f1}
RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-nightly-2026-09-15}
JOBS=${JOBS:-8}
BUN=${BUN:-$(command -v bun || true)}
ZIG=${ZIG:-$(command -v zig || true)}

die() { echo "错误：$*" >&2; exit 2; }
[ -n "${BUN_TOOLCHAIN_LLVM:-}" ] || die "缺少 BUN_TOOLCHAIN_LLVM（LLVM 23.1.7 解包目录）"
[ -n "${ANDROID_NDK_ROOT:-}" ] || die "缺少 ANDROID_NDK_ROOT（Android NDK r27c）"
[ -n "$BUN" ] || die "PATH 里没有 bun"
[ -n "$ZIG" ] || die "PATH 里没有 zig"
[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || die "只在 Linux x86_64 构建（当前 $(uname -s)-$(uname -m)）"
[ -x "$BUN_TOOLCHAIN_LLVM/bin/clang" ] || die "${BUN_TOOLCHAIN_LLVM}/bin/clang 不存在"

if [ ! -d "$BUN_SRC/.git" ]; then
  echo "克隆 Bun ${BUN_TAG} 到 $BUN_SRC"
  mkdir -p "$(dirname "$BUN_SRC")"
  git clone --depth 1 --branch "$BUN_TAG" https://github.com/oven-sh/bun "$BUN_SRC"
fi
actual=$(git -C "$BUN_SRC" rev-parse HEAD)
[ "$actual" = "$BUN_COMMIT" ] || die "Bun 源码 commit 不匹配：$actual != $BUN_COMMIT"

if git -C "$BUN_SRC" apply --check libbun-embed.patch 2>/dev/null; then
  git -C "$BUN_SRC" apply libbun-embed.patch
  echo "已应用 libbun-embed.patch"
elif git -C "$BUN_SRC" apply --check -R libbun-embed.patch 2>/dev/null; then
  echo "补丁已应用，跳过"
else
  die "补丁既不能应用也不能回滚：$BUN_SRC 不是 lock 状态，换一个干净 checkout"
fi

(
  cd "$BUN_SRC"
  PATH="$(dirname "$ZIG"):$PATH" \
  BUN_TOOLCHAIN_LLVM="$BUN_TOOLCHAIN_LLVM" \
  ANDROID_NDK_ROOT="$ANDROID_NDK_ROOT" \
  RUSTUP_TOOLCHAIN="$RUSTUP_TOOLCHAIN" \
    "$BUN" scripts/build.ts --os=linux --abi=android --arch=aarch64 --profile=release \
      --buildSharedLib=on --target=libbun -j"$JOBS"
)

SO="$BUN_SRC/build/release/libbun.so"
[ -f "$SO" ] || die "构建结束但 $SO 不存在"
STRIP="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
[ -x "$STRIP" ] || die "找不到 $STRIP"

mkdir -p "$OUT"
cp "$SO" "$OUT/libbun.so"
"$STRIP" --strip-unneeded "$OUT/libbun.so"
sha256sum "$OUT/libbun.so" | awk '{print $1}' > "$OUT/libbun.so.sha256"
ZSTD=${ZSTD:-$(command -v zstd || true)}
if [ -n "$ZSTD" ]; then
  "$ZSTD" -19 -T0 -f "$OUT/libbun.so" -o "$OUT/libbun.so.zst"
  sha256sum "$OUT/libbun.so.zst" | awk '{print $1}' > "$OUT/libbun.so.zst.sha256"
fi

LLVM_READELF="$BUN_TOOLCHAIN_LLVM/bin/llvm-readelf" \
  "$BUN" "$REPO_ROOT/deploy/libbun/verify.mjs" "$OUT/libbun.so"

echo
echo "构建完成：$OUT/libbun.so"
ls -l "$OUT"
