#!/usr/bin/env bash
# Shared helpers for the enterprise component installers.
#
# Sourced by deploy.sh and components/*/install.sh. Keep this file free of
# deployment-specific policy: it only knows how to read/write deploy.env,
# render compose invocations, wait for health and talk to Docker.
#
# 配置契约（与 docs/enterprise-runbook.md 一致）：
# - deploy.env / components/<c>/<c>.env 是纯 KEY=value 文本，不 source、不做 shell 展开；同名键后者为准。
# - 所有写入走 env_set：只替换/追加本次点名的键，其它行原样保留，原子 rename。
# - deploy.env 是共享配置 + 运行态；组件 env 只放组件键，共享键写进组件 env 直接报错。
# - 未知键直接报错，不做旧版本兼容；配置值按 key 校验，错误带 key 名。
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
SERVER_IMAGE_REPO="${SERVER_IMAGE_REPO:-beecodeai-server}"
BIND_IP="${BIND_IP:-0.0.0.0}"
readonly POSTGRES_IMAGE MEILISEARCH_IMAGE GITEA_IMAGE SERVER_IMAGE_REPO

# deploy.env 允许的键：共享配置 + 安装器写入的运行态。旧版本键和组件键
# 不在表里，加载时直接报错，避免“看起来升级成功、实际全量重装”。
declare -gA DEPLOY_ENV_KEYS=(
  [DEPLOYMENT]=1 [PORT]=1 [BIND_IP]=1 [PUBLIC_URL]=1
  [DB_PASSWORD]=1 [GITEA_DB_PASSWORD]=1
  [SECRET_KEY]=1 [BOOTSTRAP_CODE]=1
  [OIDC_CLIENT_ID]=1 [OIDC_CLIENT_SECRET]=1 [GITEA_OIDC_SECRET]=1
  [MEILI_MASTER_KEY]=1
  [SERVER_BUILD_ID]=1
  [MEILISEARCH_URL]=1 [MEILISEARCH_API_KEY]=1 [MEILISEARCH_INDEX]=1
  [GITEA_URL]=1 [GITEA_SSH]=1 [GITEA_SSO_SOURCE_NAME]=1
  [GITEA_ADMIN_PASSWORD]=1 [GITEA_SERVICE_TOKEN]=1
)

log() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 1
}

require_root() {
  [[ "$(printenv BEECODEAI_DEPLOY_TEST_ROOT 2>/dev/null || true)" == "1" ]] && return 0
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || fail "root is required; run: sudo $0"
}

random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }

# .pgpass 字段转义：反斜杠和冒号需要加反斜杠。
pgpass_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/:/\\:/g'
}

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

# ---- 配置键校验 ---------------------------------------------------------

