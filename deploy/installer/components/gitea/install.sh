#!/usr/bin/env bash
# Gitea component: Git only, explicit PostgreSQL endpoint only.
#
# The database and role are pre-created by the PostgreSQL component or the
# customer DBA. This installer only checks connectivity, creates the admin,
# OIDC source and service token, then writes config/components/gitea/gitea.output.env for the Server.
# Actions (CI) is off by default; the runner is a separate component on a VM.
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
mkdir -p "$COMPONENT_DIR"
chmod 700 "$COMPONENT_DIR" 2>/dev/null || true

PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
[[ -n "$PUBLIC_URL" ]] || fail "PUBLIC_URL is missing; set PUBLIC_URL in deploy.env (e.g. PUBLIC_URL=http://<host>:9630)"
HTTP_PORT="$GITEA_HTTP_PORT_VALUE"
SSH_PORT="$GITEA_SSH_PORT_VALUE"
ROOT_URL="$GITEA_ROOT_URL_VALUE"
[[ -n "$ROOT_URL" ]] || ROOT_URL="http://$PUBLIC_HOST:$HTTP_PORT"
ROOT_URL=$(printf '%s' "$ROOT_URL" | sed 's:/$::')
validate_http_url GITEA_ROOT_URL "$ROOT_URL"
ACTIONS_ENABLED="$GITEA_ACTIONS_ENABLED_VALUE"
DB_HOST="$GITEA_DB_HOST_VALUE"
DB_PORT="$GITEA_DB_PORT_VALUE"
DB_NAME="$GITEA_DB_NAME_VALUE"
DB_USER="$GITEA_DB_USER_VALUE"
DB_NETWORK="$GITEA_DB_NETWORK_VALUE"
SERVER_PUBLIC_URL="$GITEA_SERVER_PUBLIC_URL_VALUE"
ADMIN_USER="admin"

ensure_gitea_image() {
  if [[ "$IMAGE" == "$GITEA_IMAGE" ]]; then
    ensure_image "$IMAGE" "Gitea"
  else
    ensure_images_present "$IMAGE"
  fi
}

ensure_client_image() {
  ensure_image "$POSTGRES_IMAGE" "PostgreSQL client"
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
  local output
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

# The OIDC issuer is the Server URL. For a local deployment this is
# PUBLIC_URL; cross-host setups set GITEA_SERVER_PUBLIC_URL explicitly.
# Creating the login source does not contact Server: Gitea only fetches the
# discovery document when a user clicks the login button.
resolve_oidc_server_url() {
  if [[ -n "$SERVER_PUBLIC_URL" ]]; then
    printf '%s' "${SERVER_PUBLIC_URL%/}"
    return 0
  fi
  printf '%s' "${PUBLIC_URL%/}"
  return 0
}

# Gitea's admin CLI only accepts the OAuth2 client secret as an argv flag, which
# would expose it in the process list. The login-source row is plain JSON in
# login_source, so insert it directly (secret on stdin). An existing source is
# left untouched, matching the documented "same name means skip" contract.
ensure_oidc_source() {
  local password="$1" secret="$2" discovery host exists sql server_url
  server_url=$(resolve_oidc_server_url)
  host=$(host_from_url "$server_url")
  if [[ "$host" == "127.0.0.1" || "$host" == "localhost" ]]; then
    log "  [gitea] OIDC skipped: Server URL is loopback"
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
  local existing token name
  existing=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)
  if token_ok "$existing"; then
    GITEA_SERVICE_TOKEN="$existing"
    log "  [gitea] reusing existing service token"
    return
  fi
  log "  [gitea] creating service token via gitea admin"
  name="server-$(random_hex 4)"
  token=$(docker exec -u git "$GITEA_CONTAINER" gitea admin user generate-access-token \
    --username "$ADMIN_USER" --token-name "$name" --scopes all --raw) ||
    fail "Gitea service token creation failed"
  [[ -n "$token" ]] || fail "could not parse Gitea service token"
  GITEA_SERVICE_TOKEN="$token"
  env_set "$MANIFEST" "GITEA_SERVICE_TOKEN=$token"
}

