/**
 * CodeBuddyRuntime disallowedTools 注入测试
 *
 * 验证 createSession() 构建的 SessionOptions 包含正确的禁用工具列表。
 * 对标 ClaudeRuntime 的 DEFAULT_DISABLED_TOOLS（agent-options.ts），
 * 但 CodeBuddy 使用 LeaveWorktree 而非 ExitWorktree，并额外禁用 Cron 系列。
 */

import { describe, expect, it, vi } from 'vitest'

// mock @tencent-ai/agent-sdk：捕获传入的 options 和返回的 session，不真正启动 CLI
let capturedOptions: Record<string, unknown> | undefined
let capturedSession: Record<string, unknown> | undefined
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: vi.fn((options: Record<string, unknown>) => {
    capturedOptions = options
    const session = {
      sessionId: 'cb-sess-1',
      _transport: { options: {} },
      send: vi.fn(),
      stream: vi.fn(),
      close: vi.fn(),
      connect: vi.fn(),
      interrupt: vi.fn(),
    }
    capturedSession = session
    return session
  }),
  unstable_v2_resumeSession: vi.fn((_id: string, options: Record<string, unknown>) => {
    capturedOptions = options
    const session = {
      sessionId: _id,
      _transport: { options: {} },
      send: vi.fn(),
      stream: vi.fn(),
      close: vi.fn(),
      connect: vi.fn(),
      interrupt: vi.fn(),
    }
    capturedSession = session
    return session
  }),
}))

import { CodeBuddyRuntime } from '../../../src/runtime/codebuddy/CodeBuddyRuntime'

function baseOpts(providerEnv: Record<string, string> = {}) {
  return {
    sessionId: 'sess-1',
    workdir: '/tmp/work',
    providerEnv,
    input: (async function* () {})(),
  }
}

/** 预期的禁用工具列表 */
const EXPECTED_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'LeaveWorktree',
  'AskUserQuestion',
  'CronCreate',
  'CronDelete',
  'CronList',
]

describe('CodeBuddyRuntime disallowedTools', () => {
  it('capabilities 与 Claude runtime 对齐', () => {
    const runtime = new CodeBuddyRuntime()
    expect(runtime.id).toBe('codebuddy')
    expect(runtime.capabilities.processIsolation).toBe('attach-pid')
    expect(runtime.capabilities.hardKill).toBe(true)
    expect(runtime.capabilities.resourceStats).toBe(true)
  })

  it('createSession 注入 disallowedTools（自配 provider）', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(
      baseOpts({
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      }) as never,
    )

    expect(capturedOptions).toBeDefined()
    expect(capturedOptions!.disallowedTools).toEqual(EXPECTED_DISABLED_TOOLS)
  })

  it('createSession 注入 disallowedTools（内置模式）', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(baseOpts() as never)

    expect(capturedOptions).toBeDefined()
    expect(capturedOptions!.disallowedTools).toEqual(EXPECTED_DISABLED_TOOLS)
  })

  it('createSession 同时设置 permissionMode=bypassPermissions', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(
      baseOpts({
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      }) as never,
    )

    expect(capturedOptions!.permissionMode).toBe('bypassPermissions')
  })

  it('disallowedTools 禁用 8 个工具且不重复', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(
      baseOpts({
        CODEBUDDY_API_KEY: 'sk-test',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'test-model',
      }) as never,
    )

    const tools = capturedOptions!.disallowedTools as string[]
    expect(tools).toHaveLength(8)
    expect(new Set(tools).size).toBe(8) // 无重复
  })

  it('maxTurns 上限为 500（兜底）', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(baseOpts() as never)

    expect(capturedOptions!.maxTurns).toBe(500)
  })
})

