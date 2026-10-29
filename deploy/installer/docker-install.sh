#!/usr/bin/env bash
# Install Docker Engine + Compose v2 on Ubuntu using the Aliyun Docker CE mirror.
#
# Idempotent: if Docker Engine, the daemon and Compose v2 already work, exits 0.
# Requires root (the Server deploy script already runs as root).
#
# Usage:
#   sudo ./docker-install
#
# This script intentionally supports Ubuntu only. For an offline host, preinstall
# Docker Engine + Compose v2 instead; the Aliyun mirror must be reachable here.
set -euo pipefail

log() { printf '%s\n' "$*"; }
fail() {
  printf 'docker-install: %s\n' "$*" >&2
  exit 1
}

docker_ready() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || return 1
  docker compose version >/dev/null 2>&1 || return 1
}

[[ "${EUID}" -eq 0 ]] || fail "root is required; run: sudo $0"
[[ -r /etc/os-release ]] || fail "cannot read /etc/os-release"
# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != "ubuntu" ]]; then
  fail "only Ubuntu is supported (found ${PRETTY_NAME:-unknown})"
fi
CODENAME="${VERSION_CODENAME:-}"
[[ -n "$CODENAME" ]] || fail "cannot read VERSION_CODENAME from /etc/os-release"

if docker_ready; then
  log "Docker Engine and Compose v2 are already installed; nothing to do."
  exit 0
fi

if command -v snap >/dev/null 2>&1 && snap list docker >/dev/null 2>&1; then
  fail "snap Docker is installed and conflicts with Docker CE; remove it first: sudo snap remove docker"
fi

export DEBIAN_FRONTEND=noninteractive
log "Installing prerequisites"
apt-get update || fail "apt-get update failed; check the Ubuntu apt sources and network"
apt-get install -y ca-certificates curl gnupg ||
  fail "cannot install ca-certificates/curl/gnupg; check the Ubuntu apt sources and network"

MIRROR="https://mirrors.aliyun.com/docker-ce/linux/ubuntu"
log "Checking Aliyun mirror: $MIRROR"
curl -fsS --connect-timeout 10 --retry 2 -o /dev/null "$MIRROR/gpg" ||
  fail "cannot reach $MIRROR; for an offline host preinstall Docker Engine + Compose v2"

log "Adding the Aliyun Docker CE apt repository"
install -m 0755 -d /etc/apt/keyrings
tmp_key=$(mktemp)
trap 'rm -f "$tmp_key"' EXIT
curl -fsSL --connect-timeout 10 --retry 3 "$MIRROR/gpg" -o "$tmp_key"
gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg "$tmp_key"
chmod a+r /etc/apt/keyrings/docker.gpg
arch=$(dpkg --print-architecture)
printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] %s %s stable\n' \
  "$arch" "$MIRROR" "$CODENAME" >/etc/apt/sources.list.d/docker.list

log "Installing Docker Engine and Compose v2"
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

log "Starting Docker"
systemctl enable --now docker

for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
docker info >/dev/null 2>&1 || fail "docker daemon did not start; check: systemctl status docker"
docker compose version >/dev/null 2>&1 || fail "docker compose v2 plugin is missing after install"

log "Docker installed: $(docker --version)"
log "Compose installed: $(docker compose version --short 2>/dev/null || docker compose version | sed -n '1p')"
