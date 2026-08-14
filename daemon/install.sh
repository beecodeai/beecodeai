#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'daemon install failed: %s\n' "$*" >&2
  exit 1
}

[[ ${EUID} -eq 0 ]] || fail 'run with sudo from the repository root'
[[ -n ${SUDO_USER:-} && ${SUDO_USER} != root ]] || fail 'cannot determine the real sudo user'

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(dirname -- "$SCRIPT_DIR")
[[ $(pwd -P) == "$REPO_ROOT" ]] || fail 'run daemon/install.sh from the repository root'
[[ -f "$SCRIPT_DIR/package.json" && -f "$SCRIPT_DIR/install-support/install-helper.mjs" ]] || fail 'invalid repository layout'

SERVER_URL=''
COMPUTER_ID=''
while (($#)); do
  case "$1" in
    --server-url)
      [[ -z $SERVER_URL && $# -ge 2 ]] || fail 'duplicate or missing --server-url'
      SERVER_URL=$2
      shift 2
      ;;
    --computer-id)
      [[ -z $COMPUTER_ID && $# -ge 2 ]] || fail 'duplicate or missing --computer-id'
      COMPUTER_ID=$2
      shift 2
      ;;
    *) fail "unknown argument: $1" ;;
  esac
done
[[ -n $SERVER_URL ]] || fail 'missing --server-url'
[[ -n $COMPUTER_ID ]] || fail 'missing --computer-id'

PASSWD_ENTRY=$(getent passwd "$SUDO_USER") || fail 'sudo user is not present in passwd'
IFS=: read -r TARGET_USER _ TARGET_UID TARGET_GID _ TARGET_HOME _ <<<"$PASSWD_ENTRY"
[[ $TARGET_USER == "$SUDO_USER" && $TARGET_UID =~ ^[0-9]+$ && $TARGET_GID =~ ^[0-9]+$ ]] || fail 'invalid sudo user identity'
[[ $TARGET_HOME == /* && $TARGET_HOME != /root ]] || fail 'invalid sudo user HOME'
TARGET_GROUP=$(getent group "$TARGET_GID" | cut -d: -f1)
[[ -n $TARGET_GROUP ]] || fail 'cannot determine the sudo user primary group'

NODE_BIN=$(command -v node) || fail 'Node.js 24 is required'
NPM_BIN=$(command -v npm) || fail 'npm is required'
NODE_MAJOR=$($NODE_BIN -p 'process.versions.node.split(".")[0]')
[[ $NODE_MAJOR == 24 ]] || fail "Node.js 24 is required (found $($NODE_BIN --version))"
command -v systemctl >/dev/null || fail 'systemctl is required'

DATA_ROOT="$TARGET_HOME/.beecodeai-v6"
CONFIG_PATH="$DATA_ROOT/daemon-config.json"
HELPER="$SCRIPT_DIR/install-support/install-helper.mjs"
COMMON_ARGS=(
  --path "$CONFIG_PATH"
  --computer-id "$COMPUTER_ID"
  --server-url "$SERVER_URL"
  --uid "$TARGET_UID"
  --gid "$TARGET_GID"
)

"$NODE_BIN" "$HELPER" preflight "${COMMON_ARGS[@]}"

sudo -u "$TARGET_USER" -H env HOME="$TARGET_HOME" "$NPM_BIN" ci --prefix "$SCRIPT_DIR"
sudo -u "$TARGET_USER" -H env HOME="$TARGET_HOME" "$NPM_BIN" run build --prefix "$SCRIPT_DIR"

"$NODE_BIN" "$HELPER" write "${COMMON_ARGS[@]}"

SERVICE_NAME=beecodeai-daemon-v6
SERVICE_PATH=/etc/systemd/system/beecodeai-daemon-v6.service
UNIT_TEMP=$(mktemp)
trap 'rm -f "$UNIT_TEMP"' EXIT
"$NODE_BIN" "$SCRIPT_DIR/dist/cli/index.js" daemon _service-file \
  --cwd "$SCRIPT_DIR" \
  --home "$TARGET_HOME" \
  --node "$NODE_BIN" \
  --user "$TARGET_USER" \
  --group "$TARGET_GROUP" >"$UNIT_TEMP"
install -o root -g root -m 0644 "$UNIT_TEMP" "$SERVICE_PATH"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

"$NODE_BIN" "$HELPER" ready \
  --base-url http://127.0.0.1:9690 \
  --computer-id "$COMPUTER_ID" \
  --timeout-ms 120000

printf 'BeeCodeAI Daemon installed: %s\n' "$SERVICE_NAME"
