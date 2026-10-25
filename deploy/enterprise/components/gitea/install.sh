#!/usr/bin/env bash
# Gitea component: Gitea + act_runner, explicit PostgreSQL endpoint only.
#
# The database and role are pre-created by the PostgreSQL component or the
# customer DBA. This installer only checks connectivity, creates the admin,
# OIDC source and service token, then writes endpoints/gitea.env for the Server.
# It never execs another component's container.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

IMAGE="$GITEA_IMAGE"
HTTP_PORT=""
SSH_PORT=""
DB_HOST=""
DB_PORT=""
DB_NAME=""
DB_USER=""
DB_SSL_MODE=""
DB_NETWORK=""
ADMIN_USER=""
ROOT_URL=""
SERVER_PUBLIC_URL=""
RUNNER_ENABLED=""
SKIP_OIDC=0
DB_PASSWORD_FILE=""
DB_PASSWORD_ENV=""

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./components/gitea/install.sh"
fi

require_root
ensure_deploy_env
init_component_paths gitea
IMAGE=$(env_get "$COMPONENT_ENV" GITEA_IMAGE)
[[ -n "$IMAGE" ]] || IMAGE="$GITEA_IMAGE"
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true
[[ -n "$PUBLIC_HOST" ]] || PUBLIC_HOST=$(env_get "$MANIFEST" PUBLIC_HOST)
[[ -n "$PUBLIC_HOST" ]] || PUBLIC_HOST=$(detect_public_host)
[[ -n "$PUBLIC_HOST" ]] || fail "PUBLIC_HOST is missing; set PUBLIC_URL in deploy.env"
PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
SERVER_PORT=$(env_get "$MANIFEST" PORT); [[ -n "$SERVER_PORT" ]] || SERVER_PORT=9630
HTTP_PORT=$(env_get "$COMPONENT_ENV" GITEA_HTTP_PORT)
[[ -n "$HTTP_PORT" ]] || HTTP_PORT=$(env_get "$MANIFEST" GITEA_HTTP_PORT)
[[ -n "$HTTP_PORT" ]] || HTTP_PORT=13300
SSH_PORT=$(env_get "$COMPONENT_ENV" GITEA_SSH_PORT)
[[ -n "$SSH_PORT" ]] || SSH_PORT=$(env_get "$MANIFEST" GITEA_SSH_PORT)
[[ -n "$SSH_PORT" ]] || SSH_PORT=13322
DB_HOST=$(env_get "$COMPONENT_ENV" GITEA_DB_HOST)
GITEA_DB_HOST_CONFIG="$DB_HOST"
[[ -n "$DB_HOST" ]] || DB_HOST="$POSTGRES_CONTAINER"
DB_PORT=$(env_get "$COMPONENT_ENV" GITEA_DB_PORT); [[ -n "$DB_PORT" ]] || DB_PORT=5432
DB_NAME=$(env_get "$COMPONENT_ENV" GITEA_DB_NAME); [[ -n "$DB_NAME" ]] || DB_NAME=gitea
DB_USER=$(env_get "$COMPONENT_ENV" GITEA_DB_USER); [[ -n "$DB_USER" ]] || DB_USER=gitea
DB_SSL_MODE=$(env_get "$COMPONENT_ENV" GITEA_DB_SSL_MODE); [[ -n "$DB_SSL_MODE" ]] || DB_SSL_MODE=disable
DB_NETWORK=$(env_get "$COMPONENT_ENV" GITEA_DB_NETWORK); [[ -n "$DB_NETWORK" ]] || DB_NETWORK="$NETWORK"
ADMIN_USER=$(env_get "$COMPONENT_ENV" GITEA_ADMIN_USER); [[ -n "$ADMIN_USER" ]] || ADMIN_USER="admin"
ROOT_URL=$(env_get "$COMPONENT_ENV" GITEA_ROOT_URL)
[[ -n "$ROOT_URL" ]] || ROOT_URL=$(env_get "$MANIFEST" GITEA_ROOT_URL)
[[ -n "$ROOT_URL" ]] || ROOT_URL="http://$PUBLIC_HOST:$HTTP_PORT"
[[ "$ROOT_URL" == http://* || "$ROOT_URL" == https://* ]] || fail "invalid GITEA_ROOT_URL '$ROOT_URL'"
ROOT_URL=$(printf '%s' "$ROOT_URL" | sed 's:/$::')
SERVER_PUBLIC_URL=$(env_get "$COMPONENT_ENV" GITEA_SERVER_PUBLIC_URL)
[[ -n "$SERVER_PUBLIC_URL" ]] || SERVER_PUBLIC_URL="$PUBLIC_URL"
[[ "$HTTP_PORT" =~ ^[0-9]+$ ]] || fail "invalid GITEA_HTTP_PORT '$HTTP_PORT'"
[[ "$SSH_PORT" =~ ^[0-9]+$ ]] || fail "invalid GITEA_SSH_PORT '$SSH_PORT'"
[[ "$HTTP_PORT" != "$SSH_PORT" ]] || fail "GITEA_HTTP_PORT and GITEA_SSH_PORT must differ"
[[ "$HTTP_PORT" != "$SERVER_PORT" && "$SSH_PORT" != "$SERVER_PORT" ]] || fail "Gitea ports must differ from the Server port"
RUNNER_ENABLED=$(env_get "$COMPONENT_ENV" GITEA_RUNNER_ENABLED)
[[ -n "$RUNNER_ENABLED" ]] || RUNNER_ENABLED=$(env_get "$MANIFEST" GITEA_RUNNER_ENABLED)
[[ -n "$RUNNER_ENABLED" ]] || RUNNER_ENABLED=1

ensure_gitea_image() {
  if [[ "$IMAGE" == "$GITEA_IMAGE" ]]; then
    ensure_image "$IMAGE" "$PACKAGE_DIR/images/gitea-1.27.3.docker" "Gitea"
  else
    ensure_images_present "$IMAGE"
  fi
}

ensure_runner_images() {
  ensure_image "$RUNNER_IMAGE" "$PACKAGE_DIR/images/act_runner-0.6.1.docker" "act_runner"
  ensure_image "$JOB_IMAGE" "$PACKAGE_DIR/images/node-24-bookworm-slim.docker" "job image"
}

ensure_client_image() {
  ensure_image "$POSTGRES_IMAGE" "$PACKAGE_DIR/images/postgres17.docker" "PostgreSQL client"
}

check_database() {
  local password="$1" escaped
  ensure_client_image
  docker network inspect "$DB_NETWORK" >/dev/null 2>&1 ||
    fail "database network does not exist: $DB_NETWORK"
  log "  [gitea] checking PostgreSQL $DB_HOST:$DB_PORT/$DB_NAME"
  escaped=$(pgpass_escape "$password")
  printf '%s:%s:%s:%s:%s\n' "$DB_HOST" "$DB_PORT" "$DB_NAME" "$DB_USER" "$escaped" |
    docker run --rm -i --entrypoint sh --network "$DB_NETWORK" "$POSTGRES_IMAGE" -c '
      umask 077
      cat > /tmp/.pgpass
      chmod 600 /tmp/.pgpass
      PGPASSFILE=/tmp/.pgpass psql -h "$1" -p "$2" -U "$3" -d "$4" -Atc "select 1"
      rc=$?
      rm -f /tmp/.pgpass
      exit $rc
    ' sh "$DB_HOST" "$DB_PORT" "$DB_USER" "$DB_NAME" >/dev/null 2>&1 ||
    fail "cannot connect to PostgreSQL; create database/role $DB_NAME/$DB_USER and check --database-*"
}

wait_gitea() {
  wait_container_health "$GITEA_CONTAINER" 180 healthy || fail "Gitea did not become healthy"
}

gitea_user_exists() {
  docker exec -u git "$GITEA_CONTAINER" gitea admin user list 2>/dev/null |
    awk '{print $2}' | grep -qx "$ADMIN_USER"
}

ensure_admin() {
  local netrc="$GITEA_DATA_DIR/admin.netrc" output
  log "  [gitea] ensuring admin user $ADMIN_USER"
  if gitea_user_exists; then
    if [[ -s "$GITEA_DATA_DIR/admin-password" ]]; then
      GITEA_ADMIN_PASSWORD=$(tr -d '\r\n' <"$GITEA_DATA_DIR/admin-password")
    elif [[ -n "$GITEA_ADMIN_PASSWORD" ]]; then
      printf '%s' "$GITEA_ADMIN_PASSWORD" >"$GITEA_DATA_DIR/admin-password"
    else
      fail "Gitea admin $ADMIN_USER exists but admin-password is missing; restore it instead of resetting the password"
    fi
  else
    output=$(docker exec -u git "$GITEA_CONTAINER" gitea admin user create \
      --username "$ADMIN_USER" --random-password --email "$ADMIN_USER@localhost" \
      --admin --must-change-password=false 2>&1) ||
      fail "Gitea admin user $ADMIN_USER was not created: $output"
    GITEA_ADMIN_PASSWORD=$(printf '%s' "$output" |
      sed -n "s/.*generated random password is '\([^']*\)'.*/\1/p" | tail -1)
    [[ -n "$GITEA_ADMIN_PASSWORD" ]] ||
      fail "could not parse the generated Gitea admin password"
    printf '%s' "$GITEA_ADMIN_PASSWORD" >"$GITEA_DATA_DIR/admin-password"
  fi
  chmod 600 "$GITEA_DATA_DIR/admin-password"
  env_set "$MANIFEST" "GITEA_ADMIN_PASSWORD=$GITEA_ADMIN_PASSWORD"
  printf 'machine %s login %s password %s\n' \
    "$(host_from_url "$ROOT_URL")" "$ADMIN_USER" "$GITEA_ADMIN_PASSWORD" >"$netrc"
  chmod 600 "$netrc"
}

OIDC_SOURCE_EXISTS_SQL="select 1 from login_source where name='beecodeai'"

# Run one SQL statement against Gitea's own database. The password travels in a
# 0600 .pgpass bind mount and SQL on stdin, so neither ever appears in argv.
gitea_db_run() {
  local password="$1" sql="$2" pgpass rc
  pgpass=$(mktemp "$GITEA_DATA_DIR/.gitea-pgpass.XXXXXX")
  chmod 600 "$pgpass"
  printf '%s:%s:%s:%s:%s\n' "$DB_HOST" "$DB_PORT" "$DB_NAME" "$DB_USER" \
    "$(pgpass_escape "$password")" >"$pgpass"
  set +e
  printf '%s\n' "$sql" | docker run --rm -i --network "$DB_NETWORK" \
    -v "$pgpass:/tmp/.pgpass:ro" --entrypoint sh "$POSTGRES_IMAGE" -c '
      PGPASSFILE=/tmp/.pgpass exec psql -h "$1" -p "$2" -U "$3" -d "$4" -At -v ON_ERROR_STOP=1 -f -
    ' sh "$DB_HOST" "$DB_PORT" "$DB_USER" "$DB_NAME"
  rc=$?
  set -e
  rm -f "$pgpass"
  return "$rc"
}

# Gitea's admin CLI only accepts the OAuth2 client secret as an argv flag, which
# would expose it in the process list. The login-source row is plain JSON in
# login_source, so insert it directly (secret on stdin). An existing source is
# left untouched, matching the documented "same name means skip" contract.
ensure_oidc_source() {
  local password="$1" secret="$2" discovery host exists sql
  [[ -n "$SERVER_PUBLIC_URL" ]] || { log "  [gitea] OIDC skipped: no Server public URL"; return 0; }
  host=$(host_from_url "$SERVER_PUBLIC_URL")
  if [[ "$host" == "127.0.0.1" || "$host" == "localhost" ]]; then
    log "  [gitea] OIDC auto-config skipped: Server URL is loopback"
    return 0
  fi
  discovery="$SERVER_PUBLIC_URL/.well-known/openid-configuration"
  ensure_client_image
  exists=$(gitea_db_run "$password" "$OIDC_SOURCE_EXISTS_SQL" || true)
  if [[ -n "$exists" ]]; then
    log "  [gitea] OIDC source beecodeai already exists; skipping"
    return 0
  fi
  sql=$(cat <<SQL
INSERT INTO login_source (type, name, is_active, is_sync_enabled, two_factor_policy, cfg, created_unix, updated_unix)
VALUES (6, 'beecodeai', true, false, '', \$oidc\${"Provider":"openidConnect","ClientID":"beecodeai","ClientSecret":"$secret","OpenIDConnectAutoDiscoveryURL":"$discovery","Scopes":["openid","profile","email"]}\$oidc\$, extract(epoch from now())::bigint, extract(epoch from now())::bigint);
SQL
  )
  log "  [gitea] creating OIDC source beecodeai"
  gitea_db_run "$password" "$sql" >/dev/null || fail "Gitea OIDC source creation failed"
  # Gitea registers OIDC providers at startup; restart once so the new source is live.
  docker restart "$GITEA_CONTAINER" >/dev/null || fail "Gitea restart failed"
  wait_gitea
}

curl_auth_config() {
  local token="$1" file
  file=$(mktemp "$GITEA_DATA_DIR/.curl-auth.XXXXXX")
  chmod 600 "$file"
  printf 'header = "Authorization: token %s"\n' "$token" >"$file"
  printf '%s' "$file"
}

token_ok() {
  local token="$1" cfg rc
  [[ -n "$token" ]] || return 1
  cfg=$(curl_auth_config "$token")
  curl -fsS -K "$cfg" "$ROOT_URL/api/v1/user" >/dev/null 2>&1
  rc=$?
  rm -f "$cfg"
  return $rc
}

create_service_token() {
  local existing token name response
  existing=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)
  if token_ok "$existing"; then
    GITEA_SERVICE_TOKEN="$existing"
    rm -f "$GITEA_DATA_DIR/admin.netrc"
    log "  [gitea] reusing existing service token"
    return
  fi
  log "  [gitea] creating service token"
  name="server-$(random_hex 4)"
  response="$GITEA_DATA_DIR/token-response.json"
  cat >"$GITEA_DATA_DIR/token-request.json" <<EOF
{"name":"$name","scopes":["all"]}
EOF
  curl -fsS --netrc-file "$GITEA_DATA_DIR/admin.netrc" -X POST \
    "$ROOT_URL/api/v1/users/$ADMIN_USER/tokens" -H "Content-Type: application/json" \
    -d @"$GITEA_DATA_DIR/token-request.json" >"$response" ||
    fail "Gitea service token creation failed"
  token=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$response" sha1)
  [[ -n "$token" ]] || fail "could not parse Gitea service token"
  GITEA_SERVICE_TOKEN="$token"
  env_set "$MANIFEST" "GITEA_SERVICE_TOKEN=$token"
  rm -f "$response" "$GITEA_DATA_DIR/token-request.json" "$GITEA_DATA_DIR/admin.netrc"
}

fetch_runner_token() {
  local response="$GITEA_DATA_DIR/runner-response.json" token cfg
  cfg=$(curl_auth_config "$GITEA_SERVICE_TOKEN")
  if ! curl -fsS -K "$cfg" -X POST \
    "$ROOT_URL/api/v1/admin/actions/runners/registration-token" >"$response"; then
    rm -f "$cfg"
    fail "Gitea runner token failed"
  fi
  rm -f "$cfg"
  token=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$response" token)
  [[ -n "$token" ]] || fail "could not parse Gitea runner token"
  env_set "$MANIFEST" "GITEA_RUNNER_TOKEN=$token"
  rm -f "$response"
}

write_runner_config() {
  mkdir -p "$RUNNER_DATA_DIR"
  cat >"$RUNNER_DATA_DIR/config.yaml" <<EOF
log:
  level: info
runner:
  file: /data/.runner
  capacity: 1
  timeout: 1h
  labels:
    - "ubuntu-latest:docker://$JOB_IMAGE"
container:
  network: $NETWORK
cache:
  enabled: true
  dir: /data/cache
host:
  workdir_parent: /data/work
EOF
  chmod 600 "$RUNNER_DATA_DIR/config.yaml"
}

write_endpoint() {
  mkdir -p "$ENDPOINT_DIR"
  chmod 700 "$ENDPOINT_DIR" 2>/dev/null || true
  local file="$ENDPOINT_DIR/gitea.env"
  cat >"$file" <<EOF
GITEA_URL=$ROOT_URL
GITEA_SSH=ssh://git@$PUBLIC_HOST:$SSH_PORT
GITEA_SERVICE_TOKEN=$GITEA_SERVICE_TOKEN
GITEA_SSO_SOURCE_NAME=beecodeai
GITEA_OIDC_CLIENT_ID=beecodeai
GITEA_OIDC_CLIENT_SECRET=$GITEA_OIDC_SECRET
EOF
  chmod 600 "$file"
}

check_legacy_sqlite() {
  local app_ini="$GITEA_DATA_DIR/gitea/conf/app.ini" db="$GITEA_DATA_DIR/gitea/gitea.db"
  if [[ -f "$app_ini" ]] && grep -Eq '^[[:space:]]*DB_TYPE[[:space:]]*=[[:space:]]*sqlite3' "$app_ini"; then
    fail "existing SQLite Gitea data found at $app_ini; this deployment uses PostgreSQL and will not migrate or delete it; move or clear $GITEA_DATA_DIR"
  fi
  if [[ -f "$db" ]]; then
    fail "existing SQLite Gitea database found at $db; this deployment uses PostgreSQL and will not migrate or delete it; move or clear $GITEA_DATA_DIR"
  fi
}

do_install() {
  ensure_docker
  ensure_disk
  check_legacy_sqlite
  if ! docker inspect "$GITEA_CONTAINER" >/dev/null 2>&1; then
    if port_in_use "$HTTP_PORT"; then
      fail "Gitea HTTP port $HTTP_PORT is already in use"
    fi
    if port_in_use "$SSH_PORT"; then
      fail "Gitea SSH port $SSH_PORT is already in use"
    fi
  fi
  ensure_network
  docker network inspect "$DB_NETWORK" >/dev/null 2>&1 ||
    fail "database network does not exist: $DB_NETWORK"
  ensure_gitea_image
  [[ "$RUNNER_ENABLED" == "1" ]] && ensure_runner_images

  local db_password
  db_password=$(env_get "$MANIFEST" GITEA_DB_PASSWORD)
  if [[ -z "$db_password" && -n "$DB_PASSWORD_FILE" ]]; then
    db_password=$(tr -d '\r\n' <"$DB_PASSWORD_FILE")
  fi
  if [[ -z "$db_password" && -n "$DB_PASSWORD_ENV" ]]; then
    db_password=$(printenv "$DB_PASSWORD_ENV" 2>/dev/null || true)
  fi
  [[ -n "$db_password" ]] ||
    fail "GITEA_DB_PASSWORD is missing; prewrite it in deploy.env before installing an external Gitea database"
  check_database "$db_password"

  GITEA_ADMIN_PASSWORD=$(env_get "$MANIFEST" GITEA_ADMIN_PASSWORD)
  if [[ -z "$GITEA_ADMIN_PASSWORD" && -s "$GITEA_DATA_DIR/admin-password" ]]; then
    GITEA_ADMIN_PASSWORD=$(tr -d '\r\n' <"$GITEA_DATA_DIR/admin-password")
  fi
  GITEA_OIDC_SECRET=$(env_get "$MANIFEST" GITEA_OIDC_SECRET)
  [[ -n "$GITEA_OIDC_SECRET" ]] || fail "GITEA_OIDC_SECRET is missing; ensure_deploy_env must run first"
  GITEA_SERVICE_TOKEN=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)

  mkdir -p "$GITEA_DATA_DIR" "$RUNNER_DATA_DIR"
  chown 1000:1000 "$GITEA_DATA_DIR" "$RUNNER_DATA_DIR" 2>/dev/null || true

  env_set "$MANIFEST" \
    "GITEA_HTTP_PORT=$HTTP_PORT" \
    "GITEA_SSH_PORT=$SSH_PORT" \
    "GITEA_DB_HOST=$GITEA_DB_HOST_CONFIG" \
    "GITEA_DB_PORT=$DB_PORT" \
    "GITEA_DB_NAME=$DB_NAME" \
    "GITEA_DB_USER=$DB_USER" \
    "GITEA_DB_SSL_MODE=$DB_SSL_MODE" \
    "GITEA_DB_NETWORK=$DB_NETWORK" \
    "GITEA_ADMIN_USER=$ADMIN_USER" \
    "GITEA_ADMIN_PASSWORD=$GITEA_ADMIN_PASSWORD" \
    "GITEA_OIDC_SECRET=$GITEA_OIDC_SECRET" \
    "GITEA_ROOT_URL=$ROOT_URL" \
    "GITEA_DATA_DIR=$GITEA_DATA_DIR" \
    "GITEA_RUNNER_ENABLED=$RUNNER_ENABLED"

  local runtime="$DATA_DIR/gitea-runtime.yaml"
  printf 'services:\n  gitea:\n    image: %s\n' "$IMAGE" >"$runtime"
  chmod 600 "$runtime"

  render_component_env
  log "Starting Gitea $IMAGE"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$runtime" up -d --remove-orphans gitea ||
    fail "docker compose up gitea failed"
  wait_gitea
  ensure_admin
  if [[ "$SKIP_OIDC" == "1" ]]; then
    log "  [gitea] OIDC source deferred until the Server is configured"
  else
    ensure_oidc_source "$db_password" "$GITEA_OIDC_SECRET"
  fi
  create_service_token
  write_endpoint
  render_component_env

  if [[ "$RUNNER_ENABLED" == "1" ]]; then
    fetch_runner_token
    write_runner_config
    render_component_env
    docker rm -f "$RUNNER_CONTAINER" >/dev/null 2>&1 || true
    log "  [runner] starting $RUNNER_IMAGE (job image $JOB_IMAGE)"
    compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$runtime" --profile runner up -d ||
      fail "docker compose up runner failed"
    sleep 3
    [[ "$(container_state "$RUNNER_CONTAINER")" == "running" ]] ||
      fail "Runner container did not start: $RUNNER_CONTAINER"
  else
    docker rm -f "$RUNNER_CONTAINER" >/dev/null 2>&1 || true
    log "  [runner] skipped (--no-runner)"
  fi
  rm -f "$runtime"
  log "Gitea is ready: $ROOT_URL"
  if docker inspect "$SERVER_CONTAINER" >/dev/null 2>&1; then
    log "Server endpoint: $ENDPOINT_DIR/gitea.env"
    log "First install: configure Gitea in the Server App Git page with this endpoint."
  fi
}

