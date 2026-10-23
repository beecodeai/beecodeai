#!/usr/bin/env bash
# BeeCodeAI enterprise Server deployment.
#
# Runs from the root of an enterprise offline package that contains:
#   server.docker, images/postgres17.docker, images/meilisearch.docker,
#   server-artifacts/<buildId>/, docker-install, SHA256SUMS (optional)
#
# By default it loads the bundled images without pulling, starts PostgreSQL 17,
# Meilisearch and the Server with Docker Compose, publishes the bundled
# daemon/APK artifacts read-only under /dl, and reuses the existing data
# volumes on every later run. If Docker Engine + Compose v2 are not ready it
# runs the bundled docker-install (Ubuntu only, Aliyun Docker CE mirror).
#
#   deploy.sh [install|upgrade|status|uninstall]
#     --deployment <name>    default: default
#     --port <port>          default: 9630
#     --public-url <URL>     default: auto-detect the Tailscale MagicDNS name
#     --data-dir <path>      default: <install user HOME>/deploy/beecodeai-<deployment>
#     --skip-meilisearch
#     --with-gitea                also install Gitea + runner (bundled PostgreSQL, http only)
#     --gitea-http-port <port>    default: 13300
#     --gitea-ssh-port <port>     default: 13322
#     --external-env-file <path>  reuse external PostgreSQL/Meilisearch (no local deps)
#     --external-network <name>   existing Docker network for the external deps
#     --attachment-volume <name>  attachment volume name; default beecodeai-<deployment>-server-attachments
#
# With no action, an existing deployment is upgraded and a fresh host is
# installed. Privilege escalation follows A8: root runs directly, otherwise
# sudo, otherwise su (prompts for the root password).
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
readonly SCRIPT_DIR
readonly SERVER_IMAGE_REPO=beecodeai-server
readonly POSTGRES_IMAGE=postgres:17.11-bookworm
readonly MEILISEARCH_IMAGE=getmeili/meilisearch:v1.53.1
readonly GITEA_IMAGE=gitea/gitea:1.27.3
readonly RUNNER_IMAGE=gitea/act_runner:0.6.1
readonly JOB_IMAGE=node:24-bookworm-slim
readonly SERVER_CONTAINER_PORT=9630
readonly DEFAULT_PORT=9630
# 宿主备份组件的状态目录（按部署隔离，见 deploy/enterprise/backup/README.md）。
# 因为依赖 --deployment，赋值在参数解析完成之后（见下方 BACKUP_STATUS_DIR）。
readonly PUBLIC_URL_PATTERN='^https?://[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$'
# Server env keys owned by deploy.sh. external.env may set any other
# BEECODEAI_SERVER_* key, but these would break deployment identity, paths,
# ports or the bundled dependency wiring, so they stay protected.
readonly PROTECTED_SERVER_ENV_KEYS=(
  BEECODEAI_SERVER_DATABASE_URL
  BEECODEAI_SERVER_MEILISEARCH_URL
  BEECODEAI_SERVER_MEILISEARCH_API_KEY
  BEECODEAI_SERVER_MEILISEARCH_INDEX
  BEECODEAI_SERVER_PUBLIC_URL
  BEECODEAI_SERVER_INTERNAL_URL
  BEECODEAI_SERVER_HOST
  BEECODEAI_SERVER_PORT
  BEECODEAI_SERVER_ATTACHMENT_DIR
  BEECODEAI_SERVER_ARTIFACTS_DIR
  BEECODEAI_SERVER_BACKUP_STATUS_DIR
  BEECODEAI_SERVER_DEPLOYMENT
  BEECODEAI_SERVER_BOOTSTRAP_CODE
  BEECODEAI_SERVER_SECRET_KEY
  BEECODEAI_SERVER_ENV
  BEECODEAI_SERVER_WEB_ROOT
)

log() { printf '%s\n' "$*"; }
fail() {
  printf 'deploy.sh: %s\n' "$*" >&2
  exit 1
}

# 保证只读挂载源存在。显式 0755：脚本多处 umask 077，用 mkdir 会建出 0700，容器内 node 用户读不到。
ensure_backup_status_dir() {
  install -d -m 0755 "$BACKUP_STATUS_DIR"
}
usage() { sed -n '2,26p' "$0" | sed 's/^# *//'; }

ACTION=""
DEPLOYMENT="default"
PORT=""
PUBLIC_URL=""
DATA_DIR=""
SKIP_MEILISEARCH=0
WITH_GITEA=0
WITH_GITEA_ARG=0
GITEA_HTTP_PORT=13300
GITEA_SSH_PORT=13322
GITEA_HTTP_PORT_ARG=""
GITEA_SSH_PORT_ARG=""
GITEA_DB_PASSWORD=""
GITEA_ADMIN_PASSWORD=""
GITEA_OIDC_SECRET=""
GITEA_SERVICE_TOKEN=""
GITEA_ADMIN_USER="${GITEA_ADMIN_USER:-admin}"
GITEA_ADMIN_EMAIL="${GITEA_ADMIN_EMAIL:-admin@localhost}"
GITEA_URL=""
PORT_ARG=""
PUBLIC_URL_ARG=""
DATA_DIR_ARG=""
SKIP_MEILI_ARG=0
EXTERNAL_ENV_FILE_ARG=""
EXTERNAL_NETWORK_ARG=""
ATTACHMENT_VOLUME_ARG=""
EXTERNAL_DEPS=0
EXTERNAL_ENV_FILE=""
EXTERNAL_NETWORK=""
ATTACHMENT_VOLUME=""
EXTERNAL_DATABASE_URL=""
EXTERNAL_MEILI_URL=""
EXTERNAL_MEILI_KEY=""
EXTERNAL_MEILI_INDEX=""
EXTERNAL_CONFIG_ERROR=""
DB_PASSWORD=""
MEILI_MASTER_KEY=""
BOOTSTRAP_CODE=""
SECRET_KEY=""
SERVER_BUILD_ID=""
STORED_PORT=""

for early_arg in "$@"; do
  case "$early_arg" in
    -h | --help)
      usage
      exit 0
      ;;
  esac
done

