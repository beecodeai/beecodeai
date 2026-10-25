#!/usr/bin/env bash
# Server component: build artifacts, runtime config, container lifecycle.
#
# Reads package-local deploy.env/component env; Server starts before Gitea and
# reads data/endpoints/gitea.env only when a previous Gitea install exists.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

IMAGE_ARG=""
DATABASE_URL_FILE=""
DB_HOST=""
DB_PORT=""
DB_NAME=""
DB_USER=""
MEILI_ENDPOINT_FILE=""
GITEA_ENDPOINT_FILE=""
CLEAR_GITEA=0

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./components/server/install.sh"
fi

require_root
ensure_deploy_env
init_component_paths server
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true
EXTERNAL_DEPS=0
SKIP_MEILISEARCH=0
SERVER_NETWORK="$NETWORK"
PORT=$(env_get "$MANIFEST" PORT); [[ -n "$PORT" ]] || PORT=9630
PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
[[ -n "$PUBLIC_URL" ]] || fail "PUBLIC_URL is missing; set PUBLIC_URL in deploy.env (e.g. PUBLIC_URL=http://<host>:$PORT)"
IMAGE_ARG=$(env_get "$COMPONENT_ENV" SERVER_IMAGE)
[[ -f "$ENDPOINT_DIR/meilisearch.env" ]] && MEILI_ENDPOINT_FILE="$ENDPOINT_DIR/meilisearch.env"
[[ -f "$ENDPOINT_DIR/gitea.env" ]] && GITEA_ENDPOINT_FILE="$ENDPOINT_DIR/gitea.env"
if [[ -n "$(env_get "$COMPONENT_ENV" SERVER_DATABASE_URL)" ]]; then
  DATABASE_URL_FILE="$DATA_DIR/server-database-url.env"
  printf 'DATABASE_URL=%s\n' "$(env_get "$COMPONENT_ENV" SERVER_DATABASE_URL)" >"$DATABASE_URL_FILE"
  chmod 600 "$DATABASE_URL_FILE"
fi

