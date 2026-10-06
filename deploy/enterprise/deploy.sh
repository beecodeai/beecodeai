#!/usr/bin/env bash
# BeeCodeAI enterprise Server deployment.
#
# Runs from the root of an enterprise offline package that contains:
#   server.docker, images/postgres17.docker, images/meilisearch.docker,
#   server-artifacts/<buildId>/, SHA256SUMS (optional)
#
# By default it loads the bundled images without pulling, starts PostgreSQL 17,
# Meilisearch and the Server with Docker Compose, publishes the bundled
# daemon/APK artifacts read-only under /dl, and reuses the existing data
# volumes on every later run.
#
#   deploy.sh [install|upgrade|status|uninstall]
#     --deployment <name>    default: default
#     --port <port>          default: 9630
#     --public-url <URL>     default: auto-detect the Tailscale primary IP
#     --data-dir <path>      default: <install user HOME>/deploy/beecodeai-<deployment>
#     --skip-meilisearch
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
usage() { sed -n '2,21p' "$0" | sed 's/^# *//'; }

ACTION=""
DEPLOYMENT="default"
PORT=""
PUBLIC_URL=""
DATA_DIR=""
SKIP_MEILISEARCH=0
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
MIGRATED_FROM=""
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

is_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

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

detect_public_ip() {
  local ip=""
  if command -v tailscale >/dev/null 2>&1; then
    ip=$(tailscale ip -4 2>/dev/null | sed -n '1p')
  fi
  if [[ -z "$ip" ]] && command -v hostname >/dev/null 2>&1; then
    ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi
  if [[ -z "$ip" ]] && command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 route get 1.1.1.1 2>/dev/null |
      awk '{for (i = 1; i <= NF; i++) if ($i == "src") print $(i + 1)}' | sed -n '1p')
  fi
  printf '%s' "$ip"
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

