#!/usr/bin/env bash
# BeeCodeAI daemon installer, published at /dl/<buildId>/install.sh.
#
# 在线（Server 托管）:
#   install.sh --server <serverUrl> --build <buildId> --config <配置码>
# 离线（企业离线包内，与本脚本同目录有 metadata.json 和平台包）:
#   install.sh --config <配置码>
#
# 可用参数: --server --build --config --deployment --port --user
set -euo pipefail

usage() {
  cat <<'USAGE'
用法:
  install.sh --config <配置码> [--server <url> --build <buildId>]
             [--deployment <代号>] [--port <端口>] [--user <安装用户>]

不传 --server 时按离线模式读取脚本同目录的 metadata.json 与平台包。
USAGE
}

fail() { echo "艺爪编程 install failed: $*" >&2; exit 1; }

SERVER=""
BUILD=""
CONFIG=""
DEPLOYMENT=""
PORT=""
INSTALL_USER=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server) SERVER=${2:-}; shift 2 ;;
    --build) BUILD=${2:-}; shift 2 ;;
    --config) CONFIG=${2:-}; shift 2 ;;
    --deployment) DEPLOYMENT=${2:-}; shift 2 ;;
    --port) PORT=${2:-}; shift 2 ;;
    --user) INSTALL_USER=${2:-}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数: $1" ;;
  esac
done

# 1. 提权前确定安装用户（A8 口径）。
if [[ -z $INSTALL_USER ]]; then
  if [[ $EUID -eq 0 ]]; then
    INSTALL_USER=${SUDO_USER:-}
  else
    INSTALL_USER=$(id -un)
  fi
fi
if [[ -z $INSTALL_USER || $INSTALL_USER == root ]]; then
  fail '无法确定安装用户；以 root 运行请显式传 --user <非 root 用户>'
fi
id -u "$INSTALL_USER" >/dev/null 2>&1 || fail "安装用户不存在: $INSTALL_USER"

ARGS=()
[[ -z $SERVER ]] || ARGS+=(--server "$SERVER")
[[ -z $BUILD ]] || ARGS+=(--build "$BUILD")
[[ -z $CONFIG ]] || ARGS+=(--config "$CONFIG")
[[ -z $DEPLOYMENT ]] || ARGS+=(--deployment "$DEPLOYMENT")
[[ -z $PORT ]] || ARGS+=(--port "$PORT")
ARGS+=(--user "$INSTALL_USER")

# 2. 按 root > sudo > su 提权，提权后重入本脚本。
# 一行安装的脚本由 curl 下载，没有执行位，必须显式用 bash 执行，不能直接 exec 文件本身。
if [[ $EUID -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo -- bash "$0" "${ARGS[@]}"
  elif command -v su >/dev/null 2>&1; then
    echo '需要 root 权限，请输入 root 密码。' >&2
    exec su -c "$(printf '%q ' bash "$0" "${ARGS[@]}")" root
  else
    fail '需要 root 权限，但系统既没有 sudo 也没有 su'
  fi
fi

# 3. 取 metadata。
if [[ -n $SERVER ]]; then
  if [[ -z $BUILD ]]; then fail '在线模式必须提供 --build <buildId>'; fi
  command -v curl >/dev/null 2>&1 || fail '在线模式需要 curl'
  SERVER_URL=${SERVER%/}
  METADATA_URL="$SERVER_URL/dl/$BUILD/metadata.json"
  METADATA=$(curl -fsSL "$METADATA_URL") || fail "无法下载 $METADATA_URL"
else
  SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
  if [[ ! -f $SCRIPT_DIR/metadata.json ]]; then
    fail "脚本同目录缺少 metadata.json: $SCRIPT_DIR"
  fi
  METADATA=$(cat "$SCRIPT_DIR/metadata.json")
fi

# 4. 选本机 target，取 file/sha256。
case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=macos ;;
  *) fail "不支持的操作系统: $(uname -s)（Windows 请用 install.ps1）" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  arm64|aarch64) ARCH=arm64 ;;
  *) fail "不支持的 CPU 架构: $(uname -m)" ;;
esac
TARGET="$OS-$ARCH"
if [[ -z $BUILD ]]; then
  BUILD=$(printf '%s' "$METADATA" | grep -m1 -o '"buildId": *"[^"]*"' | cut -d'"' -f4)
fi
if [[ -z $BUILD ]]; then fail '无法从 metadata.json 读取 buildId'; fi

TARGET_BLOCK=$(printf '%s' "$METADATA" | awk -v t="$TARGET" '
  index($0, "target") && index($0, t) { found = 1 }
  found { print }
  found && index($0, "}") { exit }
')
if [[ -z $TARGET_BLOCK ]]; then fail "metadata.json 不含 target: $TARGET"; fi
FILE=$(printf '%s' "$TARGET_BLOCK" | grep -m1 -o '"file": *"[^"]*"' | cut -d'"' -f4)
SHA=$(printf '%s' "$TARGET_BLOCK" | grep -m1 -o '"sha256": *"[^"]*"' | cut -d'"' -f4)
if [[ -z $FILE || -z $SHA ]]; then
  fail "metadata.json 的 $TARGET 缺少 file/sha256"
fi

# 5. 下载（或取同目录包）并校验 sha256。
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
ARCHIVE="$TMP/$FILE"
if [[ -n $SERVER ]]; then
  curl -fsSL "$SERVER_URL/dl/$BUILD/$FILE" -o "$ARCHIVE" || fail "无法下载 $FILE"
else
  cp "$SCRIPT_DIR/$FILE" "$ARCHIVE" || fail "同目录缺少 $FILE"
fi
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "$ARCHIVE" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL=$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')
else
  fail '需要 sha256sum 或 shasum 校验制品'
fi
if [[ $ACTUAL != "$SHA" ]]; then fail "$FILE sha256 校验失败"; fi

# 6. 解压并交给发布包内安装器（它负责以安装用户身份执行 daemon install）。
mkdir -p "$TMP/extract"
case "$FILE" in
  *.tar.gz) tar -xzf "$ARCHIVE" -C "$TMP/extract" ;;
  *.zip)
    command -v unzip >/dev/null 2>&1 || fail '解压 zip 需要 unzip'
    unzip -q "$ARCHIVE" -d "$TMP/extract"
    ;;
  *) fail "未知的包格式: $FILE" ;;
esac
[[ -f "$TMP/extract/beecodeai" ]] || fail "解压后缺少 beecodeai"
if [[ $OS == linux || $OS == macos ]]; then
  [[ -f "$TMP/extract/beecodeai-desktop" ]] || fail "$OS 包缺少 host: beecodeai-desktop"
fi
INSTALL_ARGS=()
[[ -z $CONFIG ]] || INSTALL_ARGS+=(--config "$CONFIG")
[[ -z $DEPLOYMENT ]] || INSTALL_ARGS+=(--deployment "$DEPLOYMENT")
[[ -z $PORT ]] || INSTALL_ARGS+=(--port "$PORT")
# 包内不再带 install.sh：直接执行解出的 beecodeai，由它（已 root）完成安装。
SUDO_USER="$INSTALL_USER" "$TMP/extract/beecodeai" daemon install "${INSTALL_ARGS[@]}"