normalize_image() {
  local raw="$1"
  if [[ -z "$raw" ]]; then
    SERVER_BUILD_ID=$(latest_package_build_id)
    [[ -n "$SERVER_BUILD_ID" ]] || fail "no server-artifacts/<buildId>/ directory found in the package"
    IMAGE="$SERVER_IMAGE_REPO:$SERVER_BUILD_ID"
    return
  fi
  if [[ "$raw" == *:* ]]; then
    SERVER_BUILD_ID=${raw##*:}
    IMAGE="$raw"
  else
    SERVER_BUILD_ID="$raw"
    IMAGE="$SERVER_IMAGE_REPO:$SERVER_BUILD_ID"
  fi
  is_canonical_build_id "$SERVER_BUILD_ID" || fail "invalid server build id: $SERVER_BUILD_ID"
}

load_server_image() {
  if docker image inspect "$IMAGE" >/dev/null 2>&1; then
    return 0
  fi
  [[ -f "$PACKAGE_DIR/server.docker" ]] ||
    fail "missing package file server.docker (and $IMAGE is not loaded)"
  log "  [bundle] loading Server image from server.docker"
  docker load --input "$PACKAGE_DIR/server.docker" >/dev/null || fail "docker load server.docker failed"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "server.docker did not provide $IMAGE"
}

urlencode_password() {
  local value="$1" out="" char hex i
  for ((i = 0; i < ${#value}; i++)); do
    char=${value:i:1}
    case "$char" in
      [A-Za-z0-9.~_-]) out+="$char" ;;
      *)
        printf -v hex '%%%02X' "'$char"
        out+="$hex"
        ;;
    esac
  done
  printf '%s' "$out"
}

replace_url_password() {
  local url="$1" password="$2" scheme rest userinfo after user encoded
  scheme=${url%%://*}
  rest=${url#*://}
  userinfo=${rest%%@*}
  after=${rest#*@}
  user=${userinfo%%:*}
  encoded=$(urlencode_password "$password")
  printf '%s://%s:%s@%s' "$scheme" "$user" "$encoded" "$after"
}

resolve_database_url() {
  local url="" password="" runtime="$DATA_DIR/server-runtime.env"
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    DATABASE_URL=""
    return
  fi
  if [[ -n "$DATABASE_URL_FILE" ]]; then
    url=$(env_get "$DATABASE_URL_FILE" DATABASE_URL)
  elif [[ -n "$DB_HOST" ]]; then
    password=$(env_require "$MANIFEST" DB_PASSWORD)
    [[ -n "$DB_PORT" ]] || DB_PORT=5432
    [[ -n "$DB_NAME" ]] || DB_NAME=beecodeai
    [[ -n "$DB_USER" ]] || DB_USER=beecodeai
    url="postgresql://$DB_USER:$(urlencode_password "$password")@$DB_HOST:$DB_PORT/$DB_NAME"
  else
    url=$(env_get "$runtime" BEECODEAI_SERVER_DATABASE_URL)
    password=$(env_get "$MANIFEST" DB_PASSWORD)
    if [[ -n "$url" && -n "$password" ]]; then
      url=$(replace_url_password "$url" "$password")
    elif [[ -z "$url" && -n "$password" ]]; then
      url="postgresql://beecodeai:$(urlencode_password "$password")@beecodeai-postgres-$DEPLOYMENT:5432/beecodeai"
    fi
  fi
  [[ "$url" == postgres://* || "$url" == postgresql://* ]] ||
    fail "a postgres(ql):// DATABASE_URL is required (pass --database-host or --database-url-file)"
  DATABASE_URL="$url"
}

write_runtime_env() {
  local file="$DATA_DIR/server-runtime.env"
  : >"$file"
  chmod 600 "$file"
  if [[ -n "$DATABASE_URL" ]]; then
    printf 'BEECODEAI_SERVER_DATABASE_URL=%s\n' "$DATABASE_URL" >>"$file"
  fi
}

resolve_meilisearch() {
  local url="" key="" index=""
  if [[ "$SKIP_MEILISEARCH" == "1" ]]; then
    MEILISEARCH_URL=""; MEILISEARCH_API_KEY=""; MEILISEARCH_INDEX="tasks"
    return
  fi
  if [[ -n "$MEILI_ENDPOINT_FILE" ]]; then
    [[ -r "$MEILI_ENDPOINT_FILE" ]] || fail "Meilisearch endpoint file is not readable: $MEILI_ENDPOINT_FILE"
    url=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_URL)
    key=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_API_KEY)
    index=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_INDEX)
  elif [[ "$EXTERNAL_DEPS" == "1" ]]; then
    url=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_MEILISEARCH_URL)
    key=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_MEILISEARCH_API_KEY)
    index=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_MEILISEARCH_INDEX)
  else
    url=$(env_get "$MANIFEST" MEILISEARCH_URL)
    key=$(env_get "$MANIFEST" MEILISEARCH_API_KEY)
    index=$(env_get "$MANIFEST" MEILISEARCH_INDEX)
    [[ -n "$url" ]] || url=$(env_get "$COMPONENT_ENV" MEILISEARCH_URL)
    [[ -n "$key" ]] || key=$(env_get "$COMPONENT_ENV" MEILISEARCH_API_KEY)
    [[ -n "$index" ]] || index=$(env_get "$COMPONENT_ENV" MEILISEARCH_INDEX)
    # The Meilisearch component publishes endpoints/meilisearch.env; a plain
    # "server install" after "meilisearch install" uses it without extra flags.
    if [[ -z "$url" && -f "$ENDPOINT_DIR/meilisearch.env" ]]; then
      url=$(env_get "$ENDPOINT_DIR/meilisearch.env" MEILISEARCH_URL)
      key=$(env_get "$ENDPOINT_DIR/meilisearch.env" MEILISEARCH_API_KEY)
      index=$(env_get "$ENDPOINT_DIR/meilisearch.env" MEILISEARCH_INDEX)
    fi
    if [[ -z "$url" ]]; then
      fail "Meilisearch is enabled but no endpoint was provided; install the meilisearch component or set MEILISEARCH_* in components/server/server.env"
    fi
  fi
  [[ -n "$index" ]] || index=tasks
  MEILISEARCH_URL="$url"; MEILISEARCH_API_KEY="$key"; MEILISEARCH_INDEX="$index"
}

resolve_gitea() {
  if [[ "$CLEAR_GITEA" == "1" && -n "$GITEA_ENDPOINT_FILE" ]]; then
    fail "--clear-gitea and --gitea-endpoint-file are mutually exclusive"
  fi
  if [[ "$CLEAR_GITEA" == "1" ]]; then
    GITEA_URL=""; GITEA_SERVICE_TOKEN=""; OIDC_CLIENT_SECRET=""
    return
  fi
  if [[ -n "$GITEA_ENDPOINT_FILE" ]]; then
    [[ -r "$GITEA_ENDPOINT_FILE" ]] || fail "Gitea endpoint file is not readable: $GITEA_ENDPOINT_FILE"
    GITEA_URL=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_URL)
    GITEA_SERVICE_TOKEN=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_SERVICE_TOKEN)
    OIDC_CLIENT_SECRET=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_OIDC_CLIENT_SECRET)
    [[ -n "$GITEA_URL" && -n "$GITEA_SERVICE_TOKEN" ]] ||
      fail "Gitea endpoint file is missing GITEA_URL or GITEA_SERVICE_TOKEN"
    return
  fi
  GITEA_URL=$(env_get "$MANIFEST" GITEA_URL)
  GITEA_SERVICE_TOKEN=$(env_get "$MANIFEST" GITEA_SERVICE_TOKEN)
  OIDC_CLIENT_SECRET=$(env_get "$MANIFEST" OIDC_CLIENT_SECRET)
  if [[ "$EXTERNAL_DEPS" == "1" ]]; then
    # External deployments kept Gitea/OIDC only in external.env, and old
    # deploy.env files may carry empty GITEA_* lines. Import the empty ones so
    # compose's explicit environment no longer pins "" over the env_file.
    [[ -n "$GITEA_URL" ]] ||
      GITEA_URL=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_GITEA_URL)
    [[ -n "$GITEA_SERVICE_TOKEN" ]] ||
      GITEA_SERVICE_TOKEN=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_GITEA_SERVICE_TOKEN)
    [[ -n "$OIDC_CLIENT_SECRET" ]] ||
      OIDC_CLIENT_SECRET=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_OIDC_CLIENT_SECRET)
  fi
}

