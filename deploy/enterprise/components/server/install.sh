#!/usr/bin/env bash
# Server component: build artifacts, runtime config, container lifecycle.
#
# Reads package-local deploy.env/component env; Server starts before Gitea and
# reads data/endpoints/gitea.env only when a previous Gitea install exists.
# Without that endpoint the Gitea integration keys are cleared, so removing the
# endpoint really disconnects Gitea.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./components/server/install.sh"
fi

require_root
ensure_deploy_env
init_component_paths server
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

PORT=$(env_get "$MANIFEST" PORT); [[ -n "$PORT" ]] || PORT=9630
PUBLIC_URL=$(env_get "$MANIFEST" PUBLIC_URL)
[[ -n "$PUBLIC_URL" ]] || fail "PUBLIC_URL is missing; set PUBLIC_URL in deploy.env (e.g. PUBLIC_URL=http://<host>:$PORT)"
IMAGE_ARG=$(env_get "$COMPONENT_ENV" SERVER_IMAGE)
SERVER_DATABASE_URL=$(env_get "$COMPONENT_ENV" SERVER_DATABASE_URL)
MEILI_ENDPOINT_FILE="$ENDPOINT_DIR/meilisearch.env"
GITEA_ENDPOINT_FILE="$ENDPOINT_DIR/gitea.env"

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

resolve_database_url() {
  if [[ -n "$SERVER_DATABASE_URL" ]]; then
    [[ "$SERVER_DATABASE_URL" == postgres://* || "$SERVER_DATABASE_URL" == postgresql://* ]] ||
      fail "invalid SERVER_DATABASE_URL: expected a postgres(ql):// URL"
    DATABASE_URL="$SERVER_DATABASE_URL"
    return
  fi
  [[ -n "$DB_PASSWORD" ]] || fail "DB_PASSWORD is missing from deploy.env"
  [[ "$(container_state "$POSTGRES_CONTAINER")" == "running" ]] ||
    fail "PostgreSQL is not running ($POSTGRES_CONTAINER); install the postgres component or set SERVER_DATABASE_URL in components/server/server.env"
  DATABASE_URL="postgresql://beecodeai:$(urlencode_password "$DB_PASSWORD")@$POSTGRES_CONTAINER:5432/beecodeai"
}

write_runtime_env() {
  local file="$DATA_DIR/server-runtime.env"
  : >"$file"
  chmod 600 "$file"
  printf 'BEECODEAI_SERVER_DATABASE_URL=%s\n' "$DATABASE_URL" >>"$file"
}

resolve_meilisearch() {
  local url="" key="" index=""
  if [[ -f "$MEILI_ENDPOINT_FILE" ]]; then
    url=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_URL)
    key=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_API_KEY)
    index=$(env_get "$MEILI_ENDPOINT_FILE" MEILISEARCH_INDEX)
  else
    url=$(env_get "$COMPONENT_ENV" MEILISEARCH_URL)
    key=$(env_get "$COMPONENT_ENV" MEILISEARCH_API_KEY)
    index=$(env_get "$COMPONENT_ENV" MEILISEARCH_INDEX)
  fi
  [[ -n "$url" ]] ||
    fail "Meilisearch is required: install the meilisearch component first, or set MEILISEARCH_URL/MEILISEARCH_API_KEY in components/server/server.env"
  validate_http_url MEILISEARCH_URL "$url"
  [[ -n "$index" ]] || index=tasks
  MEILISEARCH_URL="$url"; MEILISEARCH_API_KEY="$key"; MEILISEARCH_INDEX="$index"
}

resolve_gitea() {
  if [[ -f "$GITEA_ENDPOINT_FILE" ]]; then
    GITEA_URL=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_URL)
    GITEA_SERVICE_TOKEN=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_SERVICE_TOKEN)
    OIDC_CLIENT_SECRET=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_OIDC_CLIENT_SECRET)
    # GITEA_URL alone is enough to enable the OIDC provider; the service token
    # is filled by Gitea's install and is only needed for Git API calls.
    [[ -n "$GITEA_URL" ]] ||
      fail "Gitea endpoint is missing GITEA_URL: $GITEA_ENDPOINT_FILE"
    [[ -n "$OIDC_CLIENT_SECRET" ]] || OIDC_CLIENT_SECRET=$(env_get "$MANIFEST" OIDC_CLIENT_SECRET)
    return
  fi
  GITEA_URL=""
  GITEA_SERVICE_TOKEN=""
  OIDC_CLIENT_SECRET=$(env_get "$MANIFEST" OIDC_CLIENT_SECRET)
}

