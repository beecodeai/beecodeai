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

function wrap(msg: unknown): RuntimeOutput {
  return { raw: msg, normalized: [msg] }
}
// ─── mock 配置（测试前设置）─────────────────────────────────────

interface MockQueryConfig {
  pid?: number
  /** query 迭代产出的消息序列（默认一条 success result） */
  messages?: Array<Record<string, unknown>>
  /** connect 是否 reject（模拟 resume 失败） */
  connectRejects?: boolean
  /** streamInput 是否 reject（模拟 mid-turn 通道断裂） */
  streamInputRejects?: boolean
  /** 迭代器在未产出 result 时直接抛错（非 interrupt，模拟 CLI 运行期异常） */
  iteratorThrows?: string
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
  transport: { process?: { pid?: number }; close: ReturnType<typeof vi.fn> }
  connect: ReturnType<typeof vi.fn>
  streamInput: ReturnType<typeof vi.fn>
  interrupt: ReturnType<typeof vi.fn>
  return: ReturnType<typeof vi.fn>
  /** 真实 SDK 的私有 cleanup()：释放 session lock + 关闭 transport。
   *  这里模拟为调用 transport.close()，用于断言资源是否被真正释放。 */
  cleanup: ReturnType<typeof vi.fn>
  /** interrupt() 置位并放行挂起的迭代器，使其 throw，模拟 SDK 中断抛 ExecutionError */
  _interrupted?: boolean
  _interruptPromise?: Promise<void>
  _interruptResolve?: () => void
  [Symbol.asyncIterator]: () => AsyncGenerator<Record<string, unknown>>
}

function makeFakeQuery(params: { prompt?: string }): FakeQuery {
  const cfg = mockConfig
  let interruptResolve: (() => void) | undefined
  const interruptPromise = new Promise<void>((resolve) => {
    interruptResolve = resolve
  })
  const transport: FakeQuery['transport'] = {
    ...(cfg.pid !== undefined ? { process: { pid: cfg.pid } } : {}),
    close: vi.fn(),
  }
  const q: FakeQuery = {
    prompt: params.prompt,
    transport,
    connect: vi.fn().mockImplementation(() => {
      if (cfg.connectRejects && connectCount++ === 0) {
        return Promise.reject(new Error('resume session not found'))
      }
      return Promise.resolve(undefined)
    }),
    streamInput: cfg.streamInputRejects
      ? vi.fn().mockRejectedValue(new Error('streamInput EPIPE'))
      : vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockImplementation(function (this: FakeQuery) {
      this._interrupted = true
      interruptResolve?.()
      return Promise.resolve(undefined)
    }),
    return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
    cleanup: vi.fn().mockImplementation(function (this: FakeQuery) {
      this.transport.close()
    }),
    _interruptPromise: interruptPromise,
    _interruptResolve: interruptResolve,
  }
  q[Symbol.asyncIterator] = async function* (this: FakeQuery) {
    // 多轮测试按创建顺序取各自消息；单轮测试回退到 mockConfig.messages
    const msgs = perTurnMessages[queryIndex++] ??
      cfg.messages ?? [{ type: 'result', subtype: 'success', result: 'ok', is_error: false }]
    let ended = false
    for (const m of msgs) {
      yield m
      if ((m as { type: string }).type === 'result') ended = true
    }
    if (ended) return
    // running（无 result）：默认挂起直到 interrupt 信号；被中断后 throw，
    // 等价 CLI 收到 interrupt 后以 ExecutionError 形式抛错（不 yield error result）
    if (cfg.iteratorThrows) throw new Error(cfg.iteratorThrows)
    await this._interruptPromise
    throw new Error('ExecutionError: session interrupted')
  }.bind(q)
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
  persistSessionId?: (id: string) => void | Promise<void>
}): CodeBuddyRuntimeSession {
  return new CodeBuddyRuntimeSession({
    sessionId: 'sess-1',
    baseOptions: { cwd: '/tmp', permissionMode: 'bypassPermissions' } as never,
    codebuddySessionId: opts.codebuddySessionId ?? 'cb-sess-1',
    initialMode: opts.initialMode ?? 'new',
    resourceScope: opts.scope,
    ...(opts.persistSessionId ? { persistSessionId: opts.persistSessionId } : {}),
  })
}

