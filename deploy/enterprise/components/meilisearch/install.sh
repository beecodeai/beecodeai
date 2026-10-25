#!/usr/bin/env bash
# Meilisearch component: one container + one named volume + endpoint contract.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./components/meilisearch/install.sh"
fi

require_root
ensure_deploy_env
init_component_paths meilisearch
IMAGE=$(env_get "$COMPONENT_ENV" MEILISEARCH_IMAGE)
[[ -n "$IMAGE" ]] || IMAGE="$MEILISEARCH_IMAGE"
parse_publish MEILISEARCH_PUBLISH "$(env_get "$COMPONENT_ENV" MEILISEARCH_PUBLISH)"
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

runtime_override() {
  local file="$DATA_DIR/meilisearch-runtime.yaml"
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
  ensure_meili_image
  runtime_override
  render_component_env
  log "Starting Meilisearch ($IMAGE)"
  compose_with_overrides "$SCRIPT_DIR/compose.yaml" "$DATA_DIR/meilisearch-runtime.yaml" up -d --remove-orphans ||
    fail "docker compose up meilisearch failed"
  wait_container_health "$MEILISEARCH_CONTAINER" 120 healthy ||
    fail "Meilisearch did not become healthy"
  rm -f "$DATA_DIR/meilisearch-runtime.yaml"
  write_endpoint
  render_component_env
  log "Meilisearch is ready: $MEILISEARCH_CONTAINER"
}

do_install
