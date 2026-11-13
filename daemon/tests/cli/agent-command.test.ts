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

const agentRow = {
  id: 1,
  computerId: 1,
  runtimeType: 'deepseekharness',
  name: 'test',
  providerId: 19,
  description: '',
  builtinModel: '',
  modelId: 'deepseek-flash[700k]',
  modelApi: 'anthropic.messages',
  reasoningEffort: 'high',
  toolsMode: 'ptc',
  order: null,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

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

describe('agent create/update 模型参数', () => {
  it('create 透传 Provider 模型参数', async () => {
    const { result, requests } = await run(
      [
        'agent',
        'create',
        '--name',
        'test',
        '--computer-id',
        '1',
        '--runtime-type',
        'deepseekharness',
        '--provider-id',
        '19',
        '--model-id',
        'deepseek-flash[700k]',
        '--model-api',
        'anthropic.messages',
        '--reasoning-effort',
        'high',
        '--tools-mode',
        'ptc',
      ],
      () => Response.json(agentRow),
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([
      {
        url: 'https://server.example.test/control/api/agent/create',
        body: {
          name: 'test',
          computerId: 1,
          runtimeType: 'deepseekharness',
          providerId: 19,
          modelId: 'deepseek-flash[700k]',
          modelApi: 'anthropic.messages',
          reasoningEffort: 'high',
          toolsMode: 'ptc',
        },
      },
    ])
  })

  it('update 透传 Provider 模型参数', async () => {
    const { result, requests } = await run(
      [
        'agent',
        'update',
        '--id',
        '1',
        '--provider-id',
        '19',
        '--model-id',
        'deepseek-flash[700k]',
        '--model-api',
        'anthropic.messages',
        '--reasoning-effort',
        'high',
        '--tools-mode',
        'ptc',
      ],
      () => Response.json(agentRow),
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([
      {
        url: 'https://server.example.test/control/api/agent/update',
        body: {
          id: 1,
          providerId: 19,
          modelId: 'deepseek-flash[700k]',
          modelApi: 'anthropic.messages',
          reasoningEffort: 'high',
          toolsMode: 'ptc',
        },
      },
    ])
  })
})

describe('runtime-type 帮助与本地校验', () => {
  it('create --help 列出 manifest 全部 Runtime 类型', async () => {
    const { result, requests } = await run(['agent', 'create', '--help'], () => Response.json({}))
    expect(result.exitCode).toBe(0)
    for (const runtimeType of RUNTIME_TYPES) expect(result.stdout).toContain(runtimeType)
    expect(result.stdout).toContain('30–90')
    expect(result.stdout).toContain('daemon 默认')
    expect(result.stdout).toContain('agent get 返回配置值')
    expect(requests).toEqual([])
  })

  it('非法 runtime-type 本地报错且不发请求', async () => {
    const { result, requests } = await run(
      ['agent', 'create', '--name', 'test', '--computer-id', '1', '--runtime-type', 'foo'],
      () => Response.json({}),
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Runtime 类型无效：foo')
    expect(requests).toEqual([])
  })
})

describe('agent 默认输出全部字段', () => {
  it('agent get 输出 Server 原始行全部字段', async () => {
    const { result } = await run(['agent', 'get', '--id', '1'], () => Response.json(agentRow))
    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      builtinModel: '',
      modelId: 'deepseek-flash[700k]',
      modelApi: 'anthropic.messages',
      reasoningEffort: 'high',
      toolsMode: 'ptc',
      order: null,
      deletedAt: null,
    })
  })

  it('agent list 保留 Server 原始字段', async () => {
    const { result } = await run(['agent', 'list'], () => Response.json({ items: [agentRow] }))
    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as { items: Array<Record<string, unknown>> }
    expect(decoded.items[0]).toMatchObject({
      modelId: 'deepseek-flash[700k]',
      modelApi: 'anthropic.messages',
      reasoningEffort: 'high',
      toolsMode: 'ptc',
    })
  })
})

describe('Server 错误透传', () => {
  it('带 provider 缺 model-api 时输出服务端错误', async () => {
    const { result } = await run(
      [
        'agent',
        'create',
        '--name',
        'test',
        '--computer-id',
        '1',
        '--runtime-type',
        'deepseekharness',
        '--provider-id',
        '19',
        '--model-id',
        'deepseek-flash[700k]',
      ],
      () =>
        Response.json(
          { code: 'InvalidParams', message: '使用模型时必须填写模型 API' },
          { status: 400 },
        ),
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('使用模型时必须填写模型 API')
  })
})
