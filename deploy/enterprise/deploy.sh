#!/usr/bin/env bash
# BeeCodeAI enterprise Server deployment.
#
# Runs from the root of an enterprise offline package:
#   server.docker, images/*.docker, server-artifacts/<buildId>/, components/
#
# One-click:
#   deploy.sh install              PostgreSQL + Meilisearch + Server + Gitea (default)
#   deploy.sh install --no-gitea   skip Gitea (customer already has Git)
#   deploy.sh upgrade | status | uninstall
#
# One component:
#   deploy.sh postgres|meilisearch|server|gitea <action> [options]
#
# Component commands and the one-click entry share the same compose files,
# deploy.env, volumes and network. See RUNBOOK.md for the full contract.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
readonly SCRIPT_DIR
# shellcheck source=components/lib/common.sh
. "$SCRIPT_DIR/components/lib/common.sh"

PUBLIC_URL_PATTERN='^https?://[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$'
COMPONENT_ORDER=(postgres meilisearch server gitea)

usage() {
  cat <<'EOF'
Usage:
  deploy.sh [install|upgrade|status|uninstall] [options]
  deploy.sh <component> <action> [options]

Components:
  postgres     install | upgrade | status | uninstall | create-db
  meilisearch  install | upgrade | status | uninstall
  server       install | upgrade | status | uninstall
  gitea        install | upgrade | status | uninstall

One-click options:
  --deployment <name>        deployment name (default: default)
  --data-dir <path>          data dir (default: <home>/deploy/beecodeai-<name>)
  --port <port>              Server port (default: 9630)
  --public-url <url>         public Server URL (default: auto-detect)
  --skip-meilisearch         fresh install without Meilisearch
  --no-gitea                 fresh install without Gitea
  --gitea-http-port <port>   Gitea HTTP port (default: 13300)
  --gitea-ssh-port <port>    Gitea SSH port (default: 13322)
  --gitea-root-url <url>     Gitea public URL (default: http://<host>:<http-port>)
  --external-env-file <path> external PostgreSQL/Meilisearch env (first install)
  --external-network <name>  existing Docker network for external deps
  --attachment-volume <name> attachment volume name
  --database-password-file <path>  Gitea DB password file (component install)
  --database-password-env <name>   Gitea DB password env var

Run 'deploy.sh <component> <action> --help' for component-specific options.
EOF
}

case "${1:-}" in -h|--help) usage; exit 0 ;; esac

# --- privilege escalation (A8) -------------------------------------------------
SKIP_ELEVATION=$(printenv BEECODEAI_DEPLOY_SKIP_ELEVATION 2>/dev/null || true)
if [[ "${EUID:-$(id -u)}" -ne 0 && "$SKIP_ELEVATION" != "1" ]]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo -- "$0" "$@"
  elif command -v su >/dev/null 2>&1; then
    log "root is required; using su (enter the root password when prompted)"
    exec su -c "$(printf '%q ' "$0" "$@")" root
  else
    fail "root is required but neither sudo nor su is available"
  fi
fi

# --- argument parsing ----------------------------------------------------------
COMPONENT=""
ACTION=""
DEPLOYMENT="default"
DATA_DIR=""
PORT_ARG=""
PUBLIC_URL_ARG=""
SKIP_MEILI_ARG=""
NO_GITEA=0
GITEA_HTTP_PORT_ARG=""
GITEA_SSH_PORT_ARG=""
GITEA_ROOT_URL_ARG=""
EXTERNAL_ENV_FILE_ARG=""
EXTERNAL_NETWORK_ARG=""
ATTACHMENT_VOLUME_ARG=""
CHILD_ARGS=()
DB_PASSWORD_FILE_ARG=""
DB_PASSWORD_ENV_ARG=""

