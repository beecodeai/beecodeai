/**
 * CodexRuntime 单元测试
 *
 * 验证 createSession() 正确构建系统提示词并传递给 thread.start()。
 */

import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexRuntime } from '../../../src/runtime/codex/CodexRuntime'
import { CodexResumeRolloutNotFoundError } from '../../../src/runtime/codex/config'
import type { RuntimeSessionOptions } from '../../../src/runtime/interface'

// Mock codex-app-server-client — 共享的 mock 对象，各测试按需控制行为
const mockThreadStart = vi.fn().mockResolvedValue({
  thread: { id: 'test-thread-id' },
})
const mockThreadRead = vi.fn().mockResolvedValue({})
const mockThreadResume = vi.fn()
const mockClientClose = vi.fn()
const mockOnRequest = vi.fn()

/** app-server 子进程 mock（ManagedAppServerClient.process getter 返回真实 ChildProcess） */
const MOCK_APP_SERVER_PID = 12345
/** Codex CLI 两层结构：wrapper (node) fork binary (rust) — binary PID */
const MOCK_BINARY_PID = 12346

const mockCreateClient = vi.fn().mockResolvedValue({
  process: { pid: MOCK_APP_SERVER_PID },
  thread: {
    start: mockThreadStart,
    resume: mockThreadResume,
    read: mockThreadRead,
  },
  close: mockClientClose,
  onNotification: vi.fn(),
  onRequest: mockOnRequest,
})

vi.mock('codex-app-server-client', () => ({
  createClient: mockCreateClient,
}))

const { mockGetCodexBundledModel } = vi.hoisted(() => ({
  mockGetCodexBundledModel: vi.fn<() => Promise<Record<string, unknown> | undefined>>(),
}))

vi.mock('../../../src/runtime/codex/model-catalog.js', () => ({
  getCodexBundledModel: mockGetCodexBundledModel,
}))

// hoisted mock — 必须在 vi.mock 之前定义（vitest hoisting 规则）
// vi.hoisted() 内不能引用模块级变量，必须自给自定
const { mockGetChildPids } = vi.hoisted(() => ({
  mockGetChildPids: vi.fn<() => number[]>().mockReturnValue([12346]),
}))

vi.mock('../../../src/runtime/codex/process-utils.js', () => ({
  getChildPids: mockGetChildPids,
}))

