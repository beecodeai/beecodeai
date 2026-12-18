import { describe, expect, it } from 'vitest'
import {
  installCommandFor,
  latestSourceFor,
  remediationFor,
  supportsInstallVersion,
} from '../../src/runtime/engine-install-catalog'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'

/**
 * 唯一逐字锁定安装命令的地方。
 *
 * 其它测试用 installCommandFor() 取期望值，避免把同一串命令再抄一份；改这里的
 * 字符串意味着同时改了产品安装命令，必须是有意的行为变更。
 */
const POSIX_COMMANDS = {
  deepseekharness:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @deepseek-ai/dsh@next',
  pi: 'npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false --registry=https://registry.npmmirror.com --force @earendil-works/pi-coding-agent@latest',
  claude:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @anthropic-ai/claude-code@latest',
  codex:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @openai/codex@latest',
  codebuddy:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @tencent-ai/codebuddy-code@latest',
  opencode:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @opencode/cli@latest',
  goose:
    'npm install --global --prefix "$HOME/.local" --registry=https://mirrors.cloud.tencent.com/npm --dangerously-allow-all-scripts --force @aaif/goose-acp@latest',
  kimicode: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  mimocode: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
  qwencode:
    'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest',
  antigravity:
    'rm -f "$HOME/.local/bin/agy"; curl -fsSL https://antigravity.google/cli/install.sh | bash',
  ccusage:
    'npm install --global --prefix "$HOME/.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force ccusage@20.1.2',
} as const

const WINDOWS_COMMANDS = {
  deepseekharness:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @deepseek-ai/dsh@next',
  pi: 'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --force @earendil-works/pi-coding-agent@latest',
  claude:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @anthropic-ai/claude-code@latest',
  codex:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @openai/codex@latest',
  codebuddy:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @tencent-ai/codebuddy-code@latest',
  opencode:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force @opencode/cli@latest',
  goose:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://mirrors.cloud.tencent.com/npm --dangerously-allow-all-scripts --force @aaif/goose-acp@latest',
  kimicode:
    "$script=Join-Path $env:TEMP 'kimi-code-install.ps1'; Invoke-WebRequest https://code.kimi.com/kimi-code/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  mimocode:
    "$script=Join-Path $env:TEMP 'mimo-install.ps1'; Invoke-WebRequest https://mimo.xiaomi.com/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  qwencode:
    "$script=Join-Path $env:TEMP 'qwen-install.ps1'; Invoke-WebRequest https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  antigravity:
    "$script=Join-Path $env:TEMP 'antigravity-cli-install.ps1'; Invoke-WebRequest https://antigravity.google/cli/install.ps1 -OutFile $script; Remove-Item (Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe') -Force -ErrorAction SilentlyContinue; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  ccusage:
    'npm install -g --prefix "$env:USERPROFILE\\.local" --registry=https://registry.npmmirror.com --dangerously-allow-all-scripts --force ccusage@20.1.2',
} as const

const TOOL_IDS = Object.keys(POSIX_COMMANDS) as Array<keyof typeof POSIX_COMMANDS>

