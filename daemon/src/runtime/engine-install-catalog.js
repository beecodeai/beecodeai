// @ts-check
/**
 * 引擎安装与版本查询的唯一来源。
 *
 * 新增引擎的安装/版本事实、升级默认版本、改安装命令/包名/registry，只改这个文件
 * （引擎枚举、adapter 等仍按各自边界维护）：
 * - tool-installer 从这里生成安装命令、查询 latest；
 * - managed-runtime-manifest 从这里取 remediation；
 * - deploy/provision 的 shell 安装命令由 generate-engine-install.mjs 生成；
 * - 测试从这里取期望值，逐字锁定在 engine-install-catalog.test.ts。
 *
 * 不要在这里加 sha256 校验：安全模型是信任 HTTPS + 官方源（见 tea-artifact.ts）。
 */
const NPM_REGISTRY = 'https://registry.npmmirror.com'
/**
 * Goose 的 npm 适配器和平台二进制必须来自同一个 registry；npmmirror 的平台包
 * 只同步到 1.60.1（1.61.1 缺失，装出来没有可执行文件），腾讯云 npm 有全套。
 */
const GOOSE_REGISTRY = 'https://mirrors.cloud.tencent.com/npm'
/**
 * npm 12 起默认拦截依赖包的 install 脚本；引擎自己的 postinstall 负责把本机原生二进制
 * 落地（@anthropic-ai/claude-code、@opencode/cli 被拦后 CLI 直接报错退出），所以引擎安装
 * 显式放行全部脚本，行为与 npm 11 一致。
 *
 * 不要顺手删掉这个 flag：删了装出来的引擎 --version 会直接失败。
 */
const ALLOW_ALL_SCRIPTS = '--dangerously-allow-all-scripts'
const KIMI_LATEST_URL = 'https://code.kimi.com/kimi-code/latest'
const MIMO_INSTALLER_URL = 'https://mimo.xiaomi.com/install'
const ANTIGRAVITY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh'
const ANTIGRAVITY_WINDOWS_INSTALLER_URL = 'https://antigravity.google/cli/install.ps1'
const ANTIGRAVITY_MANIFEST_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{platform}.json'

