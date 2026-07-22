#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd "$(dirname "$0")/.." && pwd)
upload="${UPLOAD:-true}"

usage() {
  cat <<'EOF'
用法: ./scripts/build-apk.sh [--upload|--no-upload]

默认上传。上传时必须设置 APK_UPLOAD_DIR；可选 APK_DOWNLOAD_URL 用于显示下载地址。
EOF
}

while (($# > 0)); do
  case "$1" in
    --upload) upload=true ;;
    --no-upload) upload=false ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

case "$upload" in
  true|false) ;;
  *)
    echo "UPLOAD 必须是 true 或 false，当前为: $upload" >&2
    exit 2
    ;;
esac

resolve_path() {
  local path="$1"
  if [[ "$path" = /* ]]; then
    printf '%s\n' "$path"
  else
    printf '%s\n' "$project_dir/$path"
  fi
}

prod_apk=$(resolve_path "${QA_APK_PROD_DEBUG:-android/app/build/outputs/apk/prod/debug/app-prod-debug.apk}")
dev_apk=$(resolve_path "${QA_APK_DEV_DEBUG:-android/app/build/outputs/apk/dev/debug/app-dev-debug.apk}")

cd "$project_dir"

echo "1/5 安装依赖..."
npm install --include=dev

echo "2/5 构建 Web 资源..."
npx vite build

echo "3/5 同步到 Android..."
npx cap sync android

echo "4/5 构建 APK..."
(
  cd android
  ./gradlew assembleProdDebug assembleDevDebug
)

test -f "$prod_apk"
test -f "$dev_apk"

if [[ "$upload" == true ]]; then
  : "${APK_UPLOAD_DIR:?上传需要设置 APK_UPLOAD_DIR}"
  test -d "$APK_UPLOAD_DIR"

  timestamp=$(date +%m%d-%H%M%S)
  prod_name="beecodeai-${timestamp}-prod.apk"
  dev_name="beecodeai-${timestamp}-dev.apk"

  echo "5/5 上传 APK..."
  cp "$prod_apk" "$APK_UPLOAD_DIR/$prod_name"
  cp "$dev_apk" "$APK_UPLOAD_DIR/$dev_name"

  echo "上传完成:"
  echo "  正式包: $prod_name"
  echo "  测试包: $dev_name"
  if [[ -n "${APK_DOWNLOAD_URL:-}" ]]; then
    echo "下载地址: $APK_DOWNLOAD_URL"
  fi
else
  echo "跳过上传（--no-upload）"
  echo "正式包: $prod_apk"
  echo "测试包: $dev_apk"
fi
