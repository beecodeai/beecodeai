import { describe, expect, it, vi } from 'vitest'
import {
  type AntigravityCatalogConnection,
  antigravityCatalogFailureDetail,
  antigravityCatalogFailureMessage,
  readAntigravityModelCatalogFromSession,
} from '../../../src/runtime/antigravity/model-catalog'

function modelOption(currentValue: string, options: unknown[]) {
  return { id: 'model', currentValue, options }
}

function thoughtOption(options: unknown[]) {
  return {
    id: 'thought_level',
    currentValue: options[0] ? (options[0] as { value: string }).value : '',
    options,
  }
}

const MODEL_LIST = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
]

const INITIAL_OPTIONS = [
  modelOption('gemini-4-neon', MODEL_LIST),
  thoughtOption([
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra' },
  ]),
]

function fakeConnection(): {
  conn: AntigravityCatalogConnection
  calls: Array<{ sessionId: string; configId: string; value: string }>
} {
  const calls: Array<{ sessionId: string; configId: string; value: string }> = []
  const conn: AntigravityCatalogConnection = {
    newSession: vi.fn(),
    setSessionConfigOption: vi.fn(async (params) => {
      calls.push(params)
      if (params.value === 'gemini-4-carbon') {
        return {
          configOptions: [
            modelOption('gemini-4-carbon', MODEL_LIST),
            thoughtOption([
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]),
          ],
        }
      }
      if (params.value === 'gemini-pro-orchestrator-neon') {
        return {
          configOptions: [modelOption('gemini-pro-orchestrator-neon', MODEL_LIST)],
        }
      }
      throw new Error(`unexpected ${params.value}`)
    }),
    closeSession: vi.fn(),
  }
  return { conn, calls }
}

describe('readAntigravityModelCatalogFromSession', () => {
  it('maps models in ACP order, switches non-current models, and keeps raw thought_level values', async () => {
    const { conn, calls } = fakeConnection()
    const catalog = await readAntigravityModelCatalogFromSession(conn, 'session-1', INITIAL_OPTIONS)

    expect(catalog).toEqual([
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
    ])
    expect(calls).toEqual([
      {
        sessionId: 'session-1',
        configId: 'model',
        value: 'gemini-4-carbon',
      },
      {
        sessionId: 'session-1',
        configId: 'model',
        value: 'gemini-pro-orchestrator-neon',
      },
    ])
  })

  it('returns default only for model options with an empty list (without switching)', async () => {
    const conn: AntigravityCatalogConnection = {
      newSession: vi.fn(),
      setSessionConfigOption: vi.fn(),
      closeSession: vi.fn(),
    }
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [modelOption('', [])]),
    ).resolves.toEqual([])
    expect(conn.setSessionConfigOption).not.toHaveBeenCalled()
  })

  it('falls back displayName to value and handles missing thought_level as no effort options', async () => {
    const conn: AntigravityCatalogConnection = {
      newSession: vi.fn(),
      setSessionConfigOption: vi.fn(),
      closeSession: vi.fn(),
    }
    const catalog = await readAntigravityModelCatalogFromSession(conn, 's', [
      modelOption('gemini-4-carbon', [{ value: 'gemini-4-carbon', name: '  ' }]),
    ])
    expect(catalog).toEqual([
      { value: 'gemini-4-carbon', displayName: 'gemini-4-carbon', reasoningEffortOptions: [] },
    ])
  })

  it('rejects protocol structure anomalies instead of silently returning default', async () => {
    const conn: AntigravityCatalogConnection = {
      newSession: vi.fn(),
      setSessionConfigOption: vi.fn(),
      closeSession: vi.fn(),
    }
    await expect(readAntigravityModelCatalogFromSession(conn, 's', undefined)).rejects.toThrow(
      /缺少 configOptions/u,
    )
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [thoughtOption([])]),
    ).rejects.toThrow(/缺少 model 配置项/u)
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [{ id: 'model', currentValue: '' }]),
    ).rejects.toThrow(/model 配置项缺少 options/u)
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [
        modelOption('', [{ value: '', name: 'Empty' }]),
      ]),
    ).rejects.toThrow(/model.options 数据无效/u)
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [
        modelOption('gemini-4-neon', MODEL_LIST),
        { id: 'thought_level', currentValue: 'low', options: 'bad' },
      ]),
    ).rejects.toThrow(/thought_level 配置项缺少 options/u)
  })

  it('maps internal catalog failures to short user-facing Chinese without implementation terms', () => {
    const cases: Array<[Error, string]> = [
      [new Error('读取 Google Antigravity 模型列表超时（20000 毫秒）'), '读取模型列表超时，请重试'],
      [
        new Error('Google Antigravity 账号认证失败，请重新登录：ACP connection closed'),
        'Google Antigravity 登录状态异常，请重新登录',
      ],
      [new Error('无法定位 agy 可执行文件'), '未找到 Google Antigravity，请检查安装'],
      [
        new Error('ACP session/new 缺少 configOptions'),
        'Google Antigravity 返回的模型信息异常，请重试',
      ],
      [
        new Error('ACP configOptions 缺少 model 配置项'),
        'Google Antigravity 返回的模型信息异常，请重试',
      ],
      [
        new Error('ACP session/new 未返回 sessionId'),
        'Google Antigravity 返回的模型信息异常，请重试',
      ],
      [
        new Error('AntigravityRuntime: failed to connect: ACP connection closed'),
        '暂时无法连接 Google Antigravity，请重试',
      ],
      [
        new Error('读取 Google Antigravity 模型列表失败：读取 Google Antigravity 模型列表失败'),
        '暂时无法读取模型列表，请重试',
      ],
    ]
    for (const [error, expected] of cases) {
      expect(antigravityCatalogFailureMessage(error)).toBe(expected)
      expect(antigravityCatalogFailureMessage(error)).not.toMatch(
        /ACP|configOptions|session\/new|model\.options|20000 毫秒|读取 Google Antigravity 模型列表失败：/u,
      )
    }
  })

  it('preserves an unknown external error verbatim and keeps full cause detail for logs', () => {
    expect(antigravityCatalogFailureMessage(new Error('Google 服务暂时不可用，请稍后再试'))).toBe(
      'Google 服务暂时不可用，请稍后再试',
    )
    expect(antigravityCatalogFailureMessage(new Error('  '))).toBe('暂时无法读取模型列表，请重试')
    const error = new Error('外层超时', { cause: new Error('底层 ACP 原始错误') })
    const detail = antigravityCatalogFailureDetail(error)
    expect(detail).toContain('外层超时')
    expect(detail).toContain('底层 ACP 原始错误')
  })

  it('rejects set_config_option response missing configOptions', async () => {
    const conn: AntigravityCatalogConnection = {
      newSession: vi.fn(),
      setSessionConfigOption: vi.fn().mockResolvedValue({}),
      closeSession: vi.fn(),
    }
    await expect(
      readAntigravityModelCatalogFromSession(conn, 's', [
        modelOption('gemini-4-neon', MODEL_LIST),
        thoughtOption([{ value: 'low', name: 'Low' }]),
      ]),
    ).rejects.toThrow(/set_config_option\(model\) 缺少 configOptions/u)
  })
})