# A8 privilege escalation. BEECODEAI_DEPLOY_SKIP_ELEVATION is an internal seam
# for automated tests; real deployments always elevate.
SKIP_ELEVATION=$(printenv BEECODEAI_DEPLOY_SKIP_ELEVATION 2>/dev/null || true)
if [[ "$EUID" -ne 0 && "$SKIP_ELEVATION" != "1" ]]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo -- "$0" "$@"
  elif command -v su >/dev/null 2>&1; then
    log "root is required; using su (enter the root password when prompted)"
    exec su -c "$(printf '%q ' "$0" "$@")" root
  else
    fail "root is required but neither sudo nor su is available"
  fi
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    install | upgrade | status | uninstall)
      [[ -z "$ACTION" ]] || fail "multiple actions: $ACTION and $1"
      ACTION="$1"
      shift
      ;;
    --deployment)
      [[ $# -ge 2 ]] || fail "--deployment needs a value"
      DEPLOYMENT="$2"
      shift 2
      ;;
    --deployment=*)
      DEPLOYMENT=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --port)
      [[ $# -ge 2 ]] || fail "--port needs a value"
      PORT_ARG="$2"
      shift 2
      ;;
    --port=*)
      PORT_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --public-url)
      [[ $# -ge 2 ]] || fail "--public-url needs a value"
      PUBLIC_URL_ARG="$2"
      shift 2
      ;;
    --public-url=*)
      PUBLIC_URL_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --data-dir)
      [[ $# -ge 2 ]] || fail "--data-dir needs a value"
      DATA_DIR_ARG="$2"
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --skip-meilisearch)
      SKIP_MEILI_ARG=1
      shift
      ;;
    --with-gitea)
      WITH_GITEA_ARG=1
      shift
      ;;
    --gitea-http-port)
      [[ $# -ge 2 ]] || fail "--gitea-http-port needs a value"
      GITEA_HTTP_PORT_ARG="$2"
      shift 2
      ;;
    --gitea-http-port=*)
      GITEA_HTTP_PORT_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --gitea-ssh-port)
      [[ $# -ge 2 ]] || fail "--gitea-ssh-port needs a value"
      GITEA_SSH_PORT_ARG="$2"
      shift 2
      ;;
    --gitea-ssh-port=*)
      GITEA_SSH_PORT_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --external-env-file)
      [[ $# -ge 2 ]] || fail "--external-env-file needs a value"
      EXTERNAL_ENV_FILE_ARG="$2"
      shift 2
      ;;
    --external-env-file=*)
      EXTERNAL_ENV_FILE_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --external-network)
      [[ $# -ge 2 ]] || fail "--external-network needs a value"
      EXTERNAL_NETWORK_ARG="$2"
      shift 2
      ;;
    --external-network=*)
      EXTERNAL_NETWORK_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    --attachment-volume)
      [[ $# -ge 2 ]] || fail "--attachment-volume needs a value"
      ATTACHMENT_VOLUME_ARG="$2"
      shift 2
      ;;
    --attachment-volume=*)
      ATTACHMENT_VOLUME_ARG=$(printf '%s' "$1" | cut -d= -f2-)
      shift
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

[[ "$DEPLOYMENT" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "invalid --deployment '$DEPLOYMENT'"
if [[ -n "$PORT_ARG" ]]; then
  [[ "$PORT_ARG" =~ ^[0-9]+$ && "$PORT_ARG" -ge 1 && "$PORT_ARG" -le 65535 ]] ||
    fail "invalid --port '$PORT_ARG'"
fi
if [[ -n "$PUBLIC_URL_ARG" && ! "$PUBLIC_URL_ARG" =~ $PUBLIC_URL_PATTERN ]]; then
  fail "invalid --public-url '$PUBLIC_URL_ARG'"
fi
if [[ -n "$ATTACHMENT_VOLUME_ARG" && ! "$ATTACHMENT_VOLUME_ARG" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  fail "invalid --attachment-volume '$ATTACHMENT_VOLUME_ARG'"
fi

user_home() {
  local user="$1" home=""
  home=$(getent passwd "$user" 2>/dev/null | awk -F: 'NR == 1 {print $6}')
  [[ -n "$home" ]] || home=$(eval printf '%s' "~$user")
  printf '%s' "$home"
}

is_canonical_build_id() {
  local id="$1" datepart normalized
  [[ "$id" =~ ^[0-9]{14}-[0-9a-f]{12}$ ]] || return 1
  datepart=$(printf '%s' "$id" | cut -c1-14)
  normalized=$(date -u -d "$(printf '%s' "$id" |
    sed -E 's/^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})-.*/\1-\2-\3 \4:\5:\6/')" \
    '+%Y%m%d%H%M%S' 2>/dev/null) || return 1
  [[ "$normalized" == "$datepart" ]]
}

random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }

random_code() {
  local charset='ABCDEFGHJKLMNPQRSTUVWXYZ23456789' hex code="" nibble ch i len
  hex=$(od -An -N 8 -tx1 /dev/urandom | tr -d ' \n')
  i=1
  while [[ "$i" -le 16 ]]; do
    len=$(printf '%s' "$code" | wc -c)
    [[ "$len" -lt 8 ]] || break
    ch=$(printf '%s' "$hex" | cut -c"$i")
    nibble=$((16#$ch))
    code="$code$(printf '%s' "$charset" | cut -c$((nibble + 1)))"
    i=$((i + 1))
  done
  printf '%s' "$code"
}

compose_quote() {
  local value="$1" dollar='$'
  value=${value//"'"/"''"}
  value=${value//"$dollar"/"$dollar$dollar"}
  printf "'%s'" "$value"
}

is_protected_server_env_key() {
  local key="$1" candidate
  for candidate in "${PROTECTED_SERVER_ENV_KEYS[@]}"; do
    [[ "$candidate" == "$key" ]] && return 0
  done
  return 1
}

# Emit compose environment entries for every BEECODEAI_SERVER_* key in an
# external env file except the ones deploy.sh owns. YAML lines go to stdout;
# ignored protected keys are reported on stderr.
external_env_overrides() {
  local file="$1" line key value first last sorted
  local -A values=() protected=()
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ "$line" == *"="* ]] || continue
    key=${line%%=*}
    key=${key#"${key%%[![:space:]]*}"}
    key=${key%"${key##*[![:space:]]}"}
    [[ "$key" =~ ^BEECODEAI_SERVER_[A-Za-z0-9_]+$ ]] || continue
    value=${line#*=}
    if [[ ${#value} -ge 2 ]]; then
      first=${value:0:1}
      last=${value:${#value}-1:1}
      if [[ "$first" == "$last" && ( "$first" == '"' || "$first" == "'" ) ]]; then
        value=${value:1:${#value}-2}
      fi
    fi
    if is_protected_server_env_key "$key"; then
      protected[$key]=1
      continue
    fi
    values[$key]="$value"
  done <"$file"
  if (( ${#values[@]} > 0 )); then
    sorted=$(printf '%s\n' "${!values[@]}" | LC_ALL=C sort)
    for key in $sorted; do
      printf '      %s: %s\n' "$key" "$(compose_quote "${values[$key]}")"
    done
  fi
  if (( ${#protected[@]} > 0 )); then
    sorted=$(printf '%s\n' "${!protected[@]}" | LC_ALL=C sort)
    for key in $sorted; do
      printf 'deploy.sh: warning: ignoring protected key %s from %s\n' "$key" "$file" >&2
    done
  fi
}

parse_external_value() {
  local file="$1" want="$2" line key value found="" first last
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ "$line" == *"="* ]] || continue
    key=${line%%=*}
    key=${key#"${key%%[![:space:]]*}"}
    key=${key%"${key##*[![:space:]]}"}
    [[ "$key" == "$want" ]] || continue
    value=${line#*=}
    if [[ ${#value} -ge 2 ]]; then
      first=${value:0:1}
      last=${value:${#value}-1:1}
      if [[ "$first" == "$last" && ( "$first" == '"' || "$first" == "'" ) ]]; then
        value=${value:1:${#value}-2}
      fi
    fi
    found="$value"
  done <"$file"
  printf '%s' "$found"
}

check_external_env_permissions() {
  local file="$1" mode
  mode=$(stat -c '%a' "$file" 2>/dev/null || true)
  [[ -n "$mode" ]] || return 0
  if (( (0$mode & 077) != 0 )); then
    log "warning: $file is readable by group/other; prefer 0600"
  fi
}

copy_external_env_file() {
  local source="$1" previous_umask
  [[ -f "$source" ]] || fail "external env file does not exist: $source"
  [[ -r "$source" ]] || fail "external env file is not readable: $source"
  previous_umask=$(umask)
  umask 077
  cp -f "$source" "$EXTERNAL_ENV_FILE" || { umask "$previous_umask"; fail "cannot copy external env file to $EXTERNAL_ENV_FILE"; }
  chmod 600 "$EXTERNAL_ENV_FILE"
  umask "$previous_umask"
}

read_external_config() {
  local file="$1" db url key index
  EXTERNAL_CONFIG_ERROR=""
  [[ -f "$file" ]] || { EXTERNAL_CONFIG_ERROR="external env file does not exist: $file"; return 1; }
  [[ -r "$file" ]] || { EXTERNAL_CONFIG_ERROR="external env file is not readable: $file"; return 1; }
  db=$(parse_external_value "$file" BEECODEAI_SERVER_DATABASE_URL)
  url=$(parse_external_value "$file" BEECODEAI_SERVER_MEILISEARCH_URL)
  key=$(parse_external_value "$file" BEECODEAI_SERVER_MEILISEARCH_API_KEY)
  index=$(parse_external_value "$file" BEECODEAI_SERVER_MEILISEARCH_INDEX)
  [[ -n "$db" ]] || { EXTERNAL_CONFIG_ERROR="external env file must define BEECODEAI_SERVER_DATABASE_URL"; return 1; }
  [[ "$db" =~ ^postgres(ql)?:// ]] || { EXTERNAL_CONFIG_ERROR="BEECODEAI_SERVER_DATABASE_URL must be a postgres:// or postgresql:// URL"; return 1; }
  if [[ -n "$url" ]]; then
    [[ "$url" =~ ^https?:// ]] || { EXTERNAL_CONFIG_ERROR="BEECODEAI_SERVER_MEILISEARCH_URL must be an http(s):// URL"; return 1; }
    [[ -n "$index" ]] || index="tasks"
  fi
  EXTERNAL_DATABASE_URL="$db"
  EXTERNAL_MEILI_URL="$url"
  EXTERNAL_MEILI_KEY="$key"
  EXTERNAL_MEILI_INDEX="$index"
  return 0
}

prepare_external_config() {
  if [[ -n "$EXTERNAL_ENV_FILE_ARG" ]]; then
    check_external_env_permissions "$EXTERNAL_ENV_FILE_ARG"
    read_external_config "$EXTERNAL_ENV_FILE_ARG" || fail "$EXTERNAL_CONFIG_ERROR"
    copy_external_env_file "$EXTERNAL_ENV_FILE_ARG"
  else
    read_external_config "$EXTERNAL_ENV_FILE" || fail "$EXTERNAL_CONFIG_ERROR"
  fi
}

dependency_summary() {
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    if [[ -n "$EXTERNAL_MEILI_URL" ]]; then
      printf 'external (PostgreSQL, Meilisearch)'
    else
      printf 'external (PostgreSQL)'
    fi
  elif [[ "$SKIP_MEILISEARCH" == "1" ]]; then
    printf 'bundled (PostgreSQL)'
  else
    printf 'bundled (PostgreSQL, Meilisearch)'
  fi
}

detect_public_host() {
  local host=""
  # PUBLIC_URL 优先 Tailscale MagicDNS 名称；没有 Tailscale 时用默认路由地址，最后用 hostname。
  host=$(detect_tailscale_dns_name)
  if [[ -z "$host" ]]; then host=$(detect_default_route_ip); fi
  if [[ -z "$host" ]] && command -v hostname >/dev/null 2>&1; then
    host=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi
  printf '%s' "$host"
}

detect_default_route_ip() {
  command -v ip >/dev/null 2>&1 || return 0
  ip -4 route get 1.1.1.1 2>/dev/null |
    awk '{for (i = 1; i <= NF; i++) if ($i == "src") print $(i + 1)}' | sed -n '1p'
}

detect_tailscale_dns_name() {
  command -v tailscale >/dev/null 2>&1 || return 0
  # tailscale status --json 是缩进 JSON；Self 在 Peer 之前，第一个 DNSName 就是本机。
  # 纯 sed，不依赖 jq/python3（干净 Ubuntu 默认没有 jq）。
  local name
  name=$(tailscale status --json 2>/dev/null |
    sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p')
  [[ "$name" == "null" ]] && name=""
  name="${name%.}"
  printf '%s' "$name"
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null |
      awk -v p=":$port" 'NR > 1 && index($4, p) > 0 {found = 1} END {exit found ? 0 : 1}'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null |
      awk -v p=":$port" 'NR > 2 && index($4, p) > 0 {found = 1} END {exit found ? 0 : 1}'
  else
    return 1
  fi
}

docker_ready() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || return 1
  docker compose version >/dev/null 2>&1 || return 1
}

preflight() {
  local check_port="$1"
  [[ -n "$check_port" ]] || check_port="check"
  [[ "$(uname -s)" == "Linux" ]] || fail "only Linux is supported (found $(uname -s))"
  if ! docker_ready; then
    if [[ -x "$SCRIPT_DIR/docker-install" ]]; then
      log "Docker is not ready; installing Docker Engine + Compose v2 (Ubuntu, Aliyun mirror)"
      "$SCRIPT_DIR/docker-install" || fail "docker-install failed"
    else
      fail "docker is required; install Docker Engine + Compose v2 or include docker-install in the package"
    fi
  fi
  docker_ready || fail "docker is not ready after docker-install"
  mkdir -p "$DATA_DIR"
  local avail_kb
  avail_kb=$(df -Pk "$DATA_DIR" | awk 'NR == 2 {print $4}')
  [[ -n "$avail_kb" ]] || fail "cannot read free disk space for $DATA_DIR"
  if [[ "$avail_kb" -lt 2097152 ]]; then
    fail "at least 2 GiB free is required in $DATA_DIR (found $((avail_kb / 1024)) MiB)"
  fi
  if [[ "$check_port" == "check" ]] && port_in_use "$PORT"; then
    fail "port $PORT is already in use"
  fi
  if [[ "$WITH_GITEA" == "1" && "$check_port" == "check" && ! -f "$STATE_FILE" ]]; then
    if port_in_use "$GITEA_HTTP_PORT"; then
      fail "Gitea HTTP port $GITEA_HTTP_PORT is already in use"
    fi
    if port_in_use "$GITEA_SSH_PORT"; then
      fail "Gitea SSH port $GITEA_SSH_PORT is already in use"
    fi
  fi
}

verify_package() {
  if [[ -f "$SCRIPT_DIR/SHA256SUMS" ]]; then
    log "Verifying package checksums"
    (cd "$SCRIPT_DIR" && sha256sum -c --quiet SHA256SUMS) ||
      fail "package checksum verification failed"
  fi
}

load_image() {
  local archive="$1"
  [[ -f "$archive" ]] || fail "missing package file: $archive"
  docker load --input "$archive" >/dev/null
}

load_images() {
  load_image "$SCRIPT_DIR/server.docker"
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    return 0
  fi
  load_image "$SCRIPT_DIR/images/postgres17.docker"
  docker image inspect "$POSTGRES_IMAGE" >/dev/null 2>&1 ||
    fail "images/postgres17.docker does not contain $POSTGRES_IMAGE"
  if [[ "$SKIP_MEILISEARCH" != "1" ]]; then
    load_image "$SCRIPT_DIR/images/meilisearch.docker"
    docker image inspect "$MEILISEARCH_IMAGE" >/dev/null 2>&1 ||
      fail "images/meilisearch.docker does not contain $MEILISEARCH_IMAGE"
  fi
  if [[ "$WITH_GITEA" == "1" ]]; then
    load_image "$SCRIPT_DIR/git/images/gitea-1.27.3.docker"
    docker image inspect "$GITEA_IMAGE" >/dev/null 2>&1 ||
      fail "git/images/gitea-1.27.3.docker does not contain $GITEA_IMAGE"
    load_image "$SCRIPT_DIR/git/images/act_runner-0.6.1.docker"
    docker image inspect "$RUNNER_IMAGE" >/dev/null 2>&1 ||
      fail "git/images/act_runner-0.6.1.docker does not contain $RUNNER_IMAGE"
    load_image "$SCRIPT_DIR/git/images/node-24-bookworm-slim.docker"
    docker image inspect "$JOB_IMAGE" >/dev/null 2>&1 ||
      fail "git/images/node-24-bookworm-slim.docker does not contain $JOB_IMAGE"
  fi
}

latest_package_build_id() {
  local dir id best=""
  for dir in "$SCRIPT_DIR"/server-artifacts/*/; do
    [[ -d "$dir" ]] || continue
    id=$(basename "$dir")
    is_canonical_build_id "$id" || continue
    if [[ -z "$best" || "$id" > "$best" ]]; then best="$id"; fi
  done
  printf '%s' "$best"
}

metadata_build_id() {
  local file="$1" value=""
  if command -v jq >/dev/null 2>&1; then
    value=$(jq -r '.buildId // empty' "$file" 2>/dev/null || true)
  elif command -v node >/dev/null 2>&1; then
    value=$(node -e \
      'const fs=require("node:fs");const b=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(typeof b.buildId==="string")process.stdout.write(b.buildId)' \
      "$file" 2>/dev/null || true)
  elif command -v python3 >/dev/null 2>&1; then
    value=$(python3 -c \
      'import json,sys;v=json.load(open(sys.argv[1])).get("buildId","");sys.stdout.write(v if isinstance(v,str) else "")' \
      "$file" 2>/dev/null || true)
  else
    value=$(grep -o '"buildId"[[:space:]]*:[[:space:]]*"[^"]*"' "$file" |
      sed 's/.*"\([^"]*\)"$/\1/' | tr -d '\n')
  fi
  printf '%s' "$value"
}

copy_artifacts() {
  local src_root="$SCRIPT_DIR/server-artifacts"
  [[ -d "$src_root" ]] || fail "server-artifacts/ is missing from the package"
  mkdir -p "$ARTIFACTS_DIR"
  chmod 755 "$ARTIFACTS_DIR" 2>/dev/null || true
  local dir id metadata metadata_id staging target published=0
  for dir in "$src_root"/*/; do
    [[ -d "$dir" ]] || continue
    id=$(basename "$dir")
    if ! is_canonical_build_id "$id"; then
      log "Skipping non-canonical artifact directory: $id"
      continue
    fi
    metadata="$dir/metadata.json"
    if [[ ! -f "$metadata" ]]; then
      log "Skipping artifact directory without metadata.json: $id"
      continue
    fi
    metadata_id=$(metadata_build_id "$metadata")
    if [[ "$metadata_id" != "$id" ]]; then
      log "Skipping artifact directory $id (metadata.buildId is '$metadata_id')"
      continue
    fi
    target="$ARTIFACTS_DIR/$id"
    if [[ -d "$target" ]]; then
      published=$((published + 1))
      continue
    fi
    staging="$ARTIFACTS_DIR/.$id.staging"
    rm -rf "$staging"
    mkdir -p "$staging"
    cp -a "$dir/." "$staging/"
    rm -rf "$target"
    mv "$staging" "$target"
    chmod -R a+rX "$target" 2>/dev/null || true
    log "Published artifact version $id"
    published=$((published + 1))
  done
  # Velopack desktop update feed：版本无关的稳定目录 server-artifacts/desktop/<代号>/，
  # 客户端从 {serverUrl}/dl/desktop/<代号>/ 读取（父提案 C2）。
  if [[ -d "$src_root/desktop" ]]; then
    local desktop_staging="$ARTIFACTS_DIR/.desktop.staging"
    rm -rf "$desktop_staging"
    mkdir -p "$desktop_staging"
    cp -a "$src_root/desktop/." "$desktop_staging/"
    rm -rf "$ARTIFACTS_DIR/desktop"
    mv "$desktop_staging" "$ARTIFACTS_DIR/desktop"
    chmod -R a+rX "$ARTIFACTS_DIR/desktop" 2>/dev/null || true
    log "Published desktop update feed"
  fi
  if [[ "$published" -eq 0 ]]; then
    fail "no valid server-artifacts/<buildId>/ directory found in the package"
  fi
}

write_state() {
  local previous_umask
  previous_umask=$(umask)
  umask 077
  {
    printf 'DEPLOYMENT=%s\n' "$DEPLOYMENT"
    printf 'PORT=%s\n' "$PORT"
    printf 'PUBLIC_URL=%s\n' "$PUBLIC_URL"
    printf 'INSTALL_USER=%s\n' "$INSTALL_USER"
    printf 'DATA_DIR=%s\n' "$DATA_DIR"
    printf 'DB_PASSWORD=%s\n' "$DB_PASSWORD"
    printf 'MEILI_MASTER_KEY=%s\n' "$MEILI_MASTER_KEY"
    printf 'BOOTSTRAP_CODE=%s\n' "$BOOTSTRAP_CODE"
    printf 'SECRET_KEY=%s\n' "$SECRET_KEY"
    printf 'SKIP_MEILISEARCH=%s\n' "$SKIP_MEILISEARCH"
    printf 'WITH_GITEA=%s\n' "$WITH_GITEA"
    printf 'GITEA_HTTP_PORT=%s\n' "$GITEA_HTTP_PORT"
    printf 'GITEA_SSH_PORT=%s\n' "$GITEA_SSH_PORT"
    printf 'GITEA_DB_PASSWORD=%s\n' "$GITEA_DB_PASSWORD"
    printf 'GITEA_ADMIN_PASSWORD=%s\n' "$GITEA_ADMIN_PASSWORD"
    printf 'GITEA_OIDC_SECRET=%s\n' "$GITEA_OIDC_SECRET"
    printf 'GITEA_SERVICE_TOKEN=%s\n' "$GITEA_SERVICE_TOKEN"
    printf 'SERVER_BUILD_ID=%s\n' "$SERVER_BUILD_ID"
    printf 'EXTERNAL_DEPS=%s\n' "$EXTERNAL_DEPS"
    printf 'EXTERNAL_ENV_FILE=%s\n' "$EXTERNAL_ENV_FILE"
    printf 'EXTERNAL_NETWORK=%s\n' "$EXTERNAL_NETWORK"
    printf 'ATTACHMENT_VOLUME=%s\n' "$ATTACHMENT_VOLUME"
  } >"$STATE_FILE"
  chmod 600 "$STATE_FILE"
  umask "$previous_umask"
}

write_compose_external() {
  local previous_umask meili_enabled="0"
  [[ -n "$EXTERNAL_MEILI_URL" ]] && meili_enabled="1"
  previous_umask=$(umask)
  umask 077
  {
    printf 'name: %s\n' "$PROJECT"
    printf 'services:\n'
    printf '  server:\n'
    printf '    image: %s:%s\n' "$SERVER_IMAGE_REPO" "$SERVER_BUILD_ID"
    printf '    container_name: %s\n' "$SERVER_CONTAINER"
    printf '    restart: unless-stopped\n'
    printf '    pull_policy: never\n'
    printf '    logging:\n'
    printf '      driver: json-file\n'
    printf '      options:\n'
    printf '        max-size: "10m"\n'
    printf '        max-file: "3"\n'
    if [[ -n "$EXTERNAL_NETWORK" ]]; then
      printf '    networks:\n'
      printf '      - external-deps\n'
    fi
    printf '    ports:\n'
    printf '      - "%s:%s:%s"\n' "$BIND_IP" "$PORT" "$SERVER_CONTAINER_PORT"
    printf '    environment:\n'
    printf '      BEECODEAI_SERVER_DATABASE_URL: %s\n' "$(compose_quote "$EXTERNAL_DATABASE_URL")"
    printf '      BEECODEAI_SERVER_PUBLIC_URL: %s\n' "$(compose_quote "$PUBLIC_URL")"
    printf '      BEECODEAI_SERVER_INTERNAL_URL: %s\n' "$(compose_quote "$PUBLIC_URL")"
    printf '      BEECODEAI_SERVER_ATTACHMENT_DIR: /var/lib/beecodeai-server/attachments\n'
    printf '      BEECODEAI_SERVER_ARTIFACTS_DIR: /var/lib/beecodeai-server/artifacts\n'
    printf '      BEECODEAI_SERVER_BACKUP_STATUS_DIR: /var/lib/beecodeai-backup/status\n'
    printf '      BEECODEAI_SERVER_DEPLOYMENT: %s\n' "$(compose_quote "$DEPLOYMENT")"
    printf '      BEECODEAI_SERVER_BOOTSTRAP_CODE: %s\n' "$(compose_quote "$BOOTSTRAP_CODE")"
    printf '      BEECODEAI_SERVER_SECRET_KEY: %s\n' "$(compose_quote "$SECRET_KEY")"
    if [[ "$meili_enabled" == "1" ]]; then
      printf '      BEECODEAI_SERVER_MEILISEARCH_URL: %s\n' "$(compose_quote "$EXTERNAL_MEILI_URL")"
      printf '      BEECODEAI_SERVER_MEILISEARCH_API_KEY: %s\n' "$(compose_quote "$EXTERNAL_MEILI_KEY")"
      printf '      BEECODEAI_SERVER_MEILISEARCH_INDEX: %s\n' "$(compose_quote "$EXTERNAL_MEILI_INDEX")"
    fi
    external_env_overrides "$EXTERNAL_ENV_FILE"
    printf '    volumes:\n'
    printf '      - server-attachments:/var/lib/beecodeai-server/attachments\n'
    printf '      - %s:/var/lib/beecodeai-server/artifacts:ro\n' "$ARTIFACTS_DIR"
    printf '      - %s:/var/lib/beecodeai-backup/status:ro\n' "$BACKUP_STATUS_DIR"
    if [[ -n "$EXTERNAL_NETWORK" ]]; then
      printf 'networks:\n'
      printf '  external-deps:\n'
      printf '    external: true\n'
      printf '    name: %s\n' "$EXTERNAL_NETWORK"
    else
      printf 'networks:\n'
      printf '  default:\n'
      printf '    name: %s\n' "${PROJECT}_default"
    fi
    printf 'volumes:\n'
    printf '  server-attachments:\n'
    printf '    external: true\n'
    printf '    name: %s\n' "$ATTACHMENT_VOLUME"
  } >"$COMPOSE_FILE"
  chmod 600 "$COMPOSE_FILE"
  umask "$previous_umask"
}

write_compose() {
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    write_compose_external
    return
  fi
  local meili_enabled="0" previous_umask
  [[ "$SKIP_MEILISEARCH" != "1" ]] && meili_enabled="1"
  previous_umask=$(umask)
  umask 077
  {
    printf 'name: %s\n' "$PROJECT"
    printf 'services:\n'
    printf '  postgres:\n'
    printf '    image: %s\n' "$POSTGRES_IMAGE"
    printf '    container_name: %s\n' "$POSTGRES_CONTAINER"
    printf '    restart: unless-stopped\n'
    printf '    pull_policy: never\n'
    printf '    environment:\n'
    printf '      POSTGRES_USER: beecodeai\n'
    printf '      POSTGRES_PASSWORD: "%s"\n' "$DB_PASSWORD"
    printf '      POSTGRES_DB: beecodeai\n'
    printf '    volumes:\n'
    printf '      - postgres-data:/var/lib/postgresql/data\n'
    printf '    healthcheck:\n'
    printf '      test: ["CMD-SHELL", "pg_isready -U beecodeai -d beecodeai"]\n'
    printf '      interval: 5s\n'
    printf '      timeout: 5s\n'
    printf '      retries: 24\n'
    if [[ "$meili_enabled" == "1" ]]; then
      printf '  meilisearch:\n'
      printf '    image: %s\n' "$MEILISEARCH_IMAGE"
      printf '    container_name: %s\n' "$MEILISEARCH_CONTAINER"
      printf '    restart: unless-stopped\n'
      printf '    pull_policy: never\n'
      printf '    environment:\n'
      printf '      MEILI_ENV: production\n'
      printf '      MEILI_MASTER_KEY: "%s"\n' "$MEILI_MASTER_KEY"
      printf '    volumes:\n'
      printf '      - meilisearch-data:/meili_data\n'
    fi
    if [[ "$WITH_GITEA" == "1" ]]; then
      printf '  gitea:\n'
      printf '    image: %s\n' "$GITEA_IMAGE"
      printf '    container_name: %s\n' "$GITEA_CONTAINER"
      printf '    restart: unless-stopped\n'
      printf '    pull_policy: never\n'
      printf '    depends_on:\n'
      printf '      postgres:\n'
      printf '        condition: service_healthy\n'
      printf '    ports:\n'
      printf '      - "%s:3000"\n' "$GITEA_HTTP_PORT"
      printf '      - "%s:22"\n' "$GITEA_SSH_PORT"
      printf '    environment:\n'
      printf '      GITEA__server__ROOT_URL: %s\n' "$(compose_quote "$GITEA_URL")"
      printf '      GITEA__server__DOMAIN: %s\n' "$(compose_quote "$PUBLIC_HOST")"
      printf '      GITEA__server__SSH_DOMAIN: %s\n' "$(compose_quote "$PUBLIC_HOST")"
      printf '      GITEA__server__SSH_PORT: "%s"\n' "$GITEA_SSH_PORT"
      printf '      GITEA__server__SSH_LISTEN_PORT: "22"\n'
      printf '      GITEA__actions__ENABLED: "true"\n'
      printf '      GITEA__security__INSTALL_LOCK: "true"\n'
      printf '      GITEA__database__DB_TYPE: postgres\n'
      printf '      GITEA__database__HOST: postgres:5432\n'
      printf '      GITEA__database__NAME: %s\n' "$GITEA_DB_NAME"
      printf '      GITEA__database__USER: %s\n' "$GITEA_DB_USER"
      printf '      GITEA__database__PASSWD: %s\n' "$(compose_quote "$GITEA_DB_PASSWORD")"
      printf '      GITEA__database__SSL_MODE: disable\n'
      printf '      NO_PROXY: "server,gitea,postgres,meilisearch,localhost,127.0.0.1"\n'
      printf '      no_proxy: "server,gitea,postgres,meilisearch,localhost,127.0.0.1"\n'
      printf '    volumes:\n'
      printf '      - %s:/data\n' "$GITEA_DATA_DIR"
      printf '    healthcheck:\n'
      printf '      test: ["CMD-SHELL", "curl -fsS http://localhost:3000/api/healthz || exit 1"]\n'
      printf '      interval: 5s\n'
      printf '      timeout: 5s\n'
      printf '      retries: 24\n'
    fi
    printf '  server:\n'
    printf '    image: %s:%s\n' "$SERVER_IMAGE_REPO" "$SERVER_BUILD_ID"
    printf '    container_name: %s\n' "$SERVER_CONTAINER"
    printf '    restart: unless-stopped\n'
    printf '    pull_policy: never\n'
    printf '    depends_on:\n'
    printf '      postgres:\n'
    printf '        condition: service_healthy\n'
    printf '    ports:\n'
    printf '      - "%s:%s:%s"\n' "$BIND_IP" "$PORT" "$SERVER_CONTAINER_PORT"
    printf '    environment:\n'
    printf '      BEECODEAI_SERVER_DATABASE_URL: "postgresql://beecodeai:%s@postgres:5432/beecodeai"\n' "$DB_PASSWORD"
    printf '      BEECODEAI_SERVER_PUBLIC_URL: "%s"\n' "$PUBLIC_URL"
    printf '      BEECODEAI_SERVER_INTERNAL_URL: "%s"\n' "$PUBLIC_URL"
    printf '      BEECODEAI_SERVER_ATTACHMENT_DIR: /var/lib/beecodeai-server/attachments\n'
    printf '      BEECODEAI_SERVER_ARTIFACTS_DIR: /var/lib/beecodeai-server/artifacts\n'
    printf '      BEECODEAI_SERVER_BACKUP_STATUS_DIR: /var/lib/beecodeai-backup/status\n'
    printf '      BEECODEAI_SERVER_DEPLOYMENT: "%s"\n' "$DEPLOYMENT"
    printf '      BEECODEAI_SERVER_BOOTSTRAP_CODE: "%s"\n' "$BOOTSTRAP_CODE"
    printf '      BEECODEAI_SERVER_SECRET_KEY: "%s"\n' "$SECRET_KEY"
    if [[ "$WITH_GITEA" == "1" ]]; then
      printf '      BEECODEAI_SERVER_GITEA_URL: %s\n' "$(compose_quote "$GITEA_URL")"
      printf '      BEECODEAI_SERVER_GITEA_SERVICE_TOKEN: %s\n' "$(compose_quote "$GITEA_SERVICE_TOKEN")"
      printf '      BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME: "beecodeai"\n'
      printf '      BEECODEAI_SERVER_OIDC_CLIENT_ID: "beecodeai"\n'
      printf '      BEECODEAI_SERVER_OIDC_CLIENT_SECRET: %s\n' "$(compose_quote "$GITEA_OIDC_SECRET")"
    fi
    if [[ "$meili_enabled" == "1" ]]; then
      printf '      BEECODEAI_SERVER_MEILISEARCH_URL: http://meilisearch:7700\n'
      printf '      BEECODEAI_SERVER_MEILISEARCH_API_KEY: "%s"\n' "$MEILI_MASTER_KEY"
      printf '      BEECODEAI_SERVER_MEILISEARCH_INDEX: tasks\n'
    fi
    printf '    volumes:\n'
    printf '      - server-attachments:/var/lib/beecodeai-server/attachments\n'
    printf '      - %s:/var/lib/beecodeai-server/artifacts:ro\n' "$ARTIFACTS_DIR"
    printf '      - %s:/var/lib/beecodeai-backup/status:ro\n' "$BACKUP_STATUS_DIR"
    printf 'networks:\n'
    printf '  default:\n'
    printf '    name: %s\n' "${PROJECT}_default"
    printf 'volumes:\n'
    printf '  postgres-data:\n'
    printf '    name: %s\n' "${PROJECT}_postgres-data"
    if [[ "$meili_enabled" == "1" ]]; then
      printf '  meilisearch-data:\n'
      printf '    name: %s\n' "${PROJECT}_meilisearch-data"
    fi
    printf '  server-attachments:\n'
    printf '    external: true\n'
    printf '    name: %s\n' "$ATTACHMENT_VOLUME"
  } >"$COMPOSE_FILE"
  chmod 600 "$COMPOSE_FILE"
  umask "$previous_umask"
}

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

wait_for_health() {
  local timeout="$1" deadline status
  deadline=$(($(date +%s) + timeout))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$SERVER_CONTAINER" 2>/dev/null || true)
    case "$status" in
      healthy) return 0 ;;
      unhealthy) break ;;
    esac
    sleep 2
  done
  printf 'deploy.sh: %s did not become healthy\n' "$SERVER_CONTAINER" >&2
  docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' "$SERVER_CONTAINER" >&2 2>/dev/null || true
  docker logs --tail 100 "$SERVER_CONTAINER" >&2 2>/dev/null || true
  return 1
}

volume_exists() {
  docker volume inspect "$1" >/dev/null 2>&1
}

# Keep ATTACHMENT_VOLUME available before compose up: reuse the deployment's
# existing volume, otherwise create it.
ensure_attachment_volume() {
  local target="$ATTACHMENT_VOLUME"
  if volume_exists "$target"; then
    log "Using existing attachment volume $target"
    return 0
  fi
  docker volume create "$target" >/dev/null || fail "cannot create attachment volume $target"
  log "Created attachment volume $target"
}

print_summary() {
  local show_bootstrap="$1"
  log ""
  log "艺爪编程服务器已就绪。"
  log "  Access URL:     $PUBLIC_URL"
  local default_ip tailscale_name
  default_ip=$(detect_default_route_ip)
  tailscale_name=$(detect_tailscale_dns_name)
  if [[ -n "$tailscale_name" && "$tailscale_name" != "$PUBLIC_HOST" ]]; then
    log "  Tailscale URL:  http://$tailscale_name:$PORT"
  elif [[ -n "$default_ip" && "$default_ip" != "$PUBLIC_HOST" ]]; then
    log "  LAN URL:        http://$default_ip:$PORT"
  fi
  if [[ "$show_bootstrap" == "1" ]]; then
    log "  Bootstrap code: $BOOTSTRAP_CODE"
  fi
  log "  Server version: $SERVER_BUILD_ID"
  if [[ "$WITH_GITEA" == "1" ]]; then
    log "  Gitea:          $GITEA_URL"
    log "  Gitea admin:    $GITEA_ADMIN_USER (password: $GITEA_DATA_DIR/admin-password)"
  fi
  if [[ "$EXTERNAL_DEPS" == "1" && -z "$EXTERNAL_MEILI_URL" ]]; then
    log "  Search:         disabled (no external Meilisearch configured); configure it later in the App"
  elif [[ "$SKIP_MEILISEARCH" == "1" ]]; then
    log "  Search:         disabled (--skip-meilisearch); configure it later in the App"
  fi
  log ""
  log "Next steps:"
  log "  1. Open $PUBLIC_URL and create the first administrator with the bootstrap code."
  log "  2. Add a computer and run its install command on the target machine."
  log "  3. Re-run this script (no action) to upgrade the Server."
}

wait_for_container_health() {
  local container="$1" timeout="$2" deadline status
  deadline=$(($(date +%s) + timeout))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$container" 2>/dev/null || true)
    case "$status" in
      healthy) return 0 ;;
      unhealthy) break ;;
    esac
    sleep 2
  done
  printf 'deploy.sh: %s did not become healthy\n' "$container" >&2
  docker logs --tail 100 "$container" >&2 2>/dev/null || true
  return 1
}

# pg_isready reports ready while initdb is still shutting its temporary server
# down; only a real query proves the final instance accepts connections.
wait_for_postgres() {
  local timeout="$1" deadline
  deadline=$(($(date +%s) + timeout))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if docker exec -u postgres "$POSTGRES_CONTAINER" psql -U beecodeai -d beecodeai -Atc 'select 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  printf 'deploy.sh: %s did not accept queries\n' "$POSTGRES_CONTAINER" >&2
  docker logs --tail 100 "$POSTGRES_CONTAINER" >&2 2>/dev/null || true
  return 1
}

init_gitea_db() {
  log "  [gitea] initializing PostgreSQL database/role"
  docker exec -u postgres "$POSTGRES_CONTAINER" psql -U beecodeai -d beecodeai -v ON_ERROR_STOP=1 -c \
    "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${GITEA_DB_USER}') THEN CREATE ROLE ${GITEA_DB_USER} LOGIN PASSWORD '${GITEA_DB_PASSWORD}'; ELSE ALTER ROLE ${GITEA_DB_USER} LOGIN PASSWORD '${GITEA_DB_PASSWORD}'; END IF; END \$\$;" >/dev/null
  if ! docker exec -u postgres "$POSTGRES_CONTAINER" psql -U beecodeai -d beecodeai -Atc "select 1 from pg_database where datname='${GITEA_DB_NAME}'" | grep -qx 1; then
    docker exec -u postgres "$POSTGRES_CONTAINER" psql -U beecodeai -d beecodeai -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${GITEA_DB_NAME} OWNER ${GITEA_DB_USER}" >/dev/null
  fi
  docker exec -u postgres "$POSTGRES_CONTAINER" psql -U beecodeai -d beecodeai -v ON_ERROR_STOP=1 -c "ALTER DATABASE ${GITEA_DB_NAME} OWNER TO ${GITEA_DB_USER}" >/dev/null
}

init_gitea() {
  local netrc="$GITEA_DATA_DIR/admin.netrc" token_response="$GITEA_DATA_DIR/token-response.json"
  mkdir -p "$GITEA_DATA_DIR"
  printf '%s' "$GITEA_ADMIN_PASSWORD" >"$GITEA_DATA_DIR/admin-password"
  chmod 600 "$GITEA_DATA_DIR/admin-password"
  printf 'machine %s login %s password %s\n' "$PUBLIC_HOST" "$GITEA_ADMIN_USER" "$GITEA_ADMIN_PASSWORD" >"$netrc"
  chmod 600 "$netrc"
  log "  [gitea] ensuring admin user $GITEA_ADMIN_USER"
  docker exec -u git "$GITEA_CONTAINER" gitea admin user create --username "$GITEA_ADMIN_USER" --password "$GITEA_ADMIN_PASSWORD" --email "$GITEA_ADMIN_EMAIL" --admin --must-change-password=false >/dev/null 2>&1 || true
  if ! docker exec -u git "$GITEA_CONTAINER" gitea admin user list 2>/dev/null | awk '{print $2}' | grep -qx "$GITEA_ADMIN_USER"; then
    fail "Gitea admin user $GITEA_ADMIN_USER was not created"
  fi
  log "  [gitea] creating service token"
  local token_name="server-$(random_hex 4)"
  cat >"$GITEA_DATA_DIR/token-request.json" <<EOF
{"name":"$token_name","scopes":["all"]}
EOF
  curl -fsS --netrc-file "$netrc" -X POST "${GITEA_URL}/api/v1/users/${GITEA_ADMIN_USER}/tokens" -H "Content-Type: application/json" -d @"$GITEA_DATA_DIR/token-request.json" >"$token_response" ||
    fail "Gitea service token creation failed"
  GITEA_SERVICE_TOKEN=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$token_response" sha1)
  [ -n "$GITEA_SERVICE_TOKEN" ] || fail "could not parse Gitea service token"
  rm -f "$netrc" "$token_response" "$GITEA_DATA_DIR/token-request.json"
}

configure_gitea_oidc() {
  if [[ "$PUBLIC_HOST" == "127.0.0.1" || "$PUBLIC_HOST" == "localhost" ]]; then
    log "  [gitea] OIDC auto-config skipped: PUBLIC_URL is loopback; configure it manually for browser login"
    return 0
  fi
  if docker exec -u git "$GITEA_CONTAINER" gitea admin auth list 2>/dev/null | grep -q beecodeai; then
    return 0
  fi
  log "  [gitea] adding OIDC source beecodeai"
  docker exec -u git "$GITEA_CONTAINER" gitea admin auth add-oauth \
    --name beecodeai --provider openidConnect \
    --key beecodeai --secret "$GITEA_OIDC_SECRET" \
    --auto-discover-url "${PUBLIC_URL}/.well-known/openid-configuration" \
    --scopes openid --scopes profile --scopes email >/dev/null
}

start_gitea_runner() {
  local token_response="$GITEA_DATA_DIR/runner-response.json" runner_token
  log "  [runner] fetching instance registration token"
  curl -fsS -H "Authorization: token $GITEA_SERVICE_TOKEN" -X POST "${GITEA_URL}/api/v1/admin/actions/runners/registration-token" >"$token_response" ||
    fail "Gitea runner token failed"
  runner_token=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$token_response" token)
  [ -n "$runner_token" ] || fail "could not parse Gitea runner token"
  mkdir -p "$GITEA_DATA_DIR/runner"
  cat >"$GITEA_DATA_DIR/runner/config.yaml" <<EOF
log:
  level: info
runner:
  file: /data/.runner
  capacity: 1
  timeout: 1h
  labels:
    - "ubuntu-latest:docker://${JOB_IMAGE}"
container:
  network: ${PROJECT}_default
cache:
  enabled: true
  dir: /data/cache
host:
  workdir_parent: /data/work
EOF
  docker rm -f "${RUNNER_CONTAINER}" >/dev/null 2>&1 || true
  docker run -d --name "${RUNNER_CONTAINER}" --network "${PROJECT}_default" --restart unless-stopped \
    -v "$GITEA_DATA_DIR/runner:/data" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$GITEA_DATA_DIR/runner/config.yaml:/config.yaml:ro" \
    -e CONFIG_FILE=/config.yaml \
    -e "GITEA_INSTANCE_URL=http://${GITEA_CONTAINER}:3000" \
    -e "NO_PROXY=server,gitea,postgres,meilisearch,localhost,127.0.0.1" \
    -e "no_proxy=server,gitea,postgres,meilisearch,localhost,127.0.0.1" \
    -e "GITEA_RUNNER_REGISTRATION_TOKEN=$runner_token" \
    -e "GITEA_RUNNER_NAME=${PROJECT}-runner" "$RUNNER_IMAGE" >/dev/null
  rm -f "$token_response"
}

check_gitea_legacy_data() {
  local app_ini="$GITEA_DATA_DIR/gitea/conf/app.ini" db="$GITEA_DATA_DIR/gitea/gitea.db"
  if [[ -f "$app_ini" ]] && grep -Eq '^[[:space:]]*DB_TYPE[[:space:]]*=[[:space:]]*sqlite3' "$app_ini"; then
    fail "existing SQLite Gitea data found at $app_ini; this deployment uses PostgreSQL and will not migrate or delete it; move or clear $GITEA_DATA_DIR"
  fi
  if [[ -f "$db" ]]; then
    fail "existing SQLite Gitea database found at $db; this deployment uses PostgreSQL and will not migrate or delete it; move or clear $GITEA_DATA_DIR"
  fi
}

gitea_token_ok() {
  [[ -n "$GITEA_SERVICE_TOKEN" ]] || return 1
  curl -fsS -H "Authorization: token $GITEA_SERVICE_TOKEN" "${GITEA_URL}/api/v1/user" >/dev/null 2>&1
}

ensure_gitea_initialized() {
  if ! gitea_token_ok; then
    log "  [gitea] service token missing or invalid; completing initialization"
    init_gitea
    write_state
    write_compose
    compose up -d server || fail "docker compose up server failed"
    wait_for_health 240 || fail "Server did not become healthy after Gitea init"
  fi
  configure_gitea_oidc
}

do_install() {
  [[ ! -f "$STATE_FILE" ]] ||
    fail "deployment '$DEPLOYMENT' is already installed at $DATA_DIR; re-run to upgrade"
  if [[ -e "$DATA_DIR" && ! -d "$DATA_DIR" ]]; then
    fail "data path exists and is not a directory: $DATA_DIR"
  fi
  if [[ "$WITH_GITEA" == "1" ]]; then
    check_gitea_legacy_data
  fi
  if [[ -d "$DATA_DIR" ]] && [[ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]]; then
    fail "data directory $DATA_DIR is not empty; pass --data-dir <empty path> or remove its contents"
  fi
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null || true
  if [[ "$WITH_GITEA" == "1" ]]; then
    mkdir -p "$GITEA_DATA_DIR"
    chown 1000:1000 "$GITEA_DATA_DIR" 2>/dev/null || true
  fi
  preflight check
  verify_package
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    prepare_external_config
  else
    DB_PASSWORD=$(random_hex 24)
    MEILI_MASTER_KEY=$(random_hex 24)
  fi
  BOOTSTRAP_CODE=$(random_code)
  SECRET_KEY=$(random_hex 32)
  if [[ "$WITH_GITEA" == "1" ]]; then
    [[ -n "$GITEA_DB_PASSWORD" ]] || GITEA_DB_PASSWORD=$(random_hex 24)
    [[ -n "$GITEA_ADMIN_PASSWORD" ]] || GITEA_ADMIN_PASSWORD=$(random_hex 12)
    [[ -n "$GITEA_OIDC_SECRET" ]] || GITEA_OIDC_SECRET=$(random_hex 24)
  fi
  SERVER_BUILD_ID=$(latest_package_build_id)
  [[ -n "$SERVER_BUILD_ID" ]] || fail "no server-artifacts/<buildId>/ directory found in the package"
  load_images
  docker image inspect "$SERVER_IMAGE_REPO:$SERVER_BUILD_ID" >/dev/null 2>&1 ||
    fail "server.docker does not contain $SERVER_IMAGE_REPO:$SERVER_BUILD_ID"
  copy_artifacts
  write_state
  write_compose
  ensure_attachment_volume
  ensure_backup_status_dir
  if [[ "$WITH_GITEA" == "1" ]]; then
    log "Starting PostgreSQL and Gitea, then Server"
    compose up -d postgres || fail "docker compose up postgres failed"
    wait_for_postgres 120 || fail "PostgreSQL did not accept queries"
    init_gitea_db
    if [[ "$SKIP_MEILISEARCH" != "1" ]]; then
      compose up -d meilisearch || fail "docker compose up meilisearch failed"
    fi
    log "  [server] starting with Gitea OIDC config"
    compose up -d server || fail "docker compose up server failed"
    wait_for_health 240 || fail "Server did not become healthy"
    compose up -d gitea || fail "docker compose up gitea failed"
    wait_for_container_health "$GITEA_CONTAINER" 180 || fail "Gitea did not become healthy"
    init_gitea
    write_state
    write_compose
    compose up -d server || fail "docker compose up server failed"
    wait_for_health 240 || fail "Server did not become healthy"
    configure_gitea_oidc
    start_gitea_runner
  elif [[ "$EXTERNAL_DEPS" == "1" ]]; then
    log "Starting Server with external PostgreSQL/Meilisearch"
    compose up -d || fail "docker compose up failed"
    wait_for_health 240 || fail "Server did not become healthy"
  else
    log "Starting PostgreSQL, Meilisearch and Server"
    compose up -d || fail "docker compose up failed"
    wait_for_health 240 || fail "Server did not become healthy"
  fi
  print_summary 1
}

do_upgrade() {
  [[ -f "$STATE_FILE" ]] ||
    fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR; run: deploy.sh install"
  local port_changed=0 check_port="skip"
  if [[ -n "$PORT_ARG" && "$PORT_ARG" != "$STORED_PORT" ]]; then
    port_changed=1
    check_port="check"
  fi
  preflight "$check_port"
  if [[ "$WITH_GITEA" == "1" ]]; then
    check_gitea_legacy_data
  fi
  verify_package
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    prepare_external_config
  fi
  SERVER_BUILD_ID=$(latest_package_build_id)
  [[ -n "$SERVER_BUILD_ID" ]] || fail "no server-artifacts/<buildId>/ directory found in the package"
  load_images
  docker image inspect "$SERVER_IMAGE_REPO:$SERVER_BUILD_ID" >/dev/null 2>&1 ||
    fail "server.docker does not contain $SERVER_IMAGE_REPO:$SERVER_BUILD_ID"
  copy_artifacts
  [[ -n "${SECRET_KEY:-}" ]] || SECRET_KEY=$(random_hex 32)
  if [[ "$WITH_GITEA" == "1" && -z "$GITEA_ADMIN_PASSWORD" ]]; then
    fail "Gitea is enabled but not initialized; install a fresh deployment with --with-gitea"
  fi
  write_compose
  ensure_attachment_volume
  ensure_backup_status_dir
  log "Upgrading Server to $SERVER_BUILD_ID (data volumes are kept)"
  if [[ "$WITH_GITEA" == "1" ]]; then
    # An interrupted install can leave the deployment without the Gitea
    # database/role. Create them before compose starts Gitea; otherwise Gitea
    # fails authentication and never reaches ensure_gitea_initialized.
    log "  [gitea] ensuring PostgreSQL is ready"
    compose up -d postgres || fail "docker compose up postgres failed"
    wait_for_postgres 120 || fail "PostgreSQL did not accept queries after upgrade"
    init_gitea_db
  fi
  compose up -d || fail "docker compose up failed"
  wait_for_health 240 || fail "Server did not become healthy after upgrade"
  if [[ "$WITH_GITEA" == "1" ]]; then
    wait_for_container_health "$GITEA_CONTAINER" 180 || fail "Gitea did not become healthy after upgrade"
    ensure_gitea_initialized
    start_gitea_runner
  fi
  write_state
  log "Upgraded to $SERVER_BUILD_ID"
  if [[ "$port_changed" == "1" ]]; then
    log "Server now listens on port $PORT"
  fi
  print_summary 0
}

do_status() {
  if [[ ! -f "$STATE_FILE" ]]; then
    log "Deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
    return 0
  fi
  local version="$SERVER_BUILD_ID"
  [[ -n "$version" ]] || version="unknown"
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    EXTERNAL_MEILI_URL=""
    read_external_config "$EXTERNAL_ENV_FILE" >/dev/null 2>&1 || true
  fi
  log "Deployment:     $DEPLOYMENT"
  log "Data dir:       $DATA_DIR"
  log "Public URL:     $PUBLIC_URL"
  log "Port:           $PORT"
  log "Server version: $version"
  log "Dependencies:   $(dependency_summary)"
  log "Artifacts:"
  if [[ -d "$ARTIFACTS_DIR" ]]; then
    find "$ARTIFACTS_DIR" -mindepth 1 -maxdepth 1 -type d -printf '  %f\n' 2>/dev/null | sort || true
  fi
  if [[ -f "$COMPOSE_FILE" ]]; then
    compose ps || true
  fi
  local status
  status=$(docker inspect --format '{{.State.Health.Status}}' "$SERVER_CONTAINER" 2>/dev/null || true)
  [[ -n "$status" ]] && log "Server health:  $status"
  if [[ "$WITH_GITEA" == "1" ]]; then
    status=$(docker inspect --format '{{.State.Health.Status}}' "$GITEA_CONTAINER" 2>/dev/null || true)
    [[ -n "$status" ]] && log "Gitea health:   $status"
  fi
  log "Backup status:  $BACKUP_STATUS_DIR"
  local latest=""
  if [[ -r "$BACKUP_STATUS_DIR" ]]; then
    if [[ -f "$BACKUP_STATUS_DIR/enabled.json" ]]; then
      latest=$(find "$BACKUP_STATUS_DIR" -mindepth 2 -maxdepth 2 -name '*.jsonl' -printf '%p\n' 2>/dev/null | sort | tail -1)
      if [[ -n "$latest" ]]; then
        log "Backup enabled:  yes; latest run: ${latest#"$BACKUP_STATUS_DIR"/}"
      else
        log "Backup enabled:  yes; no run file yet"
      fi
    else
      log "Backup enabled:  no (enabled.json missing)"
    fi
  else
    log "Backup enabled:  unknown (status dir not readable)"
  fi
  return 0
}

do_uninstall() {
  [[ -f "$STATE_FILE" ]] || fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
  if [[ "$WITH_GITEA" == "1" ]]; then
    docker rm -f "$RUNNER_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ -f "$COMPOSE_FILE" ]]; then
    compose down || fail "docker compose down failed"
  fi
  local -a managed=("$SERVER_CONTAINER")
  if [[ "$EXTERNAL_DEPS" != "1" ]]; then
    managed+=("$MEILISEARCH_CONTAINER" "$POSTGRES_CONTAINER")
  fi
  local name
  for name in "${managed[@]}"; do
    docker rm -f "$name" >/dev/null 2>&1 || true
  done
  log "Containers and network removed. Data volumes are preserved:"
  docker volume ls --format '{{.Name}}' | grep -E "^${PROJECT}[-_]" | sed 's/^/  /' || true
  log "Artifacts and deployment state are kept in $DATA_DIR"
}

INSTALL_USER=$(printenv SUDO_USER 2>/dev/null || true)
[[ -n "$INSTALL_USER" ]] || INSTALL_USER=$(id -un)
[[ -n "$INSTALL_USER" ]] || INSTALL_USER="root"
if [[ -z "$DATA_DIR_ARG" ]]; then
  DATA_DIR="$(user_home "$INSTALL_USER")/deploy/beecodeai-$DEPLOYMENT"
else
  DATA_DIR="$DATA_DIR_ARG"
fi
STATE_FILE="$DATA_DIR/deploy.env"
COMPOSE_FILE="$DATA_DIR/docker-compose.yaml"
EXTERNAL_ENV_FILE="$DATA_DIR/external.env"
ARTIFACTS_DIR="$DATA_DIR/server-artifacts"
PROJECT="beecodeai-$DEPLOYMENT"
POSTGRES_CONTAINER="beecodeai-postgres-$DEPLOYMENT"
MEILISEARCH_CONTAINER="beecodeai-meilisearch-$DEPLOYMENT"
SERVER_CONTAINER="beecodeai-server-$DEPLOYMENT"
GITEA_CONTAINER="beecodeai-gitea-$DEPLOYMENT"
RUNNER_CONTAINER="beecodeai-runner-$DEPLOYMENT"
GITEA_DATA_DIR="$DATA_DIR/gitea"
GITEA_DB_NAME="gitea"
GITEA_DB_USER="gitea"
# 每个部署只挂载自己的备份状态目录；BEECODEAI_DEPLOY_BACKUP_STATUS_DIR 是内部覆盖点。
BACKUP_STATUS_DIR="${BEECODEAI_DEPLOY_BACKUP_STATUS_DIR:-/var/lib/beecodeai-backup/status/$DEPLOYMENT}"

if [[ -f "$STATE_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$STATE_FILE"
  set +a
  STORED_PORT="$PORT"
fi
[[ "$WITH_GITEA_ARG" == "1" ]] && WITH_GITEA=1
[[ -n "$GITEA_HTTP_PORT_ARG" ]] && GITEA_HTTP_PORT="$GITEA_HTTP_PORT_ARG"
[[ -n "$GITEA_SSH_PORT_ARG" ]] && GITEA_SSH_PORT="$GITEA_SSH_PORT_ARG"
[[ -n "$PORT_ARG" ]] && PORT="$PORT_ARG"
[[ -z "$PORT" ]] && PORT="$DEFAULT_PORT"
if [[ "$WITH_GITEA" == "1" ]]; then
  [[ "$GITEA_HTTP_PORT" =~ ^[0-9]+$ && "$GITEA_HTTP_PORT" -ge 1 && "$GITEA_HTTP_PORT" -le 65535 ]] ||
    fail "invalid --gitea-http-port '$GITEA_HTTP_PORT'"
  [[ "$GITEA_SSH_PORT" =~ ^[0-9]+$ && "$GITEA_SSH_PORT" -ge 1 && "$GITEA_SSH_PORT" -le 65535 ]] ||
    fail "invalid --gitea-ssh-port '$GITEA_SSH_PORT'"
  [[ "$GITEA_HTTP_PORT" != "$PORT" ]] || fail "--gitea-http-port must differ from --port"
  [[ "$GITEA_SSH_PORT" != "$PORT" ]] || fail "--gitea-ssh-port must differ from --port"
  [[ "$GITEA_HTTP_PORT" != "$GITEA_SSH_PORT" ]] || fail "--gitea-http-port and --gitea-ssh-port must differ"
fi
[[ -n "$PUBLIC_URL_ARG" ]] && PUBLIC_URL="$PUBLIC_URL_ARG"
[[ "$SKIP_MEILI_ARG" == "1" ]] && SKIP_MEILISEARCH=1
[[ -n "$ATTACHMENT_VOLUME_ARG" ]] && ATTACHMENT_VOLUME="$ATTACHMENT_VOLUME_ARG"
[[ -n "$ATTACHMENT_VOLUME" ]] || ATTACHMENT_VOLUME="${PROJECT}-server-attachments"

# Dependency mode is fixed at install time. --external-env-file selects external
# mode on a fresh install or refreshes the config of an installed external
# deployment; it never converts an installed bundled deployment (or vice versa).
if [[ -f "$STATE_FILE" ]]; then
  EFFECTIVE_EXTERNAL="$EXTERNAL_DEPS"
else
  EFFECTIVE_EXTERNAL=0
  [[ -n "$EXTERNAL_ENV_FILE_ARG" ]] && EFFECTIVE_EXTERNAL=1
fi
[[ "$EFFECTIVE_EXTERNAL" == "1" ]] || EFFECTIVE_EXTERNAL=0
if [[ -n "$EXTERNAL_ENV_FILE_ARG" && "$EFFECTIVE_EXTERNAL" != "1" ]]; then
  fail "--external-env-file cannot switch an installed bundled deployment to external mode"
fi
if [[ "$EFFECTIVE_EXTERNAL" == "1" && "$SKIP_MEILI_ARG" == "1" ]]; then
  fail "--external-env-file and --skip-meilisearch are mutually exclusive"
fi
if [[ -n "$EXTERNAL_NETWORK_ARG" && "$EFFECTIVE_EXTERNAL" != "1" ]]; then
  fail "--external-network requires --external-env-file (external mode)"
fi
EXTERNAL_DEPS="$EFFECTIVE_EXTERNAL"
if [[ "$WITH_GITEA" == "1" && "$EXTERNAL_DEPS" == "1" ]]; then
  fail "--with-gitea currently requires bundled PostgreSQL; use git/install-git.sh for external PG"
fi
if [[ -n "$EXTERNAL_NETWORK_ARG" ]]; then
  EXTERNAL_NETWORK="$EXTERNAL_NETWORK_ARG"
fi
if [[ -n "$EXTERNAL_NETWORK" && ! "$EXTERNAL_NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  fail "invalid external network name '$EXTERNAL_NETWORK'"
fi

if [[ -z "$PUBLIC_URL" ]]; then
  detected_host=$(detect_public_host)
  [[ -n "$detected_host" ]] ||
    fail "cannot auto-detect a public host; pass --public-url http://<host>:$PORT"
  PUBLIC_URL="http://$detected_host:$PORT"
fi
[[ "$PUBLIC_URL" =~ $PUBLIC_URL_PATTERN ]] || fail "invalid public URL '$PUBLIC_URL'"
PUBLIC_HOST=$(printf '%s' "$PUBLIC_URL" | sed -E 's#^https?://##')
PUBLIC_HOST=$(printf '%s' "$PUBLIC_HOST" | sed -E 's#[/:].*##')
# Listen on all interfaces: a one-command install cannot know which address
# clients will use, and binding a single IP breaks when the address changes.
# Restrict exposure with the firewall or a reverse proxy instead.
BIND_IP="0.0.0.0"
if [[ "$WITH_GITEA" == "1" ]]; then
  if [[ "$PUBLIC_URL" == https://* ]]; then
    fail "--with-gitea currently requires an http public URL; use git/install-git.sh behind your TLS reverse proxy"
  fi
  GITEA_URL="${PUBLIC_URL%%:*}://$PUBLIC_HOST:$GITEA_HTTP_PORT"
fi

if [[ -z "$ACTION" ]]; then
  if [[ -f "$STATE_FILE" ]]; then ACTION="upgrade"; else ACTION="install"; fi
fi

case "$ACTION" in
  install) do_install ;;
  upgrade) do_upgrade ;;
  status) do_status ;;
  uninstall) do_uninstall ;;
  *) fail "unknown action: $ACTION" ;;
esac