validate_port() {
  local key="$1" value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || fail "invalid $key '$value': expected a port number (1-65535)"
  ((10#$value >= 1 && 10#$value <= 65535)) || fail "invalid $key '$value': expected 1-65535"
}

validate_http_url() {
  local key="$1" value="$2"
  [[ "$value" =~ ^https?://[^[:space:]/]+ ]] ||
    fail "invalid $key '$value': expected an http(s) URL"
}

validate_network_name() {
  local key="$1" value="$2"
  [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] ||
    fail "invalid $key '$value': expected a Docker network name"
}

validate_ident() {
  local key="$1" value="$2"
  [[ "$value" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] ||
    fail "invalid $key '$value': expected lowercase letters/digits/underscore, max 63"
}

validate_host() {
  local key="$1" value="$2"
  [[ "$value" =~ ^[^[:space:]/:]+$ ]] ||
    fail "invalid $key '$value': expected a hostname or IP without scheme/path"
}

validate_bool() {
  local key="$1" value="$2"
  [[ "$value" == "0" || "$value" == "1" ]] || fail "invalid $key '$value': expected 0 or 1"
}

bool_word() { [[ "$1" == "1" ]] && printf 'true' || printf 'false'; }

validate_ssl_mode() {
  local key="$1" value="$2"
  case "$value" in
    disable|require|verify-ca|verify-full) ;;
    *) fail "invalid $key '$value': expected disable/require/verify-ca/verify-full" ;;
  esac
}

# parse_publish <key> <value>：空=不发布；纯端口=127.0.0.1:port；bind:port=显式绑定。
parse_publish() {
  local key="$1" value="$2"
  # shellcheck disable=SC2034  # returned to the caller
  PUBLISH_BIND=""
  PUBLISH_PORT=""
  [[ -z "$value" ]] && return 0
  if [[ "$value" =~ ^([0-9]+)$ ]]; then
    # shellcheck disable=SC2034  # returned to the caller
    PUBLISH_BIND="127.0.0.1"
    PUBLISH_PORT=${BASH_REMATCH[1]}
  elif [[ "$value" =~ ^([^:[:space:]]+):([0-9]+)$ ]]; then
    # shellcheck disable=SC2034  # returned to the caller
    PUBLISH_BIND=${BASH_REMATCH[1]}
    PUBLISH_PORT=${BASH_REMATCH[2]}
  else
    fail "invalid $key '$value': expected [bind:]port"
  fi
  validate_port "$key" "$PUBLISH_PORT"
}

unsupported_key_hint() {
  case "$1" in
    COMPONENTS) printf '%s' "removed; top-level install always installs all four components; use the component installers for subsets" ;;
    WITH_GITEA) printf '%s' "removed; Gitea is detected from data/endpoints/gitea.env" ;;
    NETWORK|SERVER_NETWORK) printf '%s' "removed; the network is fixed to beecodeai-<DEPLOYMENT>" ;;
    SERVER_EXTRA_NETWORK|SERVER_DATABASE_URL|SERVER_IMAGE|BEECODEAI_SERVER_GITEA_ORG) printf '%s' "belongs in components/server/server.env" ;;
    POSTGRES_IMAGE|POSTGRES_PUBLISH) printf '%s' "belongs in components/postgres/postgres.env" ;;
    MEILISEARCH_IMAGE|MEILISEARCH_PUBLISH) printf '%s' "belongs in components/meilisearch/meilisearch.env" ;;
    GITEA_IMAGE|GITEA_HTTP_PORT|GITEA_SSH_PORT|GITEA_ROOT_URL|GITEA_DB_HOST|GITEA_DB_PORT|GITEA_DB_NAME|GITEA_DB_USER|GITEA_DB_SSL_MODE|GITEA_DB_NETWORK|GITEA_SERVER_PUBLIC_URL|GITEA_ADMIN_USER|GITEA_ACTIONS_ENABLED|GITEA_PASSWORD_SIGNIN_ENABLED|GITEA_BASIC_AUTH_ENABLED)
      printf '%s' "belongs in components/gitea/gitea.env" ;;
    GITEA_RUNNER_ENABLED) printf '%s' "removed; use GITEA_ACTIONS_ENABLED in components/gitea/gitea.env and install components/gitea-runner on a VM" ;;
    GITEA_RUNNER_TOKEN) printf '%s' "removed; the built-in runner is gone; install components/gitea-runner on a VM and use data/endpoints/gitea-runner-registration.env" ;;
    EXTERNAL_DEPS|EXTERNAL_ENV_FILE|SKIP_MEILISEARCH|SKIP_OIDC)
      printf '%s' "removed; install the component explicitly instead of skipping it" ;;
    DATABASE_URL) printf '%s' "removed; set SERVER_DATABASE_URL in components/server/server.env" ;;
    *) printf '' ;;
  esac
}

reject_unknown_deploy_keys() {
  local file="$1" line key hint
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
    key=${line%%=*}
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "deploy.env: invalid key '$key'"
    [[ -n "${DEPLOY_ENV_KEYS[$key]+x}" ]] && continue
    hint=$(unsupported_key_hint "$key")
    if [[ -n "$hint" ]]; then
      fail "deploy.env: unsupported key $key ($hint)"
    fi
    fail "deploy.env: unknown key $key"
  done <"$file"
}

