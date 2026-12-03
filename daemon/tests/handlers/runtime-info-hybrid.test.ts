import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listRuntimeInfos: vi.fn(),
  getState: vi.fn(),
  latestVersion: vi.fn(),
  runtimeTarget: vi.fn(),
  isMacDeepSeekHarness: vi.fn(),
  isSupported: vi.fn(() => true),
}))

vi.mock('../../src/runtime/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/manager')>()
  return {
    ...actual,
    getRuntimeManager: () => ({ listRuntimeInfos: mocks.listRuntimeInfos }),
  }
})
vi.mock('../../src/services/tool-installer', () => ({
  getToolInstaller: () => ({
    getState: mocks.getState,
    latestVersion: mocks.latestVersion,
    runtimeTarget: mocks.runtimeTarget,
    isMacDeepSeekHarness: mocks.isMacDeepSeekHarness,
    isSupported: mocks.isSupported,
  }),
  isInstallableRuntimeType: () => true,
}))
vi.mock('../../src/services/git-dependency', () => ({
  getGitDependency: () => ({ getInfo: async () => ({ status: 'ready' }) }),
  isGitBashRequiredRuntime: () => false,
}))

import { handleRuntimeInfo } from '../../src/handlers/runtime'

const dshInfo = {
  type: 'deepseekharness',
  supportsBuiltinModels: true,
  included: true,
  deliveryLevel: 'bestEffort',
  execution: 'externalProduct',
  registered: true,
  availability: 'available',
  version: '0.2.1-rc.3',
  unavailableReason: undefined,
}

describe('handleRuntimeInfo — macOS DSH target', () => {
  it('does not clamp other runtimes and keeps their latest/error semantics', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([
      { ...dshInfo, type: 'claude', version: '1.0.0', error: undefined },
    ])
    mocks.getState.mockReturnValue({ installing: false, error: 'install failed', errorDetail: 'd' })
    mocks.latestVersion.mockResolvedValue(undefined)
    mocks.runtimeTarget.mockReturnValue({ latestVersion: undefined, installable: true })
    mocks.isMacDeepSeekHarness.mockReturnValue(false)

    const result = (await handleRuntimeInfo({} as never, {})) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]).toMatchObject({
      type: 'claude',
      installable: true,
      error: 'install failed',
      errorDetail: 'd',
    })
    expect(result.items[0].latestVersion).toBeUndefined()
    expect(mocks.runtimeTarget).toHaveBeenCalledWith('claude', '1.0.0', undefined)
  })

  it('uses compat.max as the install target and flags installed engines above it', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([
      { ...dshInfo, type: 'claude', version: '2.1.300', error: undefined },
    ])
    mocks.getState.mockReturnValue({ installing: false })
    mocks.runtimeTarget.mockReturnValue({ latestVersion: '2.1.400', installable: true })
    mocks.isMacDeepSeekHarness.mockReturnValue(false)

    const above = (await handleRuntimeInfo({} as never, {
      engines: [{ type: 'claude', order: 10, compat: { min: null, max: '2.1.289' } }],
    })) as { items: Array<Record<string, unknown>> }
    expect(above.items[0]).toMatchObject({
      type: 'claude',
      latestVersion: '2.1.289',
      compatOutOfRange: true,
    })
    expect(above.items[0].updateAvailable).toBeUndefined()

    mocks.listRuntimeInfos.mockResolvedValue([
      { ...dshInfo, type: 'claude', version: '2.1.200', error: undefined },
    ])
    const below = (await handleRuntimeInfo({} as never, {
      engines: [{ type: 'claude', order: 10, compat: { min: null, max: '2.1.289' } }],
    })) as { items: Array<Record<string, unknown>> }
    expect(below.items[0]).toMatchObject({
      latestVersion: '2.1.289',
      updateAvailable: true,
    })
    expect(below.items[0].compatOutOfRange).toBeUndefined()
  })

  it('hides a stale install error when the macOS desktop is current', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([dshInfo])
    mocks.getState.mockReturnValue({ installing: false, error: 'install failed', errorDetail: 'd' })
    mocks.latestVersion.mockResolvedValue('0.2.1-rc.5')
    mocks.runtimeTarget.mockReturnValue({ latestVersion: '0.2.1-rc.5', installable: false })
    mocks.isMacDeepSeekHarness.mockReturnValue(true)

    const result = (await handleRuntimeInfo({} as never, {})) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]).toMatchObject({
      type: 'deepseekharness',
      installable: false,
      latestVersion: '0.2.1-rc.5',
    })
    expect(result.items[0].error).toBeUndefined()
    expect(result.items[0].errorDetail).toBeUndefined()
    expect(result.items[0].updateAvailable).toBe(true)
  })

  it('shows the error when the desktop is behind and an npm upgrade is allowed', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([dshInfo])
    mocks.getState.mockReturnValue({ installing: false, error: 'install failed', errorDetail: 'd' })
    mocks.latestVersion.mockResolvedValue('0.2.1-rc.5')
    mocks.runtimeTarget.mockReturnValue({ latestVersion: '0.2.1-rc.5', installable: true })
    mocks.isMacDeepSeekHarness.mockReturnValue(true)

    const result = (await handleRuntimeInfo({} as never, {})) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]).toMatchObject({
      installable: true,
      latestVersion: '0.2.1-rc.5',
      updateAvailable: true,
      error: 'install failed',
      errorDetail: 'd',
    })
  })
})
