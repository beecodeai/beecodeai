#!/usr/bin/env bash
# PostgreSQL component: one container + one named volume + database provisioning.
#
# Install/upgrade/uninstall are component-scoped: they never touch the other
# components' containers or the shared network. create-db is the only place
# that creates roles/databases; it never changes an existing role's password
# unless the operator passes --reset-password.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

ACTION=""
DEPLOYMENT="default"
DATA_DIR=""
IMAGE="$POSTGRES_IMAGE"
PUBLISH_PORT=""
PUBLISH_BIND="127.0.0.1"
DB_NAME=""
DB_USER=""
PASSWORD_ENV=""
PASSWORD_FILE=""
RESET_PASSWORD=0

usage() {
  cat <<'EOF'
Usage: deploy.sh postgres install|upgrade|status|uninstall [options]
       deploy.sh postgres create-db --database <name> --user <name> [options]

Options:
  --deployment <name>        deployment name (default: default)
  --data-dir <path>         deployment data dir (default: <home>/deploy/beecodeai-<name>)
  --image <tag>             PostgreSQL image (default: postgres:17.11-bookworm)
  --publish-port <port>     publish 5432 on 127.0.0.1:<port> (default: not published)
  --publish-bind <addr>     bind address for --publish-port (default: 127.0.0.1)

create-db:
  --database <name>         database to create/verify
  --user <name>             role to create/verify
  --password-env <name>     read password from this env var, then deploy.env
  --password-file <path>    read password from this file (0600)
  --reset-password          ALTER ROLE to the supplied password (explicit only)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    install|upgrade|status|uninstall|create-db)
      [[ -z "$ACTION" ]] || fail "multiple actions: $ACTION and $1"
      ACTION="$1"; shift ;;
    --deployment) [[ $# -ge 2 ]] || fail "--deployment needs a value"; DEPLOYMENT="$2"; shift 2 ;;
    --deployment=*) DEPLOYMENT=${1#*=}; shift ;;
    --data-dir) [[ $# -ge 2 ]] || fail "--data-dir needs a value"; DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR=${1#*=}; shift ;;
    --image) [[ $# -ge 2 ]] || fail "--image needs a value"; IMAGE="$2"; shift 2 ;;
    --image=*) IMAGE=${1#*=}; shift ;;
    --publish-port) [[ $# -ge 2 ]] || fail "--publish-port needs a value"; PUBLISH_PORT="$2"; shift 2 ;;
    --publish-port=*) PUBLISH_PORT=${1#*=}; shift ;;
    --publish-bind) [[ $# -ge 2 ]] || fail "--publish-bind needs a value"; PUBLISH_BIND="$2"; shift 2 ;;
    --publish-bind=*) PUBLISH_BIND=${1#*=}; shift ;;
    --database) [[ $# -ge 2 ]] || fail "--database needs a value"; DB_NAME="$2"; shift 2 ;;
    --database=*) DB_NAME=${1#*=}; shift ;;
    --user) [[ $# -ge 2 ]] || fail "--user needs a value"; DB_USER="$2"; shift 2 ;;
    --user=*) DB_USER=${1#*=}; shift ;;
    --password-env) [[ $# -ge 2 ]] || fail "--password-env needs a value"; PASSWORD_ENV="$2"; shift 2 ;;
    --password-env=*) PASSWORD_ENV=${1#*=}; shift ;;
    --password-file) [[ $# -ge 2 ]] || fail "--password-file needs a value"; PASSWORD_FILE="$2"; shift 2 ;;
    --password-file=*) PASSWORD_FILE=${1#*=}; shift ;;
    --reset-password) RESET_PASSWORD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument: $1" ;;
  esac
done

[[ -n "$ACTION" ]] || { usage >&2; exit 2; }
[[ "$DEPLOYMENT" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "invalid --deployment '$DEPLOYMENT'"
[[ -n "$DATA_DIR" ]] || DATA_DIR=$(default_data_dir "$DEPLOYMENT")
init_component_paths "$DEPLOYMENT" "$DATA_DIR"
require_root
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

publish_override() {
  local file="$DATA_DIR/postgres-publish.yaml"
  if [[ -n "$PUBLISH_PORT" ]]; then
    [[ "$PUBLISH_PORT" =~ ^[0-9]+$ ]] || fail "invalid --publish-port '$PUBLISH_PORT'"
    cat >"$file" <<EOF
services:
  postgres:
    ports:
      - "$PUBLISH_BIND:$PUBLISH_PORT:5432"
EOF
  else
    rm -f "$file"
  fi
}

wait_for_query() {
  local timeout="${1:-120}" deadline
  deadline=$(($(date +%s) + timeout))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if docker exec -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d beecodeai -Atc 'select 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  printf 'deploy: %s did not accept queries\n' "$POSTGRES_CONTAINER" >&2
  docker logs --tail 100 "$POSTGRES_CONTAINER" >&2 2>/dev/null || true
  return 1
}

ensure_postgres_image() {
  if [[ "$IMAGE" == "$POSTGRES_IMAGE" ]]; then
    ensure_image "$IMAGE" "$PACKAGE_DIR/images/postgres17.docker" "PostgreSQL"
  else
    ensure_images_present "$IMAGE"
  fi
}

do_install() {
  ensure_docker
  ensure_disk
  ensure_network
  env_set "$MANIFEST" \
    "POSTGRES_PUBLISH=${PUBLISH_PORT:+$PUBLISH_BIND:$PUBLISH_PORT}"
  ensure_postgres_image
  publish_override
  log "Starting PostgreSQL ($IMAGE)"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$DATA_DIR/postgres-publish.yaml" up -d ||
    fail "docker compose up postgres failed"
  wait_for_query 120 || fail "PostgreSQL did not accept queries"
  log "PostgreSQL is ready: $POSTGRES_CONTAINER ($POSTGRES_VOLUME)"
}

do_status() {
  local state health published volume
  state=$(container_state "$POSTGRES_CONTAINER")
  health=$(container_health "$POSTGRES_CONTAINER")
  published=$(env_get "$MANIFEST" POSTGRES_PUBLISH)
  volume="$POSTGRES_VOLUME"
  log "Component:      postgres"
  log "Container:      $POSTGRES_CONTAINER"
  log "State:          ${state:-not installed}"
  log "Health:         ${health:-unknown}"
  log "Image:          $IMAGE"
  log "Volume:         $volume"
  log "Published:      ${published:-no}"
  if [[ "$state" == "running" ]] && wait_for_query 5 >/dev/null 2>&1; then
    log "Query:          ok"
  fi
}

do_uninstall() {
  if [[ -f "$SCRIPT_DIR/compose.yaml" ]]; then
    compose "$SCRIPT_DIR/compose.yaml" down >/dev/null 2>&1 || true
  fi
  docker rm -f "$POSTGRES_CONTAINER" >/dev/null 2>&1 || true
  log "postgres containers removed; data volume preserved: $POSTGRES_VOLUME"
}

read_password() {
  local value=""
  if [[ -n "$PASSWORD_FILE" ]]; then
    [[ -r "$PASSWORD_FILE" ]] || fail "password file is not readable: $PASSWORD_FILE"
    value=$(tr -d '\r\n' <"$PASSWORD_FILE")
  elif [[ -n "$PASSWORD_ENV" ]]; then
    value=$(printenv "$PASSWORD_ENV" 2>/dev/null || true)
    [[ -n "$value" ]] || value=$(env_get "$MANIFEST" "$PASSWORD_ENV")
  fi
  [[ -n "$value" ]] || fail "a password is required (--password-file or --password-env)"
  printf '%s' "$value"
}

role_exists() {
  docker exec -u postgres "$POSTGRES_CONTAINER" \
    psql -U beecodeai -d postgres -Atc "select 1 from pg_roles where rolname = '$DB_USER'" 2>/dev/null |
    grep -qx 1
}

role_login_ok() {
  local password="$1"
  docker exec -e PGPASSWORD="$password" -u postgres "$POSTGRES_CONTAINER" \
    psql -h 127.0.0.1 -U "$DB_USER" -d postgres -Atc 'select 1' >/dev/null 2>&1
}

db_login_ok() {
  local password="$1"
  docker exec -e PGPASSWORD="$password" -u postgres "$POSTGRES_CONTAINER" \
    psql -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" -Atc 'select 1' >/dev/null 2>&1
}

do_create_db() {
  [[ -n "$DB_NAME" && -n "$DB_USER" ]] || fail "create-db requires --database and --user"
  [[ "$DB_NAME" =~ ^[a-z_][a-z0-9_]*$ ]] || fail "invalid database name '$DB_NAME'"
  [[ "$DB_USER" =~ ^[a-z_][a-z0-9_]*$ ]] || fail "invalid user name '$DB_USER'"
  ensure_docker
  [[ "$(container_state "$POSTGRES_CONTAINER")" == "running" ]] ||
    fail "PostgreSQL container is not running: $POSTGRES_CONTAINER"
  env_require "$MANIFEST" DB_PASSWORD >/dev/null
  local password
  password=$(read_password)

  if ! role_exists; then
    log "Creating role $DB_USER"
    docker exec -i -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d postgres -v ON_ERROR_STOP=1 -v pw="$password" <<SQL >/dev/null
CREATE ROLE "$DB_USER" LOGIN PASSWORD :'pw';
SQL
  elif ! role_login_ok "$password"; then
    if [[ "$RESET_PASSWORD" == "1" ]]; then
      log "Resetting password for existing role $DB_USER (explicit --reset-password)"
      docker exec -i -u postgres "$POSTGRES_CONTAINER" \
        psql -U beecodeai -d postgres -v ON_ERROR_STOP=1 -v pw="$password" <<SQL >/dev/null
ALTER ROLE "$DB_USER" LOGIN PASSWORD :'pw';
SQL
    else
      fail "role $DB_USER exists but the configured password does not work; confirm and re-run with --reset-password"
    fi
  fi

  local exists owner
  exists=$(docker exec -u postgres "$POSTGRES_CONTAINER" \
    psql -U beecodeai -d postgres -Atc "select 1 from pg_database where datname = '$DB_NAME'" 2>/dev/null || true)
  if [[ "$exists" != "1" ]]; then
    log "Creating database $DB_NAME owned by $DB_USER"
    docker exec -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d postgres -v ON_ERROR_STOP=1 \
      -c "CREATE DATABASE \"$DB_NAME\" OWNER \"$DB_USER\"" >/dev/null
  else
    owner=$(docker exec -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d postgres -Atc "select pg_get_userbyid(datdba) from pg_database where datname = '$DB_NAME'")
    [[ "$owner" == "$DB_USER" ]] ||
      fail "database $DB_NAME exists but is owned by '$owner', not '$DB_USER'; refusing to change ownership"
  fi

  db_login_ok "$password" || fail "role $DB_USER cannot log in to database $DB_NAME"
  log "Database ready: $DB_NAME (owner $DB_USER)"
}

case "$ACTION" in
  install|upgrade) do_install ;;
  status) do_status ;;
  uninstall) do_uninstall ;;
  create-db) do_create_db ;;
  *) fail "unknown action: $ACTION" ;;
esac
