#!/usr/bin/env bash
# Shared helpers for the enterprise component installers.
#
# Sourced by deploy.sh and components/*/install.sh. Keep this file free of
# deployment-specific policy: it only knows how to read/write deploy.env,
# render compose invocations, wait for health and talk to Docker.
#
# 配置契约（与 docs/enterprise-runbook.md 一致）：
# - deploy.env 是纯 KEY=value 文本，不 source、不做 shell 展开；同名键后者为准。
# - 所有写入走 env_set：只替换/追加本次点名的键，其它行原样保留，原子 rename。
# - 组件安装器只写自己的键；部署级键由 deploy.sh 写，组件只读。
set -euo pipefail
# 这个文件由安装器 source；变量在调用方使用，shellcheck 在单文件模式下会误报。
# shellcheck disable=SC2034

COMPONENT_LIB_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
PACKAGE_DIR=$(cd -- "$COMPONENT_LIB_DIR/../.." && pwd -P)
readonly COMPONENT_LIB_DIR PACKAGE_DIR

CONFIG_FILE="$PACKAGE_DIR/deploy.env"
DATA_DIR="$PACKAGE_DIR/data"
readonly CONFIG_FILE DATA_DIR

POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:17.11-bookworm}"
MEILISEARCH_IMAGE="${MEILISEARCH_IMAGE:-getmeili/meilisearch:v1.53.1}"
GITEA_IMAGE="${GITEA_IMAGE:-gitea/gitea:1.27.3}"
RUNNER_IMAGE="${RUNNER_IMAGE:-gitea/act_runner:0.6.1}"
JOB_IMAGE="${JOB_IMAGE:-node:24-bookworm-slim}"
SERVER_IMAGE_REPO="${SERVER_IMAGE_REPO:-beecodeai-server}"
BIND_IP="${BIND_IP:-0.0.0.0}"
readonly POSTGRES_IMAGE MEILISEARCH_IMAGE GITEA_IMAGE RUNNER_IMAGE JOB_IMAGE SERVER_IMAGE_REPO

log() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 1
}

