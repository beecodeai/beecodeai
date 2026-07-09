/**
 * CodeBuddyRuntime disallowedTools 注入测试
 *
 * 验证 createSession() 构建的 SessionOptions 包含正确的禁用工具列表。
 * 对标 ClaudeRuntime 的 DEFAULT_DISABLED_TOOLS（agent-options.ts），
 * 但 CodeBuddy 使用 LeaveWorktree 而非 ExitWorktree，并额外禁用 Cron 系列。
 */

import { describe, expect, it, vi } from 'vitest'

// mock @tencent-ai/agent-sdk：捕获传入的 options，不真正启动 CLI
let capturedOptions: Record<string, unknown> | undefined
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: vi.fn((options: Record<string, unknown>) => {
    capturedOptions = options
    return {
      sessionId: 'cb-sess-1',
      send: vi.fn(),
      stream: vi.fn(),
      close: vi.fn(),
      connect: vi.fn(),
      interrupt: vi.fn(),
    }
  }),
  unstable_v2_resumeSession: vi.fn((_id: string, options: Record<string, unknown>) => {
    capturedOptions = options
    return {
      sessionId: _id,
      send: vi.fn(),
      stream: vi.fn(),
      close: vi.fn(),
      connect: vi.fn(),
      interrupt: vi.fn(),
    }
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
    expect(runtime.capabilities.hardKill).toBe(false)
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
