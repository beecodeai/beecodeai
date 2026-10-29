#!/usr/bin/env bash
# BeeCodeAI 部署安装器。在线/离线同一个文件：同目录有 images/<arch>/ 就 load，否则 pull。
set -euo pipefail

BUILD_ID="__BUILD_ID__"
BUILT_DEPLOYMENT="__BUILT_DEPLOYMENT__"
IMAGE_REGISTRY="__IMAGE_REGISTRY__"

usage() {
  cat <<'USAGE'
用法:
  ./install.sh [--deployment <代号>] [--port <端口>] [--public-url <URL>]
  curl -fsSL <站点>/install.sh -o /tmp/beecodeai-install.sh && sudo bash /tmp/beecodeai-install.sh [同上]

参数:
  --deployment   部署代号，默认 = 本包构建代号；传了就用传入值（换部署根）
  --port         Server 端口，默认 9630
  --public-url   对外访问地址；不传则自动探测
  --help, -h     显示本帮助

不带参数重跑 = 升级/重配置，以 config/deploy.env 现有值为准。
USAGE
}

fail() { printf 'install: %s\n' "$*" >&2; exit 1; }
log() { printf '%s\n' "$*"; }

ORIG_ARGS=("$@")
DEPLOYMENT_ARG=""
PORT_ARG=""
PUBLIC_URL_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --deployment) DEPLOYMENT_ARG=${2:-}; [[ -n "$DEPLOYMENT_ARG" ]] || fail "--deployment requires a value"; shift 2 ;;
    --port) PORT_ARG=${2:-}; [[ -n "$PORT_ARG" ]] || fail "--port requires a value"; shift 2 ;;
    --public-url) PUBLIC_URL_ARG=${2:-}; [[ -n "$PUBLIC_URL_ARG" ]] || fail "--public-url requires a value"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done

[[ -f "$0" ]] || fail "install.sh must be a real file; use curl -o then sudo bash"
if [[ "$EUID" -ne 0 ]]; then
  command -v sudo >/dev/null 2>&1 || fail "root is required; sudo is not available"
  exec sudo -- bash "$0" "${ORIG_ARGS[@]}"
fi

INSTALL_USER=${SUDO_USER:-}
[[ -n "$INSTALL_USER" && "$INSTALL_USER" != "root" ]] || fail "run as a normal user with sudo, not as root directly"
USER_HOME=$(getent passwd "$INSTALL_USER" | cut -d: -f6)
[[ -n "$USER_HOME" && -d "$USER_HOME" ]] || fail "cannot determine home of $INSTALL_USER"

