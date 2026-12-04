#!/bin/sh
# 所有技能 adb 命令的统一入口：只连 App 记录的当前设备。
# App 的 AdbController 连上无线调试后把 target 写到 ~/.beecodeai/adb-target；
# 这里读它并加 -s，不猜 adb devices 的第一台，避免连到 adb server 里的其它设备。
# 连接断了只把事实和下一步告诉 Agent，由 Agent 提醒用户处理，不在这里自动重连。
#
# 虚拟屏幕：点按/滑动/输入/截图/启动 Activity 默认落在第二块屏幕，由这里取 displayId
# 并注入 -d / --display；没屏退出 8，被别的会话占用退出 2。加 --physical 直接操作物理屏。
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

physical=0
if [ "${1:-}" = "--physical" ]; then
  physical=1
  shift
fi

# 本会话的 holder，和控制面同一套：BEECODEAI_SESSION_CONTEXT 的 agentId/taskId。
session_holder() {
  ctx="${BEECODEAI_SESSION_CONTEXT:-}"
  [ -n "$ctx" ] || return 1
  encoded=$(printf '%s' "$ctx" | tr '_-' '/+')
  case $(( ${#encoded} % 4 )) in
    2) encoded="$encoded==" ;;
    3) encoded="$encoded=" ;;
  esac
  payload=$(printf '%s' "$encoded" | base64 -d 2>/dev/null) || return 1
  agent=$(printf '%s' "$payload" | sed -n 's/.*"agentId"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  task=$(printf '%s' "$payload" | sed -n 's/.*"taskId"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  [ -n "$agent" ] && [ -n "$task" ] || return 1
  printf 'agent-%s/task-%s' "$agent" "$task"
}

display_id=""
if [ "$physical" -eq 0 ] && [ "${1:-}" = "shell" ]; then
  kind=""
  case "${2:-}" in
    input|screencap) kind="${2}" ;;
    am) [ "${3:-}" = "start" ] && kind="am start" ;;
  esac
  if [ -n "$kind" ]; then
    if ! command -v screen >/dev/null 2>&1; then
      echo '找不到 screen 命令：本机服务没有安装完整，请用户重启本机服务后重试。' >&2
      exit 4
    fi
    state=$(screen display-id --json) || exit $?
    display_id=$(printf '%s' "$state" | sed -n 's/.*"displayId":\([0-9][0-9]*\).*/\1/p')
    if [ -z "$display_id" ]; then
      echo '虚拟屏幕没有打开，先运行 screen acquire。' >&2
      exit 8
    fi
    holder=$(printf '%s' "$state" | sed -n 's/.*"holder":"\([^"]*\)".*/\1/p')
    me=$(session_holder || true)
    if [ -n "$holder" ] && [ -n "$me" ] && [ "$holder" != "$me" ]; then
      echo "屏幕已被 $holder 占用：停手并告诉用户，确认对方不用了再决定是否 acquire --force。" >&2
      exit 2
    fi
  fi
fi

run_adb() {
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
  return "$status"
}

if [ -n "$display_id" ]; then
  case "$kind" in
    input|screencap)
      command_name=$2
      shift 2
      run_adb shell "$command_name" -d "$display_id" "$@"
      exit $?
      ;;
    "am start")
      shift 3
      run_adb shell am start --display "$display_id" "$@"
      exit $?
      ;;
  esac
fi

run_adb "$@"
exit $?
