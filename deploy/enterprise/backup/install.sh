#!/usr/bin/env bash
# Install / disable / uninstall the BeeCodeAI enterprise backup engine; init repos.
#   install.sh [--prefix DIR] [--deployment CODE] [--enable|--disable|--uninstall|--init-repos]
# Enabled marker: $STATUS_DIR/enabled.json (written here, never by backup.sh).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PREFIX=/opt/beecodeai/backup
CONF_DIR=/etc/beecodeai
CONF_FILE="$CONF_DIR/backup.env"
STATE_DIR=/var/lib/beecodeai-backup
STATUS_DIR="$STATE_DIR/status"
DATA_PASS="$CONF_DIR/restic-password"
KEY_PASS="$CONF_DIR/restic-key-password"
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
    --init-repos) MODE=init; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ "$(id -u)" == "0" ]] || { echo "install.sh must run as root" >&2; exit 1; }
command -v systemctl >/dev/null 2>&1 || { echo "systemctl not found" >&2; exit 1; }

ensure_password() {
  local f="$1"
  if [[ ! -f "$f" ]]; then
    (umask 077; head -c 32 /dev/urandom | base64 >"$f")
  fi
  chmod 0600 "$f"
}

write_enabled_marker() {
  local tmp="$STATUS_DIR/enabled.json.tmp"
  printf '{"schema":1,"enabled":true,"deployment":"%s","since":"%s"}\n' "$DEPLOYMENT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATUS_DIR/enabled.json"
}

remove_enabled_marker() { rm -f "$STATUS_DIR/enabled.json"; }
disable_timers() { systemctl disable --now "${TIMERS[@]}" >/dev/null 2>&1 || true; }

case "$MODE" in
  enable)
    install -d -m 0755 "$PREFIX/bin" "$CONF_DIR" "$STATE_DIR" "$STATUS_DIR"
    install -m 0755 "$HERE/bin/"*.sh "$PREFIX/bin/"
    rm -f "$PREFIX/bin/audit.mjs"  # replaced by audit.sh (no host Node dependency)
    install -m 0644 "$HERE/systemd/"*.service "$HERE/systemd/"*.timer /etc/systemd/system/
    if [[ ! -f "$CONF_FILE" ]]; then
      install -m 0644 "$HERE/config/backup.env.example" "$CONF_FILE"
    fi
    ensure_password "$DATA_PASS"
    ensure_password "$KEY_PASS"
    write_enabled_marker
    systemctl daemon-reload
    systemctl enable --now "${TIMERS[@]}"
    echo "backup engine enabled (prefix=$PREFIX, deployment=$DEPLOYMENT)"
    echo "edit $CONF_FILE, mount the USB disk, then run: install.sh --init-repos"
    echo "drill credentials (0600): put BEECODEAI_BACKUP_DRILL_TOKEN in /etc/beecodeai/drill.env, not in $CONF_FILE"
    ;;
  init)
    command -v restic >/dev/null 2>&1 || { echo "restic not installed; install it first" >&2; exit 1; }
    [[ -r "$CONF_FILE" ]] || { echo "missing $CONF_FILE; run install.sh --enable first" >&2; exit 1; }
    set -a
    # shellcheck disable=SC1090
    . "$CONF_FILE"
    set +a
    ensure_password "$DATA_PASS"
    ensure_password "$KEY_PASS"
    MNT="${BEECODEAI_BACKUP_USB_MOUNT:?config missing BEECODEAI_BACKUP_USB_MOUNT}"
    mountpoint -q "$MNT" || { echo "USB not mounted at $MNT" >&2; exit 1; }
    DATA="${BEECODEAI_BACKUP_RESTIC_REPOSITORY:?config missing BEECODEAI_BACKUP_RESTIC_REPOSITORY}"
    KEY="${BEECODEAI_BACKUP_KEY_REPOSITORY:?config missing BEECODEAI_BACKUP_KEY_REPOSITORY}"
    mkdir -p "$DATA" "$KEY"
    [[ -f "$DATA/config" ]] || RESTIC_PASSWORD_FILE="$DATA_PASS" restic -r "$DATA" init
    [[ -f "$KEY/config" ]] || RESTIC_PASSWORD_FILE="$KEY_PASS" restic -r "$KEY" init
    echo "repositories ready; keep offline copies of $DATA_PASS and $KEY_PASS"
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