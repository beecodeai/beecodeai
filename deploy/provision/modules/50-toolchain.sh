#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

export PATH="$HOME/.local/bin:$PATH"
LOCAL_BIN="$HOME/.local/bin"
LOCAL_LIB="$HOME/.local/lib"

# 有些步骤以 root 运行会以 root 属主创建 admin_user 家目录下的 .cache/.config/.local/share，
# 后续以用户身份运行的 mise/uv/npm 会 permission denied；统一校正属主，保证多模块复跑幂等。
for d in "$HOME/.cache" "$HOME/.config" "$HOME/.local" "$HOME/.local/share"; do
  sudo_run install -d -o "$PROVISION_ADMIN_USER" -g "$PROVISION_ADMIN_USER" "$d"
  sudo_run chown -R "$PROVISION_ADMIN_USER:$PROVISION_ADMIN_USER" "$d"
done
NODE_VERSION="$(cfg TOOLCHAIN_NODE)"
PROXY="$(cfg NETWORK_PROXY)"
CURL_PROXY=()
if [[ -n "$PROXY" ]]; then CURL_PROXY=(-x "$PROXY"); fi
NPM_MIRROR="https://registry.npmmirror.com"
NPMJS="https://registry.npmjs.org"

install_node() {
  local v="$NODE_VERSION"
  if [[ -x "$LOCAL_LIB/node/bin/node" && "$("$LOCAL_LIB/node/bin/node" -v 2>/dev/null)" == "v$v" ]]; then
    log "Node v$v 已安装"
  else
    log "安装 Node v$v"
    if is_dry; then
      printf 'DRY-RUN: 安装 Node v%s\n' "$v" >&2
    else
      local tmp; tmp="$(mktemp -d)"
      curl -fsSL "https://registry.npmmirror.com/-/binary/node/v$v/node-v$v-linux-x64.tar.gz" -o "$tmp/node-v$v-linux-x64.tar.gz"
      curl -fsSL "https://registry.npmmirror.com/-/binary/node/v$v/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
      ( cd "$tmp" && grep -E " node-v$v-linux-x64.tar.gz$" SHASUMS256.txt | sha256sum -c - )
      rm -rf "$LOCAL_LIB/node"
      tar -xzf "$tmp/node-v$v-linux-x64.tar.gz" -C "$LOCAL_LIB"
      mv "$LOCAL_LIB/node-v$v-linux-x64" "$LOCAL_LIB/node"
      rm -rf "$tmp"
    fi
  fi
  mkdir -p "$LOCAL_BIN"
  for b in node npm npx; do
    [[ -e "$LOCAL_BIN/$b" ]] || ln -sf "$LOCAL_LIB/node/bin/$b" "$LOCAL_BIN/$b"
  done
}

github_latest() {
  local repo="$1"
  curl -fsSL "${CURL_PROXY[@]}" --max-time 30 "https://api.github.com/repos/$repo/releases/latest" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])'
}

install_mise() {
  if [[ -x "$LOCAL_BIN/mise" ]]; then
    log "mise 已安装: $("$LOCAL_BIN/mise" --version 2>/dev/null | head -1)"
    return 0
  fi
  log "安装 mise"
  if is_dry; then printf 'DRY-RUN: 安装 mise\n' >&2; return 0; fi
  local ver; ver="$(github_latest jdx/mise)"; ver="${ver#v}"
  curl -fL "${CURL_PROXY[@]}" --max-time 300 -o /tmp/mise \
    "https://github.com/jdx/mise/releases/download/v$ver/mise-v$ver-linux-x64"
  install -m 0755 /tmp/mise "$LOCAL_BIN/mise"
  rm -f /tmp/mise
}

install_mise_tools() {
  local tools; tools="$(cfg TOOLCHAIN_MISE)"
  [[ -n "$tools" ]] || return 0
  export HTTP_PROXY="$PROXY" HTTPS_PROXY="$PROXY" http_proxy="$PROXY" https_proxy="$PROXY"
  for tool in $tools; do
    log "mise use -g $tool"
    if is_dry; then printf 'DRY-RUN: mise use -g %s\n' "$tool" >&2; continue; fi
    "$LOCAL_BIN/mise" use -g "$tool" || warn "mise 安装 $tool 失败"
  done
}

