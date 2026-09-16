#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'BeeCodeAI install failed: %s\n' "$*" >&2; exit 1; }
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SOURCE_BINARY="$SCRIPT_DIR/beecodeai"
[[ -f $SOURCE_BINARY ]] || fail 'beecodeai must be next to install.sh'

# 安装器只做两件事：确保以 root 运行，然后把参数交给发布二进制。
# 部署代号（--deployment，默认取构建代号）、二进制落点、数据根、服务定义
# 全部由 `beecodeai daemon install` 按部署决定（部署自包含，见 docs/deploy-daemon.md）。
case "$(uname -s)" in
  Linux|Darwin)
    if [[ ${EUID} -ne 0 ]]; then
      command -v sudo >/dev/null || fail 'sudo is required'
      exec sudo -- "$0" "$@"
    fi
    # 清掉调用者可能带进来的 BEECODEAI_* 覆盖，安装身份只来自 --deployment/构建代号。
    env -u BEECODEAI_ENV -u BEECODEAI_PORT -u BEECODEAI_DIR \
      "$SOURCE_BINARY" daemon install "$@"
    ;;
  *) fail "unsupported operating system: $(uname -s)" ;;
esac