describe('engine install catalog', () => {
  it('covers every managed runtime and ccusage', () => {
    expect(TOOL_IDS).toEqual([...MANAGED_RUNTIME_TYPES, 'ccusage'])
  })

  it('answers both how to install and where the latest version comes from', () => {
    for (const toolId of TOOL_IDS) {
      expect(installCommandFor('linux', toolId)).toBeTruthy()
      expect(latestSourceFor(toolId)).toBeDefined()
    }
  })

  it.each(TOOL_IDS)('renders the exact POSIX and Windows command for %s', (toolId) => {
    expect(installCommandFor('linux', toolId)).toBe(POSIX_COMMANDS[toolId])
    expect(installCommandFor('darwin', toolId)).toBe(POSIX_COMMANDS[toolId])
    expect(installCommandFor('win32', toolId)).toBe(WINDOWS_COMMANDS[toolId])
  })

  it('keeps the default version when none is requested', () => {
    expect(installCommandFor('linux', 'claude')).toContain('@anthropic-ai/claude-code@latest')
    expect(installCommandFor('linux', 'deepseekharness')).toContain('@deepseek-ai/dsh@next')
    expect(installCommandFor('linux', 'codebuddy')).toContain('@tencent-ai/codebuddy-code@latest')
  })

  it('replaces the version for replaceable npm engines on both platforms', () => {
    expect(installCommandFor('linux', 'claude', '1.2.3')).toBe(
      POSIX_COMMANDS.claude.replace('@latest', '@1.2.3'),
    )
    expect(installCommandFor('win32', 'codex', '1.2.3')).toBe(
      WINDOWS_COMMANDS.codex.replace('@latest', '@1.2.3'),
    )
    expect(installCommandFor('linux', 'deepseekharness', '0.9.4')).toContain(
      '@deepseek-ai/dsh@0.9.4',
    )
    expect(installCommandFor('linux', 'codebuddy', '2.185.0')).toContain(
      '@tencent-ai/codebuddy-code@2.185.0',
    )
  })

  it('rejects versions for engines that cannot honor them', () => {
    for (const toolId of ['kimicode', 'mimocode', 'qwencode', 'antigravity'] as const) {
      expect(() => installCommandFor('linux', toolId, '1.2.3')).toThrow()
    }
    // Windows 的 DSH 走官方桌面安装包，不走 npm 命令；传版本必须明确拒绝。
    expect(() => installCommandFor('win32', 'deepseekharness', '1.2.3')).toThrow()
    expect(supportsInstallVersion('deepseekharness', 'win32')).toBe(false)
    expect(supportsInstallVersion('deepseekharness', 'linux')).toBe(true)
    expect(supportsInstallVersion('codebuddy', 'linux')).toBe(true)
    expect(supportsInstallVersion('qwencode', 'linux')).toBe(false)
  })

  it('rejects invalid version strings before they reach a shell', () => {
    expect(() => installCommandFor('linux', 'claude', '1.2.3; rm -rf /')).toThrow()
    expect(() => installCommandFor('linux', 'claude', '')).toThrow()
  })

  it('keeps qwencode latest detection on its npm package', () => {
    expect(latestSourceFor('qwencode')).toEqual({
      kind: 'npm',
      package: '@qwen-code/qwen-code',
      registry: 'https://registry.npmmirror.com',
      tag: 'latest',
    })
  })

  it('marks tag and text latest sources', () => {
    expect(latestSourceFor('codebuddy')).toEqual({
      kind: 'npm',
      package: '@tencent-ai/codebuddy-code',
      registry: 'https://registry.npmmirror.com',
      tag: 'latest',
    })
    expect(latestSourceFor('deepseekharness')).toMatchObject({ kind: 'npm', tag: 'next' })
    expect(latestSourceFor('kimicode')).toEqual({
      kind: 'text',
      url: 'https://code.kimi.com/kimi-code/latest',
      extract: 'semver',
    })
    expect(latestSourceFor('mimocode')).toMatchObject({ kind: 'text', extract: 'mimo-base' })
    expect(latestSourceFor('antigravity')).toEqual({
      kind: 'manifest',
      urlTemplate:
        'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{platform}.json',
    })
  })

  it('pins ccusage to the verified 20.1.2 on every platform', () => {
    expect(installCommandFor('linux', 'ccusage')).toContain('ccusage@20.1.2')
    expect(installCommandFor('darwin', 'ccusage')).toContain('ccusage@20.1.2')
    expect(installCommandFor('win32', 'ccusage')).toContain('ccusage@20.1.2')
    expect(latestSourceFor('ccusage')).toEqual({
      kind: 'npm',
      package: 'ccusage',
      registry: 'https://registry.npmmirror.com',
      tag: '20.1.2',
      pinnedVersion: '20.1.2',
    })
    expect(supportsInstallVersion('ccusage', 'linux')).toBe(false)
    expect(() => installCommandFor('linux', 'ccusage', '20.0.0')).toThrow()
  })

  it('uses the actual install path for remediation', () => {
    expect(remediationFor('opencode')).toBe('Install OpenCode from the BeeCodeAI Runtime installer')
    expect(remediationFor('goose')).toBe('Install Goose from the BeeCodeAI Runtime installer')
    expect(remediationFor('kimicode')).toBe(POSIX_COMMANDS.kimicode)
    expect(remediationFor('mimocode')).toBe(POSIX_COMMANDS.mimocode)
    expect(remediationFor('qwencode')).toBe('Install Qwen Code and sign in')
  })
})
