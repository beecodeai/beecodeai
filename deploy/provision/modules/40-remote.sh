#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

PROXY="$(cfg NETWORK_PROXY)"
CURL_PROXY=()
if [[ -n "$PROXY" ]]; then CURL_PROXY=(-x "$PROXY"); fi
CODENAME="$(. /etc/os-release && printf '%s' "$VERSION_CODENAME")"

install_tailscale() {
  if command -v tailscale >/dev/null 2>&1; then
    log "Tailscale 已安装"
  else
    log "安装 Tailscale（仅安装）"
    if is_dry; then
      printf 'DRY-RUN: 安装 tailscale\n' >&2
    else
      curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$CODENAME.noarmor.gpg" \
        | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
      curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$CODENAME.tailscale-keyring.list" \
        | sudo tee /etc/apt/sources.list.d/tailscale.list >/dev/null
      apt_update
      apt_install tailscale
    fi
  fi
  # install-only = 只安装、不启用；已配置好且需要服务常驻的机器应配 skip，否则重跑会停掉服务。
  sudo_run systemctl disable --now tailscaled 2>/dev/null || true
  log "tailscaled: $(systemctl show -p UnitFileState --value tailscaled 2>/dev/null)/$(systemctl show -p ActiveState --value tailscaled 2>/dev/null)"
}

install_mihomo() {
  if command -v mihomo >/dev/null 2>&1; then
    log "Mihomo 已安装: $(mihomo -v 2>/dev/null | head -1 || true)"
  else
    log "安装 Mihomo（仅安装）"
    if is_dry; then
      printf 'DRY-RUN: 下载并安装 mihomo\n' >&2
    else
      local version
      version="$(curl -fsSL "${CURL_PROXY[@]}" --max-time 30 https://api.github.com/repos/MetaCubeX/mihomo/releases/latest \
        | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"
      local asset="mihomo-linux-amd64-$version.gz"
      curl -fL "${CURL_PROXY[@]}" --max-time 300 -o "/tmp/$asset" \
        "https://github.com/MetaCubeX/mihomo/releases/download/$version/$asset"
      gunzip -f "/tmp/$asset"
      sudo install -m 0755 "/tmp/${asset%.gz}" /usr/local/bin/mihomo
      rm -f "/tmp/$asset" "/tmp/${asset%.gz}"
    fi
  fi
  sudo_run mkdir -p /home/ubuntu/deploy/mihomo
  # mkdir 以 root 建目录；mihomo 以 ubuntu 运行（systemd User=ubuntu）。
  # 用 -R：--resume 时目录里可能已有历史 root 属主的 config.yaml，只 chown 目录不够。
  sudo_run chown -R ubuntu:ubuntu /home/ubuntu/deploy/mihomo
  if [[ ! -f /home/ubuntu/deploy/mihomo/config.yaml ]]; then
    if is_dry; then
      printf 'DRY-RUN: 创建空 config.yaml\n' >&2
    else
      : > /home/ubuntu/deploy/mihomo/config.yaml
    fi
  fi
  write_root_file /etc/systemd/system/mihomo.service 0644 <<'UNIT'
[Unit]
Description=Mihomo Daemon
After=network.target NetworkManager.service systemd-networkd.service

[Service]
Type=simple
User=ubuntu
Group=ubuntu
Restart=always
RestartSec=5
WorkingDirectory=/home/ubuntu/deploy/mihomo
ExecStart=/usr/local/bin/mihomo -d /home/ubuntu/deploy/mihomo -f /home/ubuntu/deploy/mihomo/config.yaml
ExecReload=/bin/kill -HUP $MAINPID

[Install]
WantedBy=multi-user.target
UNIT
  sudo_run systemctl daemon-reload
  # install-only = 只安装、不启用；已配置好且需要服务常驻的机器应配 skip，否则重跑会停掉服务。
  sudo_run systemctl disable --now mihomo 2>/dev/null || true
  log "mihomo: $(systemctl show -p UnitFileState --value mihomo 2>/dev/null)/$(systemctl show -p ActiveState --value mihomo 2>/dev/null)"
}

case "$(cfg REMOTE_TAILSCALE)" in
  install-only) log "== Tailscale =="; install_tailscale ;;
  *) log "remote.tailscale=${PROVISION_REMOTE_TAILSCALE:-}，跳过" ;;
esac

case "$(cfg REMOTE_MIHOMO)" in
  install-only) log "== Mihomo =="; install_mihomo ;;
  *) log "remote.mihomo=${PROVISION_REMOTE_MIHOMO:-}，跳过" ;;
esac

log "remote 完成"
