#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

PROXY="$(cfg NETWORK_PROXY)"
CURL_PROXY=()
if [[ -n "$PROXY" ]]; then CURL_PROXY=(-x "$PROXY"); fi
DOCKER_DATA="$(cfg PATHS_DOCKER_DATA)"
CONTAINERD_DATA="$(cfg PATHS_CONTAINERD_DATA)"
LIBVIRT_IMAGES="$(cfg PATHS_LIBVIRT_IMAGES)"
MULTIPASS_IMAGES="$(cfg PATHS_MULTIPASS_IMAGES)"

configure_docker_data() {
  log "Docker/containerd 数据目录: $DOCKER_DATA / $CONTAINERD_DATA"
  sudo_run mkdir -p "$DOCKER_DATA" "$CONTAINERD_DATA" /etc/docker /etc/containerd
  if [[ "$(cat /etc/docker/daemon.json 2>/dev/null || true)" != *"$DOCKER_DATA"* ]]; then
    printf '{"data-root": "%s"}\n' "$DOCKER_DATA" | write_root_file /etc/docker/daemon.json 0644
  fi
  if [[ ! -f /etc/containerd/config.toml ]]; then
    if is_dry; then
      printf 'DRY-RUN: 生成 /etc/containerd/config.toml\n' >&2
    else
      sudo containerd config default | sudo tee /etc/containerd/config.toml >/dev/null
    fi
  fi
  if is_dry; then
    printf 'DRY-RUN: 调整 containerd root 与 disabled_plugins\n' >&2
  else
    sudo python3 - "$CONTAINERD_DATA" <<'PY'
import re
import sys

path = "/etc/containerd/config.toml"
root = sys.argv[1]
with open(path) as handle:
    text = handle.read()
text = re.sub(r"^root\s*=.*$", 'root = "%s"' % root, text, count=1, flags=re.M)
disabled = (
    'disabled_plugins = ["io.containerd.cri.v1.images", "io.containerd.cri.v1.runtime",'
    ' "io.containerd.grpc.v1.cri", "io.containerd.podsandbox.controller.v1.podsandbox"]'
)
text = re.sub(r"^disabled_plugins\s*=.*$", disabled, text, count=1, flags=re.M)
with open(path, "w") as handle:
    handle.write(text)
PY
  fi
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && dpkg -s containerd.io >/dev/null 2>&1; then
    log "Docker 已安装"
    return 0
  fi
  log "安装 Docker"
  apt_install ca-certificates curl gnupg
  sudo_run install -m 0755 -d /etc/apt/keyrings
  if [[ ! -f /etc/apt/keyrings/docker.gpg ]]; then
    if is_dry; then
      printf 'DRY-RUN: 下载 Docker GPG key\n' >&2
    else
      curl -fsSL "${CURL_PROXY[@]}" https://download.docker.com/linux/ubuntu/gpg \
        | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg --yes
      sudo chmod a+r /etc/apt/keyrings/docker.gpg
    fi
  fi
  if [[ ! -f /etc/apt/sources.list.d/docker.list ]]; then
    if is_dry; then
      printf 'DRY-RUN: 写 /etc/apt/sources.list.d/docker.list\n' >&2
    else
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu %s stable\n' \
        "$(dpkg --print-architecture)" "$(. /etc/os-release && printf '%s' "$VERSION_CODENAME")" \
        | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
    fi
  fi
  if is_dry; then
    printf 'DRY-RUN: apt-get update && install docker-ce\n' >&2
  elif [[ -n "$PROXY" ]]; then
    sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y \
      -o Acquire::http::Proxy="$PROXY" -o Acquire::https::Proxy="$PROXY" update
    sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y \
      -o Acquire::http::Proxy="$PROXY" -o Acquire::https::Proxy="$PROXY" \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
      install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  else
    apt_update
    apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
}

