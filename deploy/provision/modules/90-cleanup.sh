#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

PROXY="$(cfg NETWORK_PROXY)"

log "== 清理安装期残留 =="

if grep -Rqsi 'proxy' /etc/apt/apt.conf.d/ 2>/dev/null; then
  warn "检测到 apt 代理配置，请确认是否需要保留："
  grep -Rsi proxy /etc/apt/apt.conf.d/ 2>/dev/null | sed 's/^/  /' >&2
fi

if sudo test -f /etc/systemd/system/docker.service.d/http-proxy.conf; then
  warn "移除 Docker 安装期代理配置"
  sudo_run rm -f /etc/systemd/system/docker.service.d/http-proxy.conf
  sudo_run rmdir /etc/systemd/system/docker.service.d 2>/dev/null || true
  sudo_run systemctl daemon-reload
  sudo_run systemctl restart docker 2>/dev/null || true
fi

if command -v npm >/dev/null 2>&1; then
  npm config delete proxy >/dev/null 2>&1 || true
  npm config delete https-proxy >/dev/null 2>&1 || true
fi
if command -v git >/dev/null 2>&1; then
  git config --global --unset http.proxy >/dev/null 2>&1 || true
  git config --global --unset https.proxy >/dev/null 2>&1 || true
fi

if [[ -n "$PROXY" && -f "$HOME/.bash_history" ]]; then
  if is_dry; then
    printf 'DRY-RUN: 清空 ~/.bash_history\n' >&2
  else
    : > "$HOME/.bash_history"
  fi
fi
rm -f /tmp/provision-sha.log 2>/dev/null || true

warn "交付提醒：提醒客户首次登录后立即修改 ubuntu 账号密码"

log "== 最终状态 =="
{
  printf 'hostname: %s\n' "$(hostname)"
  printf 'kernel:   %s\n' "$(uname -r)"
  printf 'home:     %s\n' "$(findmnt -no SOURCE,FSTYPE,OPTIONS /home 2>/dev/null || true)"
  for svc in docker containerd libvirtd snap.multipass.multipassd tailscaled mihomo btrbk.timer; do
    printf '%-30s %s\n' "$svc" "$(systemctl show -p ActiveState --value "$svc" 2>/dev/null || echo n/a)"
  done
  if command -v docker >/dev/null 2>&1; then printf 'docker:   %s\n' "$(docker --version 2>/dev/null)"; fi
  if [[ -f /var/run/reboot-required ]]; then printf 'reboot-required: yes\n'; else printf 'reboot-required: no\n'; fi
} >&2

log "cleanup 完成"
