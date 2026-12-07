#!/usr/bin/env bash
# 上报与失败处理：失败码形状、上报请求、展示文案、联系行、唯一的失败出口。

# 失败给用户一个能执行的下一步：所有失败出口都经过这里（含空 ID 的早失败）。
print_contact() {
  printf '遇到问题：访问 %s/ 联系我们（把上面的错误信息发给我们）\n' "$SITE_URL" >&2
}

# 开始提示的本地默认：云端没给文案时也要告诉用户怎么联系。
print_start_contact() {
  printf '正在安装。遇到问题：访问 %s/ 联系我们\n' "$SITE_URL"
}

# 失败码必须是「阶段.原因」形状（点必须转义，否则 boguscode 也会通过）；形状不对兜底成 internal.missing_code。
valid_error_code() {
  printf '%s' "$1" | grep -Eq '^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$'
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

json_str_or_null() {
  if [ -n "${1:-}" ]; then printf '"%s"' "$(json_escape "$1")"; else printf 'null'; fi
}

json_num_or_null() {
  case "${1:-}" in ''|*[!0-9]*) printf 'null' ;; *) printf '%s' "$1" ;; esac
}

# 访问本机服务的 curl 必须绕代理：机器级 no_proxy 可能写成 127.*（curl 不支持这种通配），
# 走代理会拿到 502，把健康的服务端误判为不可达。
curl_local() {
  curl --noproxy '*' "$@"
}

report_enabled() { [ -n "${INSTALL_API_ORIGIN:-}" ]; }

# 原始错误：末 3 行、单行化、去控制字符、截 300 字符（v7 上限）。
trim_raw() {
  tail -n 3 | tr '\n\t' '  ' | tr -d '\001-\037\177' | cut -c1-300
}

# 顶层 displayMessage：字段存在但为空串也返回 0（值为空）；缺失/非法 JSON 返回 1。
json_display_message() {
  json_get "$1" /displayMessage || return 1
  [ "${JSON_TYPE:-}" = "string" ] || return 1
  printf '%s' "${JSON_VALUE:-}"
}

# start/end 共用：发 JSON 并取 displayMessage；10 秒超时。字段存在但为空串返回 0（输出为空）。
post_report() {
  local response
  response=$(curl -fsS --max-time 10 -H 'content-type: application/json' --data "$2" "$INSTALL_API_ORIGIN$1" 2>/dev/null) || return 1
  [ -n "$response" ] || return 1
  json_display_message "$response"
}

# 安装权限类型：只报 root / sudo / user，不传系统用户名。
# - root：以 root 身份运行；
# - sudo：非 root，且能免密使用 sudo；
# - user：其余情况。
# 用 sudo -n 探测，不会弹密码提示；探测失败按 user 处理。
install_privilege() {
  if [ "$(id -u)" -eq 0 ]; then
    printf 'root'
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    printf 'sudo'
    return 0
  fi
  printf 'user'
}

report_start() {
  report_enabled || return 0
  [ -n "$BEECODEAI_SERVER_ID" ] || return 0
  STARTED=1
  local body msg
  body=$(printf '{"serverId":"%s","previousBuildId":%s,"platform":"%s","arch":"%s","buildId":"%s","os":"%s","installPrivilege":"%s","containerEngine":"%s","containerEngineVersion":%s,"containerComposeVersion":%s,"containerEngineUsable":%s,"diskFreeGb":%s,"publicUrlSource":%s}'     "$(json_escape "$BEECODEAI_SERVER_ID")" "$(json_str_or_null "$PREVIOUS_BUILD_ID")" "$PLATFORM" "$IMAGE_ARCH" "$BUILD_ID" "$(json_escape "$OS_VALUE")" "$(install_privilege)" "$ENGINE" "$(json_str_or_null "$ENGINE_VERSION")" "$(json_str_or_null "$COMPOSE_VERSION")" "$ENGINE_USABLE" "$(json_num_or_null "$DISK_FREE_GB")" "$(json_str_or_null "$PUBLIC_URL_SOURCE")")
  msg=$(post_report /api/install/start "$body") || msg=""
  if [ -n "$msg" ]; then printf '%s\n' "$msg"; else print_start_contact; fi
  return 0
}

