/**
 * CodeBuddyRuntime V1 Options 注入测试
 *
 * 验证 createSession() 构建的 V1 Options 包含正确的禁用工具列表、
 * permissionMode、maxTurns、hooks、stderr。createSession 不再调用
 * unstable_v2_createSession（Options 在 launchTurn 内经 query() 消费），
 * 故通过 prompt() 触发首轮 query 来捕获 options。
 */

import { describe, expect, it, vi } from 'vitest'

const mockQuery = vi.fn()
vi.mock('@tencent-ai/agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}))

import type { Options } from '@tencent-ai/agent-sdk'
import { CodeBuddyRuntime } from '../../../src/runtime/codebuddy/CodeBuddyRuntime'
import { prependBinDir } from '../../../src/services/session-path'

function makeFakeQuery() {
  const q: Record<string, unknown> = {
    transport: { process: { pid: 12345 } },
    connect: vi.fn().mockResolvedValue(undefined),
    streamInput: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    return: vi.fn().mockResolvedValue(undefined),
    [Symbol.asyncIterator]: async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok', is_error: false }
    },
  }
  return q
}

function baseOpts(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-1',
    workdir: '/tmp/work',
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: {},
    isResume: false,
    resourceScope: undefined,
    ...overrides,
  }
}

/** 触发首轮 query 并捕获其 options */
async function captureOptions(overrides: Record<string, unknown> = {}): Promise<Options> {
  mockQuery.mockClear()
  mockQuery.mockImplementation(() => makeFakeQuery())
  const runtime = new CodeBuddyRuntime()
  const session = await runtime.createSession(baseOpts(overrides) as never)
  await session.prompt({ text: 'hi' })
  await new Promise((r) => setTimeout(r, 20))
  await (session as unknown as { close(): Promise<void> }).close()
  expect(mockQuery).toHaveBeenCalled()
  return mockQuery.mock.calls[0][0].options as Options
}

const EXPECTED_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'LeaveWorktree',
  'AskUserQuestion',
  'WebFetch',
  'WebSearch',
  'ImageGen',
  'ImageEdit',
  'VideoGen',
  'WeChatReply',
  'WeComReply',
  'ComputerUse',
  'Workflow',
]

describe('CodeBuddyRuntime V1 Options', () => {
  it('disables platform-dependent and unattended-incompatible tools', async () => {
    const options = await captureOptions({
      providerEnv: {
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      },
    })

    expect(options.disallowedTools).toEqual(
      expect.arrayContaining([
        'WebFetch',
        'WebSearch',
        'ImageGen',
        'ImageEdit',
        'VideoGen',
        'WeChatReply',
        'WeComReply',
        'ComputerUse',
        'Workflow',
      ]),
    )
  })

  it('capabilities 与 Claude runtime 对齐', () => {
    const runtime = new CodeBuddyRuntime()
    expect(runtime.id).toBe('codebuddy')
    expect(runtime.capabilities.processIsolation).toBe('attach-pid')
    expect(runtime.capabilities.hardKill).toBe(true)
    expect(runtime.capabilities.resourceStats).toBe(true)
  })

  it('createSession 注入 disallowedTools（自配 provider）', async () => {
    const options = await captureOptions({
      providerEnv: {
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      },
    })
    expect(options.disallowedTools).toEqual(EXPECTED_DISABLED_TOOLS)
  })

  it('自配 provider 的 settings env 保留 daemon CLI 与任务环境', async () => {
    vi.stubEnv('BEECODEAI_PORT', '9876')
    try {
      const options = await captureOptions({
        providerEnv: {
          CODEBUDDY_API_KEY: 'sk-test',
          CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
          CODEBUDDY_MODEL: 'test-model',
        },
      })
      const extraArgs = options.extraArgs as { settings?: string }
      const settings = JSON.parse(extraArgs.settings ?? '{}') as { env?: Record<string, string> }

      expect(settings.env).toMatchObject({
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        BEECODEAI_PORT: '9876',
        BEECODEAI_AGENT_ID: 'test-agent',
        BEECODEAI_TASK_ID: 'test-task',
      })
      expect(settings.env).toMatchObject(options.env ?? {})
      expect(settings.env?.PATH).toBe(options.env?.PATH)
      expect(settings.env?.WORKBUDDY_EXTRA_PATHS).toBe(prependBinDir(''))
      expect(options.env?.WORKBUDDY_EXTRA_PATHS).toBe(prependBinDir(''))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('createSession 注入 disallowedTools（内置模式）', async () => {
    const options = await captureOptions()
    expect(options.disallowedTools).toEqual(EXPECTED_DISABLED_TOOLS)
    expect(options.extraArgs).toBeUndefined()
  })

  it('createSession 设置 permissionMode=bypassPermissions', async () => {
    const options = await captureOptions({
      providerEnv: {
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      },
    })
    expect(options.permissionMode).toBe('bypassPermissions')
  })

  it('disallowedTools 禁用 14 个工具且不重复', async () => {
    const options = await captureOptions({
      providerEnv: {
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      },
    })
    const tools = options.disallowedTools ?? []
    expect(tools).toHaveLength(14)
    expect(new Set(tools).size).toBe(14)
  })

  it('maxTurns 上限为 500（兜底）', async () => {
    const options = await captureOptions()
    expect(options.maxTurns).toBe(500)
  })
})

describe('CodeBuddyRuntime V1 hooks injection', () => {
  it('createSession 注入 PreToolUse hooks', async () => {
    const options = await captureOptions({
      providerEnv: { CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]' },
    })
    const hooks = options.hooks as Record<string, Array<Record<string, unknown>>>
    expect(hooks).toBeDefined()
    const preToolUse = hooks.PreToolUse
    expect(preToolUse).toBeDefined()
    expect(preToolUse).toHaveLength(1)
    expect(preToolUse[0].matcher).toBe('Read')
    // Stop hook 已迁移到泛化层（sink-factory），不再由 Runtime 注入
    expect(hooks.Stop).toBeUndefined()
  })

  it('createSession PreToolUse hooks 为空当模型支持视觉', async () => {
    const options = await captureOptions({ providerEnv: { CODEBUDDY_MODEL: 'gpt-5.5' } })
    const hooks = options.hooks as Record<string, Array<unknown>>
    expect(hooks.PreToolUse).toEqual([])
  })
})

describe('CodeBuddyRuntime V1 stderr injection', () => {
  it('options.stderr 按 [sdk:stderr session=<id>] 格式输出且去掉末尾换行', async () => {
    const runtime = new CodeBuddyRuntime()
    const session = await runtime.createSession(baseOpts() as never)
    await session.prompt({ text: 'hi' })
    await new Promise((r) => setTimeout(r, 20))

    const options = mockQuery.mock.calls[0][0].options as Options
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stderr = options.stderr as ((data: string) => void) | undefined
      expect(stderr).toBeInstanceOf(Function)
      stderr!('error: something went wrong\nwarning: deprecated flag\n')
      stderr!('standalone line\n')
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] error: something went wrong')
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] warning: deprecated flag')
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] standalone line')
    } finally {
      spy.mockRestore()
      await (session as unknown as { close(): Promise<void> }).close()
    }
  })
})
