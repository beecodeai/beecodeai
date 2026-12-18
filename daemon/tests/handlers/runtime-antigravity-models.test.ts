import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isInstalled: vi.fn(),
  probeLogin: vi.fn(),
  resolveContext: vi.fn(),
  probeCatalog: vi.fn(),
  resolveIdentity: vi.fn(),
  createLaunch: vi.fn(),
  readLoginState: vi.fn(),
}))

vi.mock('../../src/runtime/antigravity/login-state', () => ({
  probeAntigravityLoginState: mocks.probeLogin,
}))
vi.mock('../../src/runtime/antigravity/cli', () => ({
  resolveAntigravityCliContext: mocks.resolveContext,
}))
vi.mock('../../src/runtime/antigravity/model-catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/runtime/antigravity/model-catalog')>()),
  probeAntigravityModelCatalog: mocks.probeCatalog,
}))
vi.mock('../../src/runtime/presence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/runtime/presence')>()),
  isRuntimeInstalled: mocks.isInstalled,
}))
vi.mock('../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: mocks.resolveIdentity,
  createCodeBuddySdkLaunch: mocks.createLaunch,
}))
vi.mock('../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: mocks.readLoginState,
}))
vi.mock('../../src/services/login-shell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/login-shell')>()),
  getLoginEnvironment: vi.fn().mockResolvedValue({ PATH: '/usr/bin' }),
}))

import { handleAgentModelOptions } from '../../src/handlers/runtime'
import type { HandlerCtx } from '../../src/rpc'
import { clearAntigravityModelCache } from '../../src/runtime/antigravity/model-cache'
import type { SessionRegistry } from '../../src/session/registry'

const DEFAULT_MODEL = {
  value: '',
  displayName: '默认模型',
  description: '使用该编程引擎自身登录与默认模型',
}

const CATALOG = [
  {
    value: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    value: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    reasoningEffortOptions: ['low', 'medium', 'high'],
  },
  {
    value: 'gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator (Neon)',
    reasoningEffortOptions: [],
  },
]

function makeCtx(): HandlerCtx {
  return { registry: {} as SessionRegistry, requestId: 'test-request-id' }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearAntigravityModelCache()
  mocks.isInstalled.mockReturnValue(true)
  mocks.probeLogin.mockResolvedValue({ state: 'logged-in', accountName: 'tester@example.com' })
  mocks.resolveContext.mockResolvedValue({ executable: '/bin/agy', env: { PATH: '/bin' } })
  mocks.probeCatalog.mockResolvedValue(CATALOG)
})

