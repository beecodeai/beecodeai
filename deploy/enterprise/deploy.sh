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

had_gitea_endpoint=0
[[ -f "$DATA_DIR/endpoints/gitea.env" ]] && had_gitea_endpoint=1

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
gitea_url=$(env_get "$DATA_DIR/endpoints/gitea.env" GITEA_URL)
[[ -n "$gitea_url" ]] || gitea_url="not configured"
log "BeeCodeAI enterprise is ready."
log "  Server:      $PUBLIC_URL"
log "  Gitea:       $gitea_url"
log "  Endpoint:    $DATA_DIR/endpoints/gitea.env"
log "  Admin:       $DATA_DIR/gitea/admin-password"
log ""
if [[ "$had_gitea_endpoint" == "0" ]]; then
  log "First install: open the Server App Git page and configure Gitea with the endpoint above."
else
  log "Existing deployment: Server picked up the Gitea endpoint on this run."
fi
log "Upgrade: replace the package contents, then run sudo ./deploy.sh again."
log "Component ops: cd components/<name> && docker compose ps|logs|down"
