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

PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
[[ -n "$PUBLIC_URL" ]] || fail "PUBLIC_URL is missing; set PUBLIC_URL in deploy.env (e.g. PUBLIC_URL=http://<host>:9630)"
HTTP_PORT="$GITEA_HTTP_PORT_VALUE"
SSH_PORT="$GITEA_SSH_PORT_VALUE"
ROOT_URL="$GITEA_ROOT_URL_VALUE"
[[ -n "$ROOT_URL" ]] || ROOT_URL="http://$PUBLIC_HOST:$HTTP_PORT"
ROOT_URL=$(printf '%s' "$ROOT_URL" | sed 's:/$::')
validate_http_url GITEA_ROOT_URL "$ROOT_URL"
RUNNER_ENABLED="$GITEA_RUNNER_ENABLED_VALUE"
DB_HOST="$GITEA_DB_HOST_VALUE"
DB_PORT="$GITEA_DB_PORT_VALUE"
DB_NAME="$GITEA_DB_NAME_VALUE"
DB_USER="$GITEA_DB_USER_VALUE"
DB_NETWORK="$GITEA_DB_NETWORK_VALUE"
SERVER_PUBLIC_URL="$GITEA_SERVER_PUBLIC_URL_VALUE"
ADMIN_USER="admin"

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
    fail "cannot connect to PostgreSQL; create database/role $DB_NAME/$DB_USER and check components/gitea/gitea.env"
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

# Only use PUBLIC_URL as the OIDC issuer when this package has a healthy local
# Server; cross-host setups must set GITEA_SERVER_PUBLIC_URL explicitly.
resolve_oidc_server_url() {
  if [[ -n "$SERVER_PUBLIC_URL" ]]; then
    printf '%s' "${SERVER_PUBLIC_URL%/}"
    return 0
  fi
  if [[ "$(container_health "$SERVER_CONTAINER")" == "healthy" ]]; then
    printf '%s' "${PUBLIC_URL%/}"
    return 0
  fi
  return 1
}

oidc_discovery_reachable() {
  local url="$1"
  docker exec "$GITEA_CONTAINER" curl -fsS --max-time 5 \
    "$url/.well-known/openid-configuration" >/dev/null 2>&1
}

# Gitea's admin CLI only accepts the OAuth2 client secret as an argv flag, which
# would expose it in the process list. The login-source row is plain JSON in
# login_source, so insert it directly (secret on stdin). An existing source is
# left untouched, matching the documented "same name means skip" contract.
ensure_oidc_source() {
  local password="$1" secret="$2" discovery host exists sql server_url
  server_url=$(resolve_oidc_server_url) || {
    log "  [gitea] OIDC skipped: no GITEA_SERVER_PUBLIC_URL and no healthy local Server"
    return 0
  }
  host=$(host_from_url "$server_url")
  if [[ "$host" == "127.0.0.1" || "$host" == "localhost" ]]; then
    log "  [gitea] OIDC skipped: Server URL is loopback"
    return 0
  fi
  if ! oidc_discovery_reachable "$server_url"; then
    warn "OIDC skipped: $server_url/.well-known/openid-configuration is not reachable from $GITEA_CONTAINER"
    return 0
  fi
  discovery="$server_url/.well-known/openid-configuration"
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

do_install() {
  ensure_docker
  ensure_disk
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
  if [[ -z "$db_password" ]]; then
    if [[ "$GITEA_DB_EXTERNAL" == "1" ]]; then
      fail "GITEA_DB_PASSWORD is missing; prewrite it in deploy.env before installing an external Gitea database"
    fi
    db_password=$(random_hex 24)
    env_set "$MANIFEST" "GITEA_DB_PASSWORD=$db_password"
  fi
  GITEA_DB_PASSWORD_VALUE="$db_password"
  export GITEA_DB_PASSWORD_VALUE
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
    "GITEA_SSO_SOURCE_NAME=beecodeai" \
    "GITEA_ADMIN_PASSWORD=$GITEA_ADMIN_PASSWORD" \
    "GITEA_OIDC_SECRET=$GITEA_OIDC_SECRET"

  local runtime="$DATA_DIR/gitea-runtime.yaml"
  printf 'services:\n  gitea:\n    image: %s\n' "$IMAGE" >"$runtime"
  chmod 600 "$runtime"

  render_component_env
  log "Starting Gitea $IMAGE"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$runtime" up -d --remove-orphans gitea ||
    fail "docker compose up gitea failed"
  wait_gitea
  ensure_admin
  ensure_oidc_source "$db_password" "$GITEA_OIDC_SECRET"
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
    log "  [runner] disabled (GITEA_RUNNER_ENABLED=0)"
  fi
  rm -f "$runtime"
  log "Gitea is ready: $ROOT_URL"
  log "Server endpoint: $ENDPOINT_DIR/gitea.env"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  do_install
fi