install_npm_runtimes() {
  # npm 12 起默认拦截依赖包的 install 脚本；引擎自己的 postinstall 负责落地本机
  # 原生二进制（claude-code、opencode-ai 被拦后 CLI 直接报错退出），所以显式放行。
  local allow_scripts=(--dangerously-allow-all-scripts)
  for rt in $(cfg TOOLCHAIN_RUNTIMES); do
    local pkg="" reg="$NPM_MIRROR"
    case "$rt" in
      deepseekharness) pkg="@deepseek-ai/dsh@next" ;;
      pi) pkg="@earendil-works/pi-coding-agent" ;;
      claude) pkg="@anthropic-ai/claude-code" ;;
      codex) pkg="@openai/codex" ;;
      codebuddy) pkg="@tencent-ai/codebuddy-code" ;;
      opencode) pkg="opencode-ai" ;;
      goose) pkg="@aaif/goose-acp"; reg="$NPMJS" ;;
      kimicode|mimocode|qwencode) continue ;;
      *) log "跳过未知 runtime: $rt"; continue ;;
    esac
    log "安装 runtime $rt ($pkg)"
    if is_dry; then printf 'DRY-RUN: npm install -g %s\n' "$pkg" >&2; continue; fi
    if npm install --global --prefix "$HOME/.local" --registry="$reg" --force "${allow_scripts[@]}" "$pkg" >/dev/null 2>&1; then
      log "  $rt 完成"
    else
      warn "  $rt 安装失败"
    fi
  done
  if is_true "$(cfg TOOLCHAIN_CCUSAGE)" && ! command -v ccusage >/dev/null 2>&1; then
    log "安装 ccusage"
    if ! is_dry; then npm install --global --prefix "$HOME/.local" --registry="$NPM_MIRROR" --force "${allow_scripts[@]}" ccusage >/dev/null 2>&1 || warn "ccusage 安装失败"; fi
  fi
}

install_curl_runtimes() {
  for rt in $(cfg TOOLCHAIN_RUNTIMES); do
    case "$rt" in
      mimocode)
        command -v mimo >/dev/null 2>&1 && continue
        log "安装 MiMo Code"
        if is_dry; then printf 'DRY-RUN: 安装 mimo\n' >&2; else curl -fsSL --max-time 60 https://mimo.xiaomi.com/install | bash >/dev/null 2>&1 || warn "mimo 安装失败"; fi
        ;;
      kimicode)
        command -v kimi >/dev/null 2>&1 && continue
        log "安装 Kimi Code"
        if is_dry; then printf 'DRY-RUN: 安装 kimi\n' >&2; else curl -fsSL --max-time 60 https://code.kimi.com/kimi-code/install.sh | bash >/dev/null 2>&1 || warn "kimi 安装失败"; fi
        ;;
      qwencode)
        command -v qwen >/dev/null 2>&1 && continue
        log "安装 Qwen Code"
        if is_dry; then printf 'DRY-RUN: 安装 qwen\n' >&2; else curl -fsSL --max-time 60 https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest >/dev/null 2>&1 || warn "qwen 安装失败"; fi
        ;;
    esac
  done
}

install_uv() {
  if [[ -x "$LOCAL_BIN/uv" ]]; then log "uv 已安装: $("$LOCAL_BIN/uv" --version 2>/dev/null)"; return 0; fi
  log "安装 uv"
  if is_dry; then printf 'DRY-RUN: 安装 uv\n' >&2; return 0; fi
  local ver; ver="$(github_latest astral-sh/uv)"
  local tmp; tmp="$(mktemp -d)"
  curl -fL "${CURL_PROXY[@]}" --max-time 300 -o "$tmp/uv.tar.gz" \
    "https://github.com/astral-sh/uv/releases/download/$ver/uv-x86_64-unknown-linux-gnu.tar.gz"
  tar -xzf "$tmp/uv.tar.gz" -C "$tmp"
  install -m 0755 "$tmp/uv-x86_64-unknown-linux-gnu/uv" "$LOCAL_BIN/uv"
  install -m 0755 "$tmp/uv-x86_64-unknown-linux-gnu/uvx" "$LOCAL_BIN/uvx"
  rm -rf "$tmp"
}

install_uv_tools() {
  local tools; tools="$(cfg TOOLCHAIN_UV_TOOLS)"
  [[ -n "$tools" ]] || return 0
  export HTTP_PROXY="$PROXY" HTTPS_PROXY="$PROXY" http_proxy="$PROXY" https_proxy="$PROXY"
  for tool in $tools; do
    log "uv tool install $tool"
    if is_dry; then printf 'DRY-RUN: uv tool install %s\n' "$tool" >&2; continue; fi
    "$LOCAL_BIN/uv" tool install "$tool" >/dev/null 2>&1 || warn "uv tool $tool 安装失败"
  done
}

install_starship() {
  if [[ -x "$LOCAL_BIN/starship" ]]; then log "starship 已安装"; return 0; fi
  log "安装 starship"
  if is_dry; then printf 'DRY-RUN: 安装 starship\n' >&2; return 0; fi
  local tmp; tmp="$(mktemp -d)"
  curl -fL "${CURL_PROXY[@]}" --max-time 120 -o "$tmp/starship.tar.gz" \
    https://github.com/starship/starship/releases/download/v1.26.0/starship-x86_64-unknown-linux-gnu.tar.gz
  tar -xzf "$tmp/starship.tar.gz" -C "$tmp"
  install -m 0755 "$tmp/starship" "$LOCAL_BIN/starship"
  rm -rf "$tmp"
}

