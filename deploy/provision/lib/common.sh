#!/usr/bin/env bash
# provision 模块共用的辅助函数。被 provision.sh 和每个模块 source。

PROVISION_STATE_DIR="${PROVISION_STATE_DIR:-/var/lib/beecodeai-provision}"
PROVISION_LOG_DIR="${PROVISION_LOG_DIR:-/var/log/beecodeai-provision}"
PROVISION_DRY_RUN="${PROVISION_DRY_RUN:-0}"

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
warn() { printf '[%s] WARN: %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die() { printf '[%s] ERROR: %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }

is_dry() { [[ "$PROVISION_DRY_RUN" == "1" ]]; }
is_true() { case "${1:-}" in 1|true|TRUE|yes|on) return 0 ;; *) return 1 ;; esac; }
cfg() { local name="PROVISION_$1"; printf '%s' "${!name:-}"; }

# 按默认路由探测本机主用 IPv4，不依赖 hostname -I 的返回顺序
detect_primary_ipv4() {
  local ip=""
  if command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}')"
  fi
  if [[ -z "$ip" ]]; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  printf '%s' "$ip"
}

run() {
  if is_dry; then printf 'DRY-RUN: %s\n' "$*" >&2; return 0; fi
  "$@"
}

run_sh() {
  if is_dry; then printf 'DRY-RUN(sh): %s\n' "$*" >&2; return 0; fi
  bash -o pipefail -c "$*"
}

sudo_run() {
  if is_dry; then printf 'DRY-RUN(sudo): %s\n' "$*" >&2; return 0; fi
  sudo "$@"
}

sudo_sh() {
  if is_dry; then printf 'DRY-RUN(sudo sh): %s\n' "$*" >&2; return 0; fi
  sudo bash -o pipefail -c "$*"
}

write_root_file() {
  local path="$1" mode="${2:-0644}"
  if is_dry; then printf 'DRY-RUN: write %s\n' "$path" >&2; cat >/dev/null; return 0; fi
  local tmp; tmp="$(mktemp)"
  cat > "$tmp"
  sudo install -D -m "$mode" -o root -g root "$tmp" "$path"
  rm -f "$tmp"
}

write_user_file() {
  local path="$1" mode="${2:-0644}"
  if is_dry; then printf 'DRY-RUN: write %s\n' "$path" >&2; cat >/dev/null; return 0; fi
  mkdir -p "$(dirname "$path")"
  local tmp; tmp="$(mktemp)"
  cat > "$tmp"
  install -m "$mode" "$tmp" "$path"
  rm -f "$tmp"
}

apt_update() {
  if is_dry; then printf 'DRY-RUN: apt-get update\n' >&2; return 0; fi
  sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get update -y
}

apt_install() {
  if is_dry; then printf 'DRY-RUN: apt-get install %s\n' "$*" >&2; return 0; fi
  sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install "$@"
}

is_done() { [[ -f "$PROVISION_STATE_DIR/$1.done" ]]; }
mark_done() {
  is_dry && return 0
  sudo mkdir -p "$PROVISION_STATE_DIR"
  sudo touch "$PROVISION_STATE_DIR/$1.done"
}

require_cfg() {
  local value; value="$(cfg "$1")"
  [[ -n "$value" ]] || die "配置缺少 $1"
  printf '%s' "$value"
}

# 临时代理配置（只在安装期使用，用完即删）
with_proxy_env() {
  local proxy; proxy="$(cfg NETWORK_PROXY)"
  if [[ -n "$proxy" ]]; then
    HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" http_proxy="$proxy" https_proxy="$proxy" "$@"
  else
    "$@"
  fi
}
