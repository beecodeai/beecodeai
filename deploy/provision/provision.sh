#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PROVISION_SCRIPT_DIR="$SCRIPT_DIR"
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"

MODULES=(00-preflight 10-system 20-storage 30-services 40-remote 50-toolchain 60-enterprise 90-cleanup)

usage() {
  cat <<'USAGE'
用法: provision.sh --config <provision.yaml> [选项]

选项:
  --config <file>   配置 YAML（必填）
  --only <list>     只运行这些模块（逗号分隔）
  --skip <list>     跳过这些模块（逗号分隔）
  --resume          跳过已标记完成的模块
  --dry-run         只打印将执行的动作
  --keep-going      某个模块失败后继续
  --list            列出模块
  -h, --help        显示本帮助

环境变量:
  PROVISION_SUDO_PASSWORD_FILE  初始账号免密 sudo 的一次性密码文件（可选）
USAGE
}

CONFIG=""
ONLY=""
SKIP=""
RESUME=0
KEEP_GOING=0

while (($#)); do
  case "$1" in
    --config) CONFIG="${2:-}"; shift 2 ;;
    --config=*) CONFIG="${1#*=}"; shift ;;
    --only) ONLY="${2:-}"; shift 2 ;;
    --only=*) ONLY="${1#*=}"; shift ;;
    --skip) SKIP="${2:-}"; shift 2 ;;
    --skip=*) SKIP="${1#*=}"; shift ;;
    --resume) RESUME=1; shift ;;
    --dry-run) export PROVISION_DRY_RUN=1; shift ;;
    --keep-going) KEEP_GOING=1; shift ;;
    --list) printf '%s\n' "${MODULES[@]}"; exit 0 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1" ;;
  esac
done

[[ -n "$CONFIG" ]] || { usage >&2; die "--config 必填"; }
[[ -f "$CONFIG" ]] || die "配置文件不存在: $CONFIG"
[[ "$(id -u)" -ne 0 ]] || die "请用管理员用户运行（脚本内部按需 sudo），不要直接以 root 运行"

CONFIG="$(readlink -f "$CONFIG")"
log "读取配置: $CONFIG"
eval "$(python3 "$SCRIPT_DIR/lib/config.py" --config "$CONFIG" --emit-env)"
export PROVISION_CONFIG="$CONFIG"
if [[ -z "${PROVISION_ADMIN_USER:-}" ]]; then
  PROVISION_ADMIN_USER="$(id -un)"
  export PROVISION_ADMIN_USER
fi
export PROVISION_STATE_DIR="${PROVISION_STATE_DIR:-/var/lib/beecodeai-provision}"
export PROVISION_LOG_DIR="${PROVISION_LOG_DIR:-/var/log/beecodeai-provision}"

# 固定工作目录到 /：20-storage 会把 /home 换成 @home 子卷，若脚本/模块的 cwd
# 落在 /home 下，之后 getcwd() 会失效（实测 dpkg-preconfigure、mihomo 配置写入报错）。
cd /

if [[ "$(id -un)" != "$PROVISION_ADMIN_USER" ]]; then
  die "当前用户 $(id -un) 与配置 admin_user=$PROVISION_ADMIN_USER 不一致"
fi

ensure_sudo() {
  sudo -n true 2>/dev/null && return 0
  local pwfile="${PROVISION_SUDO_PASSWORD_FILE:-}"
  if [[ -n "$pwfile" && -r "$pwfile" ]]; then
    log "使用一次性密码配置免密 sudo"
    local tmp; tmp="$(mktemp)"
    printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$PROVISION_ADMIN_USER" > "$tmp"
    # shellcheck disable=SC2024
    if ! sudo -S -p '' install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/90-beecodeai-provision < "$pwfile"; then
      rm -f "$tmp"; die "免密 sudo 配置失败"
    fi
    rm -f "$tmp"
    sudo -n true || die "免密 sudo 配置后仍不可用"
    return 0
  fi
  die "sudo 需要密码；请先手动配置免密 sudo，或设置 PROVISION_SUDO_PASSWORD_FILE"
}
ensure_sudo

sudo mkdir -p "$PROVISION_STATE_DIR" "$PROVISION_LOG_DIR"
sudo chown "$PROVISION_ADMIN_USER" "$PROVISION_STATE_DIR" "$PROVISION_LOG_DIR"
RUN_LOG="$PROVISION_LOG_DIR/run-$(date +%Y%m%d-%H%M%S).log"
log "运行日志: $RUN_LOG"
exec > >(tee -a "$RUN_LOG") 2>&1

should_run() {
  local name="$1"
  if [[ -n "$ONLY" ]]; then
    case ",$ONLY," in *",$name,"*) : ;; *) return 1 ;; esac
  fi
  if [[ -n "$SKIP" ]]; then
    case ",$SKIP," in *",$name,"*) return 1 ;; esac
  fi
  if [[ "$RESUME" == "1" && -f "$PROVISION_STATE_DIR/$name.done" ]]; then
    case ",$ONLY," in *",$name,"*) : ;; *) log "跳过 $name（已完成）"; return 1 ;; esac
  fi
  return 0
}

failed=0
for name in "${MODULES[@]}"; do
  should_run "$name" || continue
  script="$SCRIPT_DIR/modules/$name.sh"
  [[ -f "$script" ]] || die "缺少模块: $script"
  log "===== $name ====="
  set +e
  bash "$script"
  rc=$?
  set -e
  if [[ "$rc" -eq 0 ]]; then
    mark_done "$name"
    log "===== $name 完成 ====="
  elif [[ "$rc" -eq 3 ]]; then
    warn "===== $name 需要重启后继续 ====="
    exit 3
  else
    failed=1
    warn "===== $name 失败 (rc=$rc) ====="
    [[ "$KEEP_GOING" == "1" ]] || break
  fi
done
exit "$failed"