preflight() {
  local check_port="$1"
  [[ -n "$check_port" ]] || check_port="check"
  [[ "$(uname -s)" == "Linux" ]] || fail "only Linux is supported (found $(uname -s))"
  command -v docker >/dev/null 2>&1 || fail "docker is required"
  docker info >/dev/null 2>&1 || fail "the docker daemon is not reachable"
  docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required"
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

# 一次性回填存量任务的创建人/负责人/关注/置顶（任务 43648）。
# 幂等：已回填过再跑为 0 变更。运行在 Server 容器内（dist/ 入口），先 dry-run 再 apply。
run_task_collaboration_backfill() {
  log "Backfilling task collaboration fields (createdBy/owner/watching/pinned)"
  compose exec -T server node dist/backfill-task-collaboration.js ||
    fail "task collaboration backfill dry-run failed"
  compose exec -T server node dist/backfill-task-collaboration.js --apply ||
    fail "task collaboration backfill apply failed"
}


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

volume_mountpoint() {
  docker volume inspect --format '{{.Mountpoint}}' "$1" 2>/dev/null
}

volume_file_count() {
  find "$1" -type f 2>/dev/null | wc -l | tr -d ' '
}

volume_byte_count() {
  find "$1" -type f -printf '%s\n' 2>/dev/null | awk '{sum += $1} END {print sum + 0}'
}

attachment_volume_in_use() {
  docker inspect --format \
    '{{range .Mounts}}{{if eq .Destination "/var/lib/beecodeai-server/attachments"}}{{.Name}}{{end}}{{end}}' \
    "$SERVER_CONTAINER" 2>/dev/null || true
}

write_migration_marker() {
  local source="$1" target="$2" previous_umask
  previous_umask=$(umask)
  umask 077
  printf 'SOURCE=%s\nTARGET=%s\n' "$source" "$target" >"$MIGRATION_MARKER"
  umask "$previous_umask"
}

# Keep ATTACHMENT_VOLUME available before compose up. Docker has no volume
# rename, so an obsolete compose-prefixed attachment volume is copied,
# verified, and only removed after the new container is healthy. The pending
# marker makes an interrupted migration resumable without ever mounting a
# half-copied volume.
ensure_attachment_volume() {
  local target="$ATTACHMENT_VOLUME" source="" mounted=""
  local legacy="beecodeai-${DEPLOYMENT}_server-attachments"
  local marker_source="" marker_target=""
  local source_mp target_mp source_count target_count source_bytes target_bytes
  MIGRATED_FROM=""

  if [[ -f "$MIGRATION_MARKER" ]]; then
    marker_source=$(parse_external_value "$MIGRATION_MARKER" SOURCE)
    marker_target=$(parse_external_value "$MIGRATION_MARKER" TARGET)
    [[ "$marker_target" == "$target" ]] ||
      fail "pending attachment volume migration targets '$marker_target' but '$target' was requested; resolve $MIGRATION_MARKER first"
    if [[ -n "$marker_source" && "$marker_source" != "$target" ]] && ! volume_exists "$marker_source"; then
      if volume_exists "$target"; then
        log "Attachment volume migration already finished; clearing $MIGRATION_MARKER"
        rm -f "$MIGRATION_MARKER"
        return 0
      fi
      fail "attachment migration source volume '$marker_source' no longer exists; resolve $MIGRATION_MARKER manually"
    fi
    log "Resuming interrupted attachment volume migration ($marker_source -> $target)"
    docker rm -f "$SERVER_CONTAINER" >/dev/null 2>&1 || true
    docker volume rm "$target" >/dev/null 2>&1 || true
    source="$marker_source"
  elif volume_exists "$target"; then
    log "Using existing attachment volume $target"
    if volume_exists "$legacy"; then
      printf 'deploy.sh: warning: legacy attachment volume %s still exists; remove it manually after verifying %s\n' \
        "$legacy" "$target" >&2
    fi
    return 0
  else
    mounted=$(attachment_volume_in_use)
    if [[ -n "$mounted" && "$mounted" != "$target" ]]; then
      source="$mounted"
    elif volume_exists "$legacy"; then
      source="$legacy"
    fi
  fi

  if [[ -z "$source" ]]; then
    if volume_exists "beecodeai-server-attachments"; then
      fail "attachment volume '$target' does not exist, but legacy volume 'beecodeai-server-attachments' does; pass --attachment-volume beecodeai-server-attachments to reuse it, or migrate the data manually"
    fi
    docker volume create "$target" >/dev/null || fail "cannot create attachment volume $target"
    log "Created attachment volume $target"
    return 0
  fi

  [[ "$source" != "$target" ]] || return 0
  volume_exists "$source" ||
    fail "attachment migration source volume '$source' does not exist (target left untouched)"

  write_migration_marker "$source" "$target"
  docker volume create "$target" >/dev/null ||
    fail "cannot create attachment volume $target (old volume kept: $source)"
  if docker inspect "$SERVER_CONTAINER" >/dev/null 2>&1; then
    docker stop "$SERVER_CONTAINER" >/dev/null ||
      fail "cannot stop $SERVER_CONTAINER before attachment volume migration (old volume kept: $source)"
  fi
  source_mp=$(volume_mountpoint "$source")
  target_mp=$(volume_mountpoint "$target")
  [[ -n "$source_mp" && -n "$target_mp" ]] ||
    fail "cannot resolve attachment volume mountpoints (old volume kept: $source)"
  log "Migrating attachment volume $source -> $target"
  cp -a "$source_mp/." "$target_mp/" ||
    fail "cannot copy attachment volume data (old volume kept: $source)"
  source_count=$(volume_file_count "$source_mp")
  source_bytes=$(volume_byte_count "$source_mp")
  target_count=$(volume_file_count "$target_mp")
  target_bytes=$(volume_byte_count "$target_mp")
  if [[ "$source_count" != "$target_count" || "$source_bytes" != "$target_bytes" ]]; then
    fail "attachment volume migration verification failed (old volume kept: $source): source $source_count files/$source_bytes bytes, target $target_count files/$target_bytes bytes"
  fi
  log "Attachment volume copied and verified ($source_count files, $source_bytes bytes)"
  docker rm -f "$SERVER_CONTAINER" >/dev/null 2>&1 || true
  MIGRATED_FROM="$source"
}

finalize_attachment_migration() {
  [[ -n "$MIGRATED_FROM" ]] || return 0
  docker volume rm "$MIGRATED_FROM" >/dev/null ||
    fail "cannot remove old attachment volume $MIGRATED_FROM after successful migration"
  rm -f "$MIGRATION_MARKER"
  log "Removed old attachment volume $MIGRATED_FROM"
  MIGRATED_FROM=""
}

print_summary() {
  local show_bootstrap="$1"
  log ""
  log "艺爪编程服务器已就绪。"
  log "  Access URL:     $PUBLIC_URL"
  if [[ "$show_bootstrap" == "1" ]]; then
    log "  Bootstrap code: $BOOTSTRAP_CODE"
  fi
  log "  Server version: $SERVER_BUILD_ID"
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

do_install() {
  [[ ! -f "$STATE_FILE" ]] ||
    fail "deployment '$DEPLOYMENT' is already installed at $DATA_DIR; re-run to upgrade"
  if [[ -e "$DATA_DIR" && ! -d "$DATA_DIR" ]]; then
    fail "data path exists and is not a directory: $DATA_DIR"
  fi
  if [[ -d "$DATA_DIR" ]] && [[ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]]; then
    fail "data directory $DATA_DIR is not empty; pass --data-dir <empty path> or remove its contents"
  fi
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null || true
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
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    log "Starting Server with external PostgreSQL/Meilisearch"
  else
    log "Starting PostgreSQL, Meilisearch and Server"
  fi
  compose up -d || fail "docker compose up failed"
  wait_for_health 240 || fail "Server did not become healthy"
  finalize_attachment_migration
  run_task_collaboration_backfill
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
  write_state
  write_compose
  ensure_attachment_volume
  ensure_backup_status_dir
  log "Upgrading Server to $SERVER_BUILD_ID (data volumes are kept)"
  compose up -d || fail "docker compose up failed"
  wait_for_health 240 || fail "Server did not become healthy after upgrade"
  finalize_attachment_migration
  run_task_collaboration_backfill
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
MIGRATION_MARKER="$DATA_DIR/.attachment-migration"
ARTIFACTS_DIR="$DATA_DIR/server-artifacts"
PROJECT="beecodeai-$DEPLOYMENT"
POSTGRES_CONTAINER="beecodeai-postgres-$DEPLOYMENT"
MEILISEARCH_CONTAINER="beecodeai-meilisearch-$DEPLOYMENT"
SERVER_CONTAINER="beecodeai-server-$DEPLOYMENT"
# 每个部署只挂载自己的备份状态目录；BEECODEAI_DEPLOY_BACKUP_STATUS_DIR 是内部覆盖点。
BACKUP_STATUS_DIR="${BEECODEAI_DEPLOY_BACKUP_STATUS_DIR:-/var/lib/beecodeai-backup/status/$DEPLOYMENT}"

if [[ -f "$STATE_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$STATE_FILE"
  set +a
  STORED_PORT="$PORT"
fi
# 不做旧版兼容：检测到旧命名直接报错，避免把已有部署当新装重写密钥/compose。
if [[ ! -f "$STATE_FILE" && -f "$DATA_DIR/deploy.$DEPLOYMENT.env" ]]; then
  fail "legacy deployment file found: $DATA_DIR/deploy.$DEPLOYMENT.env; migrate to deploy.env/external.env/docker-compose.yaml per RUNBOOK, then re-run"
fi
[[ -n "$PORT_ARG" ]] && PORT="$PORT_ARG"
[[ -z "$PORT" ]] && PORT="$DEFAULT_PORT"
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
if [[ -n "$EXTERNAL_NETWORK_ARG" ]]; then
  EXTERNAL_NETWORK="$EXTERNAL_NETWORK_ARG"
fi
if [[ -n "$EXTERNAL_NETWORK" && ! "$EXTERNAL_NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  fail "invalid external network name '$EXTERNAL_NETWORK'"
fi

if [[ -z "$PUBLIC_URL" ]]; then
  detected_ip=$(detect_public_ip)
  [[ -n "$detected_ip" ]] ||
    fail "cannot auto-detect a public IP; pass --public-url http://<host>:$PORT"
  PUBLIC_URL="http://$detected_ip:$PORT"
fi
[[ "$PUBLIC_URL" =~ $PUBLIC_URL_PATTERN ]] || fail "invalid public URL '$PUBLIC_URL'"
PUBLIC_HOST=$(printf '%s' "$PUBLIC_URL" | sed -E 's#^https?://##')
PUBLIC_HOST=$(printf '%s' "$PUBLIC_HOST" | sed -E 's#[/:].*##')
if is_ipv4 "$PUBLIC_HOST"; then
  BIND_IP="$PUBLIC_HOST"
else
  BIND_IP="0.0.0.0"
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
