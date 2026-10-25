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

had_completed=0
[[ -f "$DATA_DIR/install-complete" ]] && had_completed=1

install_component() {
  local component="$1"
  log ""
  log "== $component =="
  "$PACKAGE_DIR/components/$component/install.sh"
}

# Seed the endpoint with only the public Gitea URL before Server starts. Server
# needs the URL to enable its OIDC provider; the service token is created later
# by Gitea and is not required for OIDC. Gitea overwrites this file with the
# real service token on its (single) install pass.
seed_gitea_endpoint() {
  local file="$DATA_DIR/endpoints/gitea.env" gitea_env="$PACKAGE_DIR/components/gitea/gitea.env"
  local root_url http_port
  [[ -f "$file" ]] && return 0
  root_url=$(env_get "$gitea_env" GITEA_ROOT_URL)
  if [[ -z "$root_url" ]]; then
    http_port=$(env_get "$gitea_env" GITEA_HTTP_PORT); [[ -n "$http_port" ]] || http_port=13300
    root_url="http://$PUBLIC_HOST:$http_port"
  fi
  mkdir -p "$DATA_DIR/endpoints"
  chmod 700 "$DATA_DIR/endpoints" 2>/dev/null || true
  cat >"$file" <<EOF
GITEA_URL=$root_url
GITEA_SERVICE_TOKEN=
GITEA_SSO_SOURCE_NAME=beecodeai
GITEA_OIDC_CLIENT_ID=beecodeai
GITEA_OIDC_CLIENT_SECRET=$GITEA_OIDC_SECRET
EOF
  chmod 600 "$file"
}

# v30 order: Server starts first with the seeded URL (OIDC provider ready),
# Gitea installs last (writes the real token/endpoint and the login source),
# then deploy.sh verifies discovery. Gitea is installed exactly once.
install_component postgres
install_component meilisearch
seed_gitea_endpoint
install_component server
install_component gitea

wait_server_oidc() {
  local deadline
  deadline=$(($(date +%s) + 60))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if curl -fsS --max-time 5 "$PUBLIC_URL/.well-known/openid-configuration" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  fail "Server OIDC discovery is not reachable: $PUBLIC_URL/.well-known/openid-configuration"
}

wait_server_oidc
: >"$DATA_DIR/install-complete"
chmod 600 "$DATA_DIR/install-complete"

log ""
gitea_url=$(env_get "$DATA_DIR/endpoints/gitea.env" GITEA_URL)
[[ -n "$gitea_url" ]] || gitea_url="not configured"
log "BeeCodeAI enterprise is ready."
log "  Server:      $PUBLIC_URL"
log "  Gitea:       $gitea_url"
log "  Endpoint:    $DATA_DIR/endpoints/gitea.env"
log "  Admin:       $DATA_DIR/gitea/admin-password"
log ""
if [[ "$had_completed" == "0" ]]; then
  log "First install: open the Server App Git page and configure Gitea with the endpoint above."
else
  log "Existing deployment: Server picked up the Gitea endpoint on this run."
fi
log "Upgrade: replace the package contents, then run sudo ./deploy.sh again."
log "Component ops: cd components/<name> && docker compose ps|logs|down"
