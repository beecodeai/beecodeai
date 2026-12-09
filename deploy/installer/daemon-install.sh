#!/usr/bin/env bash
# 本机接入器安装：systemd / launchd 服务定义与引导配置。

daemon_config_file() { printf '%s' "$HOME/.beecodeai-$DEPLOYMENT/daemon-config.json"; }

daemon_config_server_url() {
  local body
  body=$(cat "$(daemon_config_file)" 2>/dev/null) || return 0
  json_get "$body" /serverUrl || return 0
  [ "${JSON_TYPE:-}" = "string" ] || return 0
  printf '%s' "${JSON_VALUE:-}"
}

daemon_service_active() {
  if [ "$OS" = "Darwin" ]; then
    launchctl print "system/com.beecodeai.daemon.$DEPLOYMENT" >/dev/null 2>&1
  else
    systemctl is-active --quiet "beecodeai-daemon-$DEPLOYMENT" 2>/dev/null
  fi
}

# 0=已认领，1=未认领，2=读不到
# ready=false 时 initialized 不可信（数据库没连上 / 初始化没做完）：按「读不到」处理，
# 不能拿一个 false 去取登录码——那时候登录凭据根本还没建好。
server_initialized() {
  local body
  body=$(curl_local -fsS --max-time 10 -X POST -H 'content-type: application/json' \
    --data '{}' "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null) || return 2
  case "$body" in
    *'"ready":false'*) return 2 ;;
  esac
  case "$body" in
    *'"initialized":true'*) return 0 ;;
    *'"initialized":false'*) return 1 ;;
  esac
  return 2
}

# 0=成功（stdout 是安装配置），2=已认领，1=其它失败
fetch_daemon_config() {
  local response code body config
  response=$(curl_local -sS --max-time 30 -X POST -H 'content-type: application/json' \
    --data "{\"bootstrapCode\":\"${BOOTSTRAP_CODE}\"}" -w '\n%{http_code}' \
    "http://127.0.0.1:$PORT/api/bootstrap/daemonInstallConfig" 2>/dev/null) || return 1
  code=${response##*$'\n'}
  body=${response%$'\n'*}
  case "$code" in
    200) ;;
    409) return 2 ;;
    *) return 1 ;;
  esac
  json_get "$body" /daemonInstallConfig || return 1
  [ "${JSON_TYPE:-}" = "string" ] || return 1
  config="${JSON_VALUE:-}"
  [ -n "$config" ] || return 1
  printf '%s' "$config"
}

# SELinux enforcing（RHEL 系默认）时，systemd 不能执行用户主目录下的 user_home_t。
# 先把接入器的 bin 目录标成 bin_t：之后写入的二进制会继承目录标签，升级替换也不用再标。
# $1 = SELinux 状态文件（默认 /sys/fs/selinux/enforce，测试可传临时文件）
# shellcheck disable=SC2120  # 生产调用用默认值，测试会传临时文件路径
label_daemon_bin_dir() {
  local dir="$HOME/.beecodeai-$DEPLOYMENT/bin" enforce_file="${1:-/sys/fs/selinux/enforce}"
  [ -r "$enforce_file" ] && [ "$(cat "$enforce_file" 2>/dev/null)" = "1" ] || return 0
  mkdir -p "$dir" || return 0
  chcon -R -t bin_t "$dir" 2>/dev/null || printf '提示：无法为 %s 设置 SELinux 标签（bin_t），接入器可能无法启动\n' "$dir" >&2
}