/** 只接受 semver、latest、next；版本会被拼进 shell 命令，不能放任意字符串。 */
const VERSION_PATTERN = /^(?:latest|next|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** @typedef {{ default: string, replaceable: boolean }} InstallVersion */
/** @typedef {{ kind: 'npm', package: string, registry: string, tag?: string, pinnedVersion?: string }} NpmLatestSource */
/** @typedef {{ kind: 'text', url: string, extract: 'semver' | 'mimo-base' }} TextLatestSource */
/** @typedef {{ kind: 'manifest', urlTemplate: string }} ManifestLatestSource */
/** @typedef {NpmLatestSource | TextLatestSource | ManifestLatestSource} LatestSource */

/**
 * @typedef {{
 *   kind: 'npm',
 *   package: string,
 *   registry: string,
 *   version: InstallVersion,
 *   posixArgs: string,
 *   windowsArgs: string,
 *   remediation?: string,
 *   command?: string,
 *   latest?: LatestSource,
 * }} NpmInstallEntry
 * @typedef {{
 *   kind: 'script',
 *   command: string,
 *   posix: string,
 *   windows: string,
 *   remediation?: string,
 *   latest?: LatestSource,
 * }} ScriptInstallEntry
 * @typedef {NpmInstallEntry | ScriptInstallEntry} InstallEntry
 */

/** @type {Readonly<Record<string, InstallEntry>>} */
export const ENGINE_INSTALL_CATALOG = Object.freeze({
  deepseekharness: {
    kind: 'npm',
    package: '@deepseek-ai/dsh',
    registry: NPM_REGISTRY,
    version: { default: 'next', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    remediation: 'Install DeepSeek Harness from the BeeCodeAI Runtime installer',
  },
  pi: {
    // pi 的依赖脚本非必需，保持 --ignore-scripts，不要改成放行全部脚本。
    kind: 'npm',
    package: '@earendil-works/pi-coding-agent',
    registry: NPM_REGISTRY,
    version: { default: 'latest', replaceable: true },
    posixArgs:
      '--ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false --registry={registry}',
    windowsArgs: '--registry={registry}',
    remediation: 'Install Pi from the BeeCodeAI Runtime installer',
  },
  claude: {
    kind: 'npm',
    package: '@anthropic-ai/claude-code',
    registry: NPM_REGISTRY,
    version: { default: 'latest', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    remediation: 'Install Claude Code and sign in',
  },
  codex: {
    kind: 'npm',
    package: '@openai/codex',
    registry: NPM_REGISTRY,
    version: { default: 'latest', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    remediation: 'Install Codex CLI and sign in',
  },
  codebuddy: {
    kind: 'npm',
    package: '@tencent-ai/codebuddy-code',
    registry: NPM_REGISTRY,
    // CLI 跟随 npm latest 独立升级，不再绑定 SDK 自带的 cli/ 版本。
    version: { default: 'latest', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    remediation: 'Install CodeBuddy Code and sign in',
  },
  opencode: {
    kind: 'npm',
    package: '@opencode/cli',
    registry: NPM_REGISTRY,
    version: { default: 'latest', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    // 产品安装按钮走 npm 装官方 v2 CLI（@opencode/cli），不抄另一条安装路径。
    remediation: 'Install OpenCode from the BeeCodeAI Runtime installer',
  },
  goose: {
    kind: 'npm',
    package: '@aaif/goose-acp',
    registry: GOOSE_REGISTRY,
    version: { default: 'latest', replaceable: true },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    remediation: 'Install Goose from the BeeCodeAI Runtime installer',
  },
  kimicode: {
    kind: 'script',
    command: 'kimi',
    posix: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    windows:
      "$script=Join-Path $env:TEMP 'kimi-code-install.ps1'; Invoke-WebRequest https://code.kimi.com/kimi-code/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    latest: { kind: 'text', url: KIMI_LATEST_URL, extract: 'semver' },
  },
  mimocode: {
    kind: 'script',
    command: 'mimo',
    posix: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
    windows:
      "$script=Join-Path $env:TEMP 'mimo-install.ps1'; Invoke-WebRequest https://mimo.xiaomi.com/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    latest: { kind: 'text', url: MIMO_INSTALLER_URL, extract: 'mimo-base' },
  },
  qwencode: {
    kind: 'script',
    command: 'qwen',
    posix:
      'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest',
    windows:
      "$script=Join-Path $env:TEMP 'qwen-install.ps1'; Invoke-WebRequest https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    remediation: 'Install Qwen Code and sign in',
    // 版本不是从 curl 脚本读的：运行页的「有没有新版本」仍来自这个 npm 包。
    latest: {
      kind: 'npm',
      package: '@qwen-code/qwen-code',
      registry: NPM_REGISTRY,
      tag: 'latest',
    },
  },
  antigravity: {
    kind: 'script',
    command: 'agy',
    // 官方安装脚本检测到目标已存在会 exit 0 不升级；产品升级 = 先移除产品路径旧二进制再重跑脚本。
    posix: `rm -f "$HOME/.local/bin/agy"; curl -fsSL ${ANTIGRAVITY_INSTALLER_URL} | bash`,
    windows: `$script=Join-Path $env:TEMP 'antigravity-cli-install.ps1'; Invoke-WebRequest ${ANTIGRAVITY_WINDOWS_INSTALLER_URL} -OutFile $script; Remove-Item (Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe') -Force -ErrorAction SilentlyContinue; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }`,
    remediation: 'Install Google Antigravity from the BeeCodeAI Runtime installer',
    latest: { kind: 'manifest', urlTemplate: ANTIGRAVITY_MANIFEST_URL },
  },
  ccusage: {
    // 报表解析契约按 20.1.2 验证：pi 的 modelBreakdowns 等 JSON 字段依赖该版本。
    // 桌面安装与手机内置都钉 20.1.2，升级时同时改这里和 Android 清单里的归档名（ccusage-linux-arm64-<版本>.tgz），
    // 构建会断言两者一致。
    kind: 'npm',
    package: 'ccusage',
    registry: NPM_REGISTRY,
    version: { default: '20.1.2', replaceable: false },
    posixArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    windowsArgs: `--registry={registry} ${ALLOW_ALL_SCRIPTS}`,
    command: 'ccusage',
  },
})

/** @param {string} version */
function assertVersion(version) {
  if (!VERSION_PATTERN.test(version)) throw new Error(`安装版本非法: ${version}`)
}

/**
 * @param {string} toolId
 * @returns {InstallEntry | undefined}
 */
function entryFor(toolId) {
  return Object.hasOwn(ENGINE_INSTALL_CATALOG, toolId) ? ENGINE_INSTALL_CATALOG[toolId] : undefined
}

/**
 * 该引擎能否接受指定版本。
 *
 * Windows 的 DSH 走官方桌面安装包，不走 npm 命令；传版本会被忽略，所以明确拒绝。
 * 脚本式安装没有版本参数；其余 npm 引擎可以替换。
 *
 * @param {string} toolId
 * @param {NodeJS.Platform} platform
 */
export function supportsInstallVersion(toolId, platform) {
  const entry = entryFor(toolId)
  if (!entry || entry.kind === 'script' || !entry.version.replaceable) return false
  if (toolId === 'deepseekharness' && platform === 'win32') return false
  return true
}

/**
 * @param {string} toolId
 * @returns {LatestSource | undefined}
 */
export function latestSourceFor(toolId) {
  const entry = entryFor(toolId)
  if (!entry) return undefined
  if (entry.latest) return entry.latest
  if (entry.kind === 'script') return undefined
  const pinned =
    !entry.version.replaceable &&
    entry.version.default !== 'latest' &&
    entry.version.default !== 'next'
  return {
    kind: 'npm',
    package: entry.package,
    registry: entry.registry,
    tag: entry.version.default,
    ...(pinned ? { pinnedVersion: entry.version.default } : {}),
  }
}

/**
 * @param {NodeJS.Platform} platform
 * @param {string} toolId
 * @param {string} [version]
 */
export function installCommandFor(platform, toolId, version) {
  const entry = entryFor(toolId)
  if (!entry) throw new Error(`未知引擎: ${toolId}`)
  if (entry.kind === 'script') {
    if (version !== undefined) throw new Error(`${toolId} 不支持指定版本`)
    return platform === 'win32' ? entry.windows : entry.posix
  }
  if (version !== undefined && !supportsInstallVersion(toolId, platform)) {
    throw new Error(`${toolId} 不支持指定版本`)
  }
  const target = version ?? entry.version.default
  assertVersion(target)
  const args = (platform === 'win32' ? entry.windowsArgs : entry.posixArgs).replaceAll(
    '{registry}',
    entry.registry,
  )
  const prefix =
    platform === 'win32'
      ? 'npm install -g --prefix "$env:USERPROFILE\\.local"'
      : 'npm install --global --prefix "$HOME/.local"'
  return `${prefix} ${args} --force ${entry.package}@${target}`
}

/**
 * 失败后的补救提示。npm 引擎优先用人话；脚本引擎没有单独文案时给安装命令。
 * @param {string} toolId
 */
export function remediationFor(toolId) {
  const entry = entryFor(toolId)
  if (!entry) return undefined
  if (entry.remediation) return entry.remediation
  return entry.kind === 'script' ? entry.posix : undefined
}
