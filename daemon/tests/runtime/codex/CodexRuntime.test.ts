/**
 * CodexRuntime 单元测试
 *
 * 验证 createSession() 正确构建系统提示词并传递给 thread.start()。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexRuntime } from '../../../src/runtime/codex/CodexRuntime'
import type { RuntimeSessionOptions } from '../../../src/runtime/interface'

// Mock codex-app-server-client
const mockThreadStart = vi.fn().mockResolvedValue({
  thread: { id: 'test-thread-id' },
})

vi.mock('codex-app-server-client', () => ({
  createClient: vi.fn().mockResolvedValue({
    thread: {
      start: mockThreadStart,
      resume: vi.fn(),
    },
    close: vi.fn(),
    onNotification: vi.fn(),
  }),
}))

afterEach(() => {
  mockThreadStart.mockClear()
})

describe('CodexRuntime', () => {
  const baseOpts: RuntimeSessionOptions = {
    sessionId: 'test-session',
    workdir: '/tmp/test',
    agentId: 'test-agent',
    providerEnv: {
      OPENAI_API_KEY: 'test-key',
    },
    input: (async function* () {
      // empty generator
    })(),
  }

  const agentContext = {
    agent: {
      id: 'test-agent',
      display_name: 'Test Agent',
      description: 'A test agent',
    },
    repo: {
      id: 'test-repo',
      repo_type: 'github',
      git_url: 'git@github.com:user/repo.git',
      branch: 'main',
      description: 'Test repository',
      subdirectory: null,
      local_path: null,
    },
  }

  it('应该将 agentContext 转为 baseInstructions 传给 thread.start', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        baseInstructions: expect.stringContaining('beecodeai comment create'),
      }),
    )
  })

  it('baseInstructions 应该包含 Agent 身份信息', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.baseInstructions).toContain('Test Agent')
    expect(callArgs.baseInstructions).toContain('test-agent')
  })

  it('baseInstructions 应该包含 Repo 信息', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.baseInstructions).toContain('test-repo')
    expect(callArgs.baseInstructions).toContain('git@github.com:user/repo.git')
  })

  it('没有 agentContext 时不传 baseInstructions', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext: undefined,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.baseInstructions).toBeUndefined()
  })

  it('应该传递其他 thread.start 参数', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-4',
      },
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/tmp/test',
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        model: 'gpt-4',
        baseInstructions: expect.any(String),
      }),
    )
  })

  it('应该去掉 OPENAI_MODEL 的 [1m] 后缀并解析 context window', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    })

    // thread.start() 用去掉后缀的模型名
    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'mimo-v2.5-pro',
      }),
    )
  })

  it('应该去掉 OPENAI_MODEL 的 [128k] 后缀', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'deepseek-v4-pro[128k]',
      },
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'deepseek-v4-pro',
      }),
    )
  })

  it('没有 OPENAI_MODEL 时 parseOpenAIModel 不应该抛错', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
      },
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.model).toBeUndefined()
  })

  it('[1m] 后缀解析为 clean model 名，无需报错', async () => {
    // parseOpenAIModel('mimo-v2.5-pro[1m]') → { model: 'mimo-v2.5-pro', contextWindow: 1048576 }
    // catalog file generation happens inside createClient which is mocked here,
    // so this test just verifies the model name is stripped and no crash.
    const runtime = new CodexRuntime()
    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    })

    const callArgs = mockThreadStart.mock.calls.at(-1)?.[0]
    expect(callArgs.model).toBe('mimo-v2.5-pro')
  })
})

// ═══ canResume 测试 ═══

// Mock better-sqlite3 for canResume tests — it's dynamically imported inside the method.
// Each test controls mockGet / mockPrepare / mockClose / mockDbCtor per scenario.
const mockGet = vi.fn()
const mockClose = vi.fn()
const mockPrepare = vi.fn()

vi.mock('better-sqlite3', () => ({
  default: vi.fn(function (this: Record<string, unknown>) {
    this.prepare = mockPrepare
    this.close = mockClose
    return this
  }),
}))

describe('canResume', () => {
  const testWorkdir = '/tmp/codex-can-resume-test'

  beforeEach(() => {
    vi.clearAllMocks()
    mockPrepare.mockReturnValue({ get: mockGet })
  })

  it('当 thread 存在时返回 true', async () => {
    mockGet.mockReturnValue({ '1': 1 }) // 模拟查询返回一行

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('session-1', testWorkdir)

    expect(result).toBe(true)
    expect(mockPrepare).toHaveBeenCalledWith(
      'SELECT 1 FROM threads WHERE archived = 0 AND cwd = ? LIMIT 1',
    )
    expect(mockGet).toHaveBeenCalledWith(testWorkdir)
    expect(mockClose).toHaveBeenCalled()
  })

  it('当 thread 不存在时返回 false', async () => {
    mockGet.mockReturnValue(undefined) // 模拟查询无结果

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('session-2', testWorkdir)

    expect(result).toBe(false)
  })

  it('当 DB 查询抛错时返回 false', async () => {
    mockGet.mockImplementation(() => {
      throw new Error('SQLITE_CORRUPT: database disk image is malformed')
    })

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('session-3', testWorkdir)

    expect(result).toBe(false)
  })
})