/** 构造 mock RuntimeResourceScope */
function createMockScope(
  overrides: Partial<import('../../../src/resources/interface').RuntimeResourceScope> = {},
): import('../../../src/resources/interface').RuntimeResourceScope {
  return {
    sessionId: 'test-session',
    attachPid: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({
      cpuUsageUsec: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      pidsCurrent: 0,
      ioStats: [],
    }),
    close: vi.fn().mockResolvedValue(undefined),
    isAlive: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

afterEach(() => {
  mockThreadStart.mockClear()
  mockGetCodexBundledModel.mockReset()
  mockOnRequest.mockClear()
})

describe('CodexRuntime', () => {
  const baseOpts: RuntimeSessionOptions = {
    sessionId: 'test-session',
    workdir: '/tmp/test',
    agentId: 'test-agent',
    providerEnv: {
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
    },
    modelProviderId: 'test-provider',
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

  it('应该将 agentContext 转为 developerInstructions 传给 thread.start', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        developerInstructions: expect.stringContaining('beecodeai comment create'),
      }),
    )
  })

  it('developerInstructions 应该包含 Agent 身份信息', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.developerInstructions).toContain('Test Agent')
    expect(callArgs.developerInstructions).toContain('test-agent')
  })

  it('developerInstructions 应该包含 Repo 信息', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.developerInstructions).toContain('test-repo')
    expect(callArgs.developerInstructions).toContain('git@github.com:user/repo.git')
  })

  it('没有 agentContext 时不传 developerInstructions', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext: undefined,
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.developerInstructions).toBeUndefined()
    expect(callArgs.baseInstructions).toBeUndefined()
  })

  it('应该传递其他 thread.start 参数', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      agentContext,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'https://provider.test/v1',
        OPENAI_MODEL: 'gpt-4',
      },
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/tmp/test',
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        model: 'gpt-4',
        developerInstructions: expect.any(String),
      }),
    )
  })

  it('应该去掉 OPENAI_MODEL 的 [1m] 后缀并解析 context window', async () => {
    mockGetCodexBundledModel.mockResolvedValueOnce(undefined)
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'https://provider.test/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    })

    // thread.start() 用去掉后缀的模型名
    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'mimo-v2.5-pro',
      }),
    )
    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    expect(args).toContain('model_auto_compact_token_limit=665000')
  })

  it('应该去掉 OPENAI_MODEL 的 [128k] 后缀', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'https://provider.test/v1',
        OPENAI_MODEL: 'deepseek-v4-pro[128k]',
      },
    })

    expect(mockThreadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'deepseek-v4-pro',
      }),
    )
  })

  it('按 bundled Catalog 的有效窗口 70% 配置自动压缩阈值', async () => {
    mockGetCodexBundledModel.mockResolvedValueOnce({
      slug: 'gpt-5.6-terra',
      context_window: 272000,
      max_context_window: 272000,
      effective_context_window_percent: 95,
    })
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-5.6-terra',
      },
    })

    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    expect(args).toContain('model_auto_compact_token_limit=180880')
  })

  it('为未知模型生成 256k Catalog 并按有效窗口 70% 配置自动压缩阈值', async () => {
    mockGetCodexBundledModel.mockResolvedValueOnce(undefined)
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'unknown-model',
      },
    })

    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    const catalogArg = args.find((arg) => arg.startsWith('model_catalog_json='))
    expect(catalogArg).toBeDefined()
    const catalogPath = JSON.parse(catalogArg!.slice('model_catalog_json='.length))
    expect(JSON.parse(readFileSync(catalogPath, 'utf8')).models).toMatchObject([
      {
        slug: 'unknown-model',
        context_window: 256000,
        max_context_window: 256000,
        effective_context_window_percent: 95,
      },
    ])
    expect(args).toContain('model_auto_compact_token_limit=170240')
  })

  it('catalog 查询失败且无显式窗口时降级为默认阈值且不中断 session', async () => {
    mockGetCodexBundledModel.mockRejectedValueOnce(new Error('catalog command failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const runtime = new CodexRuntime()

    try {
      await runtime.createSession({
        ...baseOpts,
        providerEnv: {
          OPENAI_API_KEY: 'test-key',
          OPENAI_MODEL: 'gpt-5.6-terra',
        },
      })
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('using default context window for auto compaction'),
        expect.any(Error),
      )
    } finally {
      warn.mockRestore()
    }

    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    expect(args).toContain('model_auto_compact_token_limit=170240')
    expect(args.some((arg) => arg.startsWith('model_catalog_json='))).toBe(false)
  })

  it('passes a smaller explicit window to a bundled model without a catalog', async () => {
    mockGetCodexBundledModel.mockResolvedValueOnce({
      slug: 'gpt-5.6-terra',
      max_context_window: 272000,
    })
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-5.6-terra',
        OPENAI_MODEL_CONTEXT_WINDOW: '100000',
      },
    })

    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    expect(mockGetCodexBundledModel).toHaveBeenCalledWith('gpt-5.6-terra')
    expect(args).toContain('model_context_window=100000')
    expect(args).toContain('model_auto_compact_token_limit=66500')
    expect(args.some((arg) => arg.startsWith('model_catalog_json='))).toBe(false)
  })

  it('patches only context-window fields of a bundled model that exceeds its builtin maximum', async () => {
    const bundledTerra = {
      slug: 'gpt-5.6-terra',
      display_name: 'GPT-5.6-Terra',
      context_window: 272000,
      max_context_window: 272000,
      effective_context_window_percent: 95,
      supported_reasoning_levels: [{ effort: 'medium' }],
      input_modalities: ['text', 'image'],
      model_messages: { instructions_template: 'preserve me' },
      supports_parallel_tool_calls: true,
    }
    mockGetCodexBundledModel.mockResolvedValueOnce(bundledTerra)
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-5.6-terra',
        OPENAI_MODEL_CONTEXT_WINDOW: '1050000',
      },
    })

    const args = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    const catalogArg = args.find((arg) => arg.startsWith('model_catalog_json='))
    expect(catalogArg).toBeDefined()
    const path = JSON.parse(catalogArg!.slice('model_catalog_json='.length))
    const catalog = JSON.parse(readFileSync(path, 'utf8'))
    expect(catalog.models).toEqual([
      { ...bundledTerra, context_window: 1050000, max_context_window: 1050000 },
    ])
  })

  it('fails the session when loading a required bundled entry fails', async () => {
    mockGetCodexBundledModel.mockRejectedValueOnce(new Error('catalog command failed'))
    const runtime = new CodexRuntime()
    const createClientCallCount = mockCreateClient.mock.calls.length

    const create = runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-5.6-terra',
        OPENAI_MODEL_CONTEXT_WINDOW: '1050000',
      },
    })
    await expect(create).rejects.toThrow(
      'failed to load bundled catalog for provider test-provider, model gpt-5.6-terra, requested context window 1050000',
    )
    await expect(create).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'catalog command failed' }),
    })
    expect(mockCreateClient).toHaveBeenCalledTimes(createClientCallCount)
  })

  it('reports a missing provider ID as a catalog-write configuration error', async () => {
    mockGetCodexBundledModel.mockResolvedValueOnce(undefined)
    const runtime = new CodexRuntime()

    await expect(
      runtime.createSession({
        ...baseOpts,
        modelProviderId: undefined,
        providerEnv: {
          OPENAI_API_KEY: 'test-key',
          OPENAI_MODEL: 'mimo-v2',
          OPENAI_MODEL_CONTEXT_WINDOW: '128000',
        },
      }),
    ).rejects.toThrow('modelProviderId is required when configuring a model catalog')
  })

  it('generates provider-specific catalogs for unknown models with an explicit context window', async () => {
    const runtime = new CodexRuntime()
    const mimoEnv = {
      OPENAI_API_KEY: 'test-key',
      OPENAI_MODEL: 'mimo-v2',
      OPENAI_MODEL_CONTEXT_WINDOW: '1050000',
    }
    const proxyEnv = {
      ...mimoEnv,
      OPENAI_MODEL_CONTEXT_WINDOW: '128000',
    }

    await runtime.createSession({ ...baseOpts, providerEnv: mimoEnv, modelProviderId: 'mimo' })
    await runtime.createSession({
      ...baseOpts,
      providerEnv: proxyEnv,
      modelProviderId: 'mimo-proxy',
    })

    const firstArgs = mockCreateClient.mock.calls.at(-2)?.[0]?.args as string[]
    const secondArgs = mockCreateClient.mock.calls.at(-1)?.[0]?.args as string[]
    const firstCatalog = firstArgs.find((arg) => arg.startsWith('model_catalog_json='))
    const secondCatalog = secondArgs.find((arg) => arg.startsWith('model_catalog_json='))

    expect(firstCatalog).toContain('provider-bWltbw.json')
    expect(secondCatalog).toContain('provider-bWltby1wcm94eQ.json')
    expect(firstCatalog).not.toBe(secondCatalog)

    const firstPath = JSON.parse(firstCatalog!.slice('model_catalog_json='.length))
    const secondPath = JSON.parse(secondCatalog!.slice('model_catalog_json='.length))
    expect(JSON.parse(readFileSync(firstPath, 'utf8')).models[0]).toMatchObject({
      slug: 'mimo-v2',
      context_window: 1050000,
    })
    expect(JSON.parse(readFileSync(secondPath, 'utf8')).models[0]).toMatchObject({
      slug: 'mimo-v2',
      context_window: 128000,
    })
  })

  it('没有 OPENAI_MODEL 时 parseOpenAIModel 不应该抛错', async () => {
    const runtime = new CodexRuntime()

    await runtime.createSession({
      ...baseOpts,
      providerEnv: {
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'https://provider.test/v1',
      },
    })

    const callArgs = mockThreadStart.mock.calls[0][0]
    expect(callArgs.model).toBeUndefined()
  })

  it('thread.start 失败时关闭 client 并保留原错误', async () => {
    mockThreadStart.mockRejectedValueOnce(new Error('start failed'))
    const runtime = new CodexRuntime()

    await expect(runtime.createSession(baseOpts)).rejects.toThrow('start failed')
    expect(mockClientClose).toHaveBeenCalledTimes(1)
  })

  it('resume preserves the thread execution settings and disables extended history', async () => {
    mockThreadResume.mockResolvedValueOnce(undefined)
    const runtime = new CodexRuntime()
    await runtime.createSession({
      ...baseOpts,
      runtimeSessionId: 'resumed-thread',
      providerEnv: { OPENAI_API_KEY: 'test-key', OPENAI_MODEL: 'gpt-4' },
    })
    expect(mockThreadResume).toHaveBeenCalledWith({
      threadId: 'resumed-thread',
      cwd: '/tmp/test',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      model: 'gpt-4',
      persistExtendedHistory: false,
    })
  })

  it('classifies a missing rollout on resume without creating a new thread', async () => {
    mockThreadResume.mockRejectedValueOnce(
      new Error('no rollout found for thread id resumed-thread'),
    )
    const runtime = new CodexRuntime()
    await expect(
      runtime.createSession({ ...baseOpts, runtimeSessionId: 'resumed-thread' }),
    ).rejects.toBeInstanceOf(CodexResumeRolloutNotFoundError)
    expect(mockThreadStart).not.toHaveBeenCalled()
    expect(mockClientClose).toHaveBeenCalled()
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
        OPENAI_BASE_URL: 'https://provider.test/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    })

    const callArgs = mockThreadStart.mock.calls.at(-1)?.[0]
    expect(callArgs.model).toBe('mimo-v2.5-pro')
  })
})

