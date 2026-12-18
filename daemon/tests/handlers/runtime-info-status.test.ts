import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listInstalledInfos: vi.fn(),
  listRuntimeInfos: vi.fn(),
  getState: vi.fn(),
  isSupported: vi.fn(),
  gitInfo: vi.fn(),
  loginEnvironment: vi.fn(),
  latestVersion: vi.fn(),
  runtimeTarget: vi.fn(),
  openCodeAvailability: vi.fn(),
}))

vi.mock('../../src/runtime/opencode/product', () => ({
  getOpenCodeAvailability: (...args: unknown[]) => mocks.openCodeAvailability(...args),
}))

vi.mock('../../src/runtime/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/manager')>()
  return {
    ...actual,
    getRuntimeManager: () => ({
      listInstalledInfos: mocks.listInstalledInfos,
      listRuntimeInfos: mocks.listRuntimeInfos,
    }),
  }
})
vi.mock('../../src/services/tool-installer', () => ({
  getToolInstaller: () => ({
    getState: mocks.getState,
    isSupported: mocks.isSupported,
    // manage 分支会用到（status 用例断言它们没被调用）
    latestVersion: mocks.latestVersion,
    runtimeTarget: mocks.runtimeTarget,
    isMacDeepSeekHarness: () => false,
  }),
  isInstallableRuntimeType: (type: string) => type !== 'ccusage',
}))
vi.mock('../../src/services/git-dependency', () => ({
  getGitDependency: () => ({ getInfo: mocks.gitInfo }),
  isGitBashRequiredRuntime: () => false,
}))
vi.mock('../../src/services/login-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/login-shell')>()
  return { ...actual, getLoginEnvironment: mocks.loginEnvironment }
})

import { handleRuntimeInfo } from '../../src/handlers/runtime'

const baseItem = {
  type: 'claude',
  supportsBuiltinModels: true,
  included: true,
  deliveryLevel: 'required' as const,
  execution: 'externalProduct' as const,
  registered: true,
  availability: 'available' as const,
  unavailableReason: undefined,
}

describe('handleRuntimeInfo — status 视图', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loginEnvironment.mockResolvedValue({ PATH: '/usr/local/bin' })
    mocks.getState.mockReturnValue({ installing: false })
    mocks.isSupported.mockReturnValue(true)
  })

  it('只回安装态：不探测版本、不查依赖、不联网，也不带版本与依赖字段', async () => {
    mocks.listInstalledInfos.mockReturnValue([baseItem])

    const result = (await handleRuntimeInfo({} as never, { view: 'status' })) as {
      items: Array<Record<string, unknown>>
      dependencies?: unknown
    }

    // 传入的是登录环境合并产品目录后的 PATH
    expect(mocks.listInstalledInfos).toHaveBeenCalledWith(expect.stringContaining('/usr/local/bin'))
    expect(mocks.listRuntimeInfos).not.toHaveBeenCalled()
    expect(mocks.gitInfo).not.toHaveBeenCalled()
    expect(result.dependencies).toBeUndefined()
    expect(result.items[0]).toMatchObject({
      type: 'claude',
      availability: 'available',
      installable: true,
      installing: false,
    })
    expect(result.items[0].version).toBeUndefined()
    expect(result.items[0].latestVersion).toBeUndefined()
    expect(result.items[0].blockedByDependency).toBeUndefined()
  })

  it('平台不支持的引擎不作为选项返回', async () => {
    mocks.listInstalledInfos.mockReturnValue([
      baseItem,
      { ...baseItem, type: 'opencode', availability: 'unavailable', unavailableReason: '未安装' },
    ])
    mocks.isSupported.mockImplementation((type: string) => type !== 'opencode')

    const result = (await handleRuntimeInfo({} as never, { view: 'status' })) as {
      items: Array<Record<string, unknown>>
    }

    expect(result.items.map((item) => item.type)).toEqual(['claude'])
  })

  it('未安装时给出"未安装"原因', async () => {
    mocks.listInstalledInfos.mockReturnValue([
      { ...baseItem, availability: 'unavailable', unavailableReason: '未安装' },
    ])

    const result = (await handleRuntimeInfo({} as never, { view: 'status' })) as {
      items: Array<Record<string, unknown>>
    }

    expect(result.items[0]).toMatchObject({
      availability: 'unavailable',
      unavailableReason: '未安装',
    })
  })

  it('opencode 存在但只有 v1 时，status 视图改写为需要升级', async () => {
    mocks.listInstalledInfos.mockReturnValue([
      { ...baseItem, type: 'opencode', availability: 'available' },
    ])
    mocks.openCodeAvailability.mockResolvedValue({
      available: false,
      reason:
        'OpenCode 需要 2.0.0 或更高版本（当前 1.19.6），请升级或点击「安装」重新安装 OpenCode。',
    })
    const result = (await handleRuntimeInfo({} as never, { view: 'status' })) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]).toMatchObject({
      type: 'opencode',
      availability: 'unavailable',
      unavailableReason: expect.stringContaining('需要 2.0.0 或更高版本'),
    })
  })

  it('登录环境采集失败时整体报错，而不是把引擎全列成未安装', async () => {
    mocks.loginEnvironment.mockRejectedValue(new Error('login shell failed'))

    await expect(handleRuntimeInfo({} as never, { view: 'status' })).rejects.toThrow(
      'login shell failed',
    )
    // 采集失败不能退化成"全部未安装"
    expect(mocks.listInstalledInfos).not.toHaveBeenCalled()
  })

  it('不传 view 时走 manage 原行为', async () => {
    mocks.listRuntimeInfos.mockResolvedValue([baseItem])
    mocks.gitInfo.mockResolvedValue({ status: 'ready' })
    mocks.latestVersion.mockResolvedValue(undefined)
    mocks.runtimeTarget.mockReturnValue({ latestVersion: undefined, installable: true })

    const result = (await handleRuntimeInfo({} as never, {})) as { items: unknown[] }

    expect(mocks.listRuntimeInfos).toHaveBeenCalled()
    expect(mocks.listInstalledInfos).not.toHaveBeenCalled()
    expect(mocks.loginEnvironment).not.toHaveBeenCalled()
    expect(result.items).toHaveLength(1)
  })
})
