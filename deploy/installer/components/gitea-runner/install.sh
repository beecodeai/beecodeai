#!/usr/bin/env bash
# Gitea Runner component: one act_runner on a dedicated VM.
#
# Reads components/gitea-runner/gitea-runner.env first, then the Server-written
# config/components/gitea-runner-registration.env. It never reads deploy.env and
# never sources components/lib/common.sh.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
PACKAGE_DIR=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR PACKAGE_DIR

ENDPOINT_FILE="${GITEA_RUNNER_ENDPOINT_FILE:-}"
COMPONENT_ENV="$SCRIPT_DIR/gitea-runner.env"
IMAGES_DIR=""

log() { printf '%s\n' "$*"; }
fail() { printf 'gitea-runner: %s\n' "$*" >&2; exit 1; }
warn() { printf 'gitea-runner: %s\n' "$*" >&2; }

env_get() {
  local file="$1" want="$2" line value=""
  [ -f "$file" ] || { printf ''; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    line=$(printf '%s' "$line" | tr -d '\r')
    [[ "$line" == "$want="* ]] || continue
    value=$(printf '%s' "$line" | sed "s/^$want=//")
  done <"$file"
  printf '%s' "$value"
}

read_value() {
  local key="$1" fallback="$2" value
  value=$(env_get "$COMPONENT_ENV" "$key")
  [ -n "$value" ] || value=$(env_get "$ENDPOINT_FILE" "$key")
  [ -n "$value" ] || value="$fallback"
  printf '%s' "$value"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --images-dir) IMAGES_DIR=${2:-}; [ -n "$IMAGES_DIR" ] || fail "--images-dir requires a value"; shift 2 ;;
    --endpoint-file) ENDPOINT_FILE=${2:-}; [ -n "$ENDPOINT_FILE" ] || fail "--endpoint-file requires a value"; shift 2 ;;
    *) fail "unknown argument: $1" ;;
  esac
done
[ "$(id -u)" -eq 0 ] || fail "root is required; run: sudo $0"
command -v docker >/dev/null 2>&1 || fail "docker is required"
docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required"

ALLOW_NON_VM=$(printenv GITEA_RUNNER_ALLOW_NON_VM 2>/dev/null || true)
[ -n "$ALLOW_NON_VM" ] || ALLOW_NON_VM=0
if ! command -v systemd-detect-virt >/dev/null 2>&1; then
  if [ "$ALLOW_NON_VM" != "1" ]; then
    fail "systemd-detect-virt is required to verify the VM boundary; install it, or set GITEA_RUNNER_ALLOW_NON_VM=1 only for a test"
  fi
  warn "GITEA_RUNNER_ALLOW_NON_VM=1: systemd-detect-virt is missing; the VM boundary is not verified"
elif ! systemd-detect-virt --vm >/dev/null 2>&1; then
  if [ "$ALLOW_NON_VM" != "1" ]; then
    fail "not a VM (systemd-detect-virt: $(systemd-detect-virt 2>/dev/null || true)); run the Gitea Runner in a dedicated VM, or set GITEA_RUNNER_ALLOW_NON_VM=1 only for a test"
  fi
  warn "GITEA_RUNNER_ALLOW_NON_VM=1: the VM boundary is not verified"
fi

DEPLOYMENT=$(read_value GITEA_RUNNER_DEPLOYMENT default)
INSTANCE_URL=$(read_value GITEA_INSTANCE_URL '')
TOKEN=$(read_value GITEA_RUNNER_REGISTRATION_TOKEN '')
NAME=$(read_value GITEA_RUNNER_NAME "beecodeai-gitea-runner-$DEPLOYMENT")
IMAGE=$(read_value GITEA_RUNNER_IMAGE gitea-runner:0.6.1)
JOB_IMAGE=$(read_value GITEA_RUNNER_JOB_IMAGE node:24-bookworm-slim)
CAPACITY=$(read_value GITEA_RUNNER_CAPACITY 1)
RUNNER_DATA_DIR="/var/lib/beecodeai-gitea-runner-$DEPLOYMENT"

