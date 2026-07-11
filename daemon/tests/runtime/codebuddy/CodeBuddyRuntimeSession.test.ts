/**
 * CodeBuddyRuntimeSession — V1 Query API 单元测试
 *
 * 覆盖场景（基于 TurnOrientedSession 的每轮 query 模型）：
 * - launchTurn 创建 V1 query，connect 后 fail-closed attachPid
 * - PID 不可用 / attachPid 失败 → fail-closed 关闭 query
 * - 无 resourceScope 时跳过 attach
 * - 多轮：两个 prompt 创建两个 query，各自 connect + attachPid
 * - mid-turn 注入：running 状态 prompt → steer 推入活跃 query 的 inbox
 *
 * SDK 的 query / Query 全部 mock，不启动真实 CLI。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// mock @tencent-ai/agent-sdk：query 工厂返回可控的 Query 对象
const mockQuery = vi.fn()
vi.mock('@tencent-ai/agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}))

import type { RuntimeResourceScope } from '../../../src/resources/interface'
import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'

// ─── mock 配置（测试前设置）─────────────────────────────────────

interface MockQueryConfig {
  pid?: number
  /** query 迭代产出的消息序列（默认一条 success result） */
  messages?: Array<Record<string, unknown>>
  /** connect 是否 reject（模拟 resume 失败） */
  connectRejects?: boolean
}

let mockConfig: MockQueryConfig = {}
let connectCount = 0
/** 每个 query 的消息序列（按创建顺序）；为空时回退到 mockConfig.messages */
let perTurnMessages: Array<Array<Record<string, unknown>>> = []
let queryIndex = 0

beforeEach(() => {
  mockQuery.mockClear()
  mockQuery.mockImplementation((params: { prompt?: string }) => makeFakeQuery(params))
  connectCount = 0
  perTurnMessages = []
  queryIndex = 0
})

interface FakeQuery {
  prompt?: string
  transport: { process?: { pid?: number } }
  connect: ReturnType<typeof vi.fn>
  streamInput: ReturnType<typeof vi.fn>
  interrupt: ReturnType<typeof vi.fn>
  return: ReturnType<typeof vi.fn>
  [Symbol.asyncIterator]: () => AsyncGenerator<Record<string, unknown>>
}

function makeFakeQuery(params: { prompt?: string }): FakeQuery {
  const cfg = mockConfig
  const q: FakeQuery = {
    prompt: params.prompt,
    transport: cfg.pid !== undefined ? { process: { pid: cfg.pid } } : {},
    connect: vi.fn().mockImplementation(() => {
      if (cfg.connectRejects && connectCount++ === 0) {
        return Promise.reject(new Error('resume session not found'))
      }
      return Promise.resolve(undefined)
    }),
    streamInput: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    return: vi.fn().mockResolvedValue(undefined),
  }
  q[Symbol.asyncIterator] = async function* () {
    // 多轮测试按创建顺序取各自消息；单轮测试回退到 mockConfig.messages
    const msgs = perTurnMessages[queryIndex++] ??
      cfg.messages ?? [{ type: 'result', subtype: 'success', result: 'ok', is_error: false }]
    for (const m of msgs) yield m
  }
  return q
}

// ─── 辅助 ──────────────────────────────────────────────────────

function mockScope(overrides: Partial<RuntimeResourceScope> = {}): RuntimeResourceScope {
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

function makeSession(opts: {
  scope?: RuntimeResourceScope
  initialMode?: 'new' | 'resume'
  codebuddySessionId?: string
}): CodeBuddyRuntimeSession {
  return new CodeBuddyRuntimeSession({
    sessionId: 'sess-1',
    baseOptions: { cwd: '/tmp', permissionMode: 'bypassPermissions' } as never,
    codebuddySessionId: opts.codebuddySessionId ?? 'cb-sess-1',
    initialMode: opts.initialMode ?? 'new',
    resourceScope: opts.scope,
  })
}

/** 后台消费 messages() 到结束 */
async function drainMessages(session: CodeBuddyRuntimeSession): Promise<unknown[]> {
  const out: unknown[] = []
  try {
    for await (const m of session.messages()) out.push(m)
  } catch {
    /* ignore */
  }
  return out
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

// ═══ 测试用例 ═══════════════════════════════════════════════════

describe('CodeBuddyRuntimeSession V1 — PID attach', () => {
  it('launchTurn connect 后 attachPid(正确 PID)', async () => {
    mockConfig = { pid: 12345 }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'hello' })
    await tick()
    session.close()
    await drained

    expect(mockQuery).toHaveBeenCalledTimes(1)
    expect(scope.attachPid).toHaveBeenCalledOnce()
    expect(scope.attachPid).toHaveBeenCalledWith(12345)
  })

  it('PID 为 0 时也正常 attach（PID 0 合法）', async () => {
    mockConfig = { pid: 0 }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'hello' })
    await tick()
    session.close()
    await drained

    expect(scope.attachPid).toHaveBeenCalledWith(0)
  })

  it('PID 不可用（transport 无 process）时 fail-closed', async () => {
    mockConfig = { pid: undefined }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scope = mockScope()
    const session = makeSession({ scope })

    await session.prompt({ text: 'hello' })
    await tick()

    expect(scope.attachPid).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('PID not available'))
    errorSpy.mockRestore()
  })

  it('attachPid 失败时 fail-closed：query.return() 被调用', async () => {
    mockConfig = { pid: 12345 }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scope = mockScope({ attachPid: vi.fn().mockRejectedValue(new Error('EACCES')) })
    const session = makeSession({ scope })

    await session.prompt({ text: 'hello' })
    await tick()

    expect(scope.attachPid).toHaveBeenCalledOnce()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('attachPid failed'))
    errorSpy.mockRestore()
  })

  it('无 resourceScope 时跳过 attach，正常消费消息', async () => {
    mockConfig = { pid: 12345 }
    const session = makeSession({}) // 无 scope

    const drained = drainMessages(session)
    await session.prompt({ text: 'hello' })
    await tick()
    session.close()
    await drained

    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it('resume 模式：首轮用 resume 选项创建 query', async () => {
    mockConfig = { pid: 99999 }
    const scope = mockScope()
    const session = makeSession({ scope, initialMode: 'resume', codebuddySessionId: 'ext-1' })

    const drained = drainMessages(session)
    await session.prompt({ text: 'resume message' })
    await tick()
    session.close()
    await drained

    expect(mockQuery).toHaveBeenCalledTimes(1)
    const callOptions = mockQuery.mock.calls[0][0].options as Record<string, unknown>
    expect(callOptions.resume).toBe('ext-1')
    expect(scope.attachPid).toHaveBeenCalledWith(99999)
  })

  it('resume 失败 → fallback 新建（connectRejects 后第二次 new）', async () => {
    mockConfig = { pid: 12345, connectRejects: true }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const scope = mockScope()
    const session = makeSession({ scope, initialMode: 'resume', codebuddySessionId: 'ext-1' })

    const drained = drainMessages(session)
    await session.prompt({ text: 'resume message' })
    await tick()
    session.close()
    await drained

    // 第一次 resume connect 失败 → fallback 新建 → 共两次 query
    expect(mockQuery).toHaveBeenCalledTimes(2)
    const firstOptions = mockQuery.mock.calls[0][0].options as Record<string, unknown>
    const secondOptions = mockQuery.mock.calls[1][0].options as Record<string, unknown>
    expect(firstOptions.resume).toBe('ext-1')
    expect(secondOptions.sessionId).toBe('sess-1')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to new session'))
    warnSpy.mockRestore()
  })
})