# Pick the password-signin window for this install. A fresh database has no
# "user" table until Gitea's first migration, so querying it would abort the
# install; to_regclass tells us whether the table exists yet.
detect_password_window() {
  local password="$1" table_exists total local_users admins unlinked_admin configured reason
  if ! table_exists=$(gitea_db_run "$password" "SELECT to_regclass('public.user') IS NOT NULL;"); then
    fail "cannot query the Gitea database for the password window"
  fi
  table_exists=$(printf '%s' "$table_exists" | tr -d '[:space:]')
  if [[ "$table_exists" != "t" ]]; then
    reason="first-install"
    total=0
    local_users=0
  else
    if ! total=$(gitea_db_run "$password" 'SELECT count(*) FROM "user";'); then
      fail "cannot count Gitea users for the password window"
    fi
    if ! local_users=$(gitea_db_run "$password" 'SELECT count(*) FROM "user" WHERE is_admin = false AND login_type = 0 AND type = 0 AND is_active = true;'); then
      fail "cannot count local Gitea users for the password window"
    fi
    total=$(printf '%s' "$total" | tr -d '[:space:]')
    local_users=$(printf '%s' "$local_users" | tr -d '[:space:]')
    case "$total" in ''|*[!0-9]*) fail "unexpected Gitea user count: $total" ;; esac
    case "$local_users" in ''|*[!0-9]*) fail "unexpected local Gitea user count: $local_users" ;; esac
    if [[ "$total" -eq 0 ]]; then
      reason="first-install"
    elif [[ "$local_users" -gt 0 ]]; then
      reason="local-users"
    else
      if ! admins=$(gitea_db_run "$password" 'SELECT count(*) FROM "user" WHERE is_admin = true AND is_active = true;'); then
        fail "cannot count Gitea admins for the password window"
      fi
      admins=$(printf '%s' "$admins" | tr -d '[:space:]')
      case "$admins" in ''|*[!0-9]*) fail "unexpected Gitea admin count: $admins" ;; esac
      if [[ "$admins" -eq 0 ]]; then
        reason="admin-missing"
      else
        if ! unlinked_admin=$(gitea_db_run "$password" 'SELECT count(*) FROM "user" u WHERE u.is_admin = true AND u.is_active = true AND NOT EXISTS (SELECT 1 FROM external_login_user e WHERE e.user_id = u.id);'); then
          fail "cannot check SSO-linked Gitea admins for the password window"
        fi
        unlinked_admin=$(printf '%s' "$unlinked_admin" | tr -d '[:space:]')
        case "$unlinked_admin" in ''|*[!0-9]*) fail "unexpected unlinked Gitea admin count: $unlinked_admin" ;; esac
        if [[ "$unlinked_admin" -gt 0 ]]; then
          reason="admin-not-linked"
        else
          reason="none"
        fi
      fi
    fi
  fi
  configured=$(env_get "$COMPONENT_ENV" GITEA_PASSWORD_SIGNIN_ENABLED)
  if [[ -n "$configured" ]]; then
    GITEA_PASSWORD_SIGNIN_ENABLED_VALUE="$configured"
    log "  [sso] password window=$configured reason=explicit"
    if [[ "$configured" == "0" && "$reason" != "none" ]]; then
      warn "GITEA_PASSWORD_SIGNIN_ENABLED=0 with $reason: admin/local users have no Web password login"
    fi
  elif [[ "$reason" != "none" ]]; then
    GITEA_PASSWORD_SIGNIN_ENABLED_VALUE=1
    log "  [sso] password window=1 reason=$reason"
  else
    GITEA_PASSWORD_SIGNIN_ENABLED_VALUE=0
    log "  [sso] password window=0 reason=none"
  fi
}