if [[ "${1:-}" =~ ^(postgres|meilisearch|server|gitea)$ ]]; then
  COMPONENT="$1"; shift
  [[ $# -gt 0 ]] || fail "component command requires an action"
  case "$1" in
    install|upgrade|status|uninstall|create-db|configure-oidc) ACTION="$1"; CHILD_ARGS=("$1"); shift ;;
    *) fail "unknown action for $COMPONENT: $1" ;;
  esac
  if [[ "$COMPONENT" != "postgres" && "$ACTION" == "create-db" ]]; then
    fail "create-db is only available for the postgres component"
  fi
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    install|upgrade|status|uninstall|configure-oidc)
      [[ -z "$ACTION" ]] || fail "multiple actions: $ACTION and $1"
      ACTION="$1"; shift ;;
    --deployment) [[ $# -ge 2 ]] || fail "--deployment needs a value"; DEPLOYMENT="$2"; shift 2 ;;
    --deployment=*) DEPLOYMENT=${1#*=}; shift ;;
    --data-dir) [[ $# -ge 2 ]] || fail "--data-dir needs a value"; DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR=${1#*=}; shift ;;
    --port) [[ $# -ge 2 ]] || fail "--port needs a value"; PORT_ARG="$2"; shift 2 ;;
    --port=*) PORT_ARG=${1#*=}; shift ;;
    --public-url) [[ $# -ge 2 ]] || fail "--public-url needs a value"; PUBLIC_URL_ARG="$2"; shift 2 ;;
    --public-url=*) PUBLIC_URL_ARG=${1#*=}; shift ;;
    --skip-meilisearch) SKIP_MEILI_ARG=1; shift ;;
    --no-gitea) NO_GITEA=1; shift ;;
    --gitea-http-port) [[ $# -ge 2 ]] || fail "--gitea-http-port needs a value"; GITEA_HTTP_PORT_ARG="$2"; shift 2 ;;
    --gitea-http-port=*) GITEA_HTTP_PORT_ARG=${1#*=}; shift ;;
    --gitea-ssh-port) [[ $# -ge 2 ]] || fail "--gitea-ssh-port needs a value"; GITEA_SSH_PORT_ARG="$2"; shift 2 ;;
    --gitea-ssh-port=*) GITEA_SSH_PORT_ARG=${1#*=}; shift ;;
    --gitea-root-url) [[ $# -ge 2 ]] || fail "--gitea-root-url needs a value"; GITEA_ROOT_URL_ARG="$2"; shift 2 ;;
    --gitea-root-url=*) GITEA_ROOT_URL_ARG=${1#*=}; shift ;;
    --external-env-file) [[ $# -ge 2 ]] || fail "--external-env-file needs a value"; EXTERNAL_ENV_FILE_ARG="$2"; shift 2 ;;
    --external-env-file=*) EXTERNAL_ENV_FILE_ARG=${1#*=}; shift ;;
    --external-network) [[ $# -ge 2 ]] || fail "--external-network needs a value"; EXTERNAL_NETWORK_ARG="$2"; shift 2 ;;
    --external-network=*) EXTERNAL_NETWORK_ARG=${1#*=}; shift ;;
    --attachment-volume) [[ $# -ge 2 ]] || fail "--attachment-volume needs a value"; ATTACHMENT_VOLUME_ARG="$2"; shift 2 ;;
    --attachment-volume=*) ATTACHMENT_VOLUME_ARG=${1#*=}; shift ;;
    --database-password-file) [[ $# -ge 2 ]] || fail "--database-password-file needs a value"; DB_PASSWORD_FILE_ARG="$2"; shift 2 ;;
    --database-password-file=*) DB_PASSWORD_FILE_ARG=${1#*=}; shift ;;
    --database-password-env) [[ $# -ge 2 ]] || fail "--database-password-env needs a value"; DB_PASSWORD_ENV_ARG="$2"; shift 2 ;;
    --database-password-env=*) DB_PASSWORD_ENV_ARG=${1#*=}; shift ;;
    -h|--help)
      if [[ -n "$COMPONENT" ]]; then
        "$SCRIPT_DIR/components/$COMPONENT/install.sh" --help
        exit 0
      fi
      usage; exit 0 ;;

    *)
      if [[ -n "$COMPONENT" ]]; then
        CHILD_ARGS+=("$1"); shift
      else
        fail "unknown argument: $1"
      fi
      ;;
  esac
done

[[ "$DEPLOYMENT" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "invalid --deployment '$DEPLOYMENT'"
[[ -n "$DATA_DIR" ]] || DATA_DIR=$(default_data_dir "$DEPLOYMENT")
[[ -n "$ACTION" ]] || {
  if [[ -f "$DATA_DIR/deploy.env" ]]; then ACTION="upgrade"; else ACTION="install"; fi
}
init_component_paths "$DEPLOYMENT" "$DATA_DIR"
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

MANIFEST_EXISTED=0
[[ -f "$MANIFEST" ]] && MANIFEST_EXISTED=1
if [[ "$MANIFEST_EXISTED" != "1" && "$ACTION" == "install" && -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]]; then
  fail "data dir is not empty but has no deploy.env: $DATA_DIR (refusing to adopt an unknown directory)"
fi

PORT=$(env_get "$MANIFEST" PORT)
[[ -n "$PORT_ARG" ]] && PORT="$PORT_ARG"
[[ -n "$PORT" ]] || PORT=9630
PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
[[ -n "$PUBLIC_URL_ARG" ]] && PUBLIC_URL="$PUBLIC_URL_ARG"
EXTERNAL_DEPS=$(env_get "$MANIFEST" EXTERNAL_DEPS)
EXTERNAL_NETWORK=$(env_get "$MANIFEST" EXTERNAL_NETWORK)
EXTERNAL_ENV_FILE=$(env_get "$MANIFEST" EXTERNAL_ENV_FILE)
[[ -n "$EXTERNAL_ENV_FILE" ]] || EXTERNAL_ENV_FILE="$DATA_DIR/external.env"
SKIP_MEILISEARCH=$(env_get "$MANIFEST" SKIP_MEILISEARCH)
if [[ -n "$SKIP_MEILI_ARG" && "$MANIFEST_EXISTED" == "1" && -n "$(env_get "$MANIFEST" COMPONENTS)" ]]; then
  warn "--skip-meilisearch only applies to a fresh install; existing deployments follow COMPONENTS"
  SKIP_MEILISEARCH=$(env_get "$MANIFEST" SKIP_MEILISEARCH)
elif [[ -n "$SKIP_MEILI_ARG" ]]; then
  SKIP_MEILISEARCH=1
fi
ATTACHMENT_VOLUME=$(env_get "$MANIFEST" ATTACHMENT_VOLUME)
[[ -n "$ATTACHMENT_VOLUME_ARG" ]] && ATTACHMENT_VOLUME="$ATTACHMENT_VOLUME_ARG"
[[ -n "$ATTACHMENT_VOLUME" ]] || ATTACHMENT_VOLUME="$DEFAULT_ATTACHMENT_VOLUME"
COMPONENTS=$(env_get "$MANIFEST" COMPONENTS)
WITH_GITEA=$(env_get "$MANIFEST" WITH_GITEA)
GITEA_HTTP_PORT=$(env_get "$MANIFEST" GITEA_HTTP_PORT)
[[ -n "$GITEA_HTTP_PORT_ARG" ]] && GITEA_HTTP_PORT="$GITEA_HTTP_PORT_ARG"
[[ -n "$GITEA_HTTP_PORT" ]] || GITEA_HTTP_PORT=13300
GITEA_SSH_PORT=$(env_get "$MANIFEST" GITEA_SSH_PORT)
[[ -n "$GITEA_SSH_PORT_ARG" ]] && GITEA_SSH_PORT="$GITEA_SSH_PORT_ARG"
[[ -n "$GITEA_SSH_PORT" ]] || GITEA_SSH_PORT=13322
GITEA_ROOT_URL=$(env_get "$MANIFEST" GITEA_ROOT_URL)
GITEA_DB_HOST=$(env_get "$MANIFEST" GITEA_DB_HOST)
GITEA_DB_PORT=$(env_get "$MANIFEST" GITEA_DB_PORT)
GITEA_DB_NAME=$(env_get "$MANIFEST" GITEA_DB_NAME)
GITEA_DB_USER=$(env_get "$MANIFEST" GITEA_DB_USER)

if [[ -n "$EXTERNAL_ENV_FILE_ARG" ]]; then
  if [[ "$MANIFEST_EXISTED" == "1" && "$EXTERNAL_DEPS" != "1" ]]; then
    fail "--external-env-file cannot switch an installed bundled deployment to external mode"
  fi
  if [[ "$SKIP_MEILISEARCH" == "1" ]]; then
    fail "--external-env-file and --skip-meilisearch are mutually exclusive"
  fi
  EXTERNAL_DEPS=1
fi
if [[ -n "$EXTERNAL_NETWORK_ARG" ]]; then
  [[ "$EXTERNAL_DEPS" == "1" ]] || fail "--external-network requires --external-env-file (external mode)"
  EXTERNAL_NETWORK="$EXTERNAL_NETWORK_ARG"
fi

if [[ -z "$PUBLIC_URL" ]]; then
  detected=$(detect_public_host)
  [[ -n "$detected" ]] || fail "cannot auto-detect a public host; pass --public-url http://<host>:$PORT"
  PUBLIC_URL="http://$detected:$PORT"
fi
[[ "$PUBLIC_URL" =~ $PUBLIC_URL_PATTERN ]] || fail "invalid public URL '$PUBLIC_URL'"
PUBLIC_HOST=$(host_from_url "$PUBLIC_URL")
BIND_IP="0.0.0.0"
SERVER_NETWORK="$NETWORK"
[[ "$EXTERNAL_DEPS" == "1" && -n "$EXTERNAL_NETWORK" ]] && SERVER_NETWORK="$EXTERNAL_NETWORK"
[[ "$GITEA_HTTP_PORT" != "$GITEA_SSH_PORT" ]] || fail "--gitea-http-port and --gitea-ssh-port must differ"
[[ "$GITEA_HTTP_PORT" != "$PORT" && "$GITEA_SSH_PORT" != "$PORT" ]] ||
  fail "Gitea ports must differ from the Server port"

# Resolve the component plan only for install/upgrade. status/create-db must show
# and act on the recorded COMPONENTS, including the empty state after uninstall.
if [[ "$ACTION" == "install" || "$ACTION" == "upgrade" ]]; then
  # Upgrades follow COMPONENTS; a full uninstall clears it, so an explicit
  # install after that starts again from the default stack.
  if [[ -z "$COMPONENTS" && "$MANIFEST_EXISTED" == "1" && "$ACTION" != "install" && -z "$COMPONENT" ]]; then
    if [[ "$EXTERNAL_DEPS" == "1" ]]; then
      COMPONENTS="server"
    else
      COMPONENTS="postgres"
      [[ "$SKIP_MEILISEARCH" == "1" ]] || COMPONENTS="$COMPONENTS,meilisearch"
      COMPONENTS="$COMPONENTS,server"
      [[ "$WITH_GITEA" == "1" ]] && COMPONENTS="$COMPONENTS,gitea"
    fi
  fi
  if [[ -z "$COMPONENT" && ( "$MANIFEST_EXISTED" != "1" || ( "$ACTION" == "install" && -z "$COMPONENTS" ) ) ]]; then
    if [[ "$EXTERNAL_DEPS" == "1" ]]; then
      COMPONENTS="server"
      WITH_GITEA=0
    else
      COMPONENTS="postgres"
      [[ "$SKIP_MEILISEARCH" == "1" ]] || COMPONENTS="$COMPONENTS,meilisearch"
      COMPONENTS="$COMPONENTS,server"
      [[ "$NO_GITEA" == "0" ]] && COMPONENTS="$COMPONENTS,gitea"
      WITH_GITEA=0
    fi
  elif [[ "$NO_GITEA" == "1" && "$MANIFEST_EXISTED" == "1" && -n "$COMPONENTS" ]]; then
    warn "--no-gitea only applies to a fresh install; existing deployments follow COMPONENTS"
  fi
fi

component_list_contains() {
  local list=",$1,"
  [[ "$list" == *",$2,"* ]]
}

canonical_components() {
  local list="$1" out="" c
  for c in "${COMPONENT_ORDER[@]}"; do
    component_list_contains "$list" "$c" || continue
    [[ -n "$out" ]] && out="$out,"
    out="$out$c"
  done
  printf '%s' "$out"
}

add_component() {
  local name="$1" list="$COMPONENTS" mirror="$WITH_GITEA"
  component_list_contains "$list" "$name" || list="${list:+$list,}$name"
  COMPONENTS=$(canonical_components "$list")
  if [[ "$name" == "gitea" ]]; then
    if component_list_contains "$COMPONENTS" "postgres"; then
      mirror=1
    else
      mirror=0
      warn "Gitea uses external PostgreSQL; the backup component does not include it (WITH_GITEA=0)"
    fi
  elif [[ "$name" == "postgres" ]] && component_list_contains "$COMPONENTS" "gitea"; then
    mirror=1
  fi
  env_set "$MANIFEST" "COMPONENTS=$COMPONENTS" "WITH_GITEA=$mirror"
  WITH_GITEA="$mirror"
}

remove_component() {
  local name="$1" list="$COMPONENTS" out="" c mirror="$WITH_GITEA"
  local -a parts=()
  IFS=',' read -r -a parts <<<"$list"
  for c in "${parts[@]}"; do
    [[ "$c" == "$name" || -z "$c" ]] && continue
    [[ -n "$out" ]] && out="$out,"
    out="$out$c"
  done
  COMPONENTS=$(canonical_components "$out")
  [[ "$name" == "gitea" || "$name" == "postgres" ]] && mirror=0
  env_set "$MANIFEST" "COMPONENTS=$COMPONENTS" "WITH_GITEA=$mirror"
  WITH_GITEA="$mirror"
}

run_component() {
  local name="$1" action="$2"; shift 2
  local script="$SCRIPT_DIR/components/$name/install.sh"
  [[ -x "$script" ]] || fail "missing component installer: $script"
  "$script" "$action" --deployment "$DEPLOYMENT" --data-dir "$DATA_DIR" "$@"
}

prepare_external_env() {
  local source="$1" line key value tmp
  [[ -r "$source" ]] || fail "external env file is not readable: $source"
  tmp=$(mktemp "$DATA_DIR/.external.XXXXXX")
  chmod 600 "$tmp"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ "$line" == BEECODEAI_SERVER_*"="* ]] || continue
    key=${line%%=*}
    value=${line#*=}
    case "$key" in
      BEECODEAI_SERVER_PUBLIC_URL|BEECODEAI_SERVER_INTERNAL_URL|BEECODEAI_SERVER_HOST|BEECODEAI_SERVER_PORT|BEECODEAI_SERVER_ATTACHMENT_DIR|BEECODEAI_SERVER_ARTIFACTS_DIR|BEECODEAI_SERVER_BACKUP_STATUS_DIR|BEECODEAI_SERVER_DEPLOYMENT|BEECODEAI_SERVER_BOOTSTRAP_CODE|BEECODEAI_SERVER_SECRET_KEY|BEECODEAI_SERVER_ENV|BEECODEAI_SERVER_WEB_ROOT)
        warn "ignoring protected key $key from $source"
        continue ;;
    esac
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  done <"$source"
  local db meili
  db=$(env_get "$tmp" BEECODEAI_SERVER_DATABASE_URL)
  if [[ "$db" != postgres://* && "$db" != postgresql://* ]]; then
    rm -f "$tmp"
    fail "external env must define a postgres(ql):// BEECODEAI_SERVER_DATABASE_URL"
  fi
  meili=$(env_get "$tmp" BEECODEAI_SERVER_MEILISEARCH_URL)
  if [[ -n "$meili" && "$meili" != http://* && "$meili" != https://* ]]; then
    rm -f "$tmp"
    fail "external env BEECODEAI_SERVER_MEILISEARCH_URL must be http(s)://"
  fi
  mv -f "$tmp" "$EXTERNAL_ENV_FILE"
  chmod 600 "$EXTERNAL_ENV_FILE"
}

ensure_external_env_file() {
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    [[ -r "$EXTERNAL_ENV_FILE" ]] || fail "external deployment is missing $EXTERNAL_ENV_FILE"
  else
    : >"$EXTERNAL_ENV_FILE"
    chmod 600 "$EXTERNAL_ENV_FILE"
  fi
}

preflight() {
  local check_port="$1"
  [[ "$(uname -s)" == "Linux" ]] || fail "only Linux is supported (found $(uname -s))"
  ensure_docker
  ensure_disk
  if [[ "$EXTERNAL_DEPS" == "1" && -n "$EXTERNAL_NETWORK" ]]; then
    docker network inspect "$EXTERNAL_NETWORK" >/dev/null 2>&1 ||
      fail "external network does not exist: $EXTERNAL_NETWORK"
  fi
  if [[ "$check_port" == "check" ]]; then
    if component_list_contains "$COMPONENTS" "server" &&
      ! docker inspect "$SERVER_CONTAINER" >/dev/null 2>&1 && port_in_use "$PORT"; then
      fail "port $PORT is already in use"
    fi
    if [[ "$COMPONENT" != "gitea" ]] && component_list_contains "$COMPONENTS" "gitea" &&
      ! docker inspect "$GITEA_CONTAINER" >/dev/null 2>&1; then
      port_in_use "$GITEA_HTTP_PORT" && fail "Gitea HTTP port $GITEA_HTTP_PORT is already in use"
      port_in_use "$GITEA_SSH_PORT" && fail "Gitea SSH port $GITEA_SSH_PORT is already in use"
    fi
  fi
  if [[ -f "$SCRIPT_DIR/SHA256SUMS" ]]; then
    log "Verifying package checksums"
    (cd "$SCRIPT_DIR" && sha256sum -c --quiet SHA256SUMS) || fail "package checksum verification failed"
  fi
}

write_deployment_keys() {
  local install_user
  install_user=$(printenv SUDO_USER 2>/dev/null || id -un)
  # Old deployments (before componentization) have no GITEA_DB_* keys; derive
  # the bundled values so an upgrade does not need a hand-edited deploy.env.
  if [[ "$EXTERNAL_DEPS" != "1" ]] &&
    component_list_contains "$COMPONENTS" "postgres" &&
    component_list_contains "$COMPONENTS" "gitea"; then
    [[ -n "$GITEA_DB_HOST" ]] || GITEA_DB_HOST="$POSTGRES_CONTAINER"
    [[ -n "$GITEA_DB_PORT" ]] || GITEA_DB_PORT=5432
    [[ -n "$GITEA_DB_NAME" ]] || GITEA_DB_NAME=gitea
    [[ -n "$GITEA_DB_USER" ]] || GITEA_DB_USER=gitea
  fi
  env_set "$MANIFEST" \
    "DEPLOYMENT=$DEPLOYMENT" \
    "DATA_DIR=$DATA_DIR" \
    "NETWORK=$NETWORK" \
    "BIND_IP=$BIND_IP" \
    "INSTALL_USER=$install_user" \
    "GITEA_SSO_SOURCE_NAME=beecodeai" \
    "OIDC_CLIENT_ID=beecodeai" \
    "PORT=$PORT" \
    "SERVER_PORT=$PORT" \
    "PUBLIC_URL=$PUBLIC_URL" \
    "PUBLIC_HOST=$PUBLIC_HOST" \
    "ARTIFACTS_DIR=$ARTIFACTS_DIR" \
    "BACKUP_STATUS_DIR=$BACKUP_STATUS_DIR" \
    "ATTACHMENT_VOLUME=$ATTACHMENT_VOLUME" \
    "SKIP_MEILISEARCH=${SKIP_MEILISEARCH:-0}" \
    "EXTERNAL_DEPS=${EXTERNAL_DEPS:-0}" \
    "EXTERNAL_ENV_FILE=$EXTERNAL_ENV_FILE" \
    "EXTERNAL_NETWORK=$EXTERNAL_NETWORK" \
    "SERVER_NETWORK=$SERVER_NETWORK" \
    "COMPONENTS=$COMPONENTS" \
    "WITH_GITEA=${WITH_GITEA:-0}"
  # Only rewrite keys this invocation actually knows. A component install
  # records its own database endpoint after this function runs.
  local -a gitea_db_keys=()
  [[ -n "$GITEA_DB_HOST" ]] && gitea_db_keys+=("GITEA_DB_HOST=$GITEA_DB_HOST")
  [[ -n "$GITEA_DB_PORT" ]] && gitea_db_keys+=("GITEA_DB_PORT=$GITEA_DB_PORT")
  [[ -n "$GITEA_DB_NAME" ]] && gitea_db_keys+=("GITEA_DB_NAME=$GITEA_DB_NAME")
  [[ -n "$GITEA_DB_USER" ]] && gitea_db_keys+=("GITEA_DB_USER=$GITEA_DB_USER")
  if ((${#gitea_db_keys[@]})); then
    env_set "$MANIFEST" "${gitea_db_keys[@]}"
  fi
}

ensure_passwords() {
  local list="$COMPONENTS" gitea_pw
  if component_list_contains "$list" "postgres"; then
    if [[ -z "$(env_get "$MANIFEST" DB_PASSWORD)" ]]; then
      docker volume inspect "${PROJECT}_postgres-data" >/dev/null 2>&1 &&
        fail "PostgreSQL volume exists but DB_PASSWORD is missing; restore deploy.env from backup"
      env_set "$MANIFEST" "DB_PASSWORD=$(random_hex 24)"
    fi
  fi
  if component_list_contains "$list" "gitea"; then
    gitea_pw=$(env_get "$MANIFEST" GITEA_DB_PASSWORD)
    if [[ -z "$gitea_pw" && -n "$DB_PASSWORD_FILE_ARG" ]]; then
      [[ -r "$DB_PASSWORD_FILE_ARG" ]] || fail "database password file is not readable: $DB_PASSWORD_FILE_ARG"
      gitea_pw=$(tr -d '\r\n' <"$DB_PASSWORD_FILE_ARG")
    fi
    if [[ -z "$gitea_pw" && -n "$DB_PASSWORD_ENV_ARG" ]]; then
      gitea_pw=$(printenv "$DB_PASSWORD_ENV_ARG" 2>/dev/null || true)
    fi
    if [[ -n "$gitea_pw" ]]; then
      env_set "$MANIFEST" "GITEA_DB_PASSWORD=$gitea_pw"
    elif [[ -z "$(env_get "$MANIFEST" GITEA_DB_PASSWORD)" ]]; then
      if [[ -n "$COMPONENT" ]]; then
        fail "Gitea needs a database password: pass --database-password-file or --database-password-env"
      fi
      env_set "$MANIFEST" "GITEA_DB_PASSWORD=$(random_hex 24)"
    fi
  fi
}

ensure_backup_status() {
  install -d -m 0755 "$BACKUP_STATUS_DIR"
}

summary() {
  local show_bootstrap="$1" build gitea_admin
  build=$(env_get "$MANIFEST" SERVER_BUILD_ID)
  gitea_admin=$(env_get "$MANIFEST" GITEA_ADMIN_USER)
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
    log "  Bootstrap code: $(env_get "$MANIFEST" BOOTSTRAP_CODE)"
  fi
  log "  Server version: ${build:-unknown}"
  if component_list_contains "$COMPONENTS" "gitea"; then
    log "  Gitea:          $(env_get "$MANIFEST" GITEA_ROOT_URL)"
    log "  Gitea admin:    ${gitea_admin:-admin} (password: $GITEA_DATA_DIR/admin-password)"
  fi
  if [[ "$EXTERNAL_DEPS" == "1" && -z "$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_MEILISEARCH_URL)" ]]; then
    log "  Search:         disabled (no external Meilisearch configured)"
  elif [[ "$SKIP_MEILISEARCH" == "1" ]]; then
    log "  Search:         disabled (--skip-meilisearch)"
  fi
  log ""
  log "Next steps:"
  log "  1. Open $PUBLIC_URL and create the first administrator with the bootstrap code."
  log "  2. Add a computer and run its install command on the target machine."
  log "  3. Re-run this script (no action) to upgrade the Server."
}

backup_status_block() {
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
}

one_click_install() {
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    ensure_external_env_file
    run_component server install
    write_deployment_keys
    summary 1
    return
  fi
  component_list_contains "$COMPONENTS" "postgres" && run_component postgres install
  if component_list_contains "$COMPONENTS" "postgres"; then
    run_component postgres create-db --database beecodeai --user beecodeai --password-env DB_PASSWORD
    if component_list_contains "$COMPONENTS" "gitea"; then
      run_component postgres create-db --database gitea --user gitea --password-env GITEA_DB_PASSWORD
    fi
  fi
  component_list_contains "$COMPONENTS" "meilisearch" && run_component meilisearch install
  if component_list_contains "$COMPONENTS" "server"; then
    local -a server_args=(install --database-host "$POSTGRES_CONTAINER" --database-port 5432 --database-name beecodeai --database-user beecodeai)
    if component_list_contains "$COMPONENTS" "meilisearch"; then
      server_args+=(--meilisearch-endpoint-file "$ENDPOINT_DIR/meilisearch.env")
    fi
    run_component server "${server_args[@]}"
  fi
  if component_list_contains "$COMPONENTS" "gitea"; then
    local root_url
    root_url="${GITEA_ROOT_URL_ARG:-${GITEA_ROOT_URL:-http://$PUBLIC_HOST:$GITEA_HTTP_PORT}}"
    root_url=${root_url%/}
    run_component gitea install \
      --database-host "$POSTGRES_CONTAINER" --database-port 5432 \
      --database-name gitea --database-user gitea \
      --database-password-env GITEA_DB_PASSWORD \
      --http-port "$GITEA_HTTP_PORT" --ssh-port "$GITEA_SSH_PORT" \
      --root-url "$root_url" --server-public-url "$PUBLIC_URL" --skip-oidc
    env_set "$MANIFEST" "WITH_GITEA=1"
    WITH_GITEA=1
    run_component server install --gitea-endpoint-file "$ENDPOINT_DIR/gitea.env"
    run_component gitea configure-oidc --server-public-url "$PUBLIC_URL"
  fi
  write_deployment_keys
  summary 1
}

one_click_upgrade() {
  local comp list="$COMPONENTS"
  for comp in "${COMPONENT_ORDER[@]}"; do
    component_list_contains "$list" "$comp" || continue
    log "Upgrading component: $comp"
    if [[ "$comp" == "gitea" ]]; then
      local -a gitea_args=(upgrade)
      [[ -n "$GITEA_HTTP_PORT_ARG" ]] && gitea_args+=(--http-port "$GITEA_HTTP_PORT_ARG")
      [[ -n "$GITEA_SSH_PORT_ARG" ]] && gitea_args+=(--ssh-port "$GITEA_SSH_PORT_ARG")
      [[ -n "$GITEA_ROOT_URL_ARG" ]] && gitea_args+=(--root-url "$GITEA_ROOT_URL_ARG")
      run_component gitea "${gitea_args[@]}"
    elif [[ "$comp" == "server" && -f "$ENDPOINT_DIR/meilisearch.env" ]] &&
      component_list_contains "$list" "meilisearch"; then
      # Old deploy.env files have no MEILISEARCH_URL; hand the Server the
      # endpoint the Meilisearch component just refreshed.
      run_component server upgrade --meilisearch-endpoint-file "$ENDPOINT_DIR/meilisearch.env"
    else
      run_component "$comp" upgrade
    fi
  done
  if component_list_contains "$list" "gitea" && component_list_contains "$list" "server"; then
    if [[ -f "$ENDPOINT_DIR/gitea.env" ]]; then
      run_component server install --gitea-endpoint-file "$ENDPOINT_DIR/gitea.env"
    fi
  fi
  write_deployment_keys
  cleanup_legacy
  summary 0
}

cleanup_legacy() {
  local old_network="${PROJECT}_default"
  if docker network inspect "$old_network" >/dev/null 2>&1; then
    local count
    count=$(docker network inspect -f '{{len .Containers}}' "$old_network" 2>/dev/null || echo 0)
    if [[ "$count" == "0" ]]; then
      docker network rm "$old_network" >/dev/null 2>&1 || true
      log "Removed unused network $old_network"
    fi
  fi
  if [[ -f "$DATA_DIR/docker-compose.yaml" ]]; then
    rm -f "$DATA_DIR/docker-compose.yaml"
    log "Removed legacy generated docker-compose.yaml"
  fi
}

one_click_status() {
  local comp list="$COMPONENTS" gitea_in_plan=0 server_gitea=""
  if [[ ! -f "$MANIFEST" ]]; then
    log "Deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
    return 0
  fi
  component_list_contains "$list" "gitea" && gitea_in_plan=1
  server_gitea=$(env_get "$MANIFEST" GITEA_URL)
  log "Deployment:     $DEPLOYMENT"
  log "Data dir:       $DATA_DIR"
  log "Public URL:     $PUBLIC_URL"
  log "Port:           $PORT"
  log "Components:     ${COMPONENTS:-none}"
  log "WITH_GITEA:     ${WITH_GITEA:-0} (backup mirror)"
  if [[ "$gitea_in_plan" == "1" && "${WITH_GITEA:-0}" == "1" ]]; then
    log "Gitea mirror:   consistent"
  elif [[ "$gitea_in_plan" == "1" ]]; then
    warn "Gitea is in COMPONENTS but WITH_GITEA=0; the backup component will skip it (external PostgreSQL?)"
  elif [[ "${WITH_GITEA:-0}" == "1" ]]; then
    warn "WITH_GITEA=1 but COMPONENTS has no gitea; fix deploy.env or reinstall Gitea"
  else
    log "Gitea mirror:   consistent (no Gitea)"
  fi
  if [[ "$gitea_in_plan" == "0" && -n "$server_gitea" ]]; then
    warn "Server has GITEA_URL but this deployment has no gitea component; run 'deploy.sh server install --clear-gitea' after confirming"
  fi
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    log "External deps:  yes"
  else
    log "External deps:  no"
  fi
  log ""
  for comp in "${COMPONENT_ORDER[@]}"; do
    component_list_contains "$list" "$comp" || continue
    run_component "$comp" status
    log ""
  done
  backup_status_block
}

one_click_uninstall() {
  local comp list="$COMPONENTS"
  [[ -f "$MANIFEST" ]] || fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
  for comp in gitea server meilisearch postgres; do
    component_list_contains "$list" "$comp" || continue
    run_component "$comp" uninstall
    remove_component "$comp"
  done
  if ! docker network rm "$NETWORK" >/dev/null 2>&1; then
    warn "network $NETWORK is still in use; remove it after the remaining containers are gone"
  fi
  env_set "$MANIFEST" "WITH_GITEA=0"
  WITH_GITEA=0
  log "Containers removed. Data volumes are preserved:"
  docker volume ls --format '{{.Name}}' | grep -E "^${PROJECT}[-_]" | sed 's/^/  /' || true
  log "Artifacts and deployment state are kept in $DATA_DIR"
}

case "$ACTION" in
  install|upgrade)
    if [[ "$ACTION" == "upgrade" && "$MANIFEST_EXISTED" != "1" ]]; then
      fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR; run install first"
    fi
    if [[ -n "$EXTERNAL_ENV_FILE_ARG" ]]; then
      prepare_external_env "$EXTERNAL_ENV_FILE_ARG"
    fi
    if [[ -n "$COMPONENT" && "$ACTION" == "install" ]]; then
      component_list_contains "$COMPONENTS" "$COMPONENT" ||
        COMPONENTS=$(canonical_components "${COMPONENTS:+$COMPONENTS,}$COMPONENT")
    fi
    preflight check
    write_deployment_keys
    ensure_passwords
    ensure_backup_status
    ensure_external_env_file
    if [[ "$SERVER_NETWORK" == "$NETWORK" ]]; then
      ensure_network
    fi
    if [[ -n "$COMPONENT" ]]; then
      run_component "$COMPONENT" "$ACTION" "${CHILD_ARGS[@]:1}"
      [[ "$ACTION" == "install" ]] && add_component "$COMPONENT"
      write_deployment_keys
      summary 0
      exit 0
    fi
    if [[ "$ACTION" == "install" ]]; then
      one_click_install
    else
      one_click_upgrade
    fi
    ;;
  status)
    if [[ -n "$COMPONENT" ]]; then
      run_component "$COMPONENT" status "${CHILD_ARGS[@]:1}"
      exit 0
    fi
    one_click_status
    ;;
  configure-oidc)
    [[ "$COMPONENT" == "gitea" ]] || fail "configure-oidc is only available for the gitea component"
    [[ -f "$MANIFEST" ]] || fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
    run_component gitea configure-oidc "${CHILD_ARGS[@]:1}"
    exit 0
    ;;
  create-db)
    [[ "$COMPONENT" == "postgres" ]] || fail "create-db is only available for the postgres component"
    [[ -f "$MANIFEST" ]] || fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
    cdb_name=""; cdb_user=""; cdb_pwfile=""; cdb_pwenv=""; cdb_reset=0
    for ((cdb_i = 1; cdb_i < ${#CHILD_ARGS[@]}; cdb_i++)); do
      case "${CHILD_ARGS[cdb_i]}" in
        --database) cdb_name="${CHILD_ARGS[cdb_i + 1]}"; ((cdb_i++)) ;;
        --database=*) cdb_name="${CHILD_ARGS[cdb_i]#*=}" ;;
        --user) cdb_user="${CHILD_ARGS[cdb_i + 1]}"; ((cdb_i++)) ;;
        --user=*) cdb_user="${CHILD_ARGS[cdb_i]#*=}" ;;
        --password-file) cdb_pwfile="${CHILD_ARGS[cdb_i + 1]}"; ((cdb_i++)) ;;
        --password-file=*) cdb_pwfile="${CHILD_ARGS[cdb_i]#*=}" ;;
        --password-env) cdb_pwenv="${CHILD_ARGS[cdb_i + 1]}"; ((cdb_i++)) ;;
        --password-env=*) cdb_pwenv="${CHILD_ARGS[cdb_i]#*=}" ;;
        --reset-password) cdb_reset=1 ;;
      esac
    done
    run_component postgres create-db "${CHILD_ARGS[@]:1}"
    cdb_password=""
    if [[ -n "$cdb_pwfile" ]]; then
      cdb_password=$(tr -d '\r\n' <"$cdb_pwfile")
    elif [[ -n "$cdb_pwenv" ]]; then
      cdb_password=$(printenv "$cdb_pwenv" 2>/dev/null || true)
      # The postgres installer falls back to deploy.env when the variable is not
      # exported; resolve the same value here so records and consumers match.
      [[ -n "$cdb_password" ]] || cdb_password=$(env_get "$MANIFEST" "$cdb_pwenv")
    fi
    if [[ -n "$cdb_password" ]]; then
      cdb_key=""; cdb_consumer=""
      case "$cdb_name:$cdb_user" in
        beecodeai:beecodeai) cdb_key=DB_PASSWORD; cdb_consumer=server ;;
        gitea:gitea) cdb_key=GITEA_DB_PASSWORD; cdb_consumer=gitea ;;
      esac
      if [[ -n "$cdb_key" ]] &&
        { [[ "$cdb_reset" == "1" ]] || [[ "$cdb_password" != "$(env_get "$MANIFEST" "$cdb_key")" ]]; }; then
        env_set "$MANIFEST" "$cdb_key=$cdb_password"
        if component_list_contains "$COMPONENTS" "$cdb_consumer" &&
          [[ "$cdb_consumer" != "server" || "$EXTERNAL_DEPS" != "1" ]]; then
          # Rebuild with the image that is running now: a password reset must
          # not silently swap a pinned or rolled-back component image.
          if [[ "$cdb_consumer" == "server" ]]; then
            cdb_image=$(docker inspect --format '{{.Config.Image}}' "$SERVER_CONTAINER" 2>/dev/null || true)
            log "Rebuilding Server with the new database password"
            if [[ -n "$cdb_image" ]]; then
              run_component server install --image "$cdb_image"
            else
              run_component server install
            fi
          else
            cdb_image=$(docker inspect --format '{{.Config.Image}}' "$GITEA_CONTAINER" 2>/dev/null || true)
            log "Rebuilding Gitea with the new database password"
            if [[ -n "$cdb_image" ]]; then
              run_component gitea install --image "$cdb_image"
            else
              run_component gitea install
            fi
          fi
        fi
      fi
    fi
    exit 0
    ;;
  uninstall)
    if [[ -n "$COMPONENT" ]]; then
      [[ -f "$MANIFEST" ]] || fail "deployment '$DEPLOYMENT' is not installed at $DATA_DIR"
      run_component "$COMPONENT" uninstall "${CHILD_ARGS[@]:1}"
      remove_component "$COMPONENT"
      if [[ "$COMPONENT" == "gitea" ]]; then
        log "Next: deploy.sh server install --deployment $DEPLOYMENT --clear-gitea (env only; also clear the App Git configuration page, DB rows take precedence)"
      fi
      write_deployment_keys
      exit 0
    fi
    one_click_uninstall
    ;;
  *)
    fail "unknown action: $ACTION"
    ;;
esac
