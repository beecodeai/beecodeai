#!/bin/sh
# 安装 APK，并自动点掉小米「USB 安装提示」确认框。
# 全程无人值守：adb install 后台跑，同时轮询窗口节点；只在读到「继续安装」时点它，
# 其它情况一概不点。成功/失败都保留点击前后的截图，供事后核对。
set -u

APK=$1
if [ ! -f "$APK" ]; then
  echo "APK 不存在：$APK" >&2
  exit 2
fi

A="$HOME/.agents/skills/android-device-control/scripts/adb-device.sh"
OUT="${TMPDIR:-/tmp}/adb-install.$$"
mkdir -p "$OUT" || exit 2
LOG="$OUT/install.log"

sh "$A" install -r "$APK" > "$LOG" 2>&1 &
INSTALL_PID=$!

tapped=0
i=0
while [ $i -lt 40 ]; do
  if ! kill -0 $INSTALL_PID 2>/dev/null; then break; fi
  sh "$A" shell uiautomator dump /sdcard/adb-install-ui.xml >/dev/null 2>&1
  XML=$(sh "$A" shell cat /sdcard/adb-install-ui.xml 2>/dev/null)
  case "$XML" in
    *继续安装*)
      # 界面节点 dump 是单行 XML：先按 '>' 断行，取含「继续安装」那一行自己的 bounds
      BOUNDS=$(printf '%s' "$XML" | tr '>' '\n' | grep '继续安装' | grep -o 'bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' | head -1)
      if [ -n "$BOUNDS" ]; then
        sh "$A" exec-out screencap -p > "$OUT/before.png" 2>/dev/null
        XY=$(printf '%s' "$BOUNDS" | sed 's/bounds="\[\([0-9]*\),\([0-9]*\)\]\[\([0-9]*\),\([0-9]*\)\]"/\1 \2 \3 \4/')
        set -- $XY
        X=$(( ($1 + $3) / 2 )); Y=$(( ($2 + $4) / 2 ))
        sh "$A" shell input tap "$X" "$Y"
        tapped=1
        sleep 1
        sh "$A" exec-out screencap -p > "$OUT/after.png" 2>/dev/null
        break
      fi
      ;;
  esac
  i=$((i+1))
  sleep 0.3
done

wait $INSTALL_PID
STATUS=$?
cat "$LOG"
echo "screenshots: $OUT (before.png/after.png)"
if [ "$STATUS" -ne 0 ]; then
  # 只对「确认框没点成」这种情况补一句提示；签名不符、包名冲突这类错误看上面的 adb 原文就够了。
  if [ "$tapped" -eq 0 ] && grep -q INSTALL_FAILED_USER_RESTRICTED "$LOG"; then
    echo "安装被系统拒绝，且没有出现可识别的安装确认框（可能不是小米安装窗口，或被自动拒绝）。" >&2
  fi
  exit "$STATUS"
fi
