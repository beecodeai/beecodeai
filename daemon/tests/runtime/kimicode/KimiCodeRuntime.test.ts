/**
 * KimiCodeRuntime 单元测试
 *
 * 验证 createSession() 正确桥接 daemon provider env → KIMI_MODEL_* 环境变量。
 * 本次修复的根因是字段名 ANTHROPIC_API_KEY → ANTHROPIC_AUTH_TOKEN，
 * 测试确保三种 provider 类型（anthropic/openai/kimi）的 env 桥接正确，
 * 以及缺 key 时错误提示包含正确的字段名。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeSessionOptions } from '../../../src/runtime/interface'
import { KimiCodeRuntime } from '../../../src/runtime/kimicode/KimiCodeRuntime'

// ─── mock @botiverse/kimi-code-sdk ─────────────────────────────────────

function makeKimiSession(id = 'mock-kimi-session-id') {
  return {
    id,
    onEvent: vi.fn(() => () => {}),
    setApprovalHandler: vi.fn(),
    prompt: vi.fn(),
    cancel: vi.fn(),
    getUsage: vi.fn(),
    close: vi.fn(),
  }
}

const mockCreateSession = vi.fn().mockResolvedValue(makeKimiSession())
const mockResumeSession = vi.fn().mockResolvedValue(makeKimiSession())
const mockListSessions = vi.fn().mockResolvedValue([])
const mockHarnessClose = vi.fn()

const mockCreateKimiHarness = vi.fn().mockReturnValue({
  createSession: mockCreateSession,
  resumeSession: mockResumeSession,
  listSessions: mockListSessions,
  close: mockHarnessClose,
})

vi.mock('@botiverse/kimi-code-sdk', () => ({
  createKimiHarness: mockCreateKimiHarness,
}))

// ─── helpers ───────────────────────────────────────────────────────────

/** 保存/恢复 KIMI_MODEL_* env vars，避免测试间污染 */
function saveRestoreEnv() {
  const saved: Record<string, string | undefined> = {}
  const keys = [
    'KIMI_MODEL_PROVIDER_TYPE',
    'KIMI_MODEL_API_KEY',
    'KIMI_MODEL_BASE_URL',
    'KIMI_MODEL_NAME',
  ]
  for (const k of keys) {
    saved[k] = process.env[k]
  }
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = saved[k]
      }
    }
  }
}

const baseOpts: RuntimeSessionOptions = {
  sessionId: 'test-session',
  workdir: '/tmp/test-workdir',
  agentId: 'test-agent',
  taskId: 'test-task',
  providerEnv: {},
  input: (async function* () {
    // empty
  })(),
  isResume: false,
}

async function collectInputText(input: AsyncIterable<SDKUserMessage>): Promise<string[]> {
  const result: string[] = []
  for await (const msg of input) {
    const content = msg.message.content
    if (typeof content === 'string') {
      result.push(content)
    } else if (Array.isArray(content)) {
      result.push(
        content
          .filter((part) => part.type === 'text')
          .map((part) => ('text' in part ? part.text : ''))
          .join('\n'),
      )
    }
  }
  return result
}

// ─── tests ─────────────────────────────────────────────────────────────

