#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

HOSTNAME_CFG="$(cfg HOSTNAME)"
case "$HOSTNAME_CFG" in
  ""|auto)
    # auto：沿用安装期由 user-data 的 early-command 设好的唯一名
    log "主机名沿用安装期设置: $(hostname)"
    ;;
  *)
    if [[ "$(hostname)" != "$HOSTNAME_CFG" ]]; then
      log "设置主机名: $HOSTNAME_CFG"
      sudo_run hostnamectl set-hostname "$HOSTNAME_CFG"
    fi
    ;;
esac

TIMEZONE_CFG="$(cfg TIMEZONE)"
if [[ -n "$TIMEZONE_CFG" ]]; then
  current_tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  if [[ "$current_tz" != "$TIMEZONE_CFG" ]]; then
    log "设置时区: $TIMEZONE_CFG"
    sudo_run timedatectl set-timezone "$TIMEZONE_CFG"
  fi
fi

PROMPT="$(cfg SYSTEM_RELEASE_UPGRADES_PROMPT)"
if [[ -n "$PROMPT" && -f /etc/update-manager/release-upgrades ]]; then
  current_prompt="$(sed -n 's/^Prompt=//p' /etc/update-manager/release-upgrades | head -1)"
  if [[ "$current_prompt" != "$PROMPT" ]]; then
    log "设置 release-upgrades Prompt=$PROMPT"
    if is_dry; then
      printf 'DRY-RUN: Prompt=%s\n' "$PROMPT" >&2
    else
      sudo sed -i "s/^[[:space:]]*Prompt=.*/Prompt=$PROMPT/" /etc/update-manager/release-upgrades
    fi
  fi
fi

SUDOERS=/etc/sudoers.d/90-beecodeai-provision
if ! sudo test -f "$SUDOERS" || ! sudo grep -q "$PROVISION_ADMIN_USER" "$SUDOERS"; then
  log "配置免密 sudo: $PROVISION_ADMIN_USER"
  printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$PROVISION_ADMIN_USER" | write_root_file "$SUDOERS" 0440
  sudo_run visudo -cf "$SUDOERS"
fi

KEYS="$(cfg SSH_AUTHORIZED_KEYS)"
if [[ -n "$KEYS" ]]; then
  AUTH="$HOME/.ssh/authorized_keys"
  mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"
  touch "$AUTH"; chmod 600 "$AUTH"
  for key in $KEYS; do
    if ! grep -qF "$key" "$AUTH" 2>/dev/null; then
      log "追加 SSH 公钥到 $AUTH"
      printf '%s\n' "$key" >> "$AUTH"
    fi
  done
fi

apt_update
apt_install curl git jq unzip zip ca-certificates gnupg lsb-release python3 python3-yaml

if is_true "$(cfg SYSTEM_APT_UPGRADE)"; then
  log "apt full-upgrade"
  if is_dry; then
    printf 'DRY-RUN: apt-get full-upgrade\n' >&2
  else
    sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade
  fi
fi

if is_true "$(cfg SYSTEM_HWE_KERNEL)" && grep -q '^VERSION_ID="24.04"' /etc/os-release 2>/dev/null; then
  if ! dpkg -s linux-generic-hwe-24.04 >/dev/null 2>&1; then
    log "安装 HWE 内核 linux-generic-hwe-24.04"
    apt_install linux-generic-hwe-24.04
  fi
fi

if [[ -f /var/run/reboot-required ]]; then
  warn "系统提示需要重启（/var/run/reboot-required）"
fi
log "system 完成"