// ═══ resourceScope attach 测试 ═══
//
// P2c: Codex app-server 有两层进程：Node.js wrapper (MainThread) → Rust binary。
// createClient 返回 client.process.pid = wrapper PID。
// 必须同时 attach binary（wrapper 的子进程）和 wrapper 到 session cgroup。

describe('CodexRuntime resourceScope 接入', () => {
  const baseOpts: RuntimeSessionOptions = {
    sessionId: 'test-session',
    workdir: '/tmp/test',
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: 'https://provider.test/v1' },
    isResume: false,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockThreadStart.mockResolvedValue({ thread: { id: 'test-thread-id' } })
    mockClientClose.mockResolvedValue(undefined)
    mockCreateClient.mockResolvedValue({
      process: { pid: MOCK_APP_SERVER_PID },
      thread: { start: mockThreadStart, resume: mockThreadResume, read: mockThreadRead },
      close: mockClientClose,
      onNotification: vi.fn(),
      onRequest: mockOnRequest,
    })
  })

  it('capabilities 声明为 attach-pid', () => {
    const runtime = new CodexRuntime()
    expect(runtime.capabilities).toEqual({
      processIsolation: 'attach-pid',
      hardKill: true,
      resourceStats: true,
    })
  })

  it('createSession 后把 binary 和 wrapper 都 attach 到 resourceScope', async () => {
    const scope = createMockScope()
    const runtime = new CodexRuntime()

    await runtime.createSession({ ...baseOpts, resourceScope: scope })

    // binary (child) 先 attach，wrapper 后 attach
    expect(scope.attachPid).toHaveBeenCalledWith(MOCK_BINARY_PID)
    expect(scope.attachPid).toHaveBeenCalledWith(MOCK_APP_SERVER_PID)
    // 一共两次 attach 调用（binary + wrapper）
    expect(scope.attachPid).toHaveBeenCalledTimes(2)
  })

  it('attach 顺序：binary 先于 wrapper（先 attach 真正吃资源的进程）', async () => {
    const order: string[] = []
    const scope = createMockScope({
      attachPid: vi.fn().mockImplementation(async (pid: number) => {
        order.push(pid === MOCK_BINARY_PID ? 'binary' : 'wrapper')
      }),
    })
    const runtime = new CodexRuntime()

    await runtime.createSession({ ...baseOpts, resourceScope: scope })

    expect(order).toEqual(['binary', 'wrapper'])
  })

  it('attach 必须在 thread.start 之前完成（先隔离再启动 turn）', async () => {
    const order: string[] = []
    const scope = createMockScope({
      attachPid: vi.fn().mockImplementation(async () => {
        order.push('attach')
      }),
    })
    mockThreadStart.mockImplementation(async () => {
      order.push('start')
      return { thread: { id: 'test-thread-id' } }
    })
    const runtime = new CodexRuntime()

    await runtime.createSession({ ...baseOpts, resourceScope: scope })

    expect(order).toEqual(['attach', 'attach', 'start'])
  })

  it('attach 失败 → close client 并抛出原始错误（fail-closed）', async () => {
    const scope = createMockScope({
      attachPid: vi.fn().mockRejectedValue(new Error('EACCES cgroup.procs')),
    })
    const runtime = new CodexRuntime()

    await expect(runtime.createSession({ ...baseOpts, resourceScope: scope })).rejects.toThrow(
      'EACCES cgroup.procs',
    )

    expect(mockClientClose).toHaveBeenCalled()
    // fail-closed：attach 失败不应继续启动 thread
    expect(mockThreadStart).not.toHaveBeenCalled()
  })

  it('binary attach 失败也触发 fail-closed（不依赖当前 scope 中已 attach 的进程）', async () => {
    // scope.attachPid 第一次调用（binary）抛出，第二次（wrapper）不应被调用
    const scope = createMockScope({
      attachPid: vi
        .fn()
        .mockRejectedValueOnce(new Error('ESRCH no such process'))
        .mockImplementation(async () => {
          /* wrapper — 不应走到这里 */
        }),
    })
    const runtime = new CodexRuntime()

    await expect(runtime.createSession({ ...baseOpts, resourceScope: scope })).rejects.toThrow(
      'ESRCH',
    )

    expect(mockClientClose).toHaveBeenCalled()
    expect(mockThreadStart).not.toHaveBeenCalled()
    // wrapper attach 不应该被调用（binary attach 已抛错）
    expect(scope.attachPid).toHaveBeenCalledTimes(1)
  })

  it('childPids 为空时只 attach wrapper（向后兼容）', async () => {
    mockGetChildPids.mockReturnValue([])
    const scope = createMockScope()
    const runtime = new CodexRuntime()

    await runtime.createSession({ ...baseOpts, resourceScope: scope })

    // 只有 wrapper pid
    expect(scope.attachPid).toHaveBeenCalledWith(MOCK_APP_SERVER_PID)
    expect(scope.attachPid).toHaveBeenCalledTimes(1)
  })

  it('无 resourceScope 时正常创建 session（Noop/未接入兼容）', async () => {
    const runtime = new CodexRuntime()
    const session = await runtime.createSession({ ...baseOpts })
    expect(session).toBeDefined()
    expect(mockThreadStart).toHaveBeenCalled()
  })
})

