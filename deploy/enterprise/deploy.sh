#!/usr/bin/env bash
# BeeCodeAI enterprise package entrypoint.
#
# One command, no subcommands and no configuration flags:
#   sudo ./deploy.sh
#
# It initializes deploy.env/data on first run, then installs PostgreSQL,
# Meilisearch, Gitea and Server in that order. Running it again is the upgrade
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

# Gitea installs first and writes the real endpoint (URL, service token,
# OIDC secret); Server starts last and consumes it, so the App Git config is
# complete on the first pass. Gitea is installed exactly once.
install_component postgres
install_component meilisearch
install_component gitea
install_component server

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
gitea_form=$(env_get "$PACKAGE_DIR/components/gitea/.env" GITEA_PASSWORD_SIGNIN_ENABLED)
gitea_actions=$(env_get "$DATA_DIR/endpoints/gitea.env" GITEA_ACTIONS_ENABLED)
log ""
if [[ "$had_completed" == "0" && "$gitea_form" == "true" ]]; then
  log "Gitea admin bootstrap (temporary password window is open):"
  log "  1) Complete the Server admin signup in the App first."
  log "  2) Sign in to Gitea as admin with $DATA_DIR/gitea/admin-password, then open"
  log "     <Gitea>/user/oauth2/beecodeai to link your SSO account."
  log "  3) Set GITEA_PASSWORD_SIGNIN_ENABLED=0 in components/gitea/gitea.env and rerun sudo ./deploy.sh."
  log ""
fi
if [[ "$gitea_actions" == "1" ]]; then
  log "Runner: copy data/endpoints/gitea-runner-registration.env to the VM, then run"
  log "  sudo ./components/gitea-runner/install.sh there."
  log ""
fi
if [[ "$had_completed" == "0" ]]; then
  log "First install: Git 配置已自动写入（来自部署配置）；可在 App Git 页查看或覆盖。"
else
  log "Existing deployment: Git 配置已收敛（来自部署配置）；可在 App Git 页查看或覆盖。"
fi
log "Upgrade: replace the package contents, then run sudo ./deploy.sh again."
log "Component ops: cd components/<name> && docker compose ps|logs|down"