# $1 = 安装配置；空 = 用本机已有配置重装
install_daemon_bootstrap() {
  local config="${1:-}" dir rc=0 response code body log raw
  label_daemon_bin_dir
  dir=$(mktemp -d "${TMPDIR:-/tmp}/beecodeai-daemon.XXXXXX") || return 1
  RAW_ERROR=""
  response=$(curl_local -sS --max-time 120 -w '\n%{http_code}' "http://127.0.0.1:$PORT/install.sh" 2>/dev/null) || {
    raw="无法下载 http://127.0.0.1:$PORT/install.sh（检查地址与网络）"
    RAW_ERROR=$(printf '%s' "$raw" | trim_raw)
    printf '安装失败：%s\n' "$raw" >&2
    rm -rf "$dir"
    return 1
  }
  code=${response##*$'\n'}
  body=${response%$'\n'*}
  if [ "$code" != "200" ]; then
    raw="下载引导脚本返回 HTTP ${code}：$body"
    RAW_ERROR=$(printf '%s' "$raw" | trim_raw)
    printf '安装失败：%s\n' "$raw" >&2
    rm -rf "$dir"
    return 1
  fi
  printf '%s' "$body" >"$dir/install.sh"
  # 引导脚本自己也用 curl 从 PUBLIC_URL 下载 daemon/desktop 二进制；PUBLIC_URL 常是本机地址
  # （探测不到局域网地址时是 localhost）。把回环地址补进子进程的 no_proxy，避免被机器代理接走。
  local no_proxy_value="${no_proxy:-${NO_PROXY:-}}"
  no_proxy_value="${no_proxy_value:+$no_proxy_value,}localhost,127.0.0.1,::1"
  log="$dir/install.log"
  if [ -n "$config" ]; then
    if no_proxy="$no_proxy_value" NO_PROXY="$no_proxy_value" bash "$dir/install.sh" --config "$config" 2>&1 | tee "$log"; then
      rc=0
    else
      rc=${PIPESTATUS[0]}
      [ "$rc" -ne 0 ] || rc=1
    fi
  else
    if no_proxy="$no_proxy_value" NO_PROXY="$no_proxy_value" bash "$dir/install.sh" 2>&1 | tee "$log"; then
      rc=0
    else
      rc=${PIPESTATUS[0]}
      [ "$rc" -ne 0 ] || rc=1
    fi
  fi
  if [ "$rc" -ne 0 ]; then
    RAW_ERROR=$(tail -n 3 "$log" 2>/dev/null | trim_raw)
  fi
  rm -rf "$dir"
  return "$rc"
}

install_local_daemon() {
  if ! command -v curl >/dev/null 2>&1; then
    DAEMON_CODE=daemon.precondition_missing
    DAEMON_STATUS="本机没有 curl"
    DAEMON_HINT="装好 curl 后重跑本命令"
    return 1
  fi
  if [ "$OS" = "Darwin" ]; then
    if ! command -v launchctl >/dev/null 2>&1; then
      DAEMON_CODE=daemon.precondition_missing
      DAEMON_STATUS="本机没有 launchctl"
      DAEMON_HINT="换一台 macOS 机器，或加 --no-daemon（只跳过接入器）"
      return 1
    fi
  elif [ ! -d /run/systemd/system ]; then
    DAEMON_CODE=daemon.precondition_missing
    DAEMON_STATUS="本机没有 systemd，装不了接入器"
    DAEMON_HINT="开启 systemd 后重跑，或加 --no-daemon（只跳过接入器）"
    return 1
  fi

  local state=0 config="" code=0
  server_initialized || state=$?
  case "$state" in
    0|1) ;;
    *)
      DAEMON_STATUS="读取服务端状态失败（服务端容器已启动，但 127.0.0.1:$PORT 访问不到）"
      DAEMON_HINT="检查服务端日志和端口后重跑本命令"
      DAEMON_LOG="$DAEMON_SERVER_LOG"
      DAEMON_CODE=server.unreachable
      DAEMON_FATAL=1
      return 1
      ;;
  esac

  if [ "$state" -eq 1 ]; then
    config=$(fetch_daemon_config) || code=$?
    if [ "$code" -eq 2 ]; then
      # 刚刚被认领：接口已关闭，按已认领处理
      state=0
      config=""
    elif [ "$code" -ne 0 ]; then
      DAEMON_CODE=daemon.bootstrap_failed
      DAEMON_STATUS="获取接入器安装配置失败"
      DAEMON_HINT="检查登录码和服务端日志后重跑本命令"
      DAEMON_LOG="$DAEMON_SERVER_LOG"
      return 1
    fi
  fi

  if [ "$state" -eq 1 ]; then
    log "安装本机接入器（需下载约 100–120MB，注册服务需要 sudo）…"
    install_daemon_bootstrap "$config" || {
      DAEMON_CODE=daemon.bootstrap_failed
      DAEMON_STATUS="安装失败"
      DAEMON_LOG="$DAEMON_SERVICE_LOG"
      return 1
    }
  elif [ -f "$(daemon_config_file)" ]; then
    local configured_url=""
    configured_url=$(daemon_config_server_url)
    if [ -n "$configured_url" ] && [ "$configured_url" != "$PUBLIC_URL" ]; then
      DAEMON_CODE=daemon.config_mismatch
      DAEMON_STATUS="配置的服务器地址是 ${configured_url}，与本次 $PUBLIC_URL 不一致"
      DAEMON_HINT="登录后到「电脑」页重新安装这台机器（重跑本命令不会改地址）"
      return 1
    fi
    log "重装本机接入器（需下载约 100–120MB，注册服务需要 sudo）…"
    install_daemon_bootstrap "" || {
      DAEMON_CODE=daemon.bootstrap_failed
      DAEMON_STATUS="重装失败"
      DAEMON_LOG="$DAEMON_SERVICE_LOG"
      return 1
    }
  else
    # 已认领、本机从没装过：可能是云主机这类本来就不该有接入器的部署，
    # 服务端升级成功，这里只报告状态、不算失败。
    DAEMON_STATUS="未安装（需要在「电脑」页添加这台机器）"
    DAEMON_HINT=""
    return 0
  fi

  if daemon_service_active; then
    DAEMON_STATUS="已安装并运行"
    return 0
  fi
  DAEMON_CODE=daemon.not_running
  DAEMON_STATUS="已安装，但服务没有运行"
  DAEMON_LOG="$DAEMON_SERVICE_LOG"
  return 1
}
