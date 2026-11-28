import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { installCommandFor } from '../../src/runtime/engine-install-catalog'
import { LoginShellCommandError } from '../../src/services/login-shell'
import {
  NODE_VERSION,
  nodeInstallCommand,
  ToolInstaller,
  type ToolInstallerDependencies,
} from '../../src/services/tool-installer'

function makeDesktopFixture(version = '0.2.1-rc.3'): string {
  const localAppData = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
  const dir = join(localAppData, 'Programs', 'DeepSeek Harness')
  mkdirSync(join(dir, 'resources', 'runtime', 'primary-runtime'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'app.asar'), '')
  writeFileSync(join(dir, 'DeepSeek Harness.exe'), '')
  writeFileSync(
    join(dir, 'resources', 'runtime', 'primary-runtime', 'runtime.json'),
    JSON.stringify({ desktopVersion: version }),
  )
  return localAppData
}

function makeMacDesktopFixture(version = '0.2.1-rc.3'): string {
  const appDir = mkdtempSync(join(tmpdir(), 'dsh-mac-desktop-'))
  mkdirSync(join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime'), {
    recursive: true,
  })
  mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(appDir, 'Contents', 'Resources', 'app.asar'), '')
  writeFileSync(join(appDir, 'Contents', 'MacOS', 'DeepSeek Harness'), '')
  writeFileSync(
    join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'runtime.json'),
    JSON.stringify({ desktopVersion: version, platform: 'darwin', arch: 'arm64' }),
  )
  return appDir
}

function createDependencies(
  overrides: Partial<ToolInstallerDependencies> = {},
): ToolInstallerDependencies {
  const versions = new Map<string, string | undefined>([
    ['node', 'v24.0.0'],
    ['npm', '11.0.0'],
  ])
  return {
    platform: 'linux',
    arch: 'x64',
    run: vi.fn(async (command: string) => {
      if (command.includes('@tencent-ai/codebuddy-code')) versions.set('codebuddy', '2.1.0')
      if (command.includes('ccusage@')) versions.set('ccusage', '20.1.2')
      if (command.includes('@anthropic-ai/claude-code')) versions.set('claude', '2.1.0')
      if (command.includes('@openai/codex')) versions.set('codex', '0.160.0')
      if (command.includes('opencode-ai')) versions.set('opencode', '1.18.34')
      if (command.includes('@aaif/goose-acp')) versions.set('goose', '1.53.0')
      if (command.includes('@deepseek-ai/dsh')) versions.set('dsh', '0.2.0')
      if (command.includes('@earendil-works/pi-coding-agent')) versions.set('pi', '1.0.2')
      if (command.includes('code.kimi.com')) versions.set('kimi', '2.1.1')
      if (command.includes('/-/binary/node/')) {
        versions.set('node', 'v24.21.0')
        versions.set('npm', '11.0.0')
      }
    }),
    runCapture: vi.fn(async () => '1.0.0'),
    fetchText: vi.fn(async () => ''),
    fetchJson: vi.fn(async () => ({ version: '1.0.0' })),
    getEnvironment: vi.fn(async () => ({ PATH: '/usr/bin' })),
    clearEnvironment: vi.fn(),
    resolveVersion: vi.fn(async (command: string) => versions.get(command)),
    ...overrides,
  }
}

async function waitForInstall(
  installer: ToolInstaller,
  toolId: 'claude' | 'codebuddy' | 'kimicode' | 'deepseekharness' | 'ccusage' | 'pi',
): Promise<void> {
  await vi.waitFor(() => expect(installer.getState(toolId).installing).toBe(false))
}

