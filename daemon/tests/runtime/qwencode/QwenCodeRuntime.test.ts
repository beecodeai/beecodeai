/**
 * QwenCodeRuntime 单元测试 — createSession
 *
 * 验证 createSession 的 QueryOptions 构造正确性：
 * - provider 配置（authType/model/env/format 映射）
 * - systemPrompt（preset.qwen_code + append）
 * - 固定选项（permissionMode:'yolo' / includePartialMessages:false）
 * - sessionId 透传
 * - stderr hook
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ─────────────────────────────────────────────────

const { mockQueryFn } = vi.hoisted(() => ({
  mockQueryFn: vi.fn(),
}))

vi.mock('@qwen-code/sdk', () => ({
  query: (...args: unknown[]) => mockQueryFn(...args),
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: vi.fn((env: Record<string, string>) => {
    if (env.ANTHROPIC_AUTH_TOKEN) {
      return {
        format: 'anthropic' as const,
        modelID: 'mimo-v2.5-pro',
        parsed: { clean: 'mimo-v2.5-pro', contextWindow: 1_000_000 },
      }
    }
    if (env.OPENAI_API_KEY) {
      return {
        format: 'openai' as const,
        modelID: 'gpt-5.1',
        parsed: { clean: 'gpt-5.1', contextWindow: undefined },
      }
    }
    return undefined
  }),
  parseModelWithContextWindow: vi.fn(),
}))

vi.mock('../../../src/services/session-path.js', () => ({
  buildBeecodeaiContextEnv: vi.fn((opts: { agentId?: string; taskId?: string }) => {
    const env: Record<string, string> = {}
    if (opts.agentId) env.BEECODEAI_AGENT_ID = opts.agentId
    if (opts.taskId) {
      env.BEECODEAI_TASK_ID = opts.taskId
      env.BEECODEAI_TASK_DIR = `/tmp/tasks/${opts.taskId}`
    }
    env.BEECODEAI_PORT = '9688'
    return env
  }),
}))

vi.mock('../../../src/services/system-prompt.js', () => ({
  buildSystemPrompt: vi.fn(
    (ctx: unknown) => `[BeeCodeAI Agent: ${(ctx as Record<string, unknown>).agent}]`,
  ),
}))

import type { RuntimeSessionOptions } from '../../../src/runtime/interface'
import { QwenCodeRuntime } from '../../../src/runtime/qwencode/QwenCodeRuntime'

function makeOptions(overrides?: Partial<RuntimeSessionOptions>): RuntimeSessionOptions {
  return {
    sessionId: 'ses-001',
    workdir: '/tmp/work',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: {
      ANTHROPIC_AUTH_TOKEN: 'key-123',
      ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
    },
    input: (async function* () {
      yield {
        type: 'user' as const,
        message: { role: 'user' as const, content: 'hello' },
        parent_tool_use_id: null,
        session_id: 'ses-001',
      }
    })(),
    isResume: false,
    agentContext: {
      agent: { id: 'agent-1', display_name: 'Test Agent', description: 'test' },
      repo: {
        id: 'repo-1',
        repo_type: 'github',
        git_url: 'git@github.com:test/repo.git',
        branch: 'main',
        description: 'test repo',
        subdirectory: null,
        local_path: null,
      },
    },
    ...overrides,
  }
}

describe('QwenCodeRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('id 和 name', () => {
    const runtime = new QwenCodeRuntime()
    expect(runtime.id).toBe('qwencode')
    expect(runtime.name).toBe('Qwen Code')
  })

  describe('createSession', () => {
    it('Anthropic provider → authType=anthropic', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions())

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.authType).toBe('anthropic')
      expect(callOptions.model).toBe('mimo-v2.5-pro')
    })

    it('OpenAI provider → authType=openai', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(
        makeOptions({
          providerEnv: {
            OPENAI_API_KEY: 'sk-123',
            OPENAI_MODEL: 'gpt-5.1',
            OPENAI_BASE_URL: 'https://api.openai.com/v1',
          },
        }),
      )

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.authType).toBe('openai')
      expect(callOptions.model).toBe('gpt-5.1')
    })

    it('固定选项：permissionMode yolo + includePartialMessages false', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions())

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.permissionMode).toBe('yolo')
      expect(callOptions.includePartialMessages).toBe(false)
    })

    it('sessionId 透传', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions({ sessionId: 'ses-custom' }))

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.sessionId).toBe('ses-custom')
    })

    it('systemPrompt 包含 buildSystemPrompt 输出', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions())

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.systemPrompt).toEqual({
        type: 'preset',
        preset: 'qwen_code',
        append: '[BeeCodeAI Agent: [object Object]]',
      })
    })

    it('agentContext 缺失时不传 systemPrompt', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions({ agentContext: undefined }))

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.systemPrompt).toBeUndefined()
    })

    it('cwd 和 env 透传', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions({ workdir: '/home/project' }))

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.cwd).toBe('/home/project')
      expect(callOptions.env).toMatchObject({
        ANTHROPIC_AUTH_TOKEN: 'key-123',
        ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_API_KEY: 'key-123',
        BEECODEAI_AGENT_ID: 'agent-1',
        BEECODEAI_TASK_ID: 'task-1',
        BEECODEAI_PORT: '9688',
      })
    })

    it('ANTHROPIC_API_KEY 已存在时不覆盖', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(
        makeOptions({
          providerEnv: {
            ANTHROPIC_AUTH_TOKEN: 'token-xyz',
            ANTHROPIC_API_KEY: 'existing-key',
            ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
          },
        }),
      )

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.env).toMatchObject({
        ANTHROPIC_AUTH_TOKEN: 'token-xyz',
        ANTHROPIC_API_KEY: 'existing-key',
        ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        BEECODEAI_AGENT_ID: 'agent-1',
        BEECODEAI_TASK_ID: 'task-1',
      })
    })

    it('stderr hook 已配置', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions())

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.stderr).toBeDefined()
      expect(typeof callOptions.stderr).toBe('function')
    })

    it('provider env 无有效 key 时 authType 回退 openai', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions({ providerEnv: { SOME_KEY: 'value' } }))

      const callOptions = mockQueryFn.mock.calls[0][0].options
      // resolveProviderModelInfo 返回 undefined → authType 走 else 分支（openai）
      expect(callOptions.authType).toBe('openai')
      expect(callOptions.model).toBeUndefined()
    })

    it('excludeTools 包含 ask_user_question 和 exit_plan_mode', async () => {
      mockQueryFn.mockReturnValue({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      })

      await new QwenCodeRuntime().createSession(makeOptions())

      const callOptions = mockQueryFn.mock.calls[0][0].options
      expect(callOptions.excludeTools).toEqual(['ask_user_question', 'exit_plan_mode'])
    })
  })
})

it('rejects incomplete OpenAI provider instead of falling back to SDK defaults', async () => {
  await expect(
    new QwenCodeRuntime().createSession(
      makeOptions({ providerEnv: { OPENAI_API_KEY: 'secret', OPENAI_MODEL: 'model' } }),
    ),
  ).rejects.toThrow('OPENAI_BASE_URL is required')
})

it.each([
  ['OPENAI_BASE_URL', { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'model' }],
  ['OPENAI_API_KEY', { OPENAI_BASE_URL: 'https://provider.test/v1', OPENAI_MODEL: 'model' }],
  ['OPENAI_MODEL', { OPENAI_BASE_URL: 'https://provider.test/v1', OPENAI_API_KEY: 'key' }],
])('reports the actual missing OpenAI key: %s', async (missingKey, providerEnv) => {
  await expect(new QwenCodeRuntime().createSession(makeOptions({ providerEnv }))).rejects.toThrow(
    `${missingKey} is required`,
  )
})
