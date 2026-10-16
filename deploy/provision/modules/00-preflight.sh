#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

log "系统: $( (. /etc/os-release && printf '%s' "$PRETTY_NAME") 2>/dev/null || true )"
log "内核: $(uname -r)"
log "管理员用户: $PROVISION_ADMIN_USER"

[[ "$(id -un)" == "$PROVISION_ADMIN_USER" ]] || die "当前用户 $(id -un) 与 admin_user=$PROVISION_ADMIN_USER 不一致"

for cmd in sudo python3 curl git; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令: $cmd"
done

if [[ "$PROVISION_ADMIN_USER" == "root" ]]; then
  die "admin_user 不能是 root"
fi

# 有些步骤以 root 运行会以 root 属主创建 admin_user 家目录下的 .cache/.config/.local/share，
# 后续以用户身份运行的 mise/uv/npm 会 permission denied；统一校正属主，保证多模块复跑幂等。
for d in "$HOME/.cache" "$HOME/.config" "$HOME/.local" "$HOME/.local/share"; do
  sudo_run install -d -o "$PROVISION_ADMIN_USER" -g "$PROVISION_ADMIN_USER" "$d"
  sudo_run chown -R "$PROVISION_ADMIN_USER:$PROVISION_ADMIN_USER" "$d"
done

if ! curl -fsS --max-time 5 -o /dev/null https://www.ubuntu.com 2>/dev/null; then
  warn "外网连通性存疑；需要联网的模块可能较慢或失败"
fi

log "磁盘布局:"
findmnt -no SOURCE,FSTYPE,OPTIONS / /home 2>/dev/null | sed 's/^/  /' || true

log "preflight 完成"