/** 后台消费 messages() 到结束 */
async function drainMessages(session: CodeBuddyRuntimeSession): Promise<unknown[]> {
  const out: unknown[] = []
  try {
    for await (const output of session.messages()) {
      const m = output.normalized[0]
      if (m) out.push(m)
    }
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
    // fail-closed：未挂入 cgroup 的 CLI 必须真正关闭（而非仅 interrupt）
    const failedQ = mockQuery.mock.results[0].value as FakeQuery
    expect(failedQ.transport.close).toHaveBeenCalled()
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
    // fail-closed：attach 失败的 CLI 必须真正关闭
    const failedQ = mockQuery.mock.results[0].value as FakeQuery
    expect(failedQ.transport.close).toHaveBeenCalled()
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

  it('resume 失败 fallback 后：第二轮 resume 新 session id（不再 resume 旧 ext-1）并持久化', async () => {
    mockConfig = { pid: 12345, connectRejects: true }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const persistSpy = vi.fn()
    const scope = mockScope()
    const session = makeSession({
      scope,
      initialMode: 'resume',
      codebuddySessionId: 'ext-1',
      persistSessionId: persistSpy,
    })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' }) // resume ext-1 失败 → fallback new sess-1
    await tick()
    await session.prompt({ text: 'turn 2' }) // 应 resume sess-1，而非再次 resume 失效的 ext-1
    await tick()
    session.close()
    await drained

    // 共 3 次 query：turn1 resume(ext-1, fail) + turn1 fallback new(sess-1) + turn2 resume(sess-1)
    expect(mockQuery).toHaveBeenCalledTimes(3)
    const thirdOptions = mockQuery.mock.calls[2][0].options as Record<string, unknown>
    expect(thirdOptions.resume).toBe('sess-1')
    expect(thirdOptions.resume).not.toBe('ext-1')
    // fallback 后暴露的 session id 已更新为真实生效值，并持久化到 DB
    expect(session.codebuddySessionId).toBe('sess-1')
    expect(persistSpy).toHaveBeenCalledWith('sess-1')
    // 关键：resume 失败被替换掉的旧 query 必须真正关闭（cleanup → transport.close），
    // 否则 CLI 子进程 + session lock 泄漏（下次 resume 报 "already in use"）
    const failedQuery = mockQuery.mock.results[0].value as FakeQuery
    expect(failedQuery.transport.close).toHaveBeenCalled()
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
    // 第二轮应 resume 真实生效的 session id。首轮为 new 模式（options.sessionId=sess-1），
    // launchTurn 后将 resumeId 修正为 sess-1，故第二轮 resume 的是 sess-1 而非初始 ext id。
    const secondOptions = mockQuery.mock.calls[1][0].options as Record<string, unknown>
    expect(secondOptions.resume).toBe('sess-1')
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

  it('interrupt：active query interrupt 后 iterator throw，产出 interrupted 且仍可接受下一轮', async () => {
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
    const r1 = await session.prompt({ text: 'turn 1' })
    expect(r1.disposition).toBe('started-turn')
    await tick()

    // 中断：active query.interrupt() 被触发，SDK 在中断后以 ExecutionError 形式 throw
    // （不 yield error result）。drainQuery catch 应产出 interrupted 而非打死 session。
    await session.interrupt()
    await tick()

    const activeQuery = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQuery.interrupt).toHaveBeenCalledOnce()

    // 中断后 session 回到可用状态，下一轮 prompt 应被接受（started-turn）
    const r2 = await session.prompt({ text: 'turn 2' })
    expect(r2.disposition).toBe('started-turn')
    await tick()
    session.close()
    const out = await drained

    // 两个独立 query（turn1 因 interrupt 终止 + turn2）
    expect(mockQuery).toHaveBeenCalledTimes(2)
    // turn1 被中断 → 产出 interrupted（而非 session dead 的 error）。
    // toSDKMessage 将内部 interrupted 映射为 SDKMessage: type:'result' + terminal_reason:'aborted_streaming'
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'result' &&
          (m as { terminal_reason?: string }).terminal_reason === 'aborted_streaming',
      ),
    ).toBe(true)
    // 绝不是 error_during_execution（那代表 session 被打死）
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'result' &&
          (m as { subtype?: string }).subtype === 'error_during_execution',
      ),
    ).toBe(false)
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

  it('streamInput 通道断裂：reject 时产出 error 并 markDead，session 进入终态', async () => {
    mockConfig = { pid: 12345, streamInputRejects: true }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick(60) // 等待后台 streamInput reject 的 .catch 处理

    const out = await drained
    // 通道断裂 → 产出 error result（明确终态），且不残留 running。
    // toSDKMessage 将 status:'error' 映射为 SDKMessage 的 subtype:'error_during_execution' + is_error:true
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'result' &&
          (m as { subtype?: string }).subtype === 'error_during_execution' &&
          (m as { is_error?: boolean }).is_error === true,
      ),
    ).toBe(true)
    // 异常路径同样必须真正关闭 CLI（而非仅 interrupt 留着泄漏）
    const brokenQ = mockQuery.mock.results[0].value as FakeQuery
    expect(brokenQ.transport.close).toHaveBeenCalled()

    // session 已 dead，后续 prompt 被 dropped（不再假装 running）
    const after = await session.prompt({ text: 'x' })
    expect(after.disposition).toBe('dropped')
    expect(after.reason).toBe('session-dead')
  })

  it('session.close() 释放 active query 资源（closeQuery → transport.close）', async () => {
    mockConfig = { pid: 12345 }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()
    // 显式关闭 session → doClose 必须真正关闭 CLI（而非仅 interrupt 留泄漏）
    await session.close()
    await drained

    const activeQ = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQ.transport.close).toHaveBeenCalled()
  })

  it('query 迭代抛非中断错误 → markDead 且真正关闭 CLI（transport.close）', async () => {
    // 不产出 result（只给 assistant），且迭代器直接抛运行期异常（非用户 interrupt）。
    // 注意：必须提供 messages 且不含 result，否则会落到默认 success result 直接正常结束。
    mockConfig = {
      pid: 12345,
      messages: [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        },
      ],
      iteratorThrows: 'CLI crashed: ECONNRESET',
    }
    const scope = mockScope()
    const session = makeSession({ scope })

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick(60) // 等待后台迭代器抛错 → catch → markDead + closeQuery

    const out = await drained
    // 运行期异常 → error_during_execution（非 interrupted）
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'result' &&
          (m as { subtype?: string }).subtype === 'error_during_execution',
      ),
    ).toBe(true)
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'result' &&
          (m as { terminal_reason?: string }).terminal_reason === 'aborted_streaming',
      ),
    ).toBe(false)
    // 异常路径必须真正关闭 CLI
    const erroredQ = mockQuery.mock.results[0].value as FakeQuery
    expect(erroredQ.transport.close).toHaveBeenCalled()
  })
})