# The built-in runner is gone, but old deployments may still carry its record
# and an instance-level registration token that can register a repo-wide
# runner. The UPDATE/DELETE run unconditionally; the counts are only for logs,
# so a count query failure cannot leave a token active.
cleanup_legacy_runner() {
  local password="$1" count
  count=$(gitea_db_run "$password" 'SELECT count(*) FROM action_runner_token WHERE owner_id = 0 AND is_active = true;' 2>/dev/null) || count=""
  gitea_db_run "$password" 'UPDATE action_runner_token SET is_active = false WHERE owner_id = 0;' >/dev/null ||
    fail "failed to deactivate instance-level runner tokens"
  if [[ "$count" =~ ^[0-9]+$ ]] && [[ "$count" -gt 0 ]]; then
    log "  [runner] deactivated $count instance-level registration token(s); instance-level runners are not supported"
  fi
  count=$(gitea_db_run "$password" "SELECT count(*) FROM action_runner WHERE name = 'beecodeai-$DEPLOYMENT-runner';" 2>/dev/null) || count=""
  gitea_db_run "$password" "DELETE FROM action_runner WHERE name = 'beecodeai-$DEPLOYMENT-runner';" >/dev/null ||
    fail "failed to delete the legacy built-in runner record"
  if [[ "$count" =~ ^[0-9]+$ ]] && [[ "$count" -gt 0 ]]; then
    log "  [runner] removed legacy built-in runner record (beecodeai-$DEPLOYMENT-runner)"
  fi
}

write_endpoint() {
  mkdir -p "$ENDPOINT_DIR"
  chmod 700 "$ENDPOINT_DIR" 2>/dev/null || true
  local file="$OUTPUT_FILE"
  cat >"$file" <<EOF
GITEA_URL=$ROOT_URL
GITEA_SSH=ssh://git@$PUBLIC_HOST:$SSH_PORT
GITEA_SERVICE_TOKEN=$GITEA_SERVICE_TOKEN
GITEA_ACTIONS_ENABLED=$ACTIONS_ENABLED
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
  if ! volume_exists "$GITEA_VOLUME"; then
    docker volume create "$GITEA_VOLUME" >/dev/null || fail "cannot create volume $GITEA_VOLUME"
  fi
  GITEA_DATA_DIR=$(docker volume inspect "$GITEA_VOLUME" --format '{{.Mountpoint}}')
  [[ -n "$GITEA_DATA_DIR" ]] || fail "cannot resolve Gitea volume mountpoint"
  export GITEA_DATA_DIR
  mkdir -p "$GITEA_DATA_DIR"
  chown 1000:1000 "$GITEA_DATA_DIR" 2>/dev/null || true
  detect_password_window "$db_password"
  export GITEA_PASSWORD_SIGNIN_ENABLED_VALUE

  GITEA_ADMIN_PASSWORD=$(env_get "$MANIFEST" GITEA_ADMIN_PASSWORD)
  if [[ -z "$GITEA_ADMIN_PASSWORD" && -s "$GITEA_DATA_DIR/admin-password" ]]; then
    GITEA_ADMIN_PASSWORD=$(tr -d '\r\n' <"$GITEA_DATA_DIR/admin-password")
  fi
  GITEA_OIDC_SECRET=$(env_get "$MANIFEST" GITEA_OIDC_SECRET)
  [[ -n "$GITEA_OIDC_SECRET" ]] || fail "GITEA_OIDC_SECRET is missing; ensure_deploy_env must run first"
  GITEA_SERVICE_TOKEN=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)

  env_set "$MANIFEST" \
    "GITEA_SSO_SOURCE_NAME=beecodeai" \
    "GITEA_ADMIN_PASSWORD=$GITEA_ADMIN_PASSWORD" \
    "GITEA_OIDC_SECRET=$GITEA_OIDC_SECRET"

  local runtime="$COMPONENT_DIR/gitea-runtime.yaml"
  printf 'services:\n  gitea:\n    image: %s\n' "$IMAGE" >"$runtime"
  chmod 600 "$runtime"

  render_component_env
  log "Starting Gitea $IMAGE"
  compose_with_overrides "$COMPOSE_FILE" "$runtime" up -d --remove-orphans gitea ||
    fail "docker compose up gitea failed"
  wait_gitea
  cleanup_legacy_runner "$db_password"
  ensure_admin
  ensure_oidc_source "$db_password" "$GITEA_OIDC_SECRET"
  create_service_token
  write_endpoint
  render_component_env

  # The old built-in runner container is an orphan of this compose project;
  # the up -d --remove-orphans above removed it.
  rm -f "$runtime"
  log "Gitea is ready: $ROOT_URL"
  log "Server endpoint: $OUTPUT_FILE"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  do_install
fi
