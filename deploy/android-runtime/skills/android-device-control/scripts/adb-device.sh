#!/bin/sh
# 所有技能 adb 命令的统一入口：只连 App 记录的当前设备。
# App 的 AdbController 连上无线调试后把 target 写到 ~/.beecodeai/adb-target；
# 这里读它并加 -s，不猜 adb devices 的第一台，避免连到 adb server 里的其它设备。
# 连接断了只把事实和下一步告诉 Agent，由 Agent 提醒用户处理，不在这里自动重连。
set -u

target_file="$HOME/.beecodeai/adb-target"
if [ ! -s "$target_file" ]; then
  echo '设备控制未连接：App 还没有可用的 adb 目标。请提醒用户在手机上打开 App 的本机页，点「开启」设备控制后重试。' >&2
  exit 1
fi

serial=$(tr -d '\r\n' < "$target_file")
if [ -z "$serial" ]; then
  echo '设备控制未连接：App 的 adb 目标为空。请提醒用户在本机页重新开启设备控制后重试。' >&2
  exit 1
fi

adb -s "$serial" "$@"
status=$?
# 命令失败且目标已不在 adb 里 = 连接断了：报告事实和下一步，不自己重连。
if [ "$status" -ne 0 ]; then
  state=$(adb -s "$serial" get-state 2>&1 || true)
  case "$state" in
    device) ;;
    *)
      echo "设备控制已断开（${state:-未知}）。请提醒用户在手机上打开 App 的本机页，点「检测」或重新「开启」设备控制后重试。" >&2
      ;;
  esac
fi
exit "$status"
