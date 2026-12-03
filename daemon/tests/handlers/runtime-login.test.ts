import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listRuntimeInfos: vi.fn(),
  listInstalledInfos: vi.fn(),
  readLoginState: vi.fn(),
  getState: vi.fn(),
  latestVersion: vi.fn(),
  runtimeTarget: vi.fn(),
  isMacDeepSeekHarness: vi.fn(),
  isSupported: vi.fn(),
}))

vi.mock('../../src/runtime/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/manager')>()
  return {
    ...actual,
    BUILTIN_MODEL_RUNTIME_TYPES: [],
    getRuntimeManager: () => ({
      listRuntimeInfos: mocks.listRuntimeInfos,
      listInstalledInfos: mocks.listInstalledInfos,
    }),
  }
})

vi.mock('../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: mocks.readLoginState,
}))

vi.mock('../../src/services/login-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/login-shell')>()
  return {
    ...actual,
    getLoginEnvironment: async () => ({ HOME: '/home/user' }),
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

import { handleRuntimeInfo } from '../../src/handlers/runtime'
import type { HandlerCtx } from '../../src/rpc'

const ctx = { requestId: 'runtime-login' } as HandlerCtx

function runtimeInfo(type: string, overrides: Record<string, unknown> = {}) {
  return {
    type,
    supportsBuiltinModels: type === 'codebuddy',
    included: true,
    deliveryLevel: 'required',
    execution: 'externalProduct',
    registered: true,
    availability: 'available',
    unavailableReason: undefined,
    version: '2.168.2',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listRuntimeInfos.mockResolvedValue([runtimeInfo('codebuddy'), runtimeInfo('claude')])
  mocks.listInstalledInfos.mockReturnValue([])
  mocks.readLoginState.mockResolvedValue({ state: 'logged-in', accountName: '测试昵称' })
  mocks.getState.mockReturnValue({ installing: false })
  mocks.latestVersion.mockResolvedValue(undefined)
  mocks.runtimeTarget.mockReturnValue({ installable: true, latestVersion: undefined })
  mocks.isMacDeepSeekHarness.mockReturnValue(false)
  mocks.isSupported.mockReturnValue(true)
})

describe('runtimeInfo — CodeBuddy login', () => {
  it('adds the login state in the manage view only', async () => {
    const manage = await handleRuntimeInfo(ctx, { view: 'manage' })
    expect(manage.items.find((item) => item.type === 'codebuddy')?.login).toEqual({
      state: 'logged-in',
      accountName: '测试昵称',
    })
    expect(manage.items.find((item) => item.type === 'claude')?.login).toBeUndefined()

    const engines = await handleRuntimeInfo(ctx, { view: 'engines' })
    expect(engines.items.some((item) => 'login' in item)).toBe(false)

    const status = await handleRuntimeInfo(ctx, { view: 'status' })
    expect(status.items).toEqual([])
  })

  it('does not read the session for an unavailable CodeBuddy', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([
      runtimeInfo('codebuddy', { availability: 'unavailable', version: undefined }),
    ])

    const result = await handleRuntimeInfo(ctx, { view: 'manage' })

    expect(result.items[0]).not.toHaveProperty('login')
    expect(mocks.readLoginState).not.toHaveBeenCalled()
  })

  it('reads the session with the CLI login environment', async () => {
    await handleRuntimeInfo(ctx, { view: 'manage' })
    expect(mocks.readLoginState).toHaveBeenCalledWith({ env: { HOME: '/home/user' } })
  })
})
