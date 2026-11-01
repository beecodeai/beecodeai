#!/bin/sh
# NDK 的 clang 不带 libgcc（编译器运行时是 compiler-rt），但上游有些 crate 的链接参数仍带
# -lgcc。这里把 NDK 的 clang 包一层，补一个空 libgcc.a 的 -L 目录；真要符号缺失，会在链接
# 阶段报出来，不会静默成功。
#
# 两个变量由 build.mjs 设置，不直接手跑。
set -e
: "${MEILI_ANDROID_CLANG:?android-link.sh 需要 MEILI_ANDROID_CLANG（由 build.mjs 设置）}"
: "${MEILI_ANDROID_LIBGCC_STUB:?android-link.sh 需要 MEILI_ANDROID_LIBGCC_STUB（由 build.mjs 设置）}"
exec "$MEILI_ANDROID_CLANG" -L"$MEILI_ANDROID_LIBGCC_STUB" "$@"
