#!/usr/bin/env bash
# PostgreSQL component: one container + one named volume + database provisioning.
#
# The installer creates the beecodeai database and, unless Gitea is configured
# with an external PostgreSQL, the gitea database. Roles/databases are
# idempotent; an existing role's password is never changed here.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./components/postgres/install.sh"
fi

require_root
ensure_deploy_env
init_component_paths postgres
IMAGE=$(env_get "$COMPONENT_ENV" POSTGRES_IMAGE)
[[ -n "$IMAGE" ]] || IMAGE="$POSTGRES_IMAGE"
parse_publish POSTGRES_PUBLISH "$(env_get "$COMPONENT_ENV" POSTGRES_PUBLISH)"
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

runtime_override() {
  local file="$DATA_DIR/postgres-runtime.yaml"
  {
    printf 'services:\n  postgres:\n    image: %s\n' "$IMAGE"
    if [[ -n "$PUBLISH_PORT" ]]; then
      printf '    ports:\n      - "%s:%s:5432"\n' "$PUBLISH_BIND" "$PUBLISH_PORT"
    fi
  } >"$file"
  chmod 600 "$file"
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

read_password() {
  local value
  value=$(env_get "$MANIFEST" "$PASSWORD_ENV")
  [[ -n "$value" ]] || fail "deploy.env is missing $PASSWORD_ENV"
  printf '%s' "$value"
}

role_exists() {
  docker exec -u postgres "$POSTGRES_CONTAINER" \
    psql -U beecodeai -d postgres -Atc "select 1 from pg_roles where rolname = '$DB_USER'" 2>/dev/null |
    grep -qx 1
}

pgpass_login() {
  local database="$1" user="$2" password="$3" escaped host
  escaped=$(pgpass_escape "$password")
  host=$(docker exec -u postgres "$POSTGRES_CONTAINER" hostname -i 2>/dev/null | awk '{print $1}')
  [[ -n "$host" ]] || return 1
  printf '%s:5432:%s:%s:%s\n' "$host" "$database" "$user" "$escaped" |
    docker exec -i -u postgres "$POSTGRES_CONTAINER" sh -c '
      umask 077
      cat > /tmp/.pgpass
      chmod 600 /tmp/.pgpass
      PGPASSFILE=/tmp/.pgpass psql -h "$1" -U "$2" -d "$3" -Atc "select 1"
      rc=$?
      rm -f /tmp/.pgpass
      exit $rc
    ' sh "$host" "$user" "$database" >/dev/null 2>&1
}

role_login_ok() {
  pgpass_login postgres "$DB_USER" "$1"
}

db_login_ok() {
  pgpass_login "$DB_NAME" "$DB_USER" "$1"
}

sql_password_literal() {
  printf '%s' "$1" | sed "s/'/''/g"
}

run_role_sql() {
  local statement="$1" sqlfile
  sqlfile=$(mktemp "$DATA_DIR/.role-sql.XXXXXX")
  chmod 600 "$sqlfile"
  printf '%s\n' "$statement" >"$sqlfile"
  if ! docker exec -i -u postgres "$POSTGRES_CONTAINER" \
    psql -U beecodeai -d postgres -v ON_ERROR_STOP=1 <"$sqlfile" >/dev/null; then
    rm -f "$sqlfile"
    return 1
  fi
  rm -f "$sqlfile"
}

do_create_db() {
  [[ -n "$DB_NAME" && -n "$DB_USER" ]] || fail "internal error: database name/user is empty"
  [[ "$DB_NAME" =~ ^[a-z_][a-z0-9_]*$ ]] || fail "invalid database name '$DB_NAME'"
  [[ "$DB_USER" =~ ^[a-z_][a-z0-9_]*$ ]] || fail "invalid user name '$DB_USER'"
  ensure_docker
  [[ "$(container_state "$POSTGRES_CONTAINER")" == "running" ]] ||
    fail "PostgreSQL container is not running: $POSTGRES_CONTAINER"
  local password
  password=$(read_password)

  if ! role_exists; then
    log "Creating role $DB_USER"
    run_role_sql "CREATE ROLE \"$DB_USER\" LOGIN PASSWORD '$(sql_password_literal "$password")';" ||
      fail "cannot create role $DB_USER"
  elif ! role_login_ok "$password"; then
    fail "role $DB_USER exists but the configured password does not work; reset it with psql (docs/enterprise-runbook.md) or restore the matching $PASSWORD_ENV"
  fi

  local exists owner
  exists=$(docker exec -u postgres "$POSTGRES_CONTAINER" \
    psql -U beecodeai -d postgres -Atc "select 1 from pg_database where datname = '$DB_NAME'" 2>/dev/null || true)
  if [[ "$exists" != "1" ]]; then
    log "Creating database $DB_NAME owned by $DB_USER"
    docker exec -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d postgres -v ON_ERROR_STOP=1 \
      -c "CREATE DATABASE \"$DB_NAME\" OWNER \"$DB_USER\"" >/dev/null ||
      fail "cannot create database $DB_NAME"
  else
    owner=$(docker exec -u postgres "$POSTGRES_CONTAINER" \
      psql -U beecodeai -d postgres -Atc "select pg_get_userbyid(datdba) from pg_database where datname = '$DB_NAME'")
    [[ "$owner" == "$DB_USER" ]] ||
      fail "database $DB_NAME exists but is owned by '$owner', not '$DB_USER'; refusing to change ownership"
  fi

  db_login_ok "$password" || fail "role $DB_USER cannot log in to database $DB_NAME"
  log "Database ready: $DB_NAME (owner $DB_USER)"
}

do_install() {
  ensure_docker
  ensure_disk
  ensure_network
  ensure_postgres_image
  runtime_override
  render_component_env
  log "Starting PostgreSQL ($IMAGE)"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$DATA_DIR/postgres-runtime.yaml" up -d --remove-orphans ||
    fail "docker compose up postgres failed"
  wait_for_query 120 || fail "PostgreSQL did not accept queries"
  rm -f "$DATA_DIR/postgres-runtime.yaml"

  DB_NAME=beecodeai DB_USER=beecodeai PASSWORD_ENV=DB_PASSWORD do_create_db

  local gitea_db_host
  gitea_db_host=$(env_get "$PACKAGE_DIR/components/gitea/gitea.env" GITEA_DB_HOST)
  if [[ -n "$gitea_db_host" ]]; then
    log "Gitea uses an external database ($gitea_db_host); skipping the local gitea database"
  else
    if [[ -z "$(env_get "$MANIFEST" GITEA_DB_PASSWORD)" ]]; then
      env_set "$MANIFEST" "GITEA_DB_PASSWORD=$(random_hex 24)"
    fi
    DB_NAME=gitea DB_USER=gitea PASSWORD_ENV=GITEA_DB_PASSWORD do_create_db
  fi

  render_component_env
  log "PostgreSQL is ready: $POSTGRES_CONTAINER ($POSTGRES_VOLUME)"
}

do_install