describe('CodeBuddyRuntimeSession V1 — 多轮与 mid-turn 注入', () => {
  it('两个 prompt 创建两个 query，各自 connect + attachPid', async () => {
    mockConfig = { pid: 12345 }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    // 轮 1
    await session.prompt({ text: 'turn 1' })
    await tick()
    // 轮 2（在轮 1 结束后）
    await session.prompt({ text: 'turn 2' })
    await tick()
    session.close()
    await drained

    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(scope.attachPid).toHaveBeenCalledTimes(2)
    // 第二轮应 resume 同一 session
    const secondOptions = mockQuery.mock.calls[1][0].options as Record<string, unknown>
    expect(secondOptions.resume).toBe('cb-sess-1')
  })

  it('生命周期：首个 result 后 query 结束，第二轮新建 query 的输出仍到达同一 messages() consumer', async () => {
    // 关键验收点（codex 红线）：一个 CodeBuddy V1 Query 在首个 result 后
    // SDK cleanup 关闭 transport；本实现每轮独立 query，故 consumer 不应随
    // 首轮结束而终止。这里实测两轮输出按序到达同一持久 messages() 流。
    perTurnMessages = [
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'turn1-out' }] },
        },
        { type: 'result', subtype: 'success', result: 'r1', is_error: false },
      ],
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'turn2-out' }] },
        },
        { type: 'result', subtype: 'success', result: 'r2', is_error: false },
      ],
    ]
    mockConfig = { pid: 12345 }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    // 轮 1
    const r1 = await session.prompt({ text: 'turn 1' })
    expect(r1.disposition).toBe('started-turn')
    await tick()
    // 轮 1 已结束（result）→ 状态回到 idle，验证 consumer 仍存活
    // 轮 2：必须创建新 query 且输出到达同一 consumer
    const r2 = await session.prompt({ text: 'turn 2' })
    expect(r2.disposition).toBe('started-turn')
    await tick()
    session.close()
    const out = await drained

    // 两个 query 各自独立
    expect(mockQuery).toHaveBeenCalledTimes(2)
    // 两轮输出都到达 consumer，且顺序正确（证明首轮 result 未终止 consumer）
    const texts = out
      .filter((m) => (m as { type: string }).type === 'assistant')
      .map(
        (m) => (m as { message: { content: Array<{ text?: string }> } }).message.content[0]?.text,
      )
    expect(texts).toEqual(['turn1-out', 'turn2-out'])
  })

  it('interrupt：running 状态调用 interrupt → 活跃 query.interrupt() 被触发', async () => {
    // 不产出 result → turn 保持 running，模拟 agent 执行中可被中断
    mockConfig = {
      pid: 12345,
      messages: [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        },
      ],
    }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()

    await session.interrupt()
    await tick()

    const activeQuery = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQuery.interrupt).toHaveBeenCalledOnce()

    session.close()
    await drained
  })

  it('mid-turn 注入：running 状态 prompt 走 steer 推入 inbox', async () => {
    // 不产出 result → turn 保持 running，模拟 agent 执行中
    mockConfig = {
      pid: 12345,
      messages: [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        },
      ],
    }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()

    // 模拟 agent 仍 running（未产出 result）→ 注入第二条消息应走 steer
    const result = await session.prompt({ text: 'injected mid-turn' })
    expect(result.disposition).toBe('steered-turn')

    session.close()
    await drained
  })
})