describe('KimiCodeRuntime.createSession', () => {
  let restoreEnv: () => void

  beforeEach(() => {
    restoreEnv = saveRestoreEnv()
    vi.clearAllMocks()
    // 重置 mock 默认返回值
    mockCreateSession.mockResolvedValue(makeKimiSession())
    mockResumeSession.mockResolvedValue(makeKimiSession())
  })

  afterEach(() => {
    restoreEnv()
  })

  // ── 缺 key → 抛错 + 正确字段名 ──

  it('providerEnv 为空时抛错，提示 ANTHROPIC_AUTH_TOKEN（非 ANTHROPIC_API_KEY）', async () => {
    const runtime = new KimiCodeRuntime()
    await expect(runtime.createSession({ ...baseOpts, providerEnv: {} })).rejects.toThrow(
      'ANTHROPIC_AUTH_TOKEN',
    )

    // 不应包含旧字段名
    await expect(runtime.createSession({ ...baseOpts, providerEnv: {} })).rejects.not.toThrow(
      'ANTHROPIC_API_KEY',
    )
  })

  it('三个字段都缺失时抛错，错误提示包含所有支持的字段名', async () => {
    const runtime = new KimiCodeRuntime()
    await expect(
      runtime.createSession({ ...baseOpts, providerEnv: { SOME_OTHER: 'x' } }),
    ).rejects.toThrow('need ANTHROPIC_AUTH_TOKEN, OPENAI_API_KEY, or KIMI_API_KEY')
  })

  // ── Anthropic 分支 ──

  it('ANTHROPIC_AUTH_TOKEN 存在时走 anthropic 分支，桥接 KIMI_MODEL_* env', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
      ANTHROPIC_BASE_URL: 'https://api.example.com/anthropic',
      ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('anthropic')
    expect(process.env.KIMI_MODEL_API_KEY).toBe('sk-test-token')
    expect(process.env.KIMI_MODEL_BASE_URL).toBe('https://api.example.com/anthropic')
    // [1m] 后缀被 parseModelWithContextWindow 剥离
    expect(process.env.KIMI_MODEL_NAME).toBe('deepseek-v4-pro')

    // harness.createSession 被调用（不传 model：由 env 模型配置注入 defaultModel）
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'test-session',
        workDir: '/tmp/test-workdir',
        permission: 'yolo',
      }),
    )
    // 不应传 model（会让 SDK 找不到 config.models 别名而报错）
    expect(mockCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ model: expect.anything() }),
    )
  })

  it('agentContext 存在时在输入流前注入 BeecodeAI system prompt', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
      ANTHROPIC_MODEL: 'deepseek-v4-pro',
    }

    const session = await runtime.createSession({
      ...baseOpts,
      providerEnv,
      agentContext: {
        agent: {
          id: 'test-kimicode',
          display_name: 'Test KimiCode',
          description: 'test runtime',
        },
        repo: {
          id: 'repo-1',
          repo_type: 'test',
          git_url: '',
          branch: 'main',
          description: 'test repo',
          subdirectory: '',
          local_path: '/workspace',
        },
      },
      input: (async function* () {
        yield {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'reply ok' }],
          },
          parent_tool_use_id: null,
        } as SDKUserMessage
      })(),
    })

    const input = (session as unknown as { input: AsyncIterable<SDKUserMessage> }).input
    const texts = await collectInputText(input)

    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain('beecodeai comment create')
    expect(texts[0]).toContain('test-kimicode')
    expect(texts[1]).toBe('reply ok')
  })

  it('ANTHROPIC_AUTH_TOKEN 存在但无 ANTHROPIC_MODEL 时，model 为空但不会抛错', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      ANTHROPIC_AUTH_TOKEN: 'sk-token',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('anthropic')
    expect(process.env.KIMI_MODEL_API_KEY).toBe('sk-token')
    expect(process.env.KIMI_MODEL_NAME).toBe('')

    // createSession 不传 model（env 模型配置负责 defaultModel）
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'test-session',
        workDir: '/tmp/test-workdir',
        permission: 'yolo',
      }),
    )
  })

  it('ANTHROPIC_AUTH_TOKEN 无 BASE_URL 时，baseUrl 为空串', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      ANTHROPIC_AUTH_TOKEN: 'sk-token',
      ANTHROPIC_MODEL: 'test-model',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_BASE_URL).toBe('')
  })

  // ── OpenAI 分支 ──

  it('OPENAI_API_KEY 存在且无 ANTHROPIC_AUTH_TOKEN 时走 openai 分支', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
      OPENAI_MODEL: 'gpt-5.5',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('openai')
    expect(process.env.KIMI_MODEL_API_KEY).toBe('sk-openai-key')
    expect(process.env.KIMI_MODEL_BASE_URL).toBe('https://api.openai.com/v1')
    expect(process.env.KIMI_MODEL_NAME).toBe('gpt-5.5')
  })

  it('OPENAI_API_KEY 存在但无 ANTHROPIC_AUTH_TOKEN 时，正确桥接 openai model', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('openai')
    expect(process.env.KIMI_MODEL_NAME).toBe('mimo-v2.5-pro')
  })

  // ── Kimi 分支（fallback）──

  it('仅有 KIMI_API_KEY 时走 kimi fallback 分支', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      KIMI_API_KEY: 'sk-kimi-key',
      KIMI_MODEL: 'kimi-for-coding',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('kimi')
    expect(process.env.KIMI_MODEL_API_KEY).toBe('sk-kimi-key')
    expect(process.env.KIMI_MODEL_NAME).toBe('kimi-for-coding')
  })

  it('仅有 KIMI_API_KEY 但无 KIMI_MODEL 时，使用兜底 model 名', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      KIMI_API_KEY: 'sk-kimi-key',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('kimi')
    expect(process.env.KIMI_MODEL_NAME).toBe('kimi-for-coding')
  })

  // ── 优先级：ANTHROPIC_AUTH_TOKEN 优先 ──

  it('同时存在 ANTHROPIC_AUTH_TOKEN 和 OPENAI_API_KEY 时，优先走 anthropic', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = {
      ANTHROPIC_AUTH_TOKEN: 'sk-anthropic',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_MODEL: 'test-anthropic-model',
      OPENAI_MODEL: 'test-openai-model',
    }

    await runtime.createSession({ ...baseOpts, providerEnv })

    expect(process.env.KIMI_MODEL_PROVIDER_TYPE).toBe('anthropic')
    expect(process.env.KIMI_MODEL_API_KEY).toBe('sk-anthropic')
    expect(process.env.KIMI_MODEL_NAME).toBe('test-anthropic-model')
  })

  // ── resume 路径 ──

  it('isResume=true 时走 resumeSession，且不调 createSession', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = { ANTHROPIC_AUTH_TOKEN: 'sk-token' }

    await runtime.createSession({ ...baseOpts, providerEnv, isResume: true })

    // resumeSession 用 { id } 传参（SDK 字段名是 id，不是 sessionId）
    expect(mockResumeSession).toHaveBeenCalledWith({ id: 'test-session' })
    expect(mockResumeSession).toHaveBeenCalledTimes(1)
    // 不应新建 session
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('isResume=true 且 resumeSession 抛错时，fallback 到 createSession 并 console.warn', async () => {
    const runtime = new KimiCodeRuntime()
    const providerEnv = { ANTHROPIC_AUTH_TOKEN: 'sk-token' }
    mockResumeSession.mockRejectedValue(new Error('resume boom'))

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await runtime.createSession({ ...baseOpts, providerEnv, isResume: true })

    // fallback：调了 createSession
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'test-session',
        workDir: '/tmp/test-workdir',
        permission: 'yolo',
      }),
    )
    // 且打了 warn 记录失败原因
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toContain('resume')

    warnSpy.mockRestore()
  })
})