require_root() {
  [[ "$(printenv BEECODEAI_DEPLOY_TEST_ROOT 2>/dev/null || true)" == "1" ]] && return 0
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || fail "root is required; run via sudo ./deploy.sh"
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

user_home() {
  local user="$1" home=""
  home=$(getent passwd "$user" 2>/dev/null | awk -F: 'NR == 1 {print $6}')
  [[ -n "$home" ]] || home=$(eval printf '%s' "~$user")
  printf '%s' "$home"
}

default_data_dir() {
  local deployment="$1" user home
  user=$(printenv SUDO_USER 2>/dev/null || true)
  [[ -n "$user" ]] || user=$(id -un)
  home=$(user_home "$user")
  printf '%s/deploy/beecodeai-%s' "$home" "$deployment"
}

# .pgpass 字段转义：反斜杠和冒号需要加反斜杠。
pgpass_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/:/\\:/g'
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

# 读取一个键的最后一次出现；文件不存在或键缺失输出空串。
env_get() {
  local file="$1" want="$2" line value=""
  [[ -f "$file" ]] || { printf ''; return 0; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ "$line" == "$want="* ]] || continue
    value=${line#*=}
  done <"$file"
  printf '%s' "$value"
}

# 原子 merge 写入：只替换/追加点名的键，保留其它行（含未知键、顺序、注释）。
env_set() {
  local file="$1"; shift
  local -A values=() emitted=()
  local pair key k line dir tmp
  (($# > 0)) || return 0
  for pair in "$@"; do
    key=${pair%%=*}
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "invalid deploy.env key: $key"
    [[ "$pair" != *$'\n'* ]] || fail "deploy.env value must not contain a newline: $key"
    values[$key]=${pair#*=}
  done
  dir=$(dirname -- "$file")
  mkdir -p "$dir"
  tmp=$(mktemp "$dir/.deploy-env.XXXXXX")
  chmod 600 "$tmp"
  if [[ -f "$file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line=${line%$'\r'}
      if [[ "$line" == *=* ]]; then
        k=${line%%=*}
        if [[ -n "${values[$k]+x}" ]]; then
          if [[ -z "${emitted[$k]+x}" ]]; then
            printf '%s=%s\n' "$k" "${values[$k]}" >>"$tmp"
            emitted[$k]=1
          fi
          continue
        fi
      fi
      printf '%s\n' "$line" >>"$tmp"
    done <"$file"
  fi
  for pair in "$@"; do
    key=${pair%%=*}
    if [[ -z "${emitted[$key]+x}" ]]; then
      printf '%s=%s\n' "$key" "${values[$key]}" >>"$tmp"
      emitted[$key]=1
    fi
  done
  mv -f -- "$tmp" "$file"
  chmod 600 "$file"
}

env_require() {
  local file="$1" key="$2" value
  value=$(env_get "$file" "$key")
  [[ -n "$value" ]] || fail "deploy.env is missing $key: $file"
  printf '%s' "$value"
}

env_load() {
  local file="$1" line key
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || continue
    key=${line%%=*}
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    [[ -n "${line#*=}" ]] || continue
    export "$key=${line#*=}"
  done <"$file"
}

ensure_deploy_env() {
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null || true
  [[ -f "$CONFIG_FILE" ]] || { : >"$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"; }

  local deployment marker port bind_ip public_url oidc_client oidc_secret server_secret
  local db_password secret_key bootstrap_code gitea_http gitea_ssh
  deployment=$(env_get "$CONFIG_FILE" DEPLOYMENT)
  [[ -n "$deployment" ]] || deployment=default
  [[ "$deployment" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] ||
    fail "invalid DEPLOYMENT '$deployment' (lowercase letters/digits/hyphen, max 31)"

  marker="$DATA_DIR/deployment"
  if [[ -f "$marker" ]]; then
    [[ "$(tr -d '\r\n' <"$marker")" == "$deployment" ]] ||
      fail "DEPLOYMENT=$deployment does not match data/deployment ($(tr -d '\r\n' <"$marker")); restore the original value or clean data/ and old volumes first"
  else
    printf '%s\n' "$deployment" >"$marker"
    chmod 600 "$marker"
  fi

  port=$(env_get "$CONFIG_FILE" PORT); [[ -n "$port" ]] || port=9630
  [[ "$port" =~ ^[0-9]+$ ]] || fail "invalid PORT '$port'"
  bind_ip=$(env_get "$CONFIG_FILE" BIND_IP); [[ -n "$bind_ip" ]] || bind_ip=0.0.0.0
  gitea_http=$(env_get "$CONFIG_FILE" GITEA_HTTP_PORT); [[ -n "$gitea_http" ]] || gitea_http=13300
  gitea_ssh=$(env_get "$CONFIG_FILE" GITEA_SSH_PORT); [[ -n "$gitea_ssh" ]] || gitea_ssh=13322
  public_url=$(env_get "$CONFIG_FILE" PUBLIC_URL)
  if [[ -z "$public_url" ]]; then
    local detected
    detected=$(detect_public_host)
    [[ -n "$detected" ]] && public_url="http://$detected:$port"
  fi
  oidc_client=$(env_get "$CONFIG_FILE" OIDC_CLIENT_ID); [[ -n "$oidc_client" ]] || oidc_client=beecodeai
  oidc_secret=$(env_get "$CONFIG_FILE" GITEA_OIDC_SECRET)
  server_secret=$(env_get "$CONFIG_FILE" OIDC_CLIENT_SECRET)
  if [[ -n "$oidc_secret" && -n "$server_secret" && "$oidc_secret" != "$server_secret" ]]; then
    fail "GITEA_OIDC_SECRET and OIDC_CLIENT_SECRET differ; they must be the same value"
  fi
  [[ -n "$oidc_secret" ]] || oidc_secret="$server_secret"
  [[ -n "$oidc_secret" ]] || oidc_secret=$(random_hex 24)
  db_password=$(env_get "$CONFIG_FILE" DB_PASSWORD); [[ -n "$db_password" ]] || db_password=$(random_hex 24)
  secret_key=$(env_get "$CONFIG_FILE" SECRET_KEY); [[ -n "$secret_key" ]] || secret_key=$(random_hex 32)
  bootstrap_code=$(env_get "$CONFIG_FILE" BOOTSTRAP_CODE); [[ -n "$bootstrap_code" ]] || bootstrap_code=$(random_code)

  env_set "$CONFIG_FILE" \
    "DEPLOYMENT=$deployment" \
    "PORT=$port" \
    "BIND_IP=$bind_ip" \
    "PUBLIC_URL=$public_url" \
    "GITEA_HTTP_PORT=$gitea_http" \
    "GITEA_SSH_PORT=$gitea_ssh" \
    "DB_PASSWORD=$db_password" \
    "SECRET_KEY=$secret_key" \
    "BOOTSTRAP_CODE=$bootstrap_code" \
    "OIDC_CLIENT_ID=$oidc_client" \
    "GITEA_OIDC_SECRET=$oidc_secret" \
    "OIDC_CLIENT_SECRET=$oidc_secret"

  DEPLOYMENT="$deployment"
  NETWORK="beecodeai-$deployment"
  PORT="$port"
  BIND_IP="$bind_ip"
  PUBLIC_URL="$public_url"
  GITEA_HTTP_PORT="$gitea_http"
  GITEA_SSH_PORT="$gitea_ssh"
  export DEPLOYMENT NETWORK DATA_DIR CONFIG_FILE
  export PORT BIND_IP PUBLIC_URL GITEA_HTTP_PORT GITEA_SSH_PORT
  DB_PASSWORD="$db_password"
  SECRET_KEY="$secret_key"
  BOOTSTRAP_CODE="$bootstrap_code"
  OIDC_CLIENT_ID="$oidc_client"
  OIDC_CLIENT_SECRET="$oidc_secret"
  GITEA_OIDC_SECRET="$oidc_secret"
  export DB_PASSWORD SECRET_KEY BOOTSTRAP_CODE
  export OIDC_CLIENT_ID OIDC_CLIENT_SECRET GITEA_OIDC_SECRET
  if [[ -n "$public_url" ]]; then
    PUBLIC_HOST=$(host_from_url "$public_url")
  else
    PUBLIC_HOST=$(detect_public_host)
  fi
  export PUBLIC_HOST
}

# Component-local paths. PROJECT includes the component so compose
# --remove-orphans can never remove another component's containers.
init_component_paths() {
  local component="$1" configured_host
  COMPONENT="$component"
  DEPLOYMENT=$(env_get "$CONFIG_FILE" DEPLOYMENT); [[ -n "$DEPLOYMENT" ]] || DEPLOYMENT=default
  MANIFEST="$CONFIG_FILE"
  NETWORK="beecodeai-$DEPLOYMENT"
  PROJECT="beecodeai-$DEPLOYMENT-$COMPONENT"
  COMPONENT_DIR="$PACKAGE_DIR/components/$component"
  COMPONENT_ENV="$COMPONENT_DIR/$component.env"
  COMPOSE_ENV="$COMPONENT_DIR/.env"
  env_load "$MANIFEST"
  [[ -f "$COMPONENT_ENV" ]] && env_load "$COMPONENT_ENV"
  # Component env must not override deployment identity/paths.
  COMPONENT="$component"
  MANIFEST="$CONFIG_FILE"
  DEPLOYMENT=$(env_get "$MANIFEST" DEPLOYMENT); [[ -n "$DEPLOYMENT" ]] || DEPLOYMENT=default
  NETWORK="beecodeai-$DEPLOYMENT"
  PROJECT="beecodeai-$DEPLOYMENT-$COMPONENT"
  POSTGRES_CONTAINER="beecodeai-postgres-$DEPLOYMENT"
  MEILISEARCH_CONTAINER="beecodeai-meilisearch-$DEPLOYMENT"
  SERVER_CONTAINER="beecodeai-server-$DEPLOYMENT"
  GITEA_CONTAINER="beecodeai-gitea-$DEPLOYMENT"
  RUNNER_CONTAINER="beecodeai-runner-$DEPLOYMENT"
  POSTGRES_VOLUME="beecodeai-${DEPLOYMENT}_postgres-data"
  MEILISEARCH_VOLUME="beecodeai-${DEPLOYMENT}_meilisearch-data"
  ATTACHMENT_VOLUME="beecodeai-$DEPLOYMENT-server-attachments"
  DEFAULT_ATTACHMENT_VOLUME="$ATTACHMENT_VOLUME"
  ARTIFACTS_DIR="$DATA_DIR/artifacts"
  GITEA_DATA_DIR="$DATA_DIR/gitea"
  RUNNER_DATA_DIR="$DATA_DIR/runner"
  ENDPOINT_DIR="$DATA_DIR/endpoints"
  EXTERNAL_ENV_FILE="$DATA_DIR/external.env"
  BACKUP_STATUS_DIR="$DATA_DIR/backup-status"
  SERVER_NETWORK="$NETWORK"
  PORT=$(env_get "$MANIFEST" PORT); [[ -n "$PORT" ]] || PORT=9630
  BIND_IP=$(env_get "$MANIFEST" BIND_IP); [[ -n "$BIND_IP" ]] || BIND_IP=0.0.0.0
  PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
  PUBLIC_HOST=$(env_get "$MANIFEST" PUBLIC_HOST)
  [[ -n "$PUBLIC_HOST" ]] || PUBLIC_HOST=$(host_from_url "$PUBLIC_URL")
  [[ -n "$PUBLIC_HOST" ]] || PUBLIC_HOST=$(detect_public_host)
  DB_PASSWORD=$(env_get "$MANIFEST" DB_PASSWORD)
  GITEA_DB_PASSWORD=$(env_get "$MANIFEST" GITEA_DB_PASSWORD)
  SECRET_KEY=$(env_get "$MANIFEST" SECRET_KEY)
  BOOTSTRAP_CODE=$(env_get "$MANIFEST" BOOTSTRAP_CODE)
  OIDC_CLIENT_ID=$(env_get "$MANIFEST" OIDC_CLIENT_ID); [[ -n "$OIDC_CLIENT_ID" ]] || OIDC_CLIENT_ID=beecodeai
  OIDC_CLIENT_SECRET=$(env_get "$MANIFEST" OIDC_CLIENT_SECRET)
  GITEA_OIDC_SECRET=$(env_get "$MANIFEST" GITEA_OIDC_SECRET)
  configured_host=$(env_get "$COMPONENT_ENV" GITEA_DB_HOST)
  GITEA_DB_HOST_CONFIG="$configured_host"
  export COMPONENT DEPLOYMENT MANIFEST NETWORK PROJECT COMPONENT_DIR COMPONENT_ENV COMPOSE_ENV
  export POSTGRES_CONTAINER MEILISEARCH_CONTAINER SERVER_CONTAINER GITEA_CONTAINER RUNNER_CONTAINER
  export POSTGRES_VOLUME MEILISEARCH_VOLUME ATTACHMENT_VOLUME DEFAULT_ATTACHMENT_VOLUME
  export ARTIFACTS_DIR GITEA_DATA_DIR RUNNER_DATA_DIR ENDPOINT_DIR EXTERNAL_ENV_FILE BACKUP_STATUS_DIR SERVER_NETWORK
  export PORT BIND_IP PUBLIC_URL PUBLIC_HOST DB_PASSWORD GITEA_DB_PASSWORD
  export SECRET_KEY BOOTSTRAP_CODE OIDC_CLIENT_ID OIDC_CLIENT_SECRET GITEA_OIDC_SECRET GITEA_DB_HOST_CONFIG
  export DATA_DIR
}

# Generated compose .env: shared config + component overrides + resolved names.
# Never edit .env directly; edit deploy.env or <component>.env and re-run.
render_component_env() {
  local tmp configured_host img_postgres img_meili img_gitea img_runner img_job
  mkdir -p "$COMPONENT_DIR"
  tmp=$(mktemp "$COMPONENT_DIR/.env.XXXXXX")
  chmod 600 "$tmp"
  if [[ -f "$MANIFEST" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$COMPONENT" == "gitea" && "$line" == GITEA_DB_HOST=* ]]; then continue; fi
      printf '%s\n' "$line" >>"$tmp"
    done <"$MANIFEST"
  fi
  [[ -f "$COMPONENT_ENV" ]] && cat "$COMPONENT_ENV" >>"$tmp"
  {
    printf 'COMPOSE_PROJECT_NAME=%s\n' "$PROJECT"
    printf 'DEPLOYMENT=%s\n' "$DEPLOYMENT"
    printf 'NETWORK=%s\n' "$NETWORK"
    printf 'PROJECT=%s\n' "$PROJECT"
    printf 'DATA_DIR=%s\n' "$DATA_DIR"
    printf 'PUBLIC_HOST=%s\n' "$PUBLIC_HOST"
    printf 'SERVER_PORT=%s\n' "$PORT"
    printf 'POSTGRES_CONTAINER=%s\n' "$POSTGRES_CONTAINER"
    printf 'MEILISEARCH_CONTAINER=%s\n' "$MEILISEARCH_CONTAINER"
    printf 'SERVER_CONTAINER=%s\n' "$SERVER_CONTAINER"
    printf 'GITEA_CONTAINER=%s\n' "$GITEA_CONTAINER"
    printf 'RUNNER_CONTAINER=%s\n' "$RUNNER_CONTAINER"
    printf 'POSTGRES_VOLUME=%s\n' "$POSTGRES_VOLUME"
    printf 'MEILISEARCH_VOLUME=%s\n' "$MEILISEARCH_VOLUME"
    printf 'ATTACHMENT_VOLUME=%s\n' "$ATTACHMENT_VOLUME"
    printf 'ARTIFACTS_DIR=%s\n' "$ARTIFACTS_DIR"
    printf 'GITEA_DATA_DIR=%s\n' "$GITEA_DATA_DIR"
    printf 'RUNNER_DATA_DIR=%s\n' "$RUNNER_DATA_DIR"
    printf 'ENDPOINT_DIR=%s\n' "$ENDPOINT_DIR"
    printf 'BACKUP_STATUS_DIR=%s\n' "$BACKUP_STATUS_DIR"
    printf 'SERVER_NETWORK=%s\n' "$NETWORK"
    img_postgres=$(env_get "$COMPONENT_ENV" POSTGRES_IMAGE); [[ -n "$img_postgres" ]] || img_postgres="$POSTGRES_IMAGE"
    img_meili=$(env_get "$COMPONENT_ENV" MEILISEARCH_IMAGE); [[ -n "$img_meili" ]] || img_meili="$MEILISEARCH_IMAGE"
    img_gitea=$(env_get "$COMPONENT_ENV" GITEA_IMAGE); [[ -n "$img_gitea" ]] || img_gitea="$GITEA_IMAGE"
    img_runner=$(env_get "$COMPONENT_ENV" RUNNER_IMAGE); [[ -n "$img_runner" ]] || img_runner="$RUNNER_IMAGE"
    img_job=$(env_get "$COMPONENT_ENV" JOB_IMAGE); [[ -n "$img_job" ]] || img_job="$JOB_IMAGE"
    printf 'POSTGRES_IMAGE=%s\n' "$img_postgres"
    printf 'MEILISEARCH_IMAGE=%s\n' "$img_meili"
    printf 'GITEA_IMAGE=%s\n' "$img_gitea"
    printf 'RUNNER_IMAGE=%s\n' "$img_runner"
    printf 'JOB_IMAGE=%s\n' "$img_job"
    printf 'SERVER_IMAGE_REPO=%s\n' "$SERVER_IMAGE_REPO"
  } >>"$tmp"
  local sso server_build
  server_build=$(printenv SERVER_BUILD_ID 2>/dev/null || true)
  [[ -n "$server_build" ]] && printf 'SERVER_BUILD_ID=%s\n' "$server_build" >>"$tmp"
  sso=$(env_get "$MANIFEST" GITEA_SSO_SOURCE_NAME)
  [[ -n "$sso" ]] || sso=beecodeai
  printf 'GITEA_SSO_SOURCE_NAME=%s\n' "$sso" >>"$tmp"
  configured_host=$(env_get "$COMPONENT_ENV" GITEA_DB_HOST)
  if [[ "$COMPONENT" == "gitea" && -z "$configured_host" ]]; then
    printf 'GITEA_DB_HOST=%s\n' "$POSTGRES_CONTAINER" >>"$tmp"
  fi
  mv -f "$tmp" "$COMPOSE_ENV"
  chmod 600 "$COMPOSE_ENV"
}

docker_ready() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || return 1
  docker compose version >/dev/null 2>&1 || return 1
}

ensure_docker() {
  docker_ready && return 0
  if [[ -x "$PACKAGE_DIR/docker-install" ]]; then
    log "Docker is not ready; installing Docker Engine + Compose v2 (Ubuntu, Aliyun mirror)"
    "$PACKAGE_DIR/docker-install" || fail "docker-install failed"
  else
    fail "docker is required; install Docker Engine + Compose v2 or include docker-install in the package"
  fi
  docker_ready || fail "docker is not ready after docker-install"
}

ensure_disk() {
  local avail_kb
  mkdir -p "$DATA_DIR"
  avail_kb=$(df -Pk "$DATA_DIR" | awk 'NR == 2 {print $4}')
  [[ -n "$avail_kb" ]] || fail "cannot read free disk space for $DATA_DIR"
  if [[ "$avail_kb" -lt 2097152 ]]; then
    fail "at least 2 GiB free is required in $DATA_DIR (found $((avail_kb / 1024)) MiB)"
  fi
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null |
      awk -v p=":$port" 'NR > 1 && substr($4, length($4) - length(p) + 1) == p {found = 1} END {exit found ? 0 : 1}'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null |
      awk -v p=":$port" 'NR > 2 && substr($4, length($4) - length(p) + 1) == p {found = 1} END {exit found ? 0 : 1}'
  else
    return 1
  fi
}

detect_default_route_ip() {
  command -v ip >/dev/null 2>&1 || return 0
  ip -4 route get 1.1.1.1 2>/dev/null |
    awk '{for (i = 1; i <= NF; i++) if ($i == "src") print $(i + 1)}' | sed -n '1p'
}

detect_tailscale_dns_name() {
  command -v tailscale >/dev/null 2>&1 || return 0
  local name
  name=$(tailscale status --json 2>/dev/null |
    sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p')
  [[ "$name" == "null" ]] && name=""
  name="${name%.}"
  printf '%s' "$name"
}

detect_public_host() {
  local host=""
  host=$(detect_tailscale_dns_name)
  if [[ -z "$host" ]]; then host=$(detect_default_route_ip); fi
  if [[ -z "$host" ]] && command -v hostname >/dev/null 2>&1; then
    host=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi
  printf '%s' "$host"
}

host_from_url() {
  local host
  host=$(printf '%s' "$1" | sed -E 's#^https?://##')
  printf '%s' "${host%%[/:]*}"
}

ensure_network() {
  docker network inspect "$NETWORK" >/dev/null 2>&1 || {
    docker network create "$NETWORK" >/dev/null || fail "cannot create network $NETWORK"
    log "Created network $NETWORK"
  }
}

compose() {
  # compose <compose-file> [docker compose args...]
  local file="$1"; shift
  docker compose \
    --env-file "$COMPOSE_ENV" \
    -p "$PROJECT" \
    -f "$file" "$@"
}

compose_with_overrides() {
  # compose_with_overrides <compose-file> <override-file-or-empty> [args...]
  local file="$1" override="$2"; shift 2
  local -a files=(-f "$file")
  [[ -n "$override" && -f "$override" ]] && files+=(-f "$override")
  docker compose \
    --env-file "$COMPOSE_ENV" \
    -p "$PROJECT" \
    "${files[@]}" "$@"
}

volume_exists() { docker volume inspect "$1" >/dev/null 2>&1; }

container_state() {
  docker inspect --format '{{.State.Status}}' "$1" 2>/dev/null || true
}

container_health() {
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || true
}

wait_container_health() {
  local name="$1" timeout="$2" desired="${3:-healthy}" deadline status
  deadline=$(($(date +%s) + timeout))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    status=$(container_health "$name")
    if [[ "$status" == "$desired" ]]; then
      return 0
    fi
    if [[ "$status" == "unhealthy" || "$status" == "exited" || "$status" == "dead" ]]; then
      break
    fi
    sleep 2
  done
  printf 'deploy: %s did not reach %s\n' "$name" "$desired" >&2
  docker logs --tail 100 "$name" >&2 2>/dev/null || true
  return 1
}

ensure_image() {
  # ensure_image <image> <archive> [label]
  local image="$1" archive="$2" label="${3:-$1}"
  if docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  [[ -f "$archive" ]] || fail "missing package image $archive (and $image is not loaded)"
  log "  [bundle] loading $label from $archive"
  docker load --input "$archive" >/dev/null || fail "docker load failed: $archive"
  docker image inspect "$image" >/dev/null 2>&1 || fail "$archive did not provide $image"
}

ensure_images_present() {
  local image
  for image in "$@"; do
    docker image inspect "$image" >/dev/null 2>&1 || fail "image is not loaded: $image"
  done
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

latest_package_build_id() {
  local dir id best=""
  for dir in "$PACKAGE_DIR"/server-artifacts/*/; do
    [[ -d "$dir" ]] || continue
    id=$(basename "$dir")
    is_canonical_build_id "$id" || continue
    if [[ -z "$best" || "$id" > "$best" ]]; then best="$id"; fi
  done
  printf '%s' "$best"
}

copy_artifacts() {
  local src_root="$PACKAGE_DIR/server-artifacts"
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

ensure_backup_status_dir() {
  install -d -m 0700 "$BACKUP_STATUS_DIR"
}

ensure_attachment_volume() {
  local target="$1"
  if volume_exists "$target"; then
    log "Using existing attachment volume $target"
    return 0
  fi
  docker volume create "$target" >/dev/null || fail "cannot create attachment volume $target"
  log "Created attachment volume $target"
}