# 结束上报：返回本次 displayMessage（可能为空），不直接打印；请求失败返回 1。
report_end() {
  local code="$1" msg="${2:-}" body display
  report_enabled || return 1
  [ -n "$BEECODEAI_SERVER_ID" ] || return 1
  body=$(printf '{"serverId":"%s","code":"%s"' "$(json_escape "$BEECODEAI_SERVER_ID")" "$(json_escape "$code")")
  if [ -n "$msg" ]; then
    body="$body$(printf ',"message":"%s"' "$(json_escape "$msg")")"
  fi
  body="$body}"
  display=$(post_report /api/install/end "$body") || return 1
  printf '%s' "$display"
}

# 服务端没就绪时带给站点的健康摘要，进 install/end.message：
# - 最后一次探测有响应：state=<state> [error=<error>]
# - 从头到尾没响应：state=unreachable
# - 更早有过响应、最后一次没响应：state=unreachable last_state=<state> [last_error=<error>]
# state/error 就是 health 的枚举与错误码，不翻译——中文映射属于报表展示，翻译在这里会多维护一套词表。
# state 永远是「最后一次探测看到的」：最后一次没响应时不能把更早的状态写进 state，否则会被读成当前状态。
# server.start_failed 也走这里：容器 exited/unhealthy 时没有再探测一次，最后一次探测成功报的就是最后看到的状态；
# 从没探通过才是 state=unreachable。
server_health_summary() {
  local state error=""
  if [ -z "${SERVER_HEALTH_LAST:-}" ] || ! json_get "$SERVER_HEALTH_LAST" /state 2>/dev/null ||
    [ "${JSON_TYPE:-}" != "string" ] || [ -z "${JSON_VALUE:-}" ]; then
    printf 'state=unreachable'
    return 0
  fi
  state=$JSON_VALUE
  if json_get "$SERVER_HEALTH_LAST" /error 2>/dev/null && [ "${JSON_TYPE:-}" = "string" ] && [ -n "${JSON_VALUE:-}" ]; then
    error=$JSON_VALUE
  fi
  if [ "${SERVER_HEALTH_PROBE_FAILED:-0}" = "1" ]; then
    printf 'state=unreachable last_state=%s' "$state"
    if [ -n "$error" ]; then printf ' last_error=%s' "$error"; fi
  elif [ -n "$error" ]; then
    printf 'state=%s error=%s' "$state" "$error"
  else
    printf 'state=%s' "$state"
  fi
}

# 唯一的失败处理入口：错误行由调用方先打，联系行/云端失败文案在这里打；空 ID/start 之前只本地。
report_failure() {
  local code="$1" msg detail display
  shift
  msg=$*
  case "${HOME:-}" in
    '') : ;;
    *) msg=$(printf '%s' "$msg" | sed -e "s|$HOME|~|g") ;;
  esac
  msg=$(printf '%s' "$msg" | cut -c1-300)
  LAST_CODE="$code"
  LAST_ERROR="$msg"
  if [ -z "$BEECODEAI_SERVER_ID" ] || [ "$STARTED" -eq 0 ]; then
    # start 之前就失败了：只给本地联系行。
    REPORTED=1
    print_contact
    return 0
  fi
  valid_error_code "$code" || code=internal.missing_code
  LAST_CODE="$code"
  REPORTED=1
  # message 只放 code 表达不了的信息：原始错误，或服务端没就绪时的 health 摘要；其余固定码不带。
  case "$code" in
    internal.crashed|internal.interrupted|internal.missing_code) detail=$msg ;;
    daemon.bootstrap_failed|images.pull_failed|images.import_failed) detail=${RAW_ERROR:-} ;;
    # 服务端没就绪：带上 health 的 state/error（最后一次没响应时是 last_state），
    # 站点才能区分库连不上 / 迁移失败 / 初始化失败。
    server.ready_timeout|server.external_deps_timeout) detail=$(server_health_summary) ;;
    # 容器起来过又退出：带上退出前最后一次 health 状态；从没探通过是 state=unreachable。
    server.start_failed) detail=$(server_health_summary) ;;
    *) detail="" ;;
  esac
  display=$(report_end "$code" "$detail") || display=""
  if [ -n "$display" ]; then
    printf '%s\n' "$display" >&2
  else
    print_contact
  fi
}

fail() {
  local code="$1"
  shift
  printf '安装失败：%s\n' "$*" >&2
  report_failure "$code" "$*"
  exit "$FAIL_EXIT_CODE"
}