describe('KimiCodeRuntime.canResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('listSessions 返回匹配 id → true，且按 workdir 过滤', async () => {
    mockListSessions.mockResolvedValue([{ id: 'match-me' }, { id: 'other' }])
    const runtime = new KimiCodeRuntime()
    const result = await runtime.canResume('match-me', '/tmp/wd')
    expect(result).toBe(true)
    // 带 workDir 过滤参数
    expect(mockListSessions).toHaveBeenCalledWith({ workDir: '/tmp/wd' })
    expect(mockHarnessClose).toHaveBeenCalled()
  })

  it('listSessions 无匹配 id → false', async () => {
    mockListSessions.mockResolvedValue([{ id: 'other' }])
    const runtime = new KimiCodeRuntime()
    const result = await runtime.canResume('not-found', '/tmp/wd')
    expect(result).toBe(false)
    expect(mockListSessions).toHaveBeenCalledWith({ workDir: '/tmp/wd' })
    expect(mockHarnessClose).toHaveBeenCalled()
  })

  it('listSessions 抛错 → false（优雅降级）', async () => {
    mockListSessions.mockRejectedValue(new Error('disk error'))
    const runtime = new KimiCodeRuntime()
    const result = await runtime.canResume('any', '/tmp/wd')
    expect(result).toBe(false)
  })
})