describe('ToolInstaller', () => {
  it('returns immediately and verifies the installed executable version', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    expect(installer.install('claude')).toMatchObject({ installing: true })
    await waitForInstall(installer, 'claude')

    expect(installer.getState('claude')).toEqual({ installing: false })
    expect(dependencies.clearEnvironment).toHaveBeenCalled()
    expect(dependencies.resolveVersion).toHaveBeenCalledWith('claude', { PATH: '/usr/bin' })
  })

  it('accepts multiple tools into one serial queue and runs them in order', async () => {
    const started: string[] = []
    const resolvers: Array<() => void> = []
    const dependencies = createDependencies({
      run: vi.fn((_command: string, _env: Readonly<Record<string, string>>, label: string) => {
        started.push(label)
        return new Promise<void>((resolve) => resolvers.push(resolve))
      }),
    })
    const installer = new ToolInstaller(dependencies)

    // 同一工具重复触发幂等；第二个工具进入队列而不是被 ToolBusy 拒绝。
    expect(installer.install('claude')).toMatchObject({ installing: true })
    expect(installer.install('claude')).toMatchObject({ installing: true })
    expect(installer.install('codebuddy')).toMatchObject({ installing: true, phase: 'queued' })

    await vi.waitFor(() => expect(started).toEqual(['claude install']))
    expect(installer.getState('codebuddy').phase).toBe('queued')

    resolvers.shift()?.()
    await vi.waitFor(() => expect(started).toEqual(['claude install', 'codebuddy install']))
    resolvers.shift()?.()
    await waitForInstall(installer, 'claude')
    await waitForInstall(installer, 'codebuddy')
  })

  it('installs Node from the pinned npmmirror dist before an npm tool when Node is missing', async () => {
    let nodeInstalled = false
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node' || command === 'npm') return nodeInstalled ? 'v24.21.0' : undefined
        return command === 'codebuddy' ? '2.1.0' : undefined
      }),
      run: vi.fn(async (command) => {
        if (command.includes('/-/binary/node/')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('codebuddy')
    await waitForInstall(installer, 'codebuddy')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(`registry.npmmirror.com/-/binary/node/v${NODE_VERSION}`),
      expect.any(Object),
      'Node.js install',
      expect.any(Function),
    )
    expect(vi.mocked(dependencies.run).mock.calls[0]?.[0]).toContain('"$HOME/.local/bin"')
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      installCommandFor('linux', 'codebuddy'),
      expect.any(Object),
      'codebuddy install',
      expect.any(Function),
    )
  })

  it('does not replace an existing Node installation', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('codebuddy')
    await waitForInstall(installer, 'codebuddy')

    expect(dependencies.run).toHaveBeenCalledTimes(1)
    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'codebuddy'),
      expect.any(Object),
      'codebuddy install',
      expect.any(Function),
    )
  })

  it('installs a requested version and keeps it through the queue', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('claude', { version: '1.2.3' })
    await waitForInstall(installer, 'claude')

    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'claude', '1.2.3'),
      expect.any(Object),
      'claude install',
      expect.any(Function),
    )
  })

  it('rejects a version for engines that cannot honor it', () => {
    const installer = new ToolInstaller(createDependencies())
    for (const toolId of ['kimicode', 'mimocode', 'qwencode'] as const) {
      expect(() => installer.install(toolId, { version: '1.2.3' })).toThrowError(
        expect.objectContaining({ code: 'InvalidParams' }),
      )
    }

    const windows = new ToolInstaller(createDependencies({ platform: 'win32', arch: 'x64' }))
    expect(() => windows.install('deepseekharness', { version: '1.2.3' })).toThrowError(
      expect.objectContaining({ code: 'InvalidParams' }),
    )
  })

  it('rejects an invalid version before queueing', () => {
    const installer = new ToolInstaller(createDependencies())
    expect(() => installer.install('claude', { version: '1.2.3; rm -rf /' })).toThrowError(
      expect.objectContaining({ code: 'InvalidParams' }),
    )
    expect(installer.getState('claude')).toEqual({ installing: false })
  })

  it('reports command success without a discoverable executable as an install error', async () => {
    const dependencies = createDependencies({ resolveVersion: vi.fn(async () => undefined) })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')

    expect(installer.getState('claude')).toMatchObject({
      installing: false,
      error: '安装完成，但未发现命令',
    })
    // 无输出时详情给一句明确说明，不能留空的「最近输出:」。
    expect(installer.getState('claude').errorDetail).toContain('没有捕获到输出')
  })

  it('derives a human reason and a copyable detail tail from install output', async () => {
    const dependencies = createDependencies({
      run: vi.fn(
        async (
          _command: string,
          _env: Readonly<Record<string, string>>,
          _label: string,
          onOutput?: (stream: 'stdout' | 'stderr', text: string) => void,
        ) => {
          onOutput?.('stderr', 'npm ERR! code ENOTFOUND\n')
          onOutput?.('stderr', 'npm ERR! network request failed\n')
          throw new LoginShellCommandError('nonzero_exit', 'claude install failed', { exitCode: 1 })
        },
      ),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')

    const state = installer.getState('claude')
    expect(state.error).toBe('网络不可达，请检查电脑网络后重试')
    expect(state.errorDetail).toContain('失败阶段: 正在安装')
    expect(state.errorDetail).toContain('错误类型: 命令退出码 1')
    expect(state.errorDetail).toContain('npm ERR! code ENOTFOUND')
  })

  it('bounds the detail tail for large output without failing on output volume', async () => {
    const dependencies = createDependencies({
      run: vi.fn(
        async (
          _command: string,
          _env: Readonly<Record<string, string>>,
          _label: string,
          onOutput?: (stream: 'stdout' | 'stderr', text: string) => void,
        ) => {
          for (let index = 0; index < 2_000; index += 1) {
            onOutput?.('stdout', `line-${index}\n`)
          }
          throw new LoginShellCommandError('nonzero_exit', 'boom', { exitCode: 1 })
        },
      ),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')

    const detail = installer.getState('claude').errorDetail ?? ''
    expect(detail.length).toBeLessThanOrEqual(17 * 1024)
    expect(detail).toContain('line-1999')
  })

  it('clears the previous failure detail when retrying', async () => {
    const dependencies = createDependencies({ resolveVersion: vi.fn(async () => undefined) })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')
    expect(installer.getState('claude').errorDetail).toBeTruthy()

    installer.install('claude')
    expect(installer.getState('claude').error).toBeUndefined()
    expect(installer.getState('claude').errorDetail).toBeUndefined()
    await waitForInstall(installer, 'claude')
  })

  it('marks the unsupported Windows ARM64 tools as non-installable', async () => {
    const installer = new ToolInstaller(createDependencies({ platform: 'win32', arch: 'arm64' }))

    await expect(installer.status('goose')).resolves.toMatchObject({ installable: false })
    expect(() => installer.install('goose')).toThrowError(
      expect.objectContaining({ code: 'ToolUnsupported' }),
    )
  })

  it('installs Kimi with the official platform script and verifies the kimi command', async () => {
    const posix = createDependencies()
    const posixInstaller = new ToolInstaller(posix)
    posixInstaller.install('kimicode')
    await waitForInstall(posixInstaller, 'kimicode')
    expect(posix.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'kimicode'),
      expect.any(Object),
      'kimicode install',
      expect.any(Function),
    )
    expect(posix.resolveVersion).toHaveBeenCalledWith('kimi', { PATH: '/usr/bin' })

    const windows = createDependencies({ platform: 'win32' })
    const windowsInstaller = new ToolInstaller(windows)
    windowsInstaller.install('kimicode')
    await waitForInstall(windowsInstaller, 'kimicode')
    expect(windows.run).toHaveBeenCalledWith(
      expect.stringContaining('https://code.kimi.com/kimi-code/install.ps1'),
      expect.any(Object),
      'kimicode install',
      expect.any(Function),
    )
  })

  it('installs DeepSeek Harness through npm and verifies dsh', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(installer.getState('deepseekharness')).toEqual({ installing: false })
    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'deepseekharness'),
      expect.any(Object),
      'deepseekharness install',
      expect.any(Function),
    )
    expect(dependencies.resolveVersion).toHaveBeenCalledWith('dsh', { PATH: '/usr/bin' })
  })

  it('installs ccusage into the stable POSIX user prefix', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('ccusage')
    await waitForInstall(installer, 'ccusage')

    expect(installer.getState('ccusage')).toEqual({ installing: false })
    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'ccusage'),
      expect.any(Object),
      'ccusage install',
      expect.any(Function),
    )
    expect(dependencies.resolveVersion).toHaveBeenCalledWith('ccusage', { PATH: '/usr/bin' })
  })

  it('installs Pi into the stable POSIX user prefix', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(installer.getState('pi')).toEqual({ installing: false })
    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('linux', 'pi'),
      expect.any(Object),
      'pi install',
      expect.any(Function),
    )
    expect(dependencies.resolveVersion).toHaveBeenCalledWith('pi', { PATH: '/usr/bin' })
  })

  it('installs Node before Pi when node or npm is missing', async () => {
    let nodeInstalled = false
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') return nodeInstalled ? 'v24.0.0' : undefined
        if (command === 'npm') return nodeInstalled ? '11.0.0' : undefined
        if (command === 'pi') return '0.85.1'
        return undefined
      }),
      run: vi.fn(async (command) => {
        if (command.includes('/-/binary/node/')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/-/binary/node/'),
      expect.any(Object),
      'Node.js install',
      expect.any(Function),
    )
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('@earendil-works/pi-coding-agent@latest'),
      expect.any(Object),
      'pi install',
      expect.any(Function),
    )
  })

  it('installs the pinned Node before Pi when the existing Node is unsupported', async () => {
    let nodeInstalled = false
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') return nodeInstalled ? 'v24.21.0' : 'v22.18.0'
        if (command === 'npm') return '10.0.0'
        if (command === 'pi') return '0.85.1'
        return undefined
      }),
      run: vi.fn(async (command) => {
        if (command.includes('/-/binary/node/')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/-/binary/node/'),
      expect.any(Object),
      'Node.js install',
      expect.any(Function),
    )
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('@earendil-works/pi-coding-agent@latest'),
      expect.any(Object),
      'pi install',
      expect.any(Function),
    )
  })

  it('keeps npm tool installation on the Windows product prefix', async () => {
    const dependencies = createDependencies({ platform: 'win32' })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')

    expect(dependencies.run).toHaveBeenCalledWith(
      installCommandFor('win32', 'claude'),
      expect.any(Object),
      'claude install',
      expect.any(Function),
    )
  })

  it('installs the official desktop app on Windows without npm or Node', async () => {
    const localAppData = makeDesktopFixture()
    vi.stubEnv('LOCALAPPDATA', localAppData)
    try {
      const dependencies = createDependencies({ platform: 'win32', arch: 'x64' })
      const installer = new ToolInstaller(dependencies)

      installer.install('deepseekharness')
      await waitForInstall(installer, 'deepseekharness')

      expect(dependencies.run).toHaveBeenCalledTimes(2)
      expect(dependencies.run).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('dsh-latest-windows-x64.exe'),
        expect.any(Object),
        'deepseekharness desktop download',
        expect.any(Function),
      )
      expect(dependencies.run).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('Start-Process'),
        expect.any(Object),
        'deepseekharness desktop install',
        expect.any(Function),
      )
      expect(
        dependencies.run.mock.calls.some(([command]) => String(command).startsWith('npm ')),
      ).toBe(false)
      expect(dependencies.resolveVersion).not.toHaveBeenCalledWith('node', expect.anything())
    } finally {
      vi.unstubAllEnvs()
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('reads Windows DSH status and latest version from runtime.json', async () => {
    const localAppData = makeDesktopFixture('0.2.1-rc.3')
    vi.stubEnv('LOCALAPPDATA', localAppData)
    try {
      const dependencies = createDependencies({ platform: 'win32', arch: 'x64' })
      const installer = new ToolInstaller(dependencies)

      await expect(installer.status('deepseekharness')).resolves.toMatchObject({
        available: true,
        version: '0.2.1-rc.3',
      })
      await expect(installer.latestVersion('deepseekharness')).resolves.toBe('0.2.1-rc.3')
      expect(dependencies.resolveVersion).not.toHaveBeenCalledWith('dsh', expect.anything())
    } finally {
      vi.unstubAllEnvs()
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('does not treat a leftover npm dsh as available on Windows', async () => {
    const dependencies = createDependencies({
      platform: 'win32',
      arch: 'x64',
      resolveVersion: vi.fn(async (command) => (command === 'dsh' ? '0.2.1-rc.4' : undefined)),
    })
    const installer = new ToolInstaller(dependencies)

    await expect(installer.status('deepseekharness')).resolves.toMatchObject({
      available: false,
    })
    expect(dependencies.resolveVersion).not.toHaveBeenCalledWith('dsh', expect.anything())
  })

  it('reports ARM64 x64 emulation as unsupported even with an x64 desktop fixture', async () => {
    const localAppData = makeDesktopFixture()
    vi.stubEnv('LOCALAPPDATA', localAppData)
    vi.stubEnv('PROCESSOR_ARCHITEW6432', 'ARM64')
    try {
      const dependencies = createDependencies({ platform: 'win32', arch: 'x64' })
      const installer = new ToolInstaller(dependencies)

      expect(installer.isSupported('deepseekharness')).toBe(false)
      await expect(installer.status('deepseekharness')).resolves.toMatchObject({
        available: false,
      })
      await expect(installer.latestVersion('deepseekharness')).resolves.toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('reports a desktop install failure without falling back to npm', async () => {
    const dependencies = createDependencies({
      platform: 'win32',
      arch: 'x64',
      run: vi.fn(async () => {
        throw new Error('boom')
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(installer.getState('deepseekharness').error).toContain('桌面版安装失败')
    expect(dependencies.run).toHaveBeenCalledTimes(1)
    expect(dependencies.run.mock.calls[0]?.[0]).toContain('Invoke-WebRequest')
  })

  it('installs the pinned Node before DeepSeek Harness when the existing Node is unsupported', async () => {
    let nodeInstalled = false
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') return nodeInstalled ? 'v24.21.0' : 'v22.18.0'
        if (command === 'npm') return '10.0.0'
        if (command === 'dsh') return '0.2.0'
        return undefined
      }),
      run: vi.fn(async (command) => {
        if (command.includes('/-/binary/node/')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/-/binary/node/'),
      expect.any(Object),
      'Node.js install',
      expect.any(Function),
    )
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      installCommandFor('linux', 'deepseekharness'),
      expect.any(Object),
      'deepseekharness install',
      expect.any(Function),
    )
  })

  it('falls back to the pinned Node when the existing node cannot be executed', async () => {
    let nodeInstalled = false
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') {
          if (!nodeInstalled) {
            throw new Error("EBADARCH: unknown error, posix_spawn '/usr/local/bin/node'")
          }
          return 'v24.21.0'
        }
        if (command === 'npm') {
          if (!nodeInstalled) {
            throw new Error("EBADARCH: unknown error, posix_spawn '/usr/local/bin/npm'")
          }
          return '11.0.0'
        }
        if (command === 'pi') return '0.85.1'
        return undefined
      }),
      run: vi.fn(async (command) => {
        if (command.includes('/-/binary/node/')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(installer.getState('pi')).toEqual({ installing: false })
    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/-/binary/node/'),
      expect.any(Object),
      'Node.js install',
      expect.any(Function),
    )
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('@earendil-works/pi-coding-agent@latest'),
      expect.any(Object),
      'pi install',
      expect.any(Function),
    )
  })

  it('pins Node and links node/npm/npx into the single POSIX bin directory', () => {
    const command = nodeInstallCommand('linux', 'x64')
    expect(command).toContain(`/-/binary/node/v${NODE_VERSION}`)
    expect(command).toContain(`node-v${NODE_VERSION}-linux-x64.tar.gz`)
    expect(command).toContain('SHASUMS256.txt')
    expect(command).toContain('sha256sum')
    expect(command).toContain('"$HOME/.local/bin"')
    expect(command).toContain('"$HOME/.local/lib/node"')
  })

  it('extracts the Windows Node zip into the npm prefix root', () => {
    const command = nodeInstallCommand('win32', 'x64')
    expect(command).toContain(`node-v${NODE_VERSION}-win-x64.zip`)
    expect(command).toContain('Expand-Archive')
    expect(command).toContain("Join-Path $env:USERPROFILE '.local'")
  })

  it('reads the latest npm version once and caches it', async () => {
    const fetchJson = vi.fn(async () => ({ version: '2.1.300' }))
    const dependencies = createDependencies({ fetchJson })
    const installer = new ToolInstaller(dependencies)

    await expect(installer.latestVersion('claude')).resolves.toBe('2.1.300')
    await expect(installer.latestVersion('claude')).resolves.toBe('2.1.300')
    expect(fetchJson).toHaveBeenCalledTimes(1)
    expect(fetchJson).toHaveBeenCalledWith(
      'https://registry.npmmirror.com/@anthropic-ai/claude-code/latest',
      5_000,
    )
  })

  it('reads the CodeBuddy latest version from npm', async () => {
    const fetchJson = vi.fn(async () => ({ version: '2.185.0' }))
    const installer = new ToolInstaller(createDependencies({ fetchJson }))

    await expect(installer.latestVersion('codebuddy')).resolves.toBe('2.185.0')
    expect(fetchJson).toHaveBeenCalledWith(
      'https://registry.npmmirror.com/@tencent-ai/codebuddy-code/latest',
      5_000,
    )
  })

  it('keeps qwencode latest detection on its npm package', async () => {
    const fetchJson = vi.fn(async () => ({ version: '1.2.3' }))
    const installer = new ToolInstaller(createDependencies({ fetchJson }))

    await expect(installer.latestVersion('qwencode')).resolves.toBe('1.2.3')
    expect(fetchJson).toHaveBeenCalledWith(
      'https://registry.npmmirror.com/@qwen-code/qwen-code/latest',
      5_000,
    )
  })

  it('re-reads the latest version after the short success TTL', async () => {
    vi.useFakeTimers()
    try {
      const fetchJson = vi.fn(async () => ({ version: '2.1.300' }))
      const installer = new ToolInstaller(createDependencies({ fetchJson }))

      await expect(installer.latestVersion('claude')).resolves.toBe('2.1.300')
      await expect(installer.latestVersion('claude')).resolves.toBe('2.1.300')
      expect(fetchJson).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(5 * 60 * 1000 + 1)
      await expect(installer.latestVersion('claude')).resolves.toBe('2.1.300')
      expect(fetchJson).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the DeepSeek Harness latest version from the npm next channel', async () => {
    const fetchJson = vi.fn(async () => ({ version: '0.2.1-rc.2' }))
    const installer = new ToolInstaller(createDependencies({ fetchJson }))

    await expect(installer.latestVersion('deepseekharness')).resolves.toBe('0.2.1-rc.2')
    expect(fetchJson).toHaveBeenCalledWith(
      'https://registry.npmmirror.com/@deepseek-ai/dsh/next',
      5_000,
    )
  })

  it('resolves kimi and mimo latest versions from their official endpoints', async () => {
    const installerText = `fds_base="\${MIMO_FDS_BASE:-https://mimocode.cnbj1.mi-fds.com/mimocode/mimocode}"`
    const fetchText = vi.fn(async (url: string) => {
      if (url === 'https://code.kimi.com/kimi-code/latest') return '2.1.1'
      if (url === 'https://mimo.xiaomi.com/install') return installerText
      if (url === 'https://mimocode.cnbj1.mi-fds.com/mimocode/mimocode/releases/latest')
        return '0.1.15'
      throw new Error(`unexpected url ${url}`)
    })
    const installer = new ToolInstaller(createDependencies({ fetchText }))

    await expect(installer.latestVersion('kimicode')).resolves.toBe('2.1.1')
    await expect(installer.latestVersion('mimocode')).resolves.toBe('0.1.15')
    expect(fetchText).toHaveBeenCalledWith('https://mimo.xiaomi.com/install')
    expect(fetchText).toHaveBeenCalledWith(
      'https://mimocode.cnbj1.mi-fds.com/mimocode/mimocode/releases/latest',
    )
  })

  it('retries a failed latest lookup after the short failure TTL', async () => {
    vi.useFakeTimers()
    try {
      const fetchJson = vi.fn(async () => {
        throw new Error('offline')
      })
      const installer = new ToolInstaller(createDependencies({ fetchJson }))

      expect(await installer.latestVersion('claude')).toBeUndefined()
      expect(await installer.latestVersion('claude')).toBeUndefined()
      expect(fetchJson).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(60 * 1000 + 1)
      await expect(installer.latestVersion('claude')).resolves.toBeUndefined()
      expect(fetchJson).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
describe('macOS desktop/npm hybrid', () => {
  it('uses max(desktop, npm latest) and only offers install when the desktop is behind', async () => {
    const appDir = makeMacDesktopFixture('0.2.1-rc.3')
    try {
      const dependencies = createDependencies({
        platform: 'darwin',
        arch: 'arm64',
        desktopApplicationDirs: [appDir],
        fetchJson: vi.fn(async () => ({ version: '0.2.1-rc.5' })),
      })
      const installer = new ToolInstaller(dependencies)

      await expect(installer.latestVersion('deepseekharness')).resolves.toBe('0.2.1-rc.5')
      expect(installer.runtimeTarget('deepseekharness', '0.2.1-rc.3', '0.2.1-rc.5')).toEqual({
        latestVersion: '0.2.1-rc.5',
        installable: true,
      })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('hides the npm button when the desktop matches npm latest', async () => {
    const appDir = makeMacDesktopFixture('0.2.1-rc.5')
    try {
      const dependencies = createDependencies({
        platform: 'darwin',
        arch: 'arm64',
        desktopApplicationDirs: [appDir],
        fetchJson: vi.fn(async () => ({ version: '0.2.1-rc.5' })),
      })
      const installer = new ToolInstaller(dependencies)

      await expect(installer.latestVersion('deepseekharness')).resolves.toBe('0.2.1-rc.5')
      expect(installer.runtimeTarget('deepseekharness', '0.2.1-rc.5', '0.2.1-rc.5')).toEqual({
        latestVersion: '0.2.1-rc.5',
        installable: false,
      })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('does not offer npm when the desktop is newer than npm latest', async () => {
    const appDir = makeMacDesktopFixture('0.2.1-rc.6')
    try {
      const dependencies = createDependencies({
        platform: 'darwin',
        arch: 'arm64',
        desktopApplicationDirs: [appDir],
        fetchJson: vi.fn(async () => ({ version: '0.2.1-rc.5' })),
      })
      const installer = new ToolInstaller(dependencies)

      await expect(installer.latestVersion('deepseekharness')).resolves.toBe('0.2.1-rc.6')
      expect(installer.runtimeTarget('deepseekharness', '0.2.1-rc.6', '0.2.1-rc.6')).toEqual({
        latestVersion: '0.2.1-rc.6',
        installable: false,
      })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })
})
describe('macOS hybrid target scope', () => {
  it('does not offer a fake upgrade while the version cache still shows the old desktop', async () => {
    const appDir = makeMacDesktopFixture('0.2.1-rc.5')
    try {
      const dependencies = createDependencies({
        platform: 'darwin',
        arch: 'arm64',
        desktopApplicationDirs: [appDir],
        fetchJson: vi.fn(async () => ({ version: '0.2.1-rc.5' })),
      })
      const installer = new ToolInstaller(dependencies)

      expect(installer.runtimeTarget('deepseekharness', '0.2.1-rc.3', '0.2.1-rc.5')).toEqual({
        latestVersion: '0.2.1-rc.3',
        installable: false,
      })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('keeps the raw latest semantics outside macOS DSH', () => {
    const dependencies = createDependencies({ platform: 'linux' })
    const installer = new ToolInstaller(dependencies)

    expect(installer.runtimeTarget('claude', '1.0.0', undefined)).toEqual({
      latestVersion: undefined,
      installable: true,
    })
  })

  it('keeps Windows DSH installable', () => {
    const dependencies = createDependencies({ platform: 'win32', arch: 'x64' })
    const installer = new ToolInstaller(dependencies)

    expect(installer.runtimeTarget('deepseekharness', '0.2.1-rc.3', '0.2.1-rc.3')).toEqual({
      latestVersion: '0.2.1-rc.3',
      installable: true,
    })
  })

  it('android：pi 可跑但不可单独安装，claude/codex/codebuddy 可装可升级', () => {
    const installer = new ToolInstaller(createDependencies({ platform: 'android', arch: 'arm64' }))

    // 能不能跑（决定引擎列表里出不出现）：预装的 pi 与可装到 ~/.local 的 claude/codex/codebuddy。
    expect(installer.isSupported('pi')).toBe(true)
    expect(installer.isSupported('claude')).toBe(true)
    expect(installer.isSupported('codex')).toBe(true)
    expect(installer.isSupported('codebuddy')).toBe(true)
    expect(installer.isSupported('goose')).toBe(false)
    // 能不能单独安装：pi 随 APK 预装，单独装会「升级成功但版本没变」。
    expect(installer.canInstallSeparately('pi')).toBe(false)
    expect(installer.canInstallSeparately('claude')).toBe(true)
    expect(installer.canInstallSeparately('codex')).toBe(true)
    expect(installer.canInstallSeparately('codebuddy')).toBe(true)
    expect(installer.runtimeTarget('pi', '1.4.0', '1.5.0')).toEqual({
      latestVersion: '1.5.0',
      installable: false,
    })
    expect(installer.runtimeTarget('claude', '2.1.0', '2.1.1')).toEqual({
      latestVersion: '2.1.1',
      installable: true,
    })
  })
})
