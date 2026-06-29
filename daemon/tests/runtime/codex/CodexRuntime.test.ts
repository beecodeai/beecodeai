/**
 * CodexRuntime 单元测试
 *
 * 验证 createSession() 正确构建系统提示词并传递给 thread.start()。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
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
})
