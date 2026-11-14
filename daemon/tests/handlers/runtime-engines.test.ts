import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listInstalledInfos: vi.fn(),
  getState: vi.fn(),
  isSupported: vi.fn(),
  loginEnvironment: vi.fn(),
  readCredential: vi.fn(),
  readSecret: vi.fn(),
  probe: vi.fn(),
}))

vi.mock('../../src/runtime/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/manager')>()
  return {
    ...actual,
    getRuntimeManager: () => ({
      listInstalledInfos: mocks.listInstalledInfos,
      listRuntimeInfos: vi.fn(),
    }),
  }
})
vi.mock('../../src/services/tool-installer', () => ({
  getToolInstaller: () => ({
    getState: mocks.getState,
    isSupported: mocks.isSupported,
    latestVersion: vi.fn(),
    runtimeTarget: vi.fn(),
    isMacDeepSeekHarness: () => false,
  }),
  isInstallableRuntimeType: () => true,
}))
vi.mock('../../src/services/login-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/login-shell')>()
  return { ...actual, getLoginEnvironment: mocks.loginEnvironment }
})
vi.mock('../../src/services/git-dependency', () => ({
  getGitDependency: () => ({ getInfo: vi.fn() }),
  isGitBashRequiredRuntime: () => false,
}))
vi.mock('../../src/runtime/engine-credentials', () => ({
  readEngineCredential: mocks.readCredential,
  readEngineCredentialSecret: mocks.readSecret,
  probeEngineLogin: mocks.probe,
}))

import {
  handleAgentModelOptions,
  handleRuntimeCredential,
  handleRuntimeInfo,
  handleRuntimeProbe,
} from '../../src/handlers/runtime'

const baseItem = {
  type: 'codex',
  supportsBuiltinModels: true,
  included: true,
  deliveryLevel: 'required' as const,
  execution: 'externalProduct' as const,
  registered: true,
  availability: 'available' as const,
}

const configured = {
  state: 'configured' as const,
  origin: 'config' as const,
  modelId: 'gpt-5.6-sol',
  modelApi: 'openai.responses' as const,
  baseUrl: 'https://relay.example/v1',
  canFetchKey: true,
}

describe('runtime engines / credential / probe', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loginEnvironment.mockResolvedValue({ PATH: '/usr/local/bin' })
    mocks.listInstalledInfos.mockReturnValue([baseItem])
    mocks.isSupported.mockReturnValue(true)
    mocks.getState.mockReturnValue({ installing: false })
    mocks.readCredential.mockResolvedValue(configured)
  })

  it('adds credential to view=engines items only', async () => {
    const result = (await handleRuntimeInfo({}, { view: 'engines' })) as {
      items: Array<{ credential: typeof configured }>
    }
    expect(result.items[0].credential).toEqual(configured)

    mocks.readCredential.mockClear()
    const status = (await handleRuntimeInfo({}, { view: 'status' })) as {
      items: Array<Record<string, unknown>>
    }
    expect(status.items[0].credential).toBeUndefined()
    expect(mocks.readCredential).not.toHaveBeenCalled()
  })

  it('orders items by the engines policy for every view', async () => {
    mocks.listInstalledInfos.mockReturnValue([
      { ...baseItem, type: 'codex' },
      { ...baseItem, type: 'goose' },
    ])
    const params = {
      engines: [
        { type: 'goose', order: 1 },
        { type: 'codex', order: 2 },
      ],
    }
    const engines = (await handleRuntimeInfo({}, { view: 'engines', ...params })) as {
      items: Array<{ type: string }>
    }
    expect(engines.items.map((item) => item.type)).toEqual(['goose', 'codex'])

    const status = (await handleRuntimeInfo({}, { view: 'status', ...params })) as {
      items: Array<{ type: string }>
    }
    expect(status.items.map((item) => item.type)).toEqual(['goose', 'codex'])
  })

  it('does not read credentials for engines that are not installed', async () => {
    mocks.listInstalledInfos.mockReturnValue([
      baseItem,
      {
        ...baseItem,
        type: 'goose',
        availability: 'unavailable' as const,
        unavailableReason: '未安装',
      },
    ])
    const result = (await handleRuntimeInfo({}, { view: 'engines' })) as {
      items: Array<{ type: string; credential: { state: string } }>
    }
    expect(mocks.readCredential).toHaveBeenCalledTimes(1)
    expect(mocks.readCredential).toHaveBeenCalledWith('codex')
    expect(result.items.find((item) => item.type === 'goose')?.credential).toMatchObject({
      state: 'none',
      canFetchKey: false,
    })
  })

  it('returns defaultModelApi from manifest profile and the default builtin model', async () => {
    mocks.readCredential.mockResolvedValue({
      state: 'configured',
      origin: 'config',
      modelId: 'deepseek-flash',
      modelApi: 'anthropic.messages',
      baseUrl: 'https://api.deepseek.com/anthropic',
      canFetchKey: true,
    })
    const result = (await handleAgentModelOptions({}, { runtimeType: 'deepseekharness' })) as {
      defaultModelApi: string
      builtinModels: { supported: boolean; items: Array<{ value: string }> }
    }
    expect(result.defaultModelApi).toBe('anthropic.messages')
    expect(result.builtinModels.supported).toBe(true)
    expect(result.builtinModels.items[0].value).toBe('')
  })

  it('returns supported=false when no local credential', async () => {
    mocks.readCredential.mockResolvedValue({
      state: 'none',
      origin: 'none',
      modelId: null,
      modelApi: null,
      baseUrl: null,
      canFetchKey: false,
    })
    const result = (await handleAgentModelOptions({}, { runtimeType: 'claude' })) as {
      defaultModelApi: string
      builtinModels: { supported: boolean; items: unknown[] }
    }
    expect(result.defaultModelApi).toBe('anthropic.messages')
    expect(result.builtinModels.supported).toBe(false)
    expect(result.builtinModels.items).toEqual([])
  })

  it('forwards credential secret and probe result', async () => {
    mocks.readSecret.mockResolvedValue({
      apiKey: 'sk-x',
      baseUrl: 'https://relay.example/v1',
      modelId: 'gpt-5.6-sol',
      modelApi: 'openai.responses',
    })
    await expect(handleRuntimeCredential({}, { runtimeType: 'codex' })).resolves.toMatchObject({
      credential: { apiKey: 'sk-x' },
    })

    mocks.probe.mockResolvedValue({ ok: false, code: 'LoginExpired', latencyMs: 12 })
    await expect(handleRuntimeProbe({}, { runtimeType: 'codex' })).resolves.toEqual({
      ok: false,
      code: 'LoginExpired',
      latencyMs: 12,
    })
  })
})
