#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'BeeCodeAI install failed: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat >&2 <<'USAGE'
Usage:
  ./install.sh install --server-url <url> --computer-id <id>
  ./install.sh uninstall
USAGE
  exit 1
}

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SOURCE_BINARY="$SCRIPT_DIR/beecodeai"
ORIGINAL_ARGS=("$@")
ACTION=${1:-}
[[ $ACTION == install || $ACTION == uninstall ]] || usage
shift

SERVER_URL=''
COMPUTER_ID=''
while (($#)); do
  case "$1" in
    --server-url)
      [[ -z $SERVER_URL && $# -ge 2 ]] || usage
      SERVER_URL=$2
      shift 2
      ;;
    --computer-id)
      [[ -z $COMPUTER_ID && $# -ge 2 ]] || usage
      COMPUTER_ID=$2
      shift 2
      ;;
    *) usage ;;
  esac
done

OS=$(uname -s)
case "$OS" in
  Linux)
    if [[ ${EUID} -ne 0 ]]; then
      command -v sudo >/dev/null || fail 'sudo is required'
      exec sudo -- "$0" "${ORIGINAL_ARGS[@]}"
    fi
    [[ -n ${SUDO_USER:-} && ${SUDO_USER} != root ]] || fail 'cannot determine sudo user'
    PASSWD_ENTRY=$(getent passwd "$SUDO_USER") || fail 'sudo user is not present in passwd'
    IFS=: read -r TARGET_USER _ _ TARGET_GID _ TARGET_HOME _ <<<"$PASSWD_ENTRY"
    TARGET_GROUP=$(getent group "$TARGET_GID" | cut -d: -f1)
    [[ -n $TARGET_GROUP && $TARGET_HOME == /* ]] || fail 'invalid sudo user identity'
    DESTINATION=/usr/local/bin/beecodeai
    SERVICE=beecodeai-daemon-v6
    SERVICE_FILE=/etc/systemd/system/beecodeai-daemon-v6.service
    if [[ $ACTION == uninstall ]]; then
      systemctl disable --now "$SERVICE" 2>/dev/null || true
      rm -f "$SERVICE_FILE" "$DESTINATION"
      systemctl daemon-reload
      printf 'BeeCodeAI Daemon uninstalled; data kept at %s/.beecodeai-v6\n' "$TARGET_HOME"
      exit 0
    fi
    [[ -n $SERVER_URL && $COMPUTER_ID =~ ^[1-9][0-9]*$ ]] || usage
    [[ -f $SOURCE_BINARY ]] || fail 'beecodeai must be next to install.sh'
    command -v systemctl >/dev/null || fail 'systemctl is required'
    systemctl stop "$SERVICE" 2>/dev/null || true
    install -o root -g root -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    sudo -u "$TARGET_USER" -H env HOME="$TARGET_HOME" BEECODEAI_ENV=v6 \
      "$DESTINATION" config set-computer --computer-id "$COMPUTER_ID" --server-url "$SERVER_URL"
    UNIT_TEMP=$(mktemp)
    trap 'rm -f "$UNIT_TEMP"' EXIT
    env BEECODEAI_ENV=v6 "$DESTINATION" daemon _service-file \
      --cwd "$TARGET_HOME" --home "$TARGET_HOME" --executable "$DESTINATION" \
      --user "$TARGET_USER" --group "$TARGET_GROUP" >"$UNIT_TEMP"
    install -o root -g root -m 0644 "$UNIT_TEMP" "$SERVICE_FILE"
    systemctl daemon-reload
    systemctl enable --now "$SERVICE"
    systemctl is-active --quiet "$SERVICE" || fail "$SERVICE did not start"
    printf 'BeeCodeAI Daemon installed: %s\n' "$DESTINATION"
    ;;
  Darwin)
    [[ ${EUID} -ne 0 ]] || fail 'run macOS installation as the desktop user, without sudo'
    DESTINATION="$HOME/.local/bin/beecodeai"
    PLIST="$HOME/Library/LaunchAgents/com.beecodeai.daemon.v6.plist"
    DOMAIN="gui/$(id -u)"
    if [[ $ACTION == uninstall ]]; then
      launchctl bootout "$DOMAIN" "$PLIST" 2>/dev/null || true
      rm -f "$PLIST" "$DESTINATION"
      printf 'BeeCodeAI Daemon uninstalled; data kept at %s/.beecodeai-v6\n' "$HOME"
      exit 0
    fi
    [[ -n $SERVER_URL && $COMPUTER_ID =~ ^[1-9][0-9]*$ ]] || usage
    [[ -f $SOURCE_BINARY ]] || fail 'beecodeai must be next to install.sh'
    launchctl bootout "$DOMAIN" "$PLIST" 2>/dev/null || true
    command -v codesign >/dev/null || fail 'codesign is required'
    mkdir -p "$HOME/.local/bin" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    install -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    codesign --force --sign - "$DESTINATION"
    codesign --verify --verbose=2 "$DESTINATION"
    env BEECODEAI_ENV=v6 "$DESTINATION" config set-computer \
      --computer-id "$COMPUTER_ID" --server-url "$SERVER_URL"
    PLIST_TEMP=$(mktemp)
    trap 'rm -f "$PLIST_TEMP"' EXIT
    (cd "$HOME" && env BEECODEAI_ENV=v6 "$DESTINATION" daemon _launch-agent-file) >"$PLIST_TEMP"
    install -m 0600 "$PLIST_TEMP" "$PLIST"
    launchctl bootstrap "$DOMAIN" "$PLIST"
    printf 'BeeCodeAI Daemon installed: %s\n' "$DESTINATION"
    ;;
  *) fail "unsupported operating system: $OS" ;;
esac
