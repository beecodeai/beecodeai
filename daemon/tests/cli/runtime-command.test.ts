import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { testContext } from './run-cli-test-helpers'

const RUNTIME_TYPES = [
  'deepseekharness',
  'pi',
  'claude',
  'codex',
  'codebuddy',
  'opencode',
  'goose',
  'kimicode',
  'mimocode',
  'qwencode',
]

const runtimeItems = [
  {
    type: 'deepseekharness',
    supportsBuiltinModels: false,
    included: true,
    deliveryLevel: 'required',
    execution: 'externalProduct',
    registered: true,
    availability: 'available',
    installable: false,
    installing: false,
    version: '1.2.3',
  },
  {
    type: 'codex',
    supportsBuiltinModels: false,
    included: true,
    deliveryLevel: 'required',
    execution: 'externalProduct',
    registered: true,
    availability: 'unavailable',
    installable: false,
    installing: false,
    unavailableReason: 'codex 未安装或无法启动',
  },
]

async function run(argv: string[], respond: () => Response) {
  const requests: Array<{ url: string; body: unknown }> = []
  const result = await runCli({
    argv,
    env: { BEECODEAI_SESSION_CONTEXT: testContext },
    cwd: '/workdir',
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const text = await request.text()
      requests.push({ url: request.url, body: text ? JSON.parse(text) : undefined })
      return respond()
    },
  })
  return { result, requests }
}

describe('runtime list', () => {
  it('输出本机 Runtime 的可用状态与原因', async () => {
    const { result, requests } = await run(['runtime', 'list'], () =>
      Response.json({ items: runtimeItems }),
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([
      {
        url: 'https://daemon.example.test/control/api/daemon/runtime/runtimeInfo',
        body: {},
      },
    ])
    const decoded = decode(result.stdout.trim()) as { items: Array<Record<string, unknown>> }
    expect(decoded.items).toHaveLength(2)
    expect(decoded.items[0]).toMatchObject({
      type: 'deepseekharness',
      availability: 'available',
      version: '1.2.3',
    })
    expect(decoded.items[1]).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'codex 未安装或无法启动',
    })
  })
})

describe('runtime options', () => {
  it('--help 列出 manifest 全部 Runtime 类型', async () => {
    const { result, requests } = await run(['runtime', 'options', '--help'], () =>
      Response.json({}),
    )
    expect(result.exitCode).toBe(0)
    for (const runtimeType of RUNTIME_TYPES) expect(result.stdout).toContain(runtimeType)
    expect(requests).toEqual([])
  })

  it('非法 runtime-type 本地报错且不发请求', async () => {
    const { result, requests } = await run(['runtime', 'options', '--runtime-type', 'foo'], () =>
      Response.json({}),
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Runtime 类型无效：foo')
    expect(requests).toEqual([])
  })

  it('调用 daemon modelOptions 并原样输出', async () => {
    const options = {
      modelApis: ['openai.chat'],
      providerRecommendations: [],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '当前 Runtime 不支持内置模型，请使用自配模型',
      },
      reasoningEfforts: [null],
      toolsModes: [],
    }
    const { result, requests } = await run(
      ['runtime', 'options', '--runtime-type', 'codebuddy'],
      () => Response.json(options),
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([
      {
        url: 'https://daemon.example.test/control/api/daemon/agent/modelOptions',
        body: { runtimeType: 'codebuddy' },
      },
    ])
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({ modelApis: ['openai.chat'], providerRecommendations: [] })
  })
})