install_shell_config() {
  is_true "$(cfg TOOLCHAIN_SHELL)" || { log "toolchain.shell=false，跳过"; return 0; }
  mkdir -p "$HOME/.config"
  if [[ ! -f "$HOME/.config/starship.toml" ]]; then
    write_user_file "$HOME/.config/starship.toml" 0644 <<'STAR'
"$schema" = 'https://starship.rs/config-schema.json'

format = """$username@$hostname \
$directory\
$git_branch\
$git_status\
$nodejs\
$python\
$character"""

[username]
show_always = true
format = "($style)[$user]($style)"
style_user = "green"
style_root = "red"

[hostname]
format = "($style)[$hostname]($style)"
style = "green"

[directory]
style = "blue"
truncation_length = 100

[character]
success_symbol = "[❯](purple)"
error_symbol = "[❯](red)"

[git_branch]
format = "git:[($branch)]($style)"
style = "bold yellow"
STAR
  fi
  if [[ ! -f "$HOME/.tmux.conf" ]]; then
    write_user_file "$HOME/.tmux.conf" 0644 <<'TMUX'
set -g mouse on
set -g base-index 1
setw -g pane-base-index 1
set -g default-terminal "screen-256color"
TMUX
  fi
  if ! grep -q '>>> beecodeai provision >>>' "$HOME/.bashrc" 2>/dev/null; then
    log "追加 shell 配置到 ~/.bashrc"
    if is_dry; then
      printf 'DRY-RUN: 更新 ~/.bashrc\n' >&2
    else
      cat >> "$HOME/.bashrc" <<'BASHRC'

# >>> beecodeai provision >>>
export PATH="$HOME/.local/bin:$HOME/opt/jadx/bin:$HOME/opt/flutter/bin:$HOME/opt/android-sdk/platform-tools:$HOME/opt/android-sdk/emulator:$PATH"
for d in "$HOME"/opt/android-sdk/cmdline-tools/*/bin; do [ -d "$d" ] && export PATH="$d:$PATH"; done
export ANDROID_HOME="$HOME/opt/android-sdk"
export ANDROID_SDK_ROOT="$HOME/opt/android-sdk"
export PATH="$HOME/.local/share/mise/shims:$PATH"
if command -v mise >/dev/null 2>&1; then eval "$(mise activate bash)"; fi
if command -v starship >/dev/null 2>&1; then eval "$(starship init bash)"; fi
# <<< beecodeai provision <<<
BASHRC
    fi
  fi
}

install_android_flutter() {
  is_true "$(cfg TOOLCHAIN_ANDROID_FLUTTER)" || { log "toolchain.android_flutter=false，跳过"; return 0; }
  log "安装 Android SDK / Flutter（体积较大）"
  if is_dry; then printf 'DRY-RUN: 安装 Android SDK/Flutter\n' >&2; return 0; fi
  apt_install openjdk-21-jdk unzip
  local sdk="$HOME/opt/android-sdk"
  local tools_dir="$sdk/cmdline-tools/latest"
  if [[ ! -x "$tools_dir/bin/sdkmanager" ]]; then
    local tmp; tmp="$(mktemp -d)"
    curl -fL "${CURL_PROXY[@]}" --max-time 300 -o "$tmp/cmdline.zip" \
      https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
    unzip -q -o "$tmp/cmdline.zip" -d "$tmp"
    mkdir -p "$(dirname "$tools_dir")"
    rm -rf "$tools_dir"
    mv "$tmp/cmdline-tools" "$tools_dir"
    rm -rf "$tmp"
  fi
  export ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk"
  export JAVA_HOME="/usr/lib/jvm/java-21-openjdk-amd64"
  yes | "$tools_dir/bin/sdkmanager" --sdk_root="$sdk" --licenses >/dev/null 2>&1 || true
  "$tools_dir/bin/sdkmanager" --sdk_root="$sdk" "platform-tools" "platforms;android-35" "build-tools;35.0.0" >/dev/null 2>&1 || warn "sdkmanager 安装组件失败"
  if [[ ! -d "$HOME/opt/flutter" ]]; then
    git clone --depth 1 -b stable https://github.com/flutter/flutter.git "$HOME/opt/flutter"
  fi
  if [[ ! -d "$HOME/opt/jadx" ]]; then
    local tmp; tmp="$(mktemp -d)"
    curl -fL "${CURL_PROXY[@]}" --max-time 180 -o "$tmp/jadx.zip" \
      https://github.com/skylot/jadx/releases/download/v1.5.6/jadx-1.5.6.zip
    mkdir -p "$HOME/opt/jadx"
    unzip -q -o "$tmp/jadx.zip" -d "$HOME/opt/jadx"
    rm -rf "$tmp"
  fi
}

mkdir -p "$LOCAL_BIN" "$LOCAL_LIB"
install_node
install_mise
install_mise_tools
install_npm_runtimes
install_curl_runtimes
install_uv
install_uv_tools
install_starship
install_shell_config
install_android_flutter

log "toolchain 完成"
