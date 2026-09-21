#!/usr/bin/env bash
# Standalone Gitea + act_runner installer (offline-bundle based).
# Scope: install / init only. No long-term ops, backup, upgrade or security patching.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${GIT_DATA_DIR:-$HOME/deploy/gitea}"
HTTP_PORT="${GIT_HTTP_PORT:-13300}"
SSH_PORT="${GIT_SSH_PORT:-13322}"
HOST_ADDR="${GIT_HOST_ADDR:-}"
ADMIN_USER="${GIT_ADMIN_USER:-admin}"
ADMIN_PASSWORD="${GIT_ADMIN_PASSWORD:-}"
ADMIN_EMAIL="${GIT_ADMIN_EMAIL:-admin@localhost}"
GITEA_IMAGE="${GITEA_IMAGE:-gitea/gitea:1.27.3}"
RUNNER_IMAGE="${RUNNER_IMAGE:-gitea/act_runner:0.6.1}"
JOB_IMAGE="${GIT_JOB_IMAGE:-node:24-bookworm-slim}"
PROJECT="${GIT_PROJECT:-beecodeai-git}"
NETWORK="${GIT_NETWORK:-beecodeai-git}"
GITEA_CONTAINER="${PROJECT}-gitea"
RUNNER_CONTAINER="${PROJECT}-runner"
ROOT_URL=""

log() { echo "$*"; }
fail() { echo "ERROR: $*" >&2; exit 1; }

usage() {
  echo "Usage: install-git.sh install|uninstall"
  echo "Env: GIT_DATA_DIR GIT_HTTP_PORT GIT_SSH_PORT GIT_HOST_ADDR GIT_ADMIN_USER"
  echo "     GIT_ADMIN_PASSWORD GIT_ADMIN_EMAIL GITEA_IMAGE RUNNER_IMAGE GIT_JOB_IMAGE GIT_PROJECT GIT_NETWORK"
}

detect_host_addr() {
  if [ -n "$HOST_ADDR" ]; then return; fi
  HOST_ADDR="$(hostname -I | cut -d" " -f1)"
  [ -n "$HOST_ADDR" ] || HOST_ADDR=127.0.0.1
}

load_image() {
  local file="$1" image="$2" label="$3"
  if docker image inspect "$image" >/dev/null 2>&1; then
    log "  [bundle] image present: $image"
    return
  fi
  [ -f "$file" ] || fail "missing offline image: $file (and $image not loaded)"
  log "  [bundle] loading $label from $file"
  docker load --input "$file" >/dev/null || fail "docker load failed: $file"
  docker image inspect "$image" >/dev/null 2>&1 || fail "$file did not provide $image"
}

load_images() {
  local tag
  tag="${GITEA_IMAGE##*:}"
  load_image "$SCRIPT_DIR/images/gitea-$tag.docker" "$GITEA_IMAGE" "Gitea"
  tag="${RUNNER_IMAGE##*:}"
  load_image "$SCRIPT_DIR/images/act_runner-$tag.docker" "$RUNNER_IMAGE" "act_runner"
  tag="$(echo "$JOB_IMAGE" | tr "/:" "--")"
  load_image "$SCRIPT_DIR/images/$tag.docker" "$JOB_IMAGE" "job image"
}

start_gitea() {
  docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null
  mkdir -p "$DATA_DIR/gitea" "$DATA_DIR/runner"
  docker rm -f "$GITEA_CONTAINER" >/dev/null 2>&1 || true
  log "  [gitea] starting $GITEA_IMAGE (sqlite, port $HTTP_PORT)"
  docker run -d --name "$GITEA_CONTAINER" --network "$NETWORK" --restart unless-stopped -p "$HTTP_PORT:3000" -p "$SSH_PORT:22" -e "GITEA__server__ROOT_URL=$ROOT_URL" -e "GITEA__server__DOMAIN=$HOST_ADDR" -e "GITEA__server__SSH_DOMAIN=$HOST_ADDR" -e "GITEA__server__SSH_PORT=$SSH_PORT" -e "GITEA__server__SSH_LISTEN_PORT=22" -e "GITEA__actions__ENABLED=true" -e "GITEA__security__INSTALL_LOCK=true" -e "GITEA__database__DB_TYPE=sqlite3" -v "$DATA_DIR/gitea:/data" "$GITEA_IMAGE" >/dev/null
}

wait_health() {
  for _ in $(seq 1 90); do
    if curl -fsS "${ROOT_URL}api/healthz" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  fail "Gitea did not become healthy at ${ROOT_URL}api/healthz"
}

create_admin() {
  log "  [gitea] ensuring admin user $ADMIN_USER"
  docker exec -u git "$GITEA_CONTAINER" gitea admin user create --username "$ADMIN_USER" --password "$ADMIN_PASSWORD" --email "$ADMIN_EMAIL" --admin --must-change-password=false >/dev/null 2>&1 || true
  if ! docker exec -u git "$GITEA_CONTAINER" gitea admin user list 2>/dev/null | awk '{print $2}' | grep -qx "$ADMIN_USER"; then
    fail "admin user $ADMIN_USER was not created (check email/password rules)"
  fi
}

