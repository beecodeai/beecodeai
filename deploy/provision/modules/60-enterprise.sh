#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

is_true "$(cfg ENTERPRISE_ENABLED)" || { log "enterprise.enabled=false，跳过"; exit 0; }

PKG_DIR="$(cfg ENTERPRISE_PACKAGE_DIR)"
DEPLOYMENT="$(cfg ENTERPRISE_DEPLOYMENT)"
PORT="$(cfg ENTERPRISE_PORT)"
PUBLIC_URL="$(cfg ENTERPRISE_PUBLIC_URL)"
if [[ "$PUBLIC_URL" == "auto" ]]; then
  PUBLIC_URL="http://$(detect_primary_ipv4):$PORT"
  log "enterprise.public_url=auto，使用探测到的局域网地址: $PUBLIC_URL"
fi
ADMIN_EMAIL="$(cfg ENTERPRISE_ADMIN_EMAIL)"
ADMIN_NAME="$(cfg ENTERPRISE_ADMIN_DISPLAY_NAME)"
API_KEY_ENV="$(cfg ENTERPRISE_PROVIDER_API_KEY_ENV)"
ADMIN_PW_FILE_CFG="$(cfg ENTERPRISE_ADMIN_PASSWORD_FILE)"
INSTALL_USER="${SUDO_USER:-$(logname 2>/dev/null || true)}"
[[ -n "$INSTALL_USER" && "$INSTALL_USER" != "root" ]] || die "无法确定安装用户（SUDO_USER/logname 为空）"
DEPLOY_ROOT="/home/$INSTALL_USER/deploy/beecodeai-$DEPLOYMENT"
DATA_DIR="$DEPLOY_ROOT/config"
DEPLOY_ENV="$DEPLOY_ROOT/config/deploy.env"

[[ -n "$PKG_DIR" && -d "$PKG_DIR" ]] || die "enterprise.package_dir 不存在: ${PKG_DIR:-未设置}"
[[ -x "$PKG_DIR/install.sh" ]] || die "$PKG_DIR/install.sh 不存在或不可执行"
[[ -n "$PUBLIC_URL" ]] || die "enterprise.public_url 必填"
[[ -n "$ADMIN_EMAIL" ]] || die "enterprise.admin_email 必填"

log "校验离线包 SHA256SUMS"
if is_dry; then
  printf 'DRY-RUN: sha256sum -c SHA256SUMS\n' >&2
else
  if ! ( cd "$PKG_DIR" && sha256sum -c SHA256SUMS >/tmp/provision-sha.log 2>&1 ); then
    tail -20 /tmp/provision-sha.log
    die "离线包校验失败"
  fi
fi

if ! sudo test -f "$DEPLOY_ENV"; then
  log "初始化 $DEPLOY_ENV 并部署企业版 Server"
  if is_dry; then
    printf 'DRY-RUN: write %s (DEPLOYMENT=%s PORT=%s PUBLIC_URL=%s); install.sh\n' "$DEPLOY_ENV" "$DEPLOYMENT" "$PORT" "$PUBLIC_URL" >&2
  else
    ( cd "$PKG_DIR" && sudo ./install.sh --deployment "$DEPLOYMENT" --port "$PORT" --public-url "$PUBLIC_URL" )
  fi
else
  log "Server 已部署，执行无参 install.sh 幂等升级"
  if ! is_dry; then
    ( cd "$PKG_DIR" && sudo ./install.sh --deployment "$DEPLOYMENT" )
  fi
fi

PW_FILE="$DATA_DIR/provision-admin-password.txt"
ADMIN_PW=""
if [[ -n "$ADMIN_PW_FILE_CFG" && -r "$ADMIN_PW_FILE_CFG" ]]; then
  ADMIN_PW="$(cat "$ADMIN_PW_FILE_CFG")"
elif sudo test -f "$PW_FILE"; then
  ADMIN_PW="$(sudo cat "$PW_FILE")"
elif is_dry; then
  ADMIN_PW="dry-run"
  printf 'DRY-RUN: 生成管理员密码到 %s\n' "$PW_FILE" >&2
else
  INITIALIZED=0
  if curl -fsS --max-time 10 -X POST -H 'content-type: application/json' -d '{}' \
      "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null | grep -q '"initialized":true'; then
    INITIALIZED=1
  fi
  if [[ "$INITIALIZED" == "1" ]]; then
    warn "Server 已初始化且未提供管理员密码，跳过 API 预置（如需重跑预置，请配置 enterprise.admin_password_file）"
    exit 0
  fi
  ADMIN_PW="$(openssl rand -base64 24)"
  printf '%s\n' "$ADMIN_PW" | write_root_file "$PW_FILE" 0600
fi

BOOTSTRAP=""
if sudo test -f "$DEPLOY_ENV"; then
  BOOTSTRAP="$(sudo sed -n 's/^BOOTSTRAP_CODE=//p' "$DEPLOY_ENV" | head -1)"
fi
[[ -n "$BOOTSTRAP" ]] || BOOTSTRAP="unused"

if is_dry; then
  printf 'DRY-RUN: 通过 Server API 预置管理员/Computer/Daemon/Provider/Agent\n' >&2
  exit 0
fi

export PROVISION_ADMIN_PW="$ADMIN_PW"
export PROVISION_BOOTSTRAP_CODE="$BOOTSTRAP"

# 用 PUBLIC_URL 而不是 127.0.0.1：public_url=auto 解析为局域网 IPv4 时，install.sh 只绑该 IP
# （实测 docker-proxy 监听 192.0.2.10:9630，127.0.0.1 不通，预设会一直等 health 超时）
python3 "$PROVISION_SCRIPT_DIR/lib/enterprise_preset.py" \
  --base "$PUBLIC_URL" \
  --admin-email "$ADMIN_EMAIL" \
  --admin-name "$ADMIN_NAME" \
  --computer-name "$(hostname)" \
  --provider-name "$(cfg ENTERPRISE_PROVIDER_NAME)" \
  --anthropic-url "$(cfg ENTERPRISE_PROVIDER_ANTHROPIC_URL)" \
  --openai-url "$(cfg ENTERPRISE_PROVIDER_OPENAI_URL)" \
  --api-key-env "$API_KEY_ENV" \
  --agent-name "$(cfg ENTERPRISE_AGENT_NAME)" \
  --agent-runtime "$(cfg ENTERPRISE_AGENT_RUNTIME)" \
  --agent-model "$(cfg ENTERPRISE_AGENT_MODEL)" \
  --agent-model-api "$(cfg ENTERPRISE_AGENT_MODEL_API)"

log "enterprise 完成；管理员密码文件（0600）: $PW_FILE"
