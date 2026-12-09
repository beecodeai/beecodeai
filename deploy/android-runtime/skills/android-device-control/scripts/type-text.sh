#!/bin/sh
# 通过 App 的剪贴板通道输入任意文字（含中文），再发 KEYCODE_PASTE。
# 用法: type-text.sh '你好，世界'
# 可选: BEECODEAI_ANDROID_PACKAGE=<包名> 覆盖自动识别的包名。
#
# 所有 adb 调用都走 adb-device.sh：它只连 App 记录的当前设备。
# 接收器把写剪贴板结果写到 ~/.beecodeai/clipboard-result（ok/error）；Android 15 的
# am broadcast 没有 ordered/result 选项，脚本读这个文件判断，不依赖广播 result code。
# 脚本只负责写入 + 发粘贴键，是否真的插入由 Agent 用 vision 回读。
set -u

if [ "$#" -lt 1 ]; then
  echo "用法: $0 <文字>" >&2
  exit 2
fi

text=$1
if [ -z "$text" ]; then
  echo '文字为空' >&2
  exit 2
fi

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ADB_DEVICE="$SCRIPT_DIR/adb-device.sh"
RESULT_FILE="$HOME/.beecodeai/clipboard-result"

pkg=$(printenv BEECODEAI_ANDROID_PACKAGE 2>/dev/null || true)
if [ -z "$pkg" ]; then
  uid=$(id -u)
  packages=$(sh "$ADB_DEVICE" shell pm list packages -U 2>&1) || {
    printf '%s\n' "$packages" >&2
    exit 1
  }
  line=$(printf '%s\n' "$packages" | tr -d '\r' | grep " uid:$uid$" | head -n 1)
  pkg=$(printf '%s\n' "$line" | cut -d: -f2 | cut -d' ' -f1)
fi
if [ -z "$pkg" ]; then
  echo '找不到当前 App 的包名；请设置 BEECODEAI_ANDROID_PACKAGE' >&2
  exit 1
fi

rm -f "$RESULT_FILE"
b64=$(printf %s "$text" | base64 | tr -d '\n')
output=$(sh "$ADB_DEVICE" shell am broadcast \
  -a com.beecodeai.app.action.SET_CLIPBOARD \
  -p "$pkg" \
  --es b64 "$b64" 2>&1) || {
  printf '%s\n' "$output" >&2
  exit 1
}
case "$output" in
  *'Broadcast completed'*) ;;
  *)
    echo '剪贴板广播失败：' >&2
    printf '%s\n' "$output" >&2
    exit 1
    ;;
esac

sleep 0.5
result=$(tr -d '\r\n' < "$RESULT_FILE" 2>/dev/null || true)
case "$result" in
  ok*) ;;
  error*)
    echo "剪贴板写入失败：$result" >&2
    exit 1
    ;;
  *)
    echo '剪贴板写入未确认：App 没有返回结果（可能未运行或被系统限制）。' >&2
    exit 1
    ;;
esac

sh "$ADB_DEVICE" shell input keyevent 279
printf '剪贴板写入成功，已发送粘贴；请回读输入框确认。\n'