// ═══ canResume 测试 ═══
//
// 模式与 OpenCodeRuntime.canResume 测试对齐：
//   查 DB 取 runtime_session_id → 通过 SDK 验证 thread 是否存在

// hoisted mocks（vi.hoisted 保证在 vi.mock 工厂之前可用）
const { mockGetSessionForCanResume } = vi.hoisted(() => ({
  mockGetSessionForCanResume: vi.fn(),
}))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSessionForCanResume(...args),
}))

describe('CodexRuntime.canResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 恢复 createClient 默认行为
    mockCreateClient.mockResolvedValue({
      thread: {
        start: mockThreadStart,
        resume: mockThreadResume,
        read: mockThreadRead,
      },
      close: mockClientClose,
      onNotification: vi.fn(),
    })
  })

  it('runtime session ID 为空 → false', async () => {
    const runtime = new CodexRuntime()
    const result = await runtime.canResume('', '/tmp/test')
    expect(result).toBe(false)
    expect(mockCreateClient).not.toHaveBeenCalled()
  })

  it('thread.read 成功 → true', async () => {
    mockThreadRead.mockResolvedValue({})

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('thread-123', '/tmp/test')

    expect(result).toBe(true)
    expect(mockThreadRead).toHaveBeenCalledWith({
      threadId: 'thread-123',
      includeTurns: false,
    })
    expect(mockClientClose).toHaveBeenCalled()
  })

  it('thread.read 失败（thread 不存在） → false', async () => {
    mockThreadRead.mockRejectedValue(new Error('Thread not found'))

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('stale-thread', '/tmp/test')

    expect(result).toBe(false)
    expect(mockClientClose).toHaveBeenCalled()
  })

  it('createClient 抛错 → false（优雅降级）', async () => {
    mockCreateClient.mockRejectedValue(new Error('Connection refused'))

    const runtime = new CodexRuntime()
    const result = await runtime.canResume('thread-err', '/tmp/test')

    expect(result).toBe(false)
  })
})

