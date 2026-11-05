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

# 统一构建的客户端产物在 build/app/（dist/app/ 是模块内排查路径的输出）。
apk="$repo_dir/build/app/beecodeai-app-android.apk"
name="beecodeai-app-${build_id}.apk"

test -f "$apk"
cp "$apk" "$APK_UPLOAD_DIR/$name"

echo "上传完成: $name"
if [[ -n "${APK_DOWNLOAD_URL:-}" ]]; then
  echo "下载地址: $APK_DOWNLOAD_URL"
fi