[[ "$DEPLOYMENT" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "invalid DEPLOYMENT '$DEPLOYMENT' (lowercase letters/digits/hyphen, max 31)"
[ -n "$INSTANCE_URL" ] || fail "GITEA_INSTANCE_URL is missing (endpoint file or components/gitea-runner/gitea-runner.env)"
[[ "$INSTANCE_URL" =~ ^https?://[^/[:space:]]+(/[^[:space:]]*)?$ ]] || fail "GITEA_INSTANCE_URL must be http(s)://host[:port][/path]"
INSTANCE_URL=$(printf '%s' "$INSTANCE_URL" | sed 's:/$::')
[ -n "$TOKEN" ] || fail "GITEA_RUNNER_REGISTRATION_TOKEN is missing (endpoint file or components/gitea-runner/gitea-runner.env)"
[[ "$CAPACITY" =~ ^[1-9][0-9]*$ ]] || fail "invalid GITEA_RUNNER_CAPACITY '$CAPACITY'"
[ -n "$NAME" ] || fail "GITEA_RUNNER_NAME is empty"

ensure_image() {
  local image="$1" archive="$2" label="$3"
  if docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  if [ -f "$archive" ]; then
    log "  [runner] loading $label image from $(basename "$archive")"
    docker load --input "$archive" >/dev/null || fail "docker load $archive failed"
    docker image inspect "$image" >/dev/null 2>&1 || fail "$archive did not provide $image"
    return 0
  fi
  log "  [runner] pulling $label image $image"
  docker pull "$image" >/dev/null || fail "docker pull $image failed; load it from the offline images directory"
  docker image inspect "$image" >/dev/null 2>&1 || fail "pulled image is missing: $image"
}

if [ -n "$IMAGES_DIR" ]; then
  ensure_image "$IMAGE" "$IMAGES_DIR/gitea-runner-0.6.1.docker" "act_runner"
  ensure_image "$JOB_IMAGE" "$IMAGES_DIR/node-24-bookworm-slim.docker" "job"
else
  ensure_image "$IMAGE" "" "act_runner"
  ensure_image "$JOB_IMAGE" "" "job"
fi

mkdir -p "$RUNNER_DATA_DIR"
chmod 700 "$RUNNER_DATA_DIR"

cat >"$RUNNER_DATA_DIR/config.yaml" <<EOF
log:
  level: info
runner:
  file: /data/.runner
  capacity: $CAPACITY
  timeout: 1h
  labels:
    - "ubuntu-latest:docker://$JOB_IMAGE"
container:
  network: beecodeai-gitea-runner-$DEPLOYMENT
cache:
  enabled: true
  dir: /data/cache
host:
  workdir_parent: /data/work
EOF
chmod 600 "$RUNNER_DATA_DIR/config.yaml"

ENV_FILE="$RUNNER_DATA_DIR/.env"
cat >"$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=beecodeai-$DEPLOYMENT-gitea-runner
GITEA_RUNNER_DEPLOYMENT=$DEPLOYMENT
GITEA_RUNNER_IMAGE=$IMAGE
GITEA_RUNNER_DATA_DIR=$RUNNER_DATA_DIR
GITEA_INSTANCE_URL=$INSTANCE_URL
GITEA_RUNNER_REGISTRATION_TOKEN=$TOKEN
GITEA_RUNNER_NAME=$NAME
EOF
chmod 600 "$ENV_FILE"

log "  [runner] starting $IMAGE (job image $JOB_IMAGE)"
docker compose --env-file "$ENV_FILE" -f "$SCRIPT_DIR/compose.yaml" up -d ||
  fail "docker compose up gitea-runner failed"

for _ in $(seq 1 60); do
  [ -f "$RUNNER_DATA_DIR/.runner" ] && break
  sleep 1
done
if [ ! -f "$RUNNER_DATA_DIR/.runner" ]; then
  docker compose --env-file "$ENV_FILE" -f "$SCRIPT_DIR/compose.yaml" logs --tail=50 || true
  fail "runner did not register within 60s; check GITEA_INSTANCE_URL, token, org and Actions enabled"
fi
chmod 600 "$RUNNER_DATA_DIR/.runner"
chmod 700 "$RUNNER_DATA_DIR"
log "Gitea Runner is registered: $NAME"
log "  container: beecodeai-gitea-runner-$DEPLOYMENT"
log "  Gitea:     $INSTANCE_URL"