write_runtime_override() {
  local file="$1"
  {
    printf 'services:\n  server:\n    image: %s\n' "$IMAGE"
    if [[ -n "$SERVER_EXTRA_NETWORK" ]]; then
      printf '    networks:\n      - deployment\n      - extra\n'
    fi
  } >"$file"
  if [[ -n "$SERVER_EXTRA_NETWORK" ]]; then
    printf 'networks:\n  extra:\n    external: true\n    name: %s\n' "$SERVER_EXTRA_NETWORK" >>"$file"
  fi
  chmod 600 "$file"
}

# Actions=1: create the org and its registration token before Server starts.
# The container runs as root because data/endpoints is root-owned; the token
# only goes to the 0600 file, never to stdout or argv.
generate_runner_registration() {
  local actions="$1" file="$ENDPOINT_DIR/gitea-runner-registration.env" org
  [[ -n "$actions" ]] || return 0
  if [[ "$actions" == "0" ]]; then
    if [[ -f "$file" ]]; then
      if [[ "$(head -n1 "$file")" == "# generated by beecodeai-server-install" ]]; then
        rm -f "$file"
        log "  [runner] Actions disabled; removed the generated registration file"
      else
        warn "Actions disabled; left $file untouched (not generated by this installer)"
      fi
    fi
    return 0
  fi
  [[ "$actions" == "1" ]] || fail "invalid GITEA_ACTIONS_ENABLED in $GITEA_ENDPOINT_FILE: $actions"
  if [[ ! -f "$GITEA_ENDPOINT_FILE" ]]; then
    warn "GITEA_ACTIONS_ENABLED=1 without a Gitea endpoint; create an org registration token manually"
    return 0
  fi
  org=$(env_get "$COMPONENT_ENV" BEECODEAI_SERVER_GITEA_ORG)
  log "  [runner] generating the org registration token"
  local args=(--rm --network "$NETWORK" --user 0
    -v "$ENDPOINT_DIR:/endpoints"
    -v "$GITEA_ENDPOINT_FILE:/gitea.env:ro"
    -e GITEA_ENDPOINT_FILE=/gitea.env
    -e DEPLOYMENT="$DEPLOYMENT")
  [[ -n "$org" ]] && args+=(-e "BEECODEAI_SERVER_GITEA_ORG=$org")
  docker run "${args[@]}" "$IMAGE" node dist/gitea-runner-token.js ||
    fail "runner registration token generation failed"
}

do_install() {
  ensure_docker
  ensure_disk
  ensure_network
  [[ -n "$SECRET_KEY" ]] || fail "SECRET_KEY is missing from deploy.env"
  [[ -n "$BOOTSTRAP_CODE" ]] || fail "BOOTSTRAP_CODE is missing from deploy.env"
  normalize_image "$IMAGE_ARG"
  export SERVER_BUILD_ID
  load_server_image
  resolve_database_url
  resolve_meilisearch
  resolve_gitea
  local gitea_actions
  gitea_actions=$(env_get "$GITEA_ENDPOINT_FILE" GITEA_ACTIONS_ENABLED)
  generate_runner_registration "$gitea_actions"
  if [[ -n "$SERVER_EXTRA_NETWORK" ]]; then
    docker network inspect "$SERVER_EXTRA_NETWORK" >/dev/null 2>&1 ||
      fail "SERVER_EXTRA_NETWORK does not exist: $SERVER_EXTRA_NETWORK"
  fi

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
  local image_override="$DATA_DIR/server-runtime.yaml"
  write_runtime_override "$image_override"

  log "Starting Server $SERVER_BUILD_ID"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$image_override" up -d --remove-orphans server ||
    fail "docker compose up server failed"
  wait_container_health "$SERVER_CONTAINER" 240 healthy || fail "Server did not become healthy"
  rm -f "$image_override"
  env_set "$MANIFEST" "SERVER_BUILD_ID=$SERVER_BUILD_ID"
  render_component_env
  log "Server is ready: $SERVER_BUILD_ID"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  do_install
fi