DEPLOYMENT=${DEPLOYMENT_ARG:-$BUILT_DEPLOYMENT}
[[ "$DEPLOYMENT" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "invalid deployment: $DEPLOYMENT"
[[ "$DEPLOYMENT" != "dev" && "$DEPLOYMENT" != "acceptance" ]] || fail "reserved deployment: $DEPLOYMENT"
DEPLOY_ROOT="$USER_HOME/deploy/beecodeai-$DEPLOYMENT"
CONFIG_DIR="$DEPLOY_ROOT/config"
CONFIG_FILE="$CONFIG_DIR/deploy.env"

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
PACKAGE_DIR=${BEECODEAI_PACKAGE_DIR:-$SCRIPT_DIR}
export BEECODEAI_PACKAGE_DIR="$PACKAGE_DIR"

if [[ "$SCRIPT_DIR" == */release || "$SCRIPT_DIR" == */release/* ]]; then
  if [[ -z "$DEPLOYMENT_ARG" ]]; then
    PARENT=$(basename -- "$(dirname -- "$SCRIPT_DIR")")
    if [[ "$PARENT" == beecodeai-* ]]; then
      DEPLOYMENT=${PARENT#beecodeai-}
      DEPLOY_ROOT="$USER_HOME/deploy/$PARENT"
    fi
  fi
  SELF_TMP=$(mktemp -d)
  cp "$0" "$SELF_TMP/install.sh"
  forward=()
  [[ -z "$DEPLOYMENT_ARG" ]] && forward+=(--deployment "$DEPLOYMENT")
  exec env BEECODEAI_PACKAGE_DIR="$PACKAGE_DIR" bash "$SELF_TMP/install.sh" "${forward[@]}" "${ORIG_ARGS[@]}"
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/release"
PAYLOAD_LINE=$(awk '/^__BEECODEAI_PAYLOAD_BELOW__$/ { print NR + 1; exit 0 }' "$0")
[[ -n "$PAYLOAD_LINE" ]] || fail "installer payload marker is missing"
tail -n +"$PAYLOAD_LINE" "$0" | base64 -d | tar -xz -C "$TMP/release"
[[ -f "$TMP/release/components/lib/common.sh" ]] || fail "installer payload is incomplete"

docker_ready() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}
if ! docker_ready; then
  [[ -f "$TMP/release/docker-install.sh" ]] || fail "Docker is not ready and docker-install.sh is missing"
  log "Docker is not ready; installing Docker Engine + Compose v2"
  bash "$TMP/release/docker-install.sh" || fail "Docker installation failed"
fi
docker_ready || fail "Docker is not ready after installation"

AVAIL_KB=$(df -Pk "$USER_HOME" | awk 'NR == 2 { print $4 }')
[[ -n "$AVAIL_KB" ]] || fail "cannot read free disk space for $USER_HOME"
if [[ "$AVAIL_KB" -lt 6291456 ]]; then
  fail "at least 6 GiB free is required in $USER_HOME (found $((AVAIL_KB / 1024)) MiB)"
fi

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "unsupported CPU architecture: $(uname -m)" ;;
esac
PACKAGE_IMAGES_DIR="$PACKAGE_DIR/images/$ARCH"
# 离线包内自带 server 归档 → 离线；否则已有配置的 IMAGE_REGISTRY 决定在线/离线；
# 首次在线安装没有配置也没有归档 → 在线。避免 release/install.sh 重跑时误判成在线。
ONLINE=0
if [[ -f "$PACKAGE_IMAGES_DIR/beecodeai-server.docker" ]]; then
  ONLINE=0
elif [[ -f "$CONFIG_FILE" ]]; then
  EXISTING_REGISTRY=$(sed -n 's/^IMAGE_REGISTRY=//p' "$CONFIG_FILE" | tail -n 1)
  [[ -n "$EXISTING_REGISTRY" ]] && ONLINE=1
else
  ONLINE=1
fi

env_get() {
  local file="$1" want="$2" value=""
  [[ -f "$file" ]] || { printf ''; return 0; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ "$line" == "$want="* ]] || continue
    value=${line#*=}
  done <"$file"
  printf '%s' "$value"
}

env_set() {
  local file="$1"; shift
  local dir tmp line key pair skip
  dir=$(dirname -- "$file")
  mkdir -p "$dir"
  tmp=$(mktemp "$dir/.deploy-env.XXXXXX")
  chmod 600 "$tmp"
  if [[ -f "$file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line=${line%$'\r'}
      if [[ "$line" == *=* ]]; then
        key=${line%%=*}
        skip=0
        for pair in "$@"; do
          [[ "${pair%%=*}" == "$key" ]] && skip=1
        done
        [[ "$skip" -eq 1 ]] && continue
      fi
      printf '%s\n' "$line" >>"$tmp"
    done <"$file"
  fi
  for pair in "$@"; do printf '%s\n' "$pair" >>"$tmp"; done
  mv -f -- "$tmp" "$file"
  chmod 600 "$file"
}

random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }
random_code() { od -An -N 8 -tx1 /dev/urandom | tr -d ' \n' | cut -c1-8 | tr '[:lower:]' '[:upper:]'; }

detect_public_host() {
  local host=""
  if command -v tailscale >/dev/null 2>&1; then
    host=$(tailscale status --json 2>/dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p')
    [[ "$host" == "null" ]] && host=""
    host=${host%.}
  fi
  if [[ -z "$host" ]] && command -v ip >/dev/null 2>&1; then
    host=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") print $(i+1)}' | sed -n '1p')
  fi
  if [[ -z "$host" ]] && command -v hostname >/dev/null 2>&1; then
    host=$(hostname -I 2>/dev/null | awk '{print $1}')
  fi
  printf '%s' "$host"
}

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"
[[ -f "$CONFIG_FILE" ]] || { : >"$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"; }
OLD_DEPLOYMENT=$(env_get "$CONFIG_FILE" DEPLOYMENT)
[[ -z "$OLD_DEPLOYMENT" || "$OLD_DEPLOYMENT" == "$DEPLOYMENT" ]] || fail "config already belongs to deployment $OLD_DEPLOYMENT"

PORT=$(env_get "$CONFIG_FILE" PORT); [[ -n "$PORT" ]] || PORT=9630
[[ -n "$PORT_ARG" ]] && PORT=$PORT_ARG
[[ "$PORT" =~ ^[0-9]+$ ]] && ((10#$PORT >= 1 && 10#$PORT <= 65535)) || fail "invalid port: $PORT"
BIND_IP=$(env_get "$CONFIG_FILE" BIND_IP); [[ -n "$BIND_IP" ]] || BIND_IP=0.0.0.0
PUBLIC_URL=$(env_get "$CONFIG_FILE" PUBLIC_URL)
[[ -n "$PUBLIC_URL_ARG" ]] && PUBLIC_URL=$PUBLIC_URL_ARG
if [[ -z "$PUBLIC_URL" ]]; then
  HOST=$(detect_public_host)
  [[ -n "$HOST" ]] || fail "cannot detect PUBLIC_URL; pass --public-url http://<host>:$PORT"
  PUBLIC_URL="http://$HOST:$PORT"
fi
[[ "$PUBLIC_URL" =~ ^https?://[^[:space:]/]+ ]] || fail "invalid public URL: $PUBLIC_URL"

DB_PASSWORD=$(env_get "$CONFIG_FILE" DB_PASSWORD); [[ -n "$DB_PASSWORD" ]] || DB_PASSWORD=$(random_hex 24)
SECRET_KEY=$(env_get "$CONFIG_FILE" SECRET_KEY); [[ -n "$SECRET_KEY" ]] || SECRET_KEY=$(random_hex 32)
BOOTSTRAP_CODE=$(env_get "$CONFIG_FILE" BOOTSTRAP_CODE); [[ -n "$BOOTSTRAP_CODE" ]] || BOOTSTRAP_CODE=$(random_code)
OIDC_CLIENT_ID=$(env_get "$CONFIG_FILE" OIDC_CLIENT_ID); [[ -n "$OIDC_CLIENT_ID" ]] || OIDC_CLIENT_ID=beecodeai
OIDC_CLIENT_SECRET=$(env_get "$CONFIG_FILE" OIDC_CLIENT_SECRET)
[[ -n "$OIDC_CLIENT_SECRET" ]] || OIDC_CLIENT_SECRET=$(random_hex 24)
GITEA_OIDC_SECRET=$(env_get "$CONFIG_FILE" GITEA_OIDC_SECRET)
[[ -n "$GITEA_OIDC_SECRET" ]] || GITEA_OIDC_SECRET=$OIDC_CLIENT_SECRET

ENV_ARGS=(
  "DEPLOYMENT=$DEPLOYMENT"
  "PORT=$PORT"
  "BIND_IP=$BIND_IP"
  "PUBLIC_URL=$PUBLIC_URL"
  "DB_PASSWORD=$DB_PASSWORD"
  "SECRET_KEY=$SECRET_KEY"
  "BOOTSTRAP_CODE=$BOOTSTRAP_CODE"
  "OIDC_CLIENT_ID=$OIDC_CLIENT_ID"
  "OIDC_CLIENT_SECRET=$OIDC_CLIENT_SECRET"
  "GITEA_OIDC_SECRET=$GITEA_OIDC_SECRET"
)
if [[ "$ONLINE" -eq 1 ]]; then
  ENV_ARGS+=("IMAGE_REGISTRY=$IMAGE_REGISTRY")
else
  ENV_ARGS+=("IMAGE_REGISTRY=")
fi
env_set "$CONFIG_FILE" "${ENV_ARGS[@]}"
chown -R "$INSTALL_USER" "$CONFIG_DIR"

if [[ "$ONLINE" -eq 0 ]]; then
  log "Loading images from $PACKAGE_IMAGES_DIR"
  while IFS='|' read -r image archive; do
    [[ -n "$image" ]] || continue
    if docker image inspect "$image" >/dev/null 2>&1; then continue; fi
    [[ -f "$PACKAGE_IMAGES_DIR/$archive" ]] || fail "missing package image: $PACKAGE_IMAGES_DIR/$archive"
    docker load -i "$PACKAGE_IMAGES_DIR/$archive" >/dev/null || fail "docker load failed: $archive"
    docker image inspect "$image" >/dev/null 2>&1 || fail "image not provided by archive: $archive"
  done <<'IMAGES'
__IMAGES__
IMAGES
  docker image inspect "beecodeai-server:$BUILD_ID" >/dev/null 2>&1 || fail "server image tag does not match buildId: $BUILD_ID"
fi

rm -rf "$DEPLOY_ROOT/release"
mv "$TMP/release" "$DEPLOY_ROOT/release"
# 复制运行中的脚本时把构建代号改成实际部署代号，保证 --deployment 覆盖后
# 以后直接重跑 release/install.sh 仍回到同一个根。
sed "s|^BUILT_DEPLOYMENT=.*|BUILT_DEPLOYMENT=\"$DEPLOYMENT\"|" "$0" >"$DEPLOY_ROOT/release/install.sh"
chmod 755 "$DEPLOY_ROOT/release/install.sh"
chown -R root:root "$DEPLOY_ROOT/release"
chmod -R a+rX "$DEPLOY_ROOT/release"

export DEPLOY_ROOT CONFIG_DIR CONFIG_FILE
export IMAGE_REGISTRY IMAGE_ARCH="$ARCH" SERVER_BUILD_ID="$BUILD_ID" BEECODEAI_TARGET_SERVER_BUILD_ID="$BUILD_ID"
export BEECODEAI_PACKAGE_DIR

run_component() {
  local component="$1"
  local script="$DEPLOY_ROOT/release/components/$component/install.sh"
  [[ -x "$script" ]] || fail "component installer is missing: $script"
  log ""
  log "== $component =="
  "$script"
}

run_component postgres
run_component meilisearch
run_component server

log ""
log "BeeCodeAI is ready."
log "  Server:      $PUBLIC_URL"
log "  Build:       $BUILD_ID"
log "  Deployment:  $DEPLOYMENT"
log "  Root:        $DEPLOY_ROOT"
log "  Config:      $CONFIG_FILE"
log ""
log "Optional: Gitea component, then re-run this installer, then gitea-runner on a separate VM."
log "Backup: sudo python3 $DEPLOY_ROOT/release/backup/install.py --deployment $DEPLOYMENT --deploy-root $DEPLOY_ROOT"
exit 0
__BEECODEAI_PAYLOAD_BELOW__
__PAYLOAD__
