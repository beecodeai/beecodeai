# 本文件由 deploy/provision/generate-engine-install.mjs 生成，不要手改。
# 命令来源：daemon/src/runtime/engine-install-catalog.js。
# shellcheck shell=bash
# shellcheck disable=SC2016,SC2034  # $HOME 故意留到 bash -c 展开；数组由 50-toolchain.sh source 使用
declare -A ENGINE_INSTALL_KIND=(
  [deepseekharness]=npm
  [pi]=npm
  [claude]=npm
  [codex]=npm
  [codebuddy]=npm
  [opencode]=npm
  [goose]=npm
  [kimicode]=script
  [mimocode]=script
  [qwencode]=script
  [antigravity]=script
  [ccusage]=npm
)
declare -A ENGINE_INSTALL_COMMAND=(
  [deepseekharness]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @deepseek-ai/dsh@next'
  [pi]='npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false --registry=https://registry.npmmirror.com --force @earendil-works/pi-coding-agent@latest'
  [claude]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @anthropic-ai/claude-code@latest'
  [codex]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @openai/codex@latest'
  [codebuddy]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @tencent-ai/codebuddy-code@latest'
  [opencode]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @opencode/cli@latest'
  [goose]='npm install --global --prefix "$HOME/.local" --registry=https://mirrors.cloud.tencent.com/npm --dangerously-allow-all-scripts --force @aaif/goose-acp@latest'
  [kimicode]='curl -fsSL --max-time 60 https://code.kimi.com/kimi-code/install.sh | bash'
  [mimocode]='curl -fsSL --max-time 60 https://mimo.xiaomi.com/install | bash'
  [qwencode]='curl -fsSL --max-time 60 https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest'
  [antigravity]='rm -f "$HOME/.local/bin/agy"; curl -fsSL --max-time 60 https://antigravity.google/cli/install.sh | bash'
  [ccusage]='npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force ccusage@20.1.2'
)
declare -A ENGINE_COMMAND=(
  [deepseekharness]='dsh'
  [pi]='pi'
  [claude]='claude'
  [codex]='codex'
  [codebuddy]='codebuddy'
  [opencode]='opencode'
  [goose]='goose'
  [kimicode]='kimi'
  [mimocode]='mimo'
  [qwencode]='qwen'
  [antigravity]='agy'
  [ccusage]='ccusage'
)
