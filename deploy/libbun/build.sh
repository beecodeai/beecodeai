#!/usr/bin/env bash
# 构建 Android arm64 的 libbun 三件产物（Bun 1.4.5 + embed 补丁 + shebang 补丁）。
#
# 这是「运行时可复现」的唯一入口：补丁、Bun commit、LLVM/NDK/Zig/Rust 版本都在
# toolchain.lock.json 里钉死；产物再走 verify.mjs 校验。APK 打包只消费这里产出的
# 三件 + MANIFEST.json，不在打包时重编 Bun，也不在打包机上跑 cargo。
#
# 产物（同一 buildId 一组）：
#   libbun.so(+.zst)  Bun 运行时本体，装到 <runtime>/usr/lib/libbun.so
#   bun               CLI launcher，装到 <runtime>/usr/bin/bun（替代 Termux bun）
#   libbunhost.so     ART 宿主（JNI），装到 <runtime>/usr/lib/libbunhost.so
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

# 补丁按顺序应用：embed（C ABI 导出）在前，shebang 重写（spawn 处改写解释器）在后。
#
# 幂等判断不用 git apply --check -R：两个补丁都改 src/jsc/bindings/bun-spawn.cpp，
# 后一个应用之后前一个就再也「反向检查」不通过，会把已应用误判成坏状态。改用补丁各自
# 引入的符号做标记，并把「只应用了一部分」当成真实错误报出来（那种树不能用来构建）。
PATCHES=(libbun-embed.patch libbun-shebang.patch)
has_marker() { grep -rq "$1" "$BUN_SRC/src" 2>/dev/null; }
embed_applied=no; shebang_applied=no
has_marker bun_embed_run && embed_applied=yes
has_marker bunRewriteShebangForPrefix && shebang_applied=yes

if [ "$embed_applied" = yes ] && [ "$shebang_applied" = yes ]; then
  echo "补丁已全部应用，跳过"
elif [ "$embed_applied" = no ] && [ "$shebang_applied" = no ]; then
  for patch in "${PATCHES[@]}"; do
    git -C "$BUN_SRC" apply "$patch" || die "应用 $patch 失败（$BUN_SRC 不是 lock 状态，换一个干净 checkout）"
    echo "已应用 $patch"
  done
else
  die "补丁状态不一致（$BUN_SRC 只应用了一部分：embed=$embed_applied shebang=$shebang_applied），换一个干净 checkout"
fi

(
  cd "$BUN_SRC"
  PATH="$(dirname "$ZIG"):$PATH" \
  BUN_TOOLCHAIN_LLVM="$BUN_TOOLCHAIN_LLVM" \
  ANDROID_NDK_ROOT="$ANDROID_NDK_ROOT" \
  RUSTUP_TOOLCHAIN="$RUSTUP_TOOLCHAIN" \
    "$BUN" scripts/build.ts --os=linux --abi=android --arch=aarch64 --profile=release \
      --buildSharedLib=on --target=libbun --canary=false -j"$JOBS"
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

# ---- embed crate：bun launcher + libbunhost.so（ART 宿主）----
# 与 deploy/meilisearch-android/embed 同一条构建方式：NDK clang 链接 + 16KB 页对齐，
# 产物直接进同一分发目录，install.mjs 一次装三件。
CARGO=${CARGO:-$(command -v cargo || true)}
[ -n "$CARGO" ] || die "PATH 里没有 cargo（rustup $RUSTUP_TOOLCHAIN）"
TARGET=aarch64-linux-android
NDK_BIN="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin"
CROSS_CC="$NDK_BIN/aarch64-linux-android28-clang"
[ -x "$CROSS_CC" ] || die "找不到 $CROSS_CC"
CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$PWD/.work/cargo-target}

echo "构建 embed crate（launcher + libbunhost.so）"
(
  cd embed
  CC_aarch64_linux_android="$CROSS_CC" \
  CXX_aarch64_linux_android="${CROSS_CC}++" \
  AR_aarch64_linux_android="$NDK_BIN/llvm-ar" \
  CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$CROSS_CC" \
  RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384" \
  CARGO_TARGET_DIR="$CARGO_TARGET_DIR" \
    "$CARGO" "+$RUSTUP_TOOLCHAIN" build --release --offline --locked --target "$TARGET"
)
CRATE_OUT="$CARGO_TARGET_DIR/$TARGET/release"
cp "$CRATE_OUT/bun" "$OUT/bun"
cp "$CRATE_OUT/libbunhost.so" "$OUT/libbunhost.so"
"$STRIP" --strip-unneeded "$OUT/bun" "$OUT/libbunhost.so"
chmod 0755 "$OUT/bun"
chmod 0644 "$OUT/libbunhost.so"

LLVM_READELF="$BUN_TOOLCHAIN_LLVM/bin/llvm-readelf" \
  "$BUN" "$REPO_ROOT/deploy/libbun/verify.mjs" --host "$OUT/libbunhost.so" "$OUT/libbun.so"

# buildId 覆盖「决定二进制的全部输入」：补丁集、embed crate 源码与锁、toolchain 口径、canary 开关。
# 同样的输入得到同样的 buildId，打包机只按 buildId + sha256 复用，不重编。
BUILD_ID=$( {
  cat toolchain.lock.json
  cat "${PATCHES[@]}"
  cat embed/Cargo.toml embed/Cargo.lock
  find embed/src -type f -name '*.rs' | sort | xargs cat
  echo "canary=false target=$TARGET"
} | sha256sum | awk '{print substr($1,1,12)}' )

RUSTC_VERSION=$("$CARGO" "+$RUSTUP_TOOLCHAIN" --version)
"$BUN" "$REPO_ROOT/deploy/libbun/manifest.mjs" \
  --out "$OUT" --build-id "$BUILD_ID" --bun-commit "$BUN_COMMIT" --rustc "$RUSTC_VERSION"

echo
echo "构建完成：$OUT（buildId $BUILD_ID）"
ls -l "$OUT"
