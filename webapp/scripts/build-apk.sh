#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "1/4 安装依赖..."
npm install --include=dev

echo "2/4 构建 Web 资源..."
npx vite build

echo "3/4 同步到 Android..."
npx cap sync android

echo "4/4 构建 APK..."
cd android
./gradlew assembleProdDebug assembleDevDebug

echo ""
echo "完成! APK 输出路径:"
echo "  正式包: android/app/build/outputs/apk/prod/debug/app-prod-debug.apk"
echo "  测试包: android/app/build/outputs/apk/dev/debug/app-dev-debug.apk"
