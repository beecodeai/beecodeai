#!/usr/bin/env bash
# BeeCodeAI enterprise package entrypoint.
#
# One command, no subcommands and no configuration flags:
#   sudo ./deploy.sh
#
# It initializes deploy.env/data on first run, then installs PostgreSQL,
# Meilisearch, Server and Gitea in that order. Running it again is the upgrade
# path. Per-component management is plain docker compose in components/<name>/.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
readonly SCRIPT_DIR
# shellcheck source=components/lib/common.sh
. "$SCRIPT_DIR/components/lib/common.sh"

if [[ $# -ne 0 ]]; then
  fail "unknown argument: $1; run: sudo ./deploy.sh"
fi

require_root
ensure_deploy_env
ensure_docker
ensure_disk
ensure_network

install_component() {
  local component="$1"
  log ""
  log "== $component =="
  "$PACKAGE_DIR/components/$component/install.sh"
}

install_component postgres
install_component meilisearch
install_component server
install_component gitea

log ""
log "BeeCodeAI enterprise is ready."
log "  Server:      $PUBLIC_URL"
log "  Gitea:       http://$PUBLIC_HOST:$GITEA_HTTP_PORT"
log "  Endpoint:    $DATA_DIR/endpoints/gitea.env"
log ""
log "First install: open the Server App Git page and configure Gitea with the endpoint above."
log "Upgrade:       replace the package contents, then run sudo ./deploy.sh again."
log "Component ops: cd components/<name> && docker compose ps|logs|down"
