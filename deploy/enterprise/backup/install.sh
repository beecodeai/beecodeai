#!/usr/bin/env bash
# Install / disable / uninstall the BeeCodeAI enterprise backup engine.
#   install.sh [--prefix /opt/beecodeai/backup] [--enable|--disable|--uninstall]
# Enabled marker: $STATUS_DIR/enabled.json (written here, never by backup.sh).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PREFIX=/opt/beecodeai/backup
CONF_DIR=/etc/beecodeai
CONF_FILE="$CONF_DIR/backup.env"
STATE_DIR=/var/lib/beecodeai-backup
STATUS_DIR="$STATE_DIR/status"
UNITS=(beecodeai-backup.service beecodeai-backup.timer beecodeai-restore-drill.service beecodeai-restore-drill.timer beecodeai-restic-check.service beecodeai-restic-check.timer)
TIMERS=(beecodeai-backup.timer beecodeai-restore-drill.timer beecodeai-restic-check.timer)
MODE=enable
DEPLOYMENT=prod

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --deployment) DEPLOYMENT="$2"; shift 2 ;;
    --enable) MODE=enable; shift ;;
    --disable) MODE=disable; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ "$(id -u)" == "0" ]] || { echo "install.sh must run as root" >&2; exit 1; }
command -v systemctl >/dev/null 2>&1 || { echo "systemctl not found" >&2; exit 1; }

write_enabled_marker() {
  local tmp="$STATUS_DIR/enabled.json.tmp"
  printf '{"schema":1,"enabled":true,"deployment":"%s","since":"%s"}\n' "$DEPLOYMENT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATUS_DIR/enabled.json"
}

remove_enabled_marker() { rm -f "$STATUS_DIR/enabled.json"; }

disable_timers() {
  systemctl disable --now "${TIMERS[@]}" >/dev/null 2>&1 || true
}

case "$MODE" in
  enable)
    install -d -m 0755 "$PREFIX/bin" "$CONF_DIR" "$STATE_DIR" "$STATUS_DIR"
    install -m 0755 "$HERE/bin/"*.sh "$PREFIX/bin/"
    install -m 0755 "$HERE/bin/audit.mjs" "$PREFIX/bin/audit.mjs"
    install -m 0644 "$HERE/systemd/"*.service "$HERE/systemd/"*.timer /etc/systemd/system/
    if [[ ! -f "$CONF_FILE" ]]; then
      install -m 0644 "$HERE/config/backup.env.example" "$CONF_FILE"
    fi
    write_enabled_marker
    systemctl daemon-reload
    systemctl enable --now "${TIMERS[@]}"
    echo "backup engine enabled (prefix=$PREFIX, deployment=$DEPLOYMENT)"
    ;;
  disable)
    disable_timers
    remove_enabled_marker
    systemctl daemon-reload
    echo "backup engine disabled; enabled.json removed"
    ;;
  uninstall)
    disable_timers
    remove_enabled_marker
    rm -f "${UNITS[@]/#//etc/systemd/system/}"
    rm -rf "$PREFIX"
    systemctl daemon-reload
    echo "backup engine uninstalled (config and status kept)"
    ;;
esac
