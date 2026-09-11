import { describe, expect, it, vi } from 'vitest'
import { ToolInstaller, type ToolInstallerDependencies } from '../../src/services/tool-installer'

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
      if (command.includes('codebuddy')) versions.set('codebuddy', '2.1.0')
      if (command.includes('ccusage')) versions.set('ccusage', '20.0.0')
      if (command.includes('claude.ai')) versions.set('claude', '2.1.0')
      if (command.includes('code.kimi.com')) versions.set('kimi', '0.39.1')
      if (command.includes('@deepseek-ai/dsh')) versions.set('dsh', '0.1.2-rc.1')
      if (command.includes('@earendil-works/pi-coding-agent')) versions.set('pi', '0.85.1')
      if (command.includes('nvm install 24')) {
        versions.set('node', 'v24.0.0')
        versions.set('npm', '11.0.0')
      }
    }),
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

    expect(installer.install('claude')).toEqual({ installing: true })
    await waitForInstall(installer, 'claude')

    expect(installer.getState('claude')).toEqual({ installing: false })
    expect(dependencies.clearEnvironment).toHaveBeenCalled()
    expect(dependencies.resolveVersion).toHaveBeenCalledWith('claude', { PATH: '/usr/bin' })
  })

  it('keeps one global install and makes the same tool idempotent', async () => {
    let finish: (() => void) | undefined
    const dependencies = createDependencies({
      run: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          }),
      ),
    })
    const installer = new ToolInstaller(dependencies)

    expect(installer.install('claude')).toEqual({ installing: true })
    expect(installer.install('claude')).toEqual({ installing: true })
    expect(() => installer.install('codebuddy')).toThrowError(
      expect.objectContaining({ code: 'ToolBusy' }),
    )

    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    finish?.()
    await waitForInstall(installer, 'claude')
  })

  it('installs Node before an npm tool only when node or npm is missing', async () => {
    const resolveVersion = vi
      .fn<NonNullable<ToolInstallerDependencies['resolveVersion']>>()
      .mockImplementation(async (command) =>
        command === 'node' || command === 'npm'
          ? undefined
          : command === 'codebuddy'
            ? '2.1.0'
            : undefined,
      )
    let nodeInstalled = false
    resolveVersion.mockImplementation(async (command) => {
      if (command === 'node' || command === 'npm') return nodeInstalled ? 'installed' : undefined
      return command === 'codebuddy' ? '2.1.0' : undefined
    })
    const dependencies = createDependencies({
      resolveVersion,
      run: vi.fn(async (command) => {
        if (command.includes('nvm install 24')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('codebuddy')
    await waitForInstall(installer, 'codebuddy')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('nvm install 24'),
      expect.any(Object),
      'Node.js install',
    )
    expect(vi.mocked(dependencies.run).mock.calls[0]?.[0]).toContain('. "$NVM_DIR/nvm.sh"')
    expect(vi.mocked(dependencies.run).mock.calls[0]?.[0]).not.toContain('PROFILE=')
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      'npm install --global --prefix "$HOME/.local" @tencent-ai/codebuddy-code@latest',
      expect.any(Object),
      'codebuddy install',
    )
  })

  it('does not replace an existing Node installation', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('codebuddy')
    await waitForInstall(installer, 'codebuddy')

    expect(dependencies.run).toHaveBeenCalledTimes(1)
    expect(dependencies.run).toHaveBeenCalledWith(
      'npm install --global --prefix "$HOME/.local" @tencent-ai/codebuddy-code@latest',
      expect.any(Object),
      'codebuddy install',
    )
  })

  it('reports command success without a discoverable executable as an install error', async () => {
    const dependencies = createDependencies({ resolveVersion: vi.fn(async () => undefined) })
    const installer = new ToolInstaller(dependencies)

    installer.install('claude')
    await waitForInstall(installer, 'claude')

    expect(installer.getState('claude')).toEqual({
      installing: false,
      error: '安装完成，但未发现命令',
    })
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
      'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
      expect.any(Object),
      'kimicode install',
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
    )
  })

  it('installs DeepSeek Harness through npm and verifies dsh', async () => {
    const dependencies = createDependencies()
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(installer.getState('deepseekharness')).toEqual({ installing: false })
    expect(dependencies.run).toHaveBeenCalledWith(
      'npm install --global --prefix "$HOME/.local" @deepseek-ai/dsh@latest',
      expect.any(Object),
      'deepseekharness install',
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
      'npm install --global --prefix "$HOME/.local" ccusage@latest',
      expect.any(Object),
      'ccusage install',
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
      'npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest',
      expect.any(Object),
      'pi install',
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
        if (command.includes('nvm install 24')) nodeInstalled = true
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(dependencies.run).toHaveBeenCalledTimes(2)
    expect(dependencies.run).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('nvm install 24'),
      expect.any(Object),
      'Node.js install',
    )
    expect(dependencies.run).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('@earendil-works/pi-coding-agent@latest'),
      expect.any(Object),
      'pi install',
    )
  })

  it('does not install Pi with an unsupported existing Node', async () => {
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') return 'v22.18.0'
        if (command === 'npm') return '10.0.0'
        return undefined
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('pi')
    await waitForInstall(installer, 'pi')

    expect(dependencies.run).not.toHaveBeenCalled()
    expect(installer.getState('pi')).toEqual({
      installing: false,
      error: 'Pi 需要 Node.js 22.19.0 或更高版本，当前版本为 v22.18.0，请先升级 Node.js',
    })
  })

  it('keeps npm tool installation on the existing Windows user-global contract', async () => {
    const dependencies = createDependencies({ platform: 'win32' })
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(dependencies.run).toHaveBeenCalledWith(
      'npm install -g @deepseek-ai/dsh@latest',
      expect.any(Object),
      'deepseekharness install',
    )
  })

  it('does not replace an existing unsupported Node for DeepSeek Harness', async () => {
    const dependencies = createDependencies({
      resolveVersion: vi.fn(async (command) => {
        if (command === 'node') return 'v22.18.0'
        if (command === 'npm') return '10.0.0'
        return undefined
      }),
    })
    const installer = new ToolInstaller(dependencies)

    installer.install('deepseekharness')
    await waitForInstall(installer, 'deepseekharness')

    expect(dependencies.run).not.toHaveBeenCalled()
    expect(installer.getState('deepseekharness')).toEqual({
      installing: false,
      error: 'DeepSeek Harness 需要 Node.js ^22.19 或 >=24，当前版本为 v22.18.0，请先升级 Node.js',
    })
  })
})