start_docker() {
  sudo_run systemctl daemon-reload
  if is_dry; then return 0; fi
  sudo systemctl reset-failed docker containerd 2>/dev/null || true
  sudo systemctl enable containerd docker >/dev/null 2>&1 || true
  sudo systemctl start containerd docker 2>/dev/null || true
  sudo systemctl restart docker 2>/dev/null || true
  sleep 3
  systemctl is-active --quiet containerd || die "containerd 未启动"
  systemctl is-active --quiet docker || die "docker 未启动"
  sudo usermod -aG docker "$PROVISION_ADMIN_USER" 2>/dev/null || true
}

docker_smoke() {
  if is_dry; then
    printf 'DRY-RUN: docker run --rm hello-world\n' >&2
    return 0
  fi
  local proxy_conf=/etc/systemd/system/docker.service.d/http-proxy.conf
  if [[ -n "$PROXY" ]]; then
    sudo mkdir -p /etc/systemd/system/docker.service.d
    printf '[Service]\nEnvironment="HTTP_PROXY=%s" "HTTPS_PROXY=%s" "NO_PROXY=localhost,127.0.0.1"\n' "$PROXY" "$PROXY" \
      | sudo tee "$proxy_conf" >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl restart docker
    sleep 3
  fi
  if sudo docker run --rm hello-world >/dev/null 2>&1; then
    log "docker hello-world 通过"
  else
    warn "docker run hello-world 失败（网络或镜像源问题，不影响后续）"
  fi
  if [[ -n "$PROXY" ]]; then
    sudo rm -f "$proxy_conf"
    sudo rmdir /etc/systemd/system/docker.service.d 2>/dev/null || true
    sudo systemctl daemon-reload
    sudo systemctl restart docker
    sleep 2
  fi
}

install_libvirt() {
  apt_install qemu-kvm libvirt-daemon-system libvirt-clients virtinst ovmf
  sudo_run systemctl enable --now libvirtd 2>/dev/null || true
  sudo_run usermod -aG libvirt,kvm "$PROVISION_ADMIN_USER" 2>/dev/null || true
  sudo_run mkdir -p "$LIBVIRT_IMAGES"
  if is_dry; then
    printf 'DRY-RUN: 配置 libvirt default 池 -> %s\n' "$LIBVIRT_IMAGES" >&2
    return 0
  fi
  sudo virsh pool-destroy default >/dev/null 2>&1 || true
  sudo virsh pool-undefine default >/dev/null 2>&1 || true
  sudo virsh pool-define-as default dir --target "$LIBVIRT_IMAGES" >/dev/null
  sudo virsh pool-build default >/dev/null 2>&1 || true
  sudo virsh pool-start default >/dev/null 2>&1 || true
  sudo virsh pool-autostart default >/dev/null 2>&1 || true
  sudo virsh pool-list --all | tail -n +3 | sed 's/^/  /'
}

install_multipass() {
  if ! command -v multipass >/dev/null 2>&1; then
    log "安装 multipass"
    if is_dry; then
      printf 'DRY-RUN: snap install multipass\n' >&2
    else
      sudo snap install multipass
    fi
  fi
  sudo_run mkdir -p "$MULTIPASS_IMAGES"
  printf '[Service]\nEnvironment=MULTIPASS_STORAGE=%s\n' "$MULTIPASS_IMAGES" \
    | write_root_file /etc/systemd/system/snap.multipass.multipassd.service.d/override.conf 0644
  sudo_run systemctl daemon-reload
  sudo_run systemctl restart snap.multipass.multipassd.service 2>/dev/null || true
}

if is_true "$(cfg SERVICES_DOCKER)"; then
  log "== Docker =="
  install_docker
  configure_docker_data
  start_docker
  docker_smoke
else
  log "services.docker=false，跳过"
fi

if is_true "$(cfg SERVICES_LIBVIRT)"; then
  log "== libvirt =="
  install_libvirt
else
  log "services.libvirt=false，跳过"
fi

if is_true "$(cfg SERVICES_MULTIPASS)"; then
  log "== multipass =="
  install_multipass
else
  log "services.multipass=false，跳过"
fi

log "services 完成"