create_api_token() {
  if [ -f "$DATA_DIR/api-token" ] && curl -fsS -H "Authorization: token $(cat "$DATA_DIR/api-token")" "${ROOT_URL}api/v1/user" >/dev/null 2>&1; then
    API_TOKEN="$(cat "$DATA_DIR/api-token")"
    log "  [gitea] reusing existing API token"
    return
  fi
  log "  [gitea] creating API token for runner registration"
  cat > "$DATA_DIR/token-request.json" <<EOF
{"name":"install","scopes":["all"]}
EOF
  curl -fsS --netrc-file "$DATA_DIR/admin.netrc" -X POST "${ROOT_URL}api/v1/users/$ADMIN_USER/tokens" -H "Content-Type: application/json" -d @"$DATA_DIR/token-request.json" > "$DATA_DIR/token-response.json" || fail "token creation failed"
  API_TOKEN="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$DATA_DIR/token-response.json" sha1)"
  [ -n "$API_TOKEN" ] || fail "could not parse API token"
  printf "%s" "$API_TOKEN" > "$DATA_DIR/api-token"
  chmod 600 "$DATA_DIR/api-token"
  rm -f "$DATA_DIR/admin.netrc"
}

start_runner() {
  log "  [runner] fetching instance registration token"
  curl -fsS -H "Authorization: token $API_TOKEN" -X POST "${ROOT_URL}api/v1/admin/actions/runners/registration-token" > "$DATA_DIR/runner-response.json" || fail "runner token failed"
  RUNNER_TOKEN="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$DATA_DIR/runner-response.json" token)"
  [ -n "$RUNNER_TOKEN" ] || fail "could not parse runner registration token"
  printf "%s" "$RUNNER_TOKEN" > "$DATA_DIR/runner-registration-token"
  chmod 600 "$DATA_DIR/runner-registration-token"
  cat > "$DATA_DIR/runner/config.yaml" <<EOF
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
  docker rm -f "$RUNNER_CONTAINER" >/dev/null 2>&1 || true
  log "  [runner] starting $RUNNER_IMAGE (job image $JOB_IMAGE)"
  docker run -d --name "$RUNNER_CONTAINER" --network "$NETWORK" --restart unless-stopped -v "$DATA_DIR/runner:/data" -v /var/run/docker.sock:/var/run/docker.sock -v "$DATA_DIR/runner/config.yaml:/config.yaml:ro" -e CONFIG_FILE=/config.yaml -e "GITEA_INSTANCE_URL=http://${GITEA_CONTAINER}:3000" -e "GITEA_RUNNER_REGISTRATION_TOKEN=$RUNNER_TOKEN" -e "GITEA_RUNNER_NAME=${PROJECT}-runner" "$RUNNER_IMAGE" >/dev/null
  sleep 5
}

do_install() {
  if [ -z "$ADMIN_PASSWORD" ] && [ -f "$DATA_DIR/admin-password" ]; then
    ADMIN_PASSWORD="$(cat "$DATA_DIR/admin-password")"
  fi
  [ -n "$ADMIN_PASSWORD" ] || ADMIN_PASSWORD="$(od -An -N 12 -tx1 /dev/urandom | tr -d "[:space:]")"
  detect_host_addr
  ROOT_URL="http://${HOST_ADDR}:${HTTP_PORT}/"
  log "== installing standalone Gitea =="
  load_images
  mkdir -p "$DATA_DIR"
  if [ "$(readlink -f "${BASH_SOURCE[0]}")" != "$DATA_DIR/install-git.sh" ]; then
    install -m 0755 "$(readlink -f "${BASH_SOURCE[0]}")" "$DATA_DIR/install-git.sh"
  fi
  printf "%s" "$ADMIN_PASSWORD" > "$DATA_DIR/admin-password"
  chmod 600 "$DATA_DIR/admin-password"
  echo "machine $HOST_ADDR login $ADMIN_USER password $ADMIN_PASSWORD" > "$DATA_DIR/admin.netrc"
  chmod 600 "$DATA_DIR/admin.netrc"
  start_gitea
  wait_health
  create_admin
  create_api_token
  start_runner
  log ""
  log "== done =="
  log "Gitea:      $ROOT_URL"
  log "SSH:        ssh://git@${HOST_ADDR}:${SSH_PORT}"
  log "Data dir:   $DATA_DIR"
  log "Runner:     $RUNNER_CONTAINER (job image $JOB_IMAGE)"
  log "Admin user: $ADMIN_USER"
  log "Admin password file: $DATA_DIR/admin-password (0600)"
  log "Browser:    $ROOT_URL"
  log "Repo URL:   ${ROOT_URL}${ADMIN_USER}/<repo>.git"
  log "Uninstall:  bash $DATA_DIR/install-git.sh uninstall"
}

do_uninstall() {
  docker rm -f "$RUNNER_CONTAINER" "$GITEA_CONTAINER" >/dev/null 2>&1 || true
  if [ -d "$DATA_DIR" ]; then
    docker run --rm -u 0 -v "$DATA_DIR":/d --entrypoint sh "$GITEA_IMAGE" -c "rm -rf /d/* /d/.[!.]* /d/..?*" >/dev/null 2>&1 || true
    rm -rf "$DATA_DIR" 2>/dev/null || true
  fi
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  if [ "${GIT_REMOVE_IMAGES:-0}" = "1" ]; then
    docker image rm "$GITEA_IMAGE" "$RUNNER_IMAGE" "$JOB_IMAGE" >/dev/null 2>&1 || true
    log "removed images $GITEA_IMAGE $RUNNER_IMAGE $JOB_IMAGE"
  fi
  log "uninstalled $PROJECT (containers, $DATA_DIR, network $NETWORK)"
}

case "${1:-}" in
  install) do_install ;;
  uninstall) do_uninstall ;;
  *) usage; exit 2 ;;
esac