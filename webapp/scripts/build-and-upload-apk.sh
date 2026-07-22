#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd "$(dirname "$0")/.." && pwd)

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

"$project_dir/scripts/build-apk.sh"

test -f "$prod_apk"
test -f "$dev_apk"
: "${APK_UPLOAD_DIR:?上传需要设置 APK_UPLOAD_DIR}"
test -d "$APK_UPLOAD_DIR"

timestamp=$(date +%m%d-%H%M%S)
prod_name="beecodeai-${timestamp}-prod.apk"
dev_name="beecodeai-${timestamp}-dev.apk"

echo "上传 APK..."
cp "$prod_apk" "$APK_UPLOAD_DIR/$prod_name"
cp "$dev_apk" "$APK_UPLOAD_DIR/$dev_name"

echo "上传完成:"
echo "  正式包: $prod_name"
echo "  测试包: $dev_name"
if [[ -n "${APK_DOWNLOAD_URL:-}" ]]; then
  echo "下载地址: $APK_DOWNLOAD_URL"
fi