do_status() {
  local state health runner running_image
  state=$(container_state "$GITEA_CONTAINER")
  health=$(container_health "$GITEA_CONTAINER")
  runner=$(container_state "$RUNNER_CONTAINER")
  running_image=$(docker inspect --format '{{.Config.Image}}' "$GITEA_CONTAINER" 2>/dev/null || true)
  log "Component:      gitea"
  log "Container:      $GITEA_CONTAINER"
  log "State:          ${state:-not installed}"
  log "Health:         ${health:-unknown}"
  log "Version:        ${running_image:-$IMAGE}"
  log "URL:            $(env_get "$MANIFEST" GITEA_ROOT_URL)"
  log "Database:       $(env_get "$MANIFEST" GITEA_DB_HOST):$(env_get "$MANIFEST" GITEA_DB_PORT)/$(env_get "$MANIFEST" GITEA_DB_NAME)"
  log "Runner:         ${runner:-not installed}"
  log "Admin password: $GITEA_DATA_DIR/admin-password"
}

do_configure_oidc() {
  ensure_docker
  [[ "$(container_state "$GITEA_CONTAINER")" == "running" ]] ||
    fail "Gitea container is not running: $GITEA_CONTAINER"
  local db_password
  db_password=$(env_get "$MANIFEST" GITEA_DB_PASSWORD)
  [[ -n "$db_password" ]] ||
    fail "GITEA_DB_PASSWORD is missing from deploy.env"
  GITEA_OIDC_SECRET=$(env_get "$MANIFEST" GITEA_OIDC_SECRET)
  [[ -n "$GITEA_OIDC_SECRET" ]] ||
    fail "GITEA_OIDC_SECRET is missing from deploy.env"
  GITEA_SERVICE_TOKEN=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)
  ensure_oidc_source "$db_password" "$GITEA_OIDC_SECRET"
  if [[ -n "$GITEA_SERVICE_TOKEN" ]]; then
    write_endpoint
  fi
  log "Gitea OIDC source beecodeai is configured"
}

do_uninstall() {
  if [[ -f "$SCRIPT_DIR/compose.yaml" ]]; then
    compose "$SCRIPT_DIR/compose.yaml" --profile runner down >/dev/null 2>&1 || true
  fi
  docker rm -f "$RUNNER_CONTAINER" "$GITEA_CONTAINER" >/dev/null 2>&1 || true
  rm -f "$ENDPOINT_DIR/gitea.env" "$DATA_DIR/gitea-runtime.yaml"
  log "gitea containers removed; data preserved: $GITEA_DATA_DIR"
  log "If the Server no longer uses this Gitea: delete $ENDPOINT_DIR/gitea.env and rerun the installer."
  log "Also clear the App Git configuration page; DB rows take precedence over env."
}

do_install