describe('handleAgentModelOptions — Google Antigravity builtin models', () => {
  it('returns default model first, then account models with per-model reasoning effort options', async () => {
    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })

    expect(result.builtinModels).toMatchObject({
      supported: true,
      loggedIn: true,
      status: 'ok',
      account: { email: 'tester@example.com' },
      emptyMessage: '',
    })
    expect(result.builtinModels.items).toEqual([
      DEFAULT_MODEL,
      { ...CATALOG[0], description: '' },
      { ...CATALOG[1], description: '' },
      { ...CATALOG[2], description: '' },
    ])
  })

  it('caches a successful catalog per executable and account for 30 minutes', async () => {
    const first = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    const second = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(mocks.probeCatalog).toHaveBeenCalledTimes(1)
    expect(mocks.probeLogin).toHaveBeenCalledTimes(2)
    expect(second.builtinModels.items).toEqual(first.builtinModels.items)

    mocks.probeLogin.mockResolvedValue({ state: 'logged-in', accountName: 'other@example.com' })
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(mocks.probeCatalog).toHaveBeenCalledTimes(2)
  })

  it('treats an empty model.options list as status ok with only the default model and caches it', async () => {
    mocks.probeCatalog.mockResolvedValue([])
    const first = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(first.builtinModels).toMatchObject({ status: 'ok', emptyMessage: '' })
    expect(first.builtinModels.items).toEqual([DEFAULT_MODEL])

    const second = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(second.builtinModels.items).toEqual([DEFAULT_MODEL])
    expect(mocks.probeCatalog).toHaveBeenCalledTimes(1)
  })

  it('reports protocol structure failures as read-failed with the default model, user-facing message, raw log and no cache', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      mocks.probeCatalog.mockRejectedValue(new Error('ACP configOptions 缺少 model 配置项'))
      const first = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(first.builtinModels).toMatchObject({
        supported: true,
        loggedIn: true,
        status: 'read-failed',
        account: { email: 'tester@example.com' },
        items: [DEFAULT_MODEL],
        emptyMessage: 'Google Antigravity 返回的模型信息异常，请重试',
      })
      const logged = warn.mock.calls.flat().map(String).join(' ')
      expect(logged).toContain('ACP configOptions 缺少 model 配置项')
      expect(first.builtinModels.emptyMessage).not.toMatch(
        /ACP|configOptions|读取 Google Antigravity 模型列表失败：/u,
      )

      await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(mocks.probeCatalog).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('maps timeout/connect/missing-executable failures to short Chinese and logs raw detail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      mocks.probeCatalog.mockRejectedValueOnce(
        new Error('读取 Google Antigravity 模型列表超时（20000 毫秒）'),
      )
      const timeout = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(timeout.builtinModels).toMatchObject({
        status: 'read-failed',
        items: [DEFAULT_MODEL],
        emptyMessage: '读取模型列表超时，请重试',
      })

      mocks.probeCatalog.mockRejectedValueOnce(
        new Error('AntigravityRuntime: failed to connect: ACP connection closed'),
      )
      const failed = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(failed.builtinModels).toMatchObject({
        status: 'read-failed',
        items: [DEFAULT_MODEL],
        emptyMessage: '暂时无法连接 Google Antigravity，请重试',
      })

      mocks.resolveContext.mockResolvedValueOnce(undefined)
      const missing = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(missing.builtinModels).toMatchObject({
        status: 'read-failed',
        items: [DEFAULT_MODEL],
        emptyMessage: '未找到 Google Antigravity，请检查安装',
      })

      const logged = warn.mock.calls.flat().map(String).join(' ')
      expect(logged).toContain('20000 毫秒')
      expect(logged).toContain('ACP connection closed')
      expect(logged).toContain('无法定位 agy 可执行文件')
      for (const result of [timeout, failed, missing])
        expect(result.builtinModels.emptyMessage).not.toMatch(
          /ACP|configOptions|毫秒|AntigravityRuntime|读取 Google Antigravity 模型列表失败：/u,
        )
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps an unknown external error verbatim without internal wrapping prefix', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      mocks.probeCatalog.mockRejectedValue(new Error('Google 服务暂时不可用，请稍后再试'))
      const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
      expect(result.builtinModels).toMatchObject({
        status: 'read-failed',
        items: [DEFAULT_MODEL],
        emptyMessage: 'Google 服务暂时不可用，请稍后再试',
      })
      expect(warn.mock.calls.flat().map(String).join(' ')).toContain(
        'Google 服务暂时不可用，请稍后再试',
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps existing not-installed and logged-out empty states without probing ACP', async () => {
    mocks.isInstalled.mockReturnValue(false)
    const notInstalled = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(notInstalled.builtinModels).toMatchObject({
      status: 'not-installed',
      items: [],
      emptyMessage: 'Google Antigravity 未安装',
    })
    expect(mocks.probeCatalog).not.toHaveBeenCalled()

    mocks.isInstalled.mockReturnValue(true)
    mocks.probeLogin.mockResolvedValue({ state: 'none', accountName: null })
    const loggedOut = await handleAgentModelOptions(makeCtx(), { runtimeType: 'antigravity' })
    expect(loggedOut.builtinModels).toMatchObject({
      status: 'logged-out',
      items: [],
      emptyMessage: '登录后可使用 Google Antigravity 内置模型',
    })
    expect(mocks.probeCatalog).not.toHaveBeenCalled()
  })
})