// ═══ pre-session notification capture 测试 ═══
//
// thread.start/thread.resume 请求期间，app-server 可能立即回推 notification
// （thread/started、thread/status 等）。此时 CodexRuntimeSession 尚未构造，
// CodexRuntime 必须先 buffer 这些 notification，构造 Session 后按原序移交为
// 唯一 raw RuntimeOutput——pre-session 阶段不能丢 raw。这是本 PR 修复的核心
// 新路径，之前的 mock onNotification 是空 vi.fn()，对此零覆盖。

describe('CodexRuntime pre-session notification capture', () => {
  let notificationListeners: Array<(n: { method?: string; params?: unknown }) => void>
  let requestListeners: Array<(request: unknown) => void>
  let unsubscribeCalls: number

  const baseOpts: RuntimeSessionOptions = {
    sessionId: 'test-session',
    workdir: '/tmp/test',
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: 'https://provider.test/v1' },
    isResume: false,
    input: (async function* () {})(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    notificationListeners = []
    requestListeners = []
    unsubscribeCalls = 0
    mockCreateClient.mockResolvedValue({
      process: { pid: MOCK_APP_SERVER_PID },
      thread: { start: mockThreadStart, resume: mockThreadResume, read: mockThreadRead },
      close: mockClientClose,
      onNotification: vi.fn((listener) => {
        notificationListeners.push(listener)
        return () => {
          unsubscribeCalls++
          const idx = notificationListeners.indexOf(listener)
          if (idx !== -1) notificationListeners.splice(idx, 1)
        }
      }),
      onRequest: vi.fn((listener) => {
        requestListeners.push(listener)
        return () => {
          unsubscribeCalls++
          const idx = requestListeners.indexOf(listener)
          if (idx !== -1) requestListeners.splice(idx, 1)
        }
      }),
    })
    mockThreadStart.mockResolvedValue({ thread: { id: 'test-thread-id' } })
    mockThreadResume.mockResolvedValue(undefined)
    mockClientClose.mockResolvedValue(undefined)
    mockGetChildPids.mockReturnValue([MOCK_BINARY_PID])
  })

  async function collectOutputs(
    session: Awaited<ReturnType<CodexRuntime['createSession']>>,
  ): Promise<Array<{ raw?: { method?: string }; rawContentType?: string; normalized: unknown[] }>> {
    const outputs: Array<{
      raw?: { method?: string }
      rawContentType?: string
      normalized: unknown[]
    }> = []
    const stream = (async () => {
      for await (const o of session.messages()) outputs.push(o as never)
    })()
    await new Promise((r) => setTimeout(r, 20))
    await session.close()
    await stream
    return outputs
  }

  function fire(method: string, params: Record<string, unknown>): void {
    for (const listener of [...notificationListeners]) listener({ method, params })
  }

  function fireRequest(request: unknown): void {
    for (const listener of [...requestListeners]) listener(request)
  }

  it('rejects and persists a server request emitted while starting a thread', async () => {
    const respond = vi.fn().mockResolvedValue(undefined)
    const respondError = vi.fn().mockResolvedValue(undefined)
    mockThreadStart.mockImplementation(async () => {
      fireRequest({
        id: 7,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'test-thread-id', command: 'rm -f marker' },
        respond,
        respondError,
      })
      await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ decision: 'decline' }))
      return { thread: { id: 'test-thread-id' } }
    })

    const runtime = new CodexRuntime()
    const session = await runtime.createSession(baseOpts)
    const outputs = await collectOutputs(session)
    const requestEvents = outputs.filter(
      (output) =>
        (output.raw as { type?: string } | undefined)?.type === 'server_request' ||
        (output.raw as { type?: string } | undefined)?.type === 'server_request_response',
    )

    expect(respondError).not.toHaveBeenCalled()
    expect(requestEvents.map((output) => output.raw)).toEqual([
      {
        type: 'server_request',
        id: 7,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'test-thread-id', command: 'rm -f marker' },
      },
      {
        type: 'server_request_response',
        id: 7,
        method: 'item/commandExecution/requestApproval',
        result: { decision: 'decline' },
      },
    ])
  })

  it('persists notification emitted during thread.start as raw exactly-once', async () => {
    mockThreadStart.mockImplementation(async () => {
      fire('thread/started', { threadId: 'test-thread-id' })
      return { thread: { id: 'test-thread-id' } }
    })

    const runtime = new CodexRuntime()
    const session = await runtime.createSession(baseOpts)
    const outputs = await collectOutputs(session)

    // 一条上游 notification 恰好产出一条 raw（onNotification 是唯一 writer，无双写）。
    const started = outputs.filter((o) => o.raw?.method === 'thread/started')
    expect(started).toHaveLength(1)
    expect(started[0].normalized).toEqual([])
    expect(typeof started[0].rawContentType).toBe('string')
  })

  it('preserves arrival order of pre-start notifications', async () => {
    mockThreadStart.mockImplementation(async () => {
      fire('thread/status', { threadId: 'test-thread-id', status: 'active' })
      fire('thread/started', { threadId: 'test-thread-id' })
      return { thread: { id: 'test-thread-id' } }
    })

    const runtime = new CodexRuntime()
    const session = await runtime.createSession(baseOpts)
    const outputs = await collectOutputs(session)

    const methods = outputs
      .map((o) => o.raw?.method)
      .filter((m): m is string => typeof m === 'string' && m.startsWith('thread/'))
    expect(methods).toEqual(['thread/status', 'thread/started'])
  })

  it('persists notification emitted during thread.resume as raw exactly-once', async () => {
    mockThreadResume.mockImplementation(async () => {
      fire('thread/resumed', { threadId: 'ext-thread' })
      return undefined
    })

    const runtime = new CodexRuntime()
    const session = await runtime.createSession({ ...baseOpts, runtimeSessionId: 'ext-thread' })
    const outputs = await collectOutputs(session)

    const resumed = outputs.filter((o) => o.raw?.method === 'thread/resumed')
    expect(resumed).toHaveLength(1)
  })

  it('persists app-server stderr as raw session output', async () => {
    const runtime = new CodexRuntime()
    const session = await runtime.createSession(baseOpts)
    const createOptions = mockCreateClient.mock.calls[0]![0] as {
      stderr: { write(chunk: string): boolean }
    }
    const output = session.messages().next()

    createOptions.stderr.write('app-server diagnostic\n')

    await expect(output).resolves.toMatchObject({
      value: {
        raw: { source: 'codex-stderr', message: 'app-server diagnostic' },
        rawContentType: 'stderr',
      },
    })
    await session.close()
  })

  it('thread.start reject unsubscribes the listener before closing client', async () => {
    mockThreadStart.mockRejectedValue(new Error('start boom'))
    const runtime = new CodexRuntime()
    await expect(runtime.createSession(baseOpts)).rejects.toThrow('start boom')
    expect(unsubscribeCalls).toBe(2)
    expect(mockClientClose).toHaveBeenCalledTimes(1)
  })

  it('thread.resume reject unsubscribes the listener before closing client', async () => {
    mockThreadResume.mockRejectedValue(new Error('resume boom'))
    const runtime = new CodexRuntime()
    await expect(
      runtime.createSession({ ...baseOpts, runtimeSessionId: 'ext-thread' }),
    ).rejects.toThrow('resume boom')
    expect(unsubscribeCalls).toBe(2)
    expect(mockClientClose).toHaveBeenCalledTimes(1)
  })
})
