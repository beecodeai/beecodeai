#!/usr/bin/env bash
# BeeCodeAI enterprise backup: USB window mount/unmount + sentinel + flock.
# Normally SOURCED by backup.sh / restic-check.sh / restore-drill.sh.
# Can also run directly: usb.sh mount|umount.
# shellcheck shell=bash

declare -F log >/dev/null 2>&1 || log() { printf '%s %s\n' "$(date -Is)" "$*" >&2; }

# Acquire an exclusive job lock held for the lifetime of the calling shell.
usb_lock() {
  local lock_file="${BEECODEAI_BACKUP_LOCK_FILE:-/run/beecodeai-backup.lock}"
  exec 9>"$lock_file" || { log "cannot open lock file: $lock_file"; return 3; }
  if ! flock -n 9; then
    log "another backup job is already running (lock: $lock_file)"
    return 3
  fi
}

usb_is_mounted() { mountpoint -q "${BEECODEAI_BACKUP_USB_MOUNT:?}"; }

# mount the USB disk and verify the sentinel; idempotent
usb_mount() {
  local mnt="${BEECODEAI_BACKUP_USB_MOUNT:?}" dev="${BEECODEAI_BACKUP_USB_BY_UUID:?}" sentinel="${BEECODEAI_BACKUP_USB_SENTINEL:?}"
  mkdir -p "$mnt"
  if usb_is_mounted; then
    [[ -f "$sentinel" ]] || { log "mounted at $mnt but sentinel missing: $sentinel"; return 2; }
    return 0
  fi
  [[ -b "$dev" ]] || { log "USB device not present: $dev"; return 2; }
  mount "$dev" "$mnt" || { log "mount failed: $dev -> $mnt"; return 2; }
  if [[ ! -f "$sentinel" ]]; then
    log "sentinel missing after mount: $sentinel (refusing to use this volume)"
    umount "$mnt" 2>/dev/null || true
    return 2
  fi
  return 0
}

# unmount the USB disk; idempotent, never fails the caller
usb_umount() {
  local mnt="${BEECODEAI_BACKUP_USB_MOUNT:?}"
  sync 2>/dev/null || true
  if mountpoint -q "$mnt"; then
    umount "$mnt" || { log "umount failed: $mnt"; return 1; }
  fi
  return 0
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  set -euo pipefail
  case "${1:-}" in
    mount) usb_mount ;;
    umount) usb_umount ;;
    *) echo "usage: usb.sh mount|umount" >&2; exit 2 ;;
  esac
fi