component_env_keys() {
  case "$1" in
    postgres) printf '%s' "POSTGRES_IMAGE POSTGRES_PUBLISH" ;;
    meilisearch) printf '%s' "MEILISEARCH_IMAGE MEILISEARCH_PUBLISH" ;;
    server) printf '%s' "SERVER_IMAGE SERVER_DATABASE_URL SERVER_EXTRA_NETWORK MEILISEARCH_URL MEILISEARCH_API_KEY MEILISEARCH_INDEX BEECODEAI_SERVER_GITEA_ORG" ;;
    gitea) printf '%s' "GITEA_IMAGE GITEA_HTTP_PORT GITEA_SSH_PORT GITEA_ROOT_URL GITEA_ACTIONS_ENABLED GITEA_PASSWORD_SIGNIN_ENABLED GITEA_BASIC_AUTH_ENABLED GITEA_DB_HOST GITEA_DB_PORT GITEA_DB_NAME GITEA_DB_USER GITEA_DB_SSL_MODE GITEA_DB_NETWORK GITEA_SERVER_PUBLIC_URL" ;;
    *) fail "unknown component: $1" ;;
  esac
}

is_shared_key() {
  case "$1" in
    DEPLOYMENT|PORT|BIND_IP|PUBLIC_URL|DB_PASSWORD|GITEA_DB_PASSWORD|SECRET_KEY|BOOTSTRAP_CODE|OIDC_CLIENT_ID|OIDC_CLIENT_SECRET|GITEA_OIDC_SECRET|MEILI_MASTER_KEY)
      return 0 ;;
    *) return 1 ;;
  esac
}

reject_unknown_component_keys() {
  local component="$1" file allowed line key
  file="$PACKAGE_DIR/components/$component/$component.env"
  [[ -f "$file" ]] || return 0
  allowed=" $(component_env_keys "$component") "
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
    key=${line%%=*}
    if is_shared_key "$key"; then
      fail "components/$component/$component.env: $key is a shared key; put it in deploy.env"
    fi
    [[ "$allowed" == *" $key "* ]] ||
      fail "components/$component/$component.env: unknown key $key (allowed:$allowed)"
  done <"$file"
}

# ---- 初始化 -------------------------------------------------------------

ensure_deploy_env() {
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null || true
  [[ -f "$CONFIG_FILE" ]] || { : >"$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"; }
  reject_unknown_deploy_keys "$CONFIG_FILE"

  local deployment marker port bind_ip public_url oidc_client oidc_secret server_secret
  local db_password secret_key bootstrap_code host public_host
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
  validate_port PORT "$port"
  bind_ip=$(env_get "$CONFIG_FILE" BIND_IP); [[ -n "$bind_ip" ]] || bind_ip=0.0.0.0
  [[ "$bind_ip" =~ ^[0-9a-fA-F.:]+$ ]] || fail "invalid BIND_IP '$bind_ip': expected an IP address"

  public_url=$(env_get "$CONFIG_FILE" PUBLIC_URL)
  if [[ -z "$public_url" ]]; then
    host=$(detect_public_host)
    [[ -n "$host" ]] || fail "cannot detect PUBLIC_URL; set PUBLIC_URL=http://<host>:$port in deploy.env"
    public_url="http://$host:$port"
  fi
  validate_http_url PUBLIC_URL "$public_url"
  public_host=$(host_from_url "$public_url")
  [[ -n "$public_host" ]] || fail "invalid PUBLIC_URL '$public_url': missing host"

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
  PUBLIC_HOST="$public_host"
  DB_PASSWORD="$db_password"
  SECRET_KEY="$secret_key"
  BOOTSTRAP_CODE="$bootstrap_code"
  OIDC_CLIENT_ID="$oidc_client"
  OIDC_CLIENT_SECRET="$oidc_secret"
  GITEA_OIDC_SECRET="$oidc_secret"
  export DEPLOYMENT NETWORK DATA_DIR CONFIG_FILE
  export PORT BIND_IP PUBLIC_URL PUBLIC_HOST
  export DB_PASSWORD SECRET_KEY BOOTSTRAP_CODE
  export OIDC_CLIENT_ID OIDC_CLIENT_SECRET GITEA_OIDC_SECRET
}

