#!/usr/bin/env bash
set -euo pipefail

webapp_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_dir=$(cd "$webapp_dir/.." && pwd)
build_info="$repo_dir/dist/build-info.json"

: "${APK_UPLOAD_DIR:?上传需要设置 APK_UPLOAD_DIR}"
test -d "$APK_UPLOAD_DIR"
test -f "$build_info"

build_id=$(node -e '
  const { readFileSync } = require("node:fs")
  const value = JSON.parse(readFileSync(process.argv[1], "utf8")).buildId
  if (typeof value !== "string") process.exit(1)
  process.stdout.write(value)
' "$build_info")

prod_name="beecodeai-app-${build_id}-prod-debug.apk"
dev_name="beecodeai-app-${build_id}-dev-debug.apk"
prod_apk="$repo_dir/dist/app/$prod_name"
dev_apk="$repo_dir/dist/app/$dev_name"

test -f "$prod_apk"
test -f "$dev_apk"
cp "$prod_apk" "$APK_UPLOAD_DIR/$prod_name"
cp "$dev_apk" "$APK_UPLOAD_DIR/$dev_name"

echo "上传完成:"
echo "  正式包: $prod_name"
echo "  测试包: $dev_name"
if [[ -n "${APK_DOWNLOAD_URL:-}" ]]; then
  echo "下载地址: $APK_DOWNLOAD_URL"
fi