ensure_secrets() {
  SECRET_KEY=$(env_get "$MANIFEST" SECRET_KEY)
  BOOTSTRAP_CODE=$(env_get "$MANIFEST" BOOTSTRAP_CODE)
  if [[ -z "$SECRET_KEY" ]]; then
    if [[ -n "$(env_get "$MANIFEST" SERVER_BUILD_ID)" ]]; then
      fail "SECRET_KEY is missing from an existing deployment; restore it from backup instead of generating a new key"
    fi
    SECRET_KEY=$(random_hex 32)
  fi
  if [[ -z "$BOOTSTRAP_CODE" ]]; then
    BOOTSTRAP_CODE=$(random_code)
  fi
}

do_install() {
  ensure_docker
  ensure_disk
  ensure_secrets
  normalize_image "$IMAGE_ARG"
  load_server_image
  resolve_database_url
  resolve_meilisearch
  resolve_gitea
  docker network inspect "$SERVER_NETWORK" >/dev/null 2>&1 ||
    fail "Server network does not exist: $SERVER_NETWORK"

  copy_artifacts
  ensure_attachment_volume "$ATTACHMENT_VOLUME"
  ensure_backup_status_dir
  write_runtime_env
  env_set "$MANIFEST" \
    "MEILISEARCH_URL=$MEILISEARCH_URL" \
    "MEILISEARCH_API_KEY=$MEILISEARCH_API_KEY" \
    "MEILISEARCH_INDEX=$MEILISEARCH_INDEX" \
    "GITEA_URL=$GITEA_URL" \
    "GITEA_SERVICE_TOKEN=$GITEA_SERVICE_TOKEN" \
    "OIDC_CLIENT_SECRET=$OIDC_CLIENT_SECRET" \
    "SECRET_KEY=$SECRET_KEY" \
    "BOOTSTRAP_CODE=$BOOTSTRAP_CODE"
  # The target image is supplied as a compose override; SERVER_BUILD_ID in
  # deploy.env is only advanced after the new container is healthy, so a failed
  # upgrade keeps the previous version recorded.
  render_component_env
  local image_override="$DATA_DIR/server-image.yaml"
  printf 'services:\n  server:\n    image: %s\n' "$IMAGE" >"$image_override"
  chmod 600 "$image_override"

  log "Starting Server $SERVER_BUILD_ID"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$image_override" up -d --remove-orphans server ||
    fail "docker compose up server failed"
  wait_container_health "$SERVER_CONTAINER" 240 healthy || fail "Server did not become healthy"
  rm -f "$image_override"
  env_set "$MANIFEST" "SERVER_BUILD_ID=$SERVER_BUILD_ID"
  render_component_env
  log "Server is ready: $SERVER_BUILD_ID"
}

do_status() {
  local state health build deps url host meili gitea
  state=$(container_state "$SERVER_CONTAINER")
  health=$(container_health "$SERVER_CONTAINER")
  build=$(env_get "$MANIFEST" SERVER_BUILD_ID)
  deps=$(env_get "$MANIFEST" EXTERNAL_DEPS)
  [[ "$deps" == "1" ]] && deps="external" || deps="bundled"
  if [[ "$deps" == "external" ]]; then
    url=$(env_get "$EXTERNAL_ENV_FILE" BEECODEAI_SERVER_DATABASE_URL)
  else
    url=$(env_get "$DATA_DIR/server-runtime.env" BEECODEAI_SERVER_DATABASE_URL)
    [[ -n "$url" ]] || url=$(env_get "$MANIFEST" DATABASE_URL)
  fi
  host=$(printf '%s' "$url" | sed -E 's#^[a-z]+://([^@]*@)?([^/:]+).*#\2#')
  meili=$(env_get "$MANIFEST" MEILISEARCH_URL)
  gitea=$(env_get "$MANIFEST" GITEA_URL)
  log "Component:      server"
  log "Container:      $SERVER_CONTAINER"
  log "State:          ${state:-not installed}"
  log "Health:         ${health:-unknown}"
  log "Version:        ${build:-unknown}"
  log "Public URL:     $(env_get "$MANIFEST" PUBLIC_URL)"
  log "Dependencies:   $deps"
  log "Database host:  ${host:-unknown}"
  log "Meilisearch:    ${meili:-disabled}"
  log "Gitea:          ${gitea:-not configured}"
}

do_uninstall() {
  : >>"$DATA_DIR/server-runtime.env"
  chmod 600 "$DATA_DIR/server-runtime.env"
  if [[ -f "$SCRIPT_DIR/compose.yaml" ]]; then
    compose "$SCRIPT_DIR/compose.yaml" down >/dev/null 2>&1 || true
  fi
  docker rm -f "$SERVER_CONTAINER" >/dev/null 2>&1 || true
  log "server container removed; artifacts and volumes preserved"
}

do_install
