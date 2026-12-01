#!/system/bin/sh
# 构建 beecodeai 的 Capacitor 安卓客户端（在仓库根目录执行）。
#
# 用法（直接执行，不要用 Termux 的 sh/bash 起，见下面 BEE_CORE_BASH 处的说明）：
#   ./build-capacitor-apk.sh --deployment t45353            # 前端 + 原生
#   ./build-capacitor-apk.sh --deployment t45353 --skip-web # 只跑原生（前端 dist 已就绪）
#
# --deployment 是包名后缀（applicationId = com.beecodeai.app.<代号>），必填：
# 代号同时决定装到手机上会不会和已有包签名冲突，不能靠默认值猜。
#
# 产出：webapp/android/app/build/outputs/apk/standard/debug/app-standard-debug.apk
set -eu

# 统一在运行时核心 bash 里跑：Termux 的 bash/sh 会把 HOME、PREFIX 改写成 /data/data/com.termux/files/...
# （bionic 程序的假前缀），而 glibc 程序（JDK）用的是真实路径，两边混用就会报「required file not found」。
CORE=$(cd "$(dirname "$(command -v linux-run)")/.." && pwd)   # 运行时核心前缀
if [ -z "${BEE_CORE_BASH:-}" ]; then
  # Termux 的 bash 启动时会把 HOME 改成 /data/data/com.termux/files/home（bionic 假前缀）。
  # glibc 程序（JDK）只认真实路径，所以这里换回真实 HOME，再交给核心 bash。
  export BEE_CORE_BASH=1
  export HOME="$(cd "$CORE/../.." && pwd)/data/home"
  exec "$CORE/bin/bash" "$0" "$@"
fi

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
DEPLOYMENT=
SKIP_WEB=0
while [ $# -gt 0 ]; do
  case "$1" in
    --deployment) DEPLOYMENT=$2; shift 2 ;;
    --skip-web) SKIP_WEB=1; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
[ -n "$DEPLOYMENT" ] || { echo "缺少 --deployment <代号>（如 t45353）：它是包名后缀，必填。" >&2; exit 2; }

REPO=$(pwd)
[ -d "$REPO/webapp/android" ] || { echo "当前目录不是仓库根目录（找不到 webapp/android）：$REPO" >&2; exit 2; }

. "$SCRIPT_DIR/env.sh"

BUILD_ID=${BEECODEAI_BUILD_ID:-$(date -u +%Y%m%d%H%M%S)-$(date +%s | sha256sum | cut -c1-12)}
CACHE=${ANDROID_CACHE:-$HOME/.cache/beecodeai/android-build}
mkdir -p "$CACHE/tmpdir"

say() { printf '%s\n' "$*"; }

if [ "$SKIP_WEB" = 0 ]; then
  say "== 构建前端（tsc + vite，约 60 秒）=="
  # 手机上没有 /usr/bin/env，node_modules/.bin 里的工具都是 "#!/usr/bin/env node"，
  # 走 npm run（sh 直接 exec）会报 "tsc: not found"；用 node 显式启动即可。
  ( cd "$REPO/webapp" && node node_modules/.bin/tsc -b && node node_modules/.bin/vite build )
fi
say "== cap sync android =="
( cd "$REPO/webapp" && node node_modules/.bin/cap sync android )

say "== assembleStandardDebug（首次会下载 Gradle/AGP/androidx）=="
cd "$REPO/webapp/android"
# gradlew 必须用 bash 跑：/system/bin/sh（mksh）会把带引号的 -Xmx64m 原样传出去，
# java 报「找不到主类 "-Xmx64m"」。
# -Djava.io.tmpdir：JVM 在 Linux 上默认把临时目录写死成 /tmp，而 /tmp 在手机上不可写；
# 不指定时 AGP 的压缩/合并资源 worker 会报 /tmp/xxxx.tmp。
BEECODEAI_BUILD_ID="$BUILD_ID" \
  ANDROID_USER_HOME="$HOME/.android-user" \
  GRADLE_USER_HOME="$HOME/.gradle-home" \
  "$CORE/bin/bash" gradlew --no-daemon \
  -Dorg.gradle.jvmargs="-Xmx1536m -Djava.io.tmpdir=$CACHE/tmpdir" \
  -PbeecodeaiDeployment="$DEPLOYMENT" \
  -Porg.gradle.java.installations.paths="$JAVA_HOME" \
  -Pandroid.aapt2FromMavenOverride="$AAPT2_MANIFEST_OVERRIDE" \
  assembleStandardDebug

say "== 产物 =="
ls -l "$REPO/webapp/android/app/build/outputs/apk/standard/debug/app-standard-debug.apk"
