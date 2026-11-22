#!/bin/sh
# 所有技能 adb 命令的统一入口：只连 App 记录的当前设备。
# App 的 AdbController 连上无线调试后把 target 写到 ~/.beecodeai/adb-target；
# 这里读它并加 -s，不猜 adb devices 的第一台，避免连到 adb server 里的其它设备。
set -u

target_file="$HOME/.beecodeai/adb-target"
if [ ! -s "$target_file" ]; then
  echo '设备控制未连接：App 还没有可用的 adb 目标。先在本机页开启设备控制。' >&2
  exit 1
fi

serial=$(tr -d '\r\n' < "$target_file")
if [ -z "$serial" ]; then
  echo '设备控制未连接：App 的 adb 目标为空。' >&2
  exit 1
fi

exec adb -s "$serial" "$@"