# Component-local paths. PROJECT includes the component so compose
# --remove-orphans can never remove another component's containers.
init_component_paths() {
  local component="$1" configured_host configured_port configured_name configured_user
  local configured_ssl configured_network
  COMPONENT="$component"
  COMPONENT_DIR="$PACKAGE_DIR/components/$component"
  COMPONENT_ENV="$COMPONENT_DIR/$component.env"
  COMPOSE_ENV="$COMPONENT_DIR/.env"
  MANIFEST="$CONFIG_FILE"
  reject_unknown_component_keys "$component"
  DEPLOYMENT=$(env_get "$MANIFEST" DEPLOYMENT); [[ -n "$DEPLOYMENT" ]] || DEPLOYMENT=default
  NETWORK="beecodeai-$DEPLOYMENT"
  PROJECT="beecodeai-$DEPLOYMENT-$COMPONENT"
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
  POSTGRES_VOLUME="beecodeai-${DEPLOYMENT}_postgres-data"
  MEILISEARCH_VOLUME="beecodeai-${DEPLOYMENT}_meilisearch-data"
  ATTACHMENT_VOLUME="beecodeai-$DEPLOYMENT-server-attachments"
  ARTIFACTS_DIR="$DATA_DIR/artifacts"
  GITEA_DATA_DIR="$DATA_DIR/gitea"
  ENDPOINT_DIR="$DATA_DIR/endpoints"
  BACKUP_STATUS_DIR="$DATA_DIR/backup-status"
  PORT=$(env_get "$MANIFEST" PORT); [[ -n "$PORT" ]] || PORT=9630
  BIND_IP=$(env_get "$MANIFEST" BIND_IP); [[ -n "$BIND_IP" ]] || BIND_IP=0.0.0.0
  PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
  PUBLIC_HOST=$(host_from_url "$PUBLIC_URL")
  [[ -n "$PUBLIC_HOST" ]] || PUBLIC_HOST=$(detect_public_host)
  DB_PASSWORD=$(env_get "$MANIFEST" DB_PASSWORD)
  SECRET_KEY=$(env_get "$MANIFEST" SECRET_KEY)
  BOOTSTRAP_CODE=$(env_get "$MANIFEST" BOOTSTRAP_CODE)
  OIDC_CLIENT_ID=$(env_get "$MANIFEST" OIDC_CLIENT_ID); [[ -n "$OIDC_CLIENT_ID" ]] || OIDC_CLIENT_ID=beecodeai
  OIDC_CLIENT_SECRET=$(env_get "$MANIFEST" OIDC_CLIENT_SECRET)
  GITEA_OIDC_SECRET=$(env_get "$MANIFEST" GITEA_OIDC_SECRET)

  GITEA_DB_EXTERNAL=0
  GITEA_DB_HOST_VALUE=""
  GITEA_DB_PORT_VALUE=""
  GITEA_DB_NAME_VALUE=""
  GITEA_DB_USER_VALUE=""
  GITEA_DB_SSL_MODE_VALUE=""
  GITEA_DB_NETWORK_VALUE=""
  GITEA_DB_PASSWORD_VALUE=$(env_get "$MANIFEST" GITEA_DB_PASSWORD)
  GITEA_HTTP_PORT_VALUE=$(env_get "$COMPONENT_ENV" GITEA_HTTP_PORT); [[ -n "$GITEA_HTTP_PORT_VALUE" ]] || GITEA_HTTP_PORT_VALUE=13300
  GITEA_SSH_PORT_VALUE=$(env_get "$COMPONENT_ENV" GITEA_SSH_PORT); [[ -n "$GITEA_SSH_PORT_VALUE" ]] || GITEA_SSH_PORT_VALUE=13322
  GITEA_ROOT_URL_VALUE=$(env_get "$COMPONENT_ENV" GITEA_ROOT_URL)
  GITEA_ACTIONS_ENABLED_VALUE=$(env_get "$COMPONENT_ENV" GITEA_ACTIONS_ENABLED); [[ -n "$GITEA_ACTIONS_ENABLED_VALUE" ]] || GITEA_ACTIONS_ENABLED_VALUE=0
  GITEA_PASSWORD_SIGNIN_ENABLED_VALUE=$(env_get "$COMPONENT_ENV" GITEA_PASSWORD_SIGNIN_ENABLED); [[ -n "$GITEA_PASSWORD_SIGNIN_ENABLED_VALUE" ]] || GITEA_PASSWORD_SIGNIN_ENABLED_VALUE=0
  GITEA_BASIC_AUTH_ENABLED_VALUE=$(env_get "$COMPONENT_ENV" GITEA_BASIC_AUTH_ENABLED); [[ -n "$GITEA_BASIC_AUTH_ENABLED_VALUE" ]] || GITEA_BASIC_AUTH_ENABLED_VALUE=0
  GITEA_SERVER_PUBLIC_URL_VALUE=$(env_get "$COMPONENT_ENV" GITEA_SERVER_PUBLIC_URL)
  SERVER_EXTRA_NETWORK=$(env_get "$COMPONENT_ENV" SERVER_EXTRA_NETWORK)

  if [[ "$COMPONENT" == "gitea" ]]; then
    validate_port GITEA_HTTP_PORT "$GITEA_HTTP_PORT_VALUE"
    validate_port GITEA_SSH_PORT "$GITEA_SSH_PORT_VALUE"
    [[ "$GITEA_HTTP_PORT_VALUE" != "$GITEA_SSH_PORT_VALUE" ]] || fail "GITEA_HTTP_PORT and GITEA_SSH_PORT must differ"
    [[ "$GITEA_HTTP_PORT_VALUE" != "$PORT" && "$GITEA_SSH_PORT_VALUE" != "$PORT" ]] || fail "Gitea ports must differ from PORT"
    validate_bool GITEA_ACTIONS_ENABLED "$GITEA_ACTIONS_ENABLED_VALUE"
    validate_bool GITEA_PASSWORD_SIGNIN_ENABLED "$GITEA_PASSWORD_SIGNIN_ENABLED_VALUE"
    validate_bool GITEA_BASIC_AUTH_ENABLED "$GITEA_BASIC_AUTH_ENABLED_VALUE"
    [[ -z "$GITEA_ROOT_URL_VALUE" ]] || validate_http_url GITEA_ROOT_URL "$GITEA_ROOT_URL_VALUE"
    [[ -z "$GITEA_SERVER_PUBLIC_URL_VALUE" ]] || validate_http_url GITEA_SERVER_PUBLIC_URL "$GITEA_SERVER_PUBLIC_URL_VALUE"
    configured_host=$(env_get "$COMPONENT_ENV" GITEA_DB_HOST)
    configured_port=$(env_get "$COMPONENT_ENV" GITEA_DB_PORT)
    configured_name=$(env_get "$COMPONENT_ENV" GITEA_DB_NAME)
    configured_user=$(env_get "$COMPONENT_ENV" GITEA_DB_USER)
    configured_ssl=$(env_get "$COMPONENT_ENV" GITEA_DB_SSL_MODE)
    configured_network=$(env_get "$COMPONENT_ENV" GITEA_DB_NETWORK)
    if [[ -n "$configured_host" ]]; then
      GITEA_DB_EXTERNAL=1
      validate_host GITEA_DB_HOST "$configured_host"
      [[ -n "$configured_port" ]] || fail "components/gitea/gitea.env: GITEA_DB_PORT is required for an external database"
      [[ -n "$configured_name" ]] || fail "components/gitea/gitea.env: GITEA_DB_NAME is required for an external database"
      [[ -n "$configured_user" ]] || fail "components/gitea/gitea.env: GITEA_DB_USER is required for an external database"
      validate_port GITEA_DB_PORT "$configured_port"
      validate_ident GITEA_DB_NAME "$configured_name"
      validate_ident GITEA_DB_USER "$configured_user"
      [[ -n "$configured_ssl" ]] || configured_ssl=disable
      validate_ssl_mode GITEA_DB_SSL_MODE "$configured_ssl"
      [[ -n "$configured_network" ]] || configured_network="$NETWORK"
      validate_network_name GITEA_DB_NETWORK "$configured_network"
      GITEA_DB_HOST_VALUE="$configured_host"
      GITEA_DB_PORT_VALUE="$configured_port"
      GITEA_DB_NAME_VALUE="$configured_name"
      GITEA_DB_USER_VALUE="$configured_user"
      GITEA_DB_SSL_MODE_VALUE="$configured_ssl"
      GITEA_DB_NETWORK_VALUE="$configured_network"
    else
      [[ -z "$configured_port" && -z "$configured_name" && -z "$configured_user" ]] ||
        fail "components/gitea/gitea.env: GITEA_DB_PORT/NAME/USER must be empty for bundled PostgreSQL"
      [[ -z "$configured_ssl" || "$configured_ssl" == "disable" ]] ||
        fail "components/gitea/gitea.env: GITEA_DB_SSL_MODE must be empty or disable for bundled PostgreSQL"
      [[ -z "$configured_network" ]] ||
        fail "components/gitea/gitea.env: GITEA_DB_NETWORK is only valid for an external database"
      GITEA_DB_HOST_VALUE="$POSTGRES_CONTAINER"
      GITEA_DB_PORT_VALUE=5432
      GITEA_DB_NAME_VALUE=gitea
      GITEA_DB_USER_VALUE=gitea
      GITEA_DB_SSL_MODE_VALUE=disable
      GITEA_DB_NETWORK_VALUE="$NETWORK"
    fi
  elif [[ "$COMPONENT" == "server" && -n "$SERVER_EXTRA_NETWORK" ]]; then
    validate_network_name SERVER_EXTRA_NETWORK "$SERVER_EXTRA_NETWORK"
  fi

  export COMPONENT DEPLOYMENT MANIFEST NETWORK PROJECT COMPONENT_DIR COMPONENT_ENV COMPOSE_ENV
  export POSTGRES_CONTAINER MEILISEARCH_CONTAINER SERVER_CONTAINER GITEA_CONTAINER
  export POSTGRES_VOLUME MEILISEARCH_VOLUME ATTACHMENT_VOLUME
  export ARTIFACTS_DIR GITEA_DATA_DIR ENDPOINT_DIR BACKUP_STATUS_DIR
  export PORT BIND_IP PUBLIC_URL PUBLIC_HOST DB_PASSWORD
  export SECRET_KEY BOOTSTRAP_CODE OIDC_CLIENT_ID OIDC_CLIENT_SECRET GITEA_OIDC_SECRET
  export GITEA_DB_EXTERNAL GITEA_DB_HOST_VALUE GITEA_DB_PORT_VALUE GITEA_DB_NAME_VALUE
  export GITEA_DB_USER_VALUE GITEA_DB_SSL_MODE_VALUE GITEA_DB_NETWORK_VALUE GITEA_DB_PASSWORD_VALUE
  export GITEA_HTTP_PORT_VALUE GITEA_SSH_PORT_VALUE GITEA_ROOT_URL_VALUE
  export GITEA_ACTIONS_ENABLED_VALUE GITEA_PASSWORD_SIGNIN_ENABLED_VALUE GITEA_BASIC_AUTH_ENABLED_VALUE GITEA_SERVER_PUBLIC_URL_VALUE SERVER_EXTRA_NETWORK
  export DATA_DIR
}

