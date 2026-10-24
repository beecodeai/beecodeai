#!/usr/bin/env bash
# Meilisearch component: one container + one named volume + endpoint contract.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

ACTION=""
DEPLOYMENT="default"
DATA_DIR=""
IMAGE="$MEILISEARCH_IMAGE"
PUBLISH_PORT=""
PUBLISH_BIND="127.0.0.1"

usage() {
  cat <<'EOF'
Usage: deploy.sh meilisearch install|upgrade|status|uninstall [options]

Options:
  --deployment <name>     deployment name (default: default)
  --data-dir <path>      deployment data dir (default: <home>/deploy/beecodeai-<name>)
  --image <tag>          Meilisearch image (default: getmeili/meilisearch:v1.53.1)
  --publish-port <port>  publish 7700 on 127.0.0.1:<port> (default: not published)
  --publish-bind <addr>  bind address for --publish-port (default: 127.0.0.1)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    install|upgrade|status|uninstall)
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

if [[ -z "$PUBLISH_PORT" ]]; then
  stored_publish=$(env_get "$MANIFEST" MEILISEARCH_PUBLISH)
  if [[ -n "$stored_publish" ]]; then
    PUBLISH_BIND=${stored_publish%:*}
    PUBLISH_PORT=${stored_publish##*:}
  fi
fi
if [[ -n "$PUBLISH_PORT" ]]; then
  [[ "$PUBLISH_PORT" =~ ^[0-9]+$ ]] || fail "invalid --publish-port '$PUBLISH_PORT'"
fi

runtime_override() {
  local file="$DATA_DIR/meilisearch-runtime.yaml"
  rm -f "$DATA_DIR/meilisearch-publish.yaml"
  {
    printf 'services:\n  meilisearch:\n    image: %s\n' "$IMAGE"
    if [[ -n "$PUBLISH_PORT" ]]; then
      printf '    ports:\n      - "%s:%s:7700"\n' "$PUBLISH_BIND" "$PUBLISH_PORT"
    fi
  } >"$file"
  chmod 600 "$file"
}

ensure_meili_image() {
  if [[ "$IMAGE" == "$MEILISEARCH_IMAGE" ]]; then
    ensure_image "$IMAGE" "$PACKAGE_DIR/images/meilisearch.docker" "Meilisearch"
  else
    ensure_images_present "$IMAGE"
  fi
}

write_endpoint() {
  local key
  key=$(env_require "$MANIFEST" MEILI_MASTER_KEY)
  mkdir -p "$ENDPOINT_DIR"
  chmod 700 "$ENDPOINT_DIR" 2>/dev/null || true
  local file="$ENDPOINT_DIR/meilisearch.env"
  cat >"$file" <<EOF
MEILISEARCH_URL=http://$MEILISEARCH_CONTAINER:7700
MEILISEARCH_API_KEY=$key
MEILISEARCH_INDEX=tasks
EOF
  chmod 600 "$file"
}

ensure_key() {
  local key
  key=$(env_get "$MANIFEST" MEILI_MASTER_KEY)
  if [[ -n "$key" ]]; then
    return 0
  fi
  if volume_exists "$MEILISEARCH_VOLUME"; then
    fail "Meilisearch volume $MEILISEARCH_VOLUME exists but MEILI_MASTER_KEY is missing; restore the key instead of generating a new one"
  fi
  key=$(random_hex 24)
  env_set "$MANIFEST" "MEILI_MASTER_KEY=$key"
  log "Generated Meilisearch master key"
}

do_install() {
  ensure_docker
  ensure_disk
  ensure_network
  ensure_key
  if [[ -n "$PUBLISH_PORT" ]]; then
    env_set "$MANIFEST" "MEILISEARCH_PUBLISH=$PUBLISH_BIND:$PUBLISH_PORT"
  fi
  ensure_meili_image
  runtime_override
  log "Starting Meilisearch ($IMAGE)"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$DATA_DIR/meilisearch-runtime.yaml" up -d ||
    fail "docker compose up meilisearch failed"
  wait_container_health "$MEILISEARCH_CONTAINER" 120 healthy ||
    fail "Meilisearch did not become healthy"
  rm -f "$DATA_DIR/meilisearch-runtime.yaml"
  write_endpoint
  log "Meilisearch is ready: $MEILISEARCH_CONTAINER"
}

do_status() {
  local state health published running_image
  state=$(container_state "$MEILISEARCH_CONTAINER")
  health=$(container_health "$MEILISEARCH_CONTAINER")
  published=$(env_get "$MANIFEST" MEILISEARCH_PUBLISH)
  running_image=$(docker inspect --format '{{.Config.Image}}' "$MEILISEARCH_CONTAINER" 2>/dev/null || true)
  log "Component:      meilisearch"
  log "Container:      $MEILISEARCH_CONTAINER"
  log "State:          ${state:-not installed}"
  log "Health:         ${health:-unknown}"
  log "Image:          ${running_image:-$IMAGE}"
  log "Volume:         $MEILISEARCH_VOLUME"
  log "Published:      ${published:-no}"
  log "Endpoint:       $ENDPOINT_DIR/meilisearch.env"
}

do_uninstall() {
  if [[ -f "$SCRIPT_DIR/compose.yaml" ]]; then
    compose "$SCRIPT_DIR/compose.yaml" down >/dev/null 2>&1 || true
  fi
  docker rm -f "$MEILISEARCH_CONTAINER" >/dev/null 2>&1 || true
  rm -f "$ENDPOINT_DIR/meilisearch.env"
  log "meilisearch containers removed; data volume preserved: $MEILISEARCH_VOLUME"
}

case "$ACTION" in
  install|upgrade) do_install ;;
  status) do_status ;;
  uninstall) do_uninstall ;;
  *) fail "unknown action: $ACTION" ;;
esac