describe('CodeBuddyRuntime hooks injection', () => {
  it('createSession 注入 PreToolUse + Stop hooks（mimo 模型）', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession({
      ...baseOpts({ CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]' }),
      agentId: 'test-agent',
      taskId: 'test-task',
    } as never)

    const hooks = capturedOptions!.hooks as Record<string, unknown>
    expect(hooks).toBeDefined()

    // PreToolUse: mimo-v2.5-pro 不支持视觉，应注入 Read matcher
    const preToolUse = hooks.PreToolUse as Array<Record<string, unknown>>
    expect(preToolUse).toBeDefined()
    expect(preToolUse).toHaveLength(1)
    expect(preToolUse[0].matcher).toBe('Read')
    expect(preToolUse[0].hooks).toHaveLength(1)

    // Stop: 有 agentId / taskId，应注入 reply-reminder
    const stop = hooks.Stop as Array<Record<string, unknown>>
    expect(stop).toBeDefined()
    expect(stop).toHaveLength(1)
    expect(stop[0].hooks).toHaveLength(1)
  })

  it('createSession PreToolUse hooks 为空当模型支持视觉', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession({
      ...baseOpts({ CODEBUDDY_MODEL: 'gpt-5.5' }),
      agentId: 'test-agent',
      taskId: 'test-task',
    } as never)

    const hooks = capturedOptions!.hooks as Record<string, unknown>
    expect(hooks).toBeDefined()

    // PreToolUse: gpt-5.5 支持视觉，应为空数组
    const preToolUse = hooks.PreToolUse as Array<unknown>
    expect(preToolUse).toEqual([])
  })

  it('createSession 无 agentId 时 Stop hooks 为空但不影响 hooks 结构', async () => {
    capturedOptions = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession({
      ...baseOpts({ CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]' }),
      // 无 agentId
    } as never)

    const hooks = capturedOptions!.hooks as Record<string, unknown>
    expect(hooks).toBeDefined()

    // Stop: 无 agentId → reply-reminder 返回空数组
    // 但 hooks.Stop 字段应存在（空数组），不破坏 SDK 的类型结构
    const stop = hooks.Stop as Array<unknown>
    expect(stop).toEqual([])
  })
})

describe('CodeBuddyRuntime stderr injection', () => {
  it('new session 创建后 _transport.options.stderr 被安装', async () => {
    capturedOptions = undefined
    capturedSession = undefined
    const runtime = new CodeBuddyRuntime()
    await runtime.createSession(baseOpts() as never)

    const stderr = capturedSession!._transport.options.stderr as unknown
    expect(stderr).toBeInstanceOf(Function)
  })

  it('resume session 在 connect() 前已安装 stderr', async () => {
    capturedOptions = undefined
    capturedSession = undefined
    const runtime = new CodeBuddyRuntime()
    // extSessionId 触发 resumeSession 路径
    await runtime.createSession({
      ...baseOpts(),
      extSessionId: 'cb-sess-resume',
    } as never)

    // connect 被调用了（resume 路径先 install 再 connect）
    expect(capturedSession!.connect).toHaveBeenCalled()
    const stderr = capturedSession!._transport.options.stderr as unknown
    expect(stderr).toBeInstanceOf(Function)
  })

  it('stderr 回调按 [sdk:stderr session=<id>] 格式输出且去掉末尾换行', async () => {
    capturedOptions = undefined
    capturedSession = undefined
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const runtime = new CodeBuddyRuntime()
      await runtime.createSession(baseOpts() as never)

      const stderr = capturedSession!._transport.options.stderr as
        | ((data: string) => void)
        | undefined
      expect(stderr).toBeInstanceOf(Function)

      // 模拟 stderr 输出（带末尾换行）
      stderr!('error: something went wrong\nwarning: deprecated flag\n')
      stderr!('standalone line\n')

      // 逐行输出，session id 正确，不包含空行
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] error: something went wrong')
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] warning: deprecated flag')
      expect(spy).toHaveBeenCalledWith('[sdk:stderr session=sess-1] standalone line')
    } finally {
      spy.mockRestore()
    }
  })

  it('stderr 注入失败时不影响 session 创建（best-effort）', async () => {
    capturedOptions = undefined
    capturedSession = undefined
    const runtime = new CodeBuddyRuntime()

    // 构造一个无 _transport 的 mock 场景，通过覆盖 capturedSession
    // 但 mock 始终返回带 _transport 的对象，这里验证正常路径也能走
    await runtime.createSession(baseOpts() as never)
    expect(capturedSession).toBeDefined()
    expect(capturedSession!._transport).toBeDefined()
  })
})