# Generated compose .env: shared config + component overrides + resolved names.
# Never edit .env directly; edit deploy.env or <component>.env and re-run.
render_skip_key() {
  local component="$1" key="$2"
  [[ "$component" != "gitea" ]] && return 1
  case "$key" in
    GITEA_DB_HOST|GITEA_DB_PORT|GITEA_DB_NAME|GITEA_DB_USER|GITEA_DB_SSL_MODE|GITEA_DB_NETWORK|GITEA_DB_PASSWORD)
      return 0 ;;
    GITEA_HTTP_PORT|GITEA_SSH_PORT|GITEA_ROOT_URL|GITEA_ACTIONS_ENABLED|GITEA_PASSWORD_SIGNIN_ENABLED|GITEA_BASIC_AUTH_ENABLED|GITEA_SERVER_PUBLIC_URL|GITEA_IMAGE)
      return 0 ;;
    *) return 1 ;;
  esac
}

render_component_env() {
  local tmp img_postgres img_meili img_gitea line key sso server_build
  mkdir -p "$COMPONENT_DIR"
  tmp=$(mktemp "$COMPONENT_DIR/.env.XXXXXX")
  chmod 600 "$tmp"
  if [[ -f "$MANIFEST" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      key=${line%%=*}
      render_skip_key "$COMPONENT" "$key" && continue
      printf '%s\n' "$line" >>"$tmp"
    done <"$MANIFEST"
  fi
  if [[ -f "$COMPONENT_ENV" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      key=${line%%=*}
      render_skip_key "$COMPONENT" "$key" && continue
      printf '%s\n' "$line" >>"$tmp"
    done <"$COMPONENT_ENV"
  fi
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
    printf 'POSTGRES_VOLUME=%s\n' "$POSTGRES_VOLUME"
    printf 'MEILISEARCH_VOLUME=%s\n' "$MEILISEARCH_VOLUME"
    printf 'ATTACHMENT_VOLUME=%s\n' "$ATTACHMENT_VOLUME"
    printf 'ARTIFACTS_DIR=%s\n' "$ARTIFACTS_DIR"
    printf 'GITEA_DATA_DIR=%s\n' "$GITEA_DATA_DIR"
    printf 'ENDPOINT_DIR=%s\n' "$ENDPOINT_DIR"
    printf 'BACKUP_STATUS_DIR=%s\n' "$BACKUP_STATUS_DIR"
    img_postgres=$(env_get "$COMPONENT_ENV" POSTGRES_IMAGE); [[ -n "$img_postgres" ]] || img_postgres="$POSTGRES_IMAGE"
    img_meili=$(env_get "$COMPONENT_ENV" MEILISEARCH_IMAGE); [[ -n "$img_meili" ]] || img_meili="$MEILISEARCH_IMAGE"
    img_gitea=$(env_get "$COMPONENT_ENV" GITEA_IMAGE); [[ -n "$img_gitea" ]] || img_gitea="$GITEA_IMAGE"
    printf 'POSTGRES_IMAGE=%s\n' "$img_postgres"
    printf 'MEILISEARCH_IMAGE=%s\n' "$img_meili"
    printf 'GITEA_IMAGE=%s\n' "$img_gitea"
    printf 'SERVER_IMAGE_REPO=%s\n' "$SERVER_IMAGE_REPO"
  } >>"$tmp"
  server_build=$(printenv SERVER_BUILD_ID 2>/dev/null || true)
  [[ -n "$server_build" ]] && printf 'SERVER_BUILD_ID=%s\n' "$server_build" >>"$tmp"
  sso=$(env_get "$MANIFEST" GITEA_SSO_SOURCE_NAME)
  [[ -n "$sso" ]] || sso=beecodeai
  printf 'GITEA_SSO_SOURCE_NAME=%s\n' "$sso" >>"$tmp"
  if [[ "$COMPONENT" == "gitea" ]]; then
    {
      printf 'GITEA_DB_HOST=%s\n' "$GITEA_DB_HOST_VALUE"
      printf 'GITEA_DB_PORT=%s\n' "$GITEA_DB_PORT_VALUE"
      printf 'GITEA_DB_NAME=%s\n' "$GITEA_DB_NAME_VALUE"
      printf 'GITEA_DB_USER=%s\n' "$GITEA_DB_USER_VALUE"
      printf 'GITEA_DB_SSL_MODE=%s\n' "$GITEA_DB_SSL_MODE_VALUE"
      printf 'GITEA_DB_NETWORK=%s\n' "$GITEA_DB_NETWORK_VALUE"
      printf 'GITEA_DB_PASSWORD=%s\n' "$GITEA_DB_PASSWORD_VALUE"
      printf 'GITEA_HTTP_PORT=%s\n' "$GITEA_HTTP_PORT_VALUE"
      printf 'GITEA_SSH_PORT=%s\n' "$GITEA_SSH_PORT_VALUE"
      printf 'GITEA_ROOT_URL=%s\n' "${GITEA_ROOT_URL_VALUE:-http://$PUBLIC_HOST:$GITEA_HTTP_PORT_VALUE}"
      printf 'GITEA_ACTIONS_ENABLED=%s\n' "$(bool_word "$GITEA_ACTIONS_ENABLED_VALUE")"
      printf 'GITEA_PASSWORD_SIGNIN_ENABLED=%s\n' "$(bool_word "$GITEA_PASSWORD_SIGNIN_ENABLED_VALUE")"
      printf 'GITEA_BASIC_AUTH_ENABLED=%s\n' "$(bool_word "$GITEA_BASIC_AUTH_ENABLED_VALUE")"
      printf 'GITEA_SERVER_PUBLIC_URL=%s\n' "$GITEA_SERVER_PUBLIC_URL_VALUE"
    } >>"$tmp"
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

is_canonical_build_id() {
  local id="$1" datepart normalized
  [[ "$id" =~ ^[0-9]{14}-[0-9a-f]{12}$ ]] || return 1
  datepart=$(printf '%s' "$id" | cut -c1-14)
  normalized=$(date -u -d "$(printf '%s' "$id" |
    sed -E 's/^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})-.*/\1-\2-\3 \4:\5:\6/')" \
    '+%Y%m%d%H%M%S' 2>/dev/null) || return 1
  [[ "$normalized" == "$datepart" ]]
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
