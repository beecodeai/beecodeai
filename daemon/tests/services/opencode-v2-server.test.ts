import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildOpenCodeV2Config,
  createOpenCodeV2Client,
  generateOpenCodeServerPassword,
  parseOpenCodeV2ListeningUrl,
} from '../../src/services/opencode-v2-server'

function makeProvider(overrides: Record<string, unknown> = {}) {
  return {
    providerId: 1,
    providerKey: 'test',
    apiKey: 'key',
    baseURL: 'http://127.0.0.1:9000/v1',
    modelID: 'mock',
    format: 'openai' as const,
    ...overrides,
  }
}

describe('OpenCode v2 config builder', () => {
  it('OpenAI 兼容 provider 使用 v2 providers 结构', () => {
    const config = buildOpenCodeV2Config([
      makeProvider({
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoningEffort: 'high',
      }),
    ])
    expect(config).toMatchObject({
      providers: {
        test: {
          name: 'test',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:9000/v1', apiKey: 'key' },
          models: {
            mock: {
              name: 'mock',
              capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
              settings: { reasoningEffort: 'high' },
            },
          },
        },
      },
      tools: { question: false },
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'question', resource: '*', effect: 'deny' },
      ],
    })
  })

  it('Anthropic provider 用 anthropic-compatible 包', () => {
    const config = buildOpenCodeV2Config([makeProvider({ format: 'anthropic' })])
    expect((config.providers as Record<string, { package: string }>).test?.package).toBe(
      '@opencode/ai/providers/anthropic-compatible',
    )
  })

  it('builtin 模式不写 providers，但仍关闭 question 与放行权限', () => {
    const config = buildOpenCodeV2Config([])
    expect(config).not.toHaveProperty('providers')
    expect(config.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'question', resource: '*', effect: 'deny' },
    ])
  })

  it('instructions 与 v2 compaction buffer 百分比', () => {
    const config = buildOpenCodeV2Config([], {
      instructions: ['/data/runtime/opencode/1.md'],
      compaction: { percent: 75, contextWindow: 200_000, productVersion: 'opencode v2.6.3' },
    })
    expect(config.instructions).toEqual(['/data/runtime/opencode/1.md'])
    expect(config.compaction).toEqual({ auto: true, buffer: '25%' })
  })
})

describe('OpenCode v2 server helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('解析 v2 启动输出并忽略无关行', () => {
    expect(parseOpenCodeV2ListeningUrl('server listening on http://127.0.0.1:41341')).toBe(
      'http://127.0.0.1:41341',
    )
    expect(parseOpenCodeV2ListeningUrl('server password secret')).toBeNull()
  })

  it('随机密码非空且不重复', () => {
    const a = generateOpenCodeServerPassword()
    const b = generateOpenCodeServerPassword()
    expect(a.length).toBeGreaterThan(20)
    expect(a).not.toBe(b)
  })

  it('客户端带 Basic opencode:<password> 鉴权头', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ version: '2.6.3', pid: 1, hostname: 'h', urls: [], paths: {} }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = createOpenCodeV2Client({ baseUrl: 'http://127.0.0.1:9999', password: 'pw' })
    await client.server.info()
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from('opencode:pw').toString('base64')}`,
    )
  })
})
