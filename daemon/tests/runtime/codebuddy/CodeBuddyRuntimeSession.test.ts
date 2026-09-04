/**
 * CodeBuddyRuntimeSession — V1 Query API 单元测试
 *
 * 覆盖场景（基于 TurnOrientedSession 的每轮 query 模型）：
 * - launchTurn 每轮创建 V1 query，Worker cgroup 从根进程自然继承
 * - 多轮：两个 prompt 创建两个独立 query
 * - 忙时输入：running 状态 prompt 在当前 query 清理后串行 resume
 *
 * SDK 的 query / Query 全部 mock，不启动真实 CLI。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// mock @tencent-ai/agent-sdk：query 工厂返回可控的 Query 对象
const mockQuery = vi.fn()
vi.mock('@tencent-ai/agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}))

import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'

// ─── mock 配置（测试前设置）─────────────────────────────────────

interface MockQueryConfig {
  /** query 迭代产出的消息序列（默认一条 success result） */
  messages?: Array<Record<string, unknown>>
  /** connect 是否 reject（模拟 resume 失败） */
  connectRejects?: boolean
  /** 迭代器在未产出 result 时直接抛错（非 interrupt，模拟 CLI 运行期异常） */
  iteratorThrows?: string
  /** interrupt 后由 SDK 产出的 startup-cancel 消息。 */
  interruptMessages?: Array<Record<string, unknown>>
  /** interrupt control ACK gate，用于证明 Adapter 不会提前切断 transport。 */
  interruptAckGate?: Promise<void>
  /** control ACK 与 iterator 均挂起，直到 Adapter 关闭 transport。 */
  interruptWaitsForTransportClose?: boolean
  /** 私有 cleanup 失败时，close 必须向 Worker 控制面暴露该错误。 */
  cleanupRejects?: boolean
  /** result yield 后暂停 iterator 退出，用于模拟 SDK finally 尚未释放 session lock。 */
  iteratorExitGate?: Promise<void>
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
  transport: { close: ReturnType<typeof vi.fn> }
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
  let transportCloseResolve: (() => void) | undefined
  const transportClosePromise = new Promise<void>((resolve) => {
    transportCloseResolve = resolve
  })
  const transport: FakeQuery['transport'] = {
    close: vi.fn().mockImplementation(() => transportCloseResolve?.()),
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
    streamInput: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockImplementation(function (this: FakeQuery) {
      this._interrupted = true
      interruptResolve?.()
      return cfg.interruptAckGate ?? Promise.resolve()
    }),
    return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
    cleanup: cfg.cleanupRejects
      ? vi.fn().mockRejectedValue(new Error('session lock cleanup failed'))
      : vi.fn().mockImplementation(function (this: FakeQuery) {
          this.transport.close()
        }),
    _interruptPromise: interruptPromise,
    _interruptResolve: interruptResolve,
  }
  q[Symbol.asyncIterator] = async function* (this: FakeQuery) {
    try {
      // 多轮测试按创建顺序取各自消息；单轮测试回退到 mockConfig.messages
      const msgs = perTurnMessages[queryIndex++] ??
        cfg.messages ?? [{ type: 'result', subtype: 'success', result: 'ok', is_error: false }]
      let ended = false
      for (const m of msgs) {
        yield m
        if ((m as { type: string }).type === 'result') ended = true
      }
      if (ended) {
        await cfg.iteratorExitGate
        return
      }
      // running（无 result）：默认挂起直到 interrupt 信号；被中断后可产出
      // startup-cancel error/result，或像旧路径一样直接抛 ExecutionError。
      if (cfg.iteratorThrows) throw new Error(cfg.iteratorThrows)
      await this._interruptPromise
      if (cfg.interruptWaitsForTransportClose) {
        await transportClosePromise
        throw new Error('ExecutionError: transport closed after interrupt timeout')
      }
      if (cfg.interruptMessages) {
        for (const message of cfg.interruptMessages) yield message
        await cfg.iteratorExitGate
        return
      }
      throw new Error('ExecutionError: session interrupted')
    } finally {
      await this.cleanup()
    }
  }.bind(q)
  return q
}

// ─── 辅助 ──────────────────────────────────────────────────────

function makeSession(opts: {
  initialMode?: 'new' | 'resume'
  codebuddySessionId?: string
  interruptAckTimeoutMs?: number
}): CodeBuddyRuntimeSession {
  return new CodeBuddyRuntimeSession({
    sessionId: 754848,
    baseOptions: { cwd: '/tmp', permissionMode: 'bypassPermissions' } as never,
    codebuddySessionId: opts.codebuddySessionId ?? 'cb-sess-1',
    initialMode: opts.initialMode ?? 'new',
    interruptAckTimeoutMs: opts.interruptAckTimeoutMs,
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

async function drainOutputs(session: CodeBuddyRuntimeSession): Promise<unknown[]> {
  const out: unknown[] = []
  try {
    for await (const output of session.messages()) out.push(output)
  } catch {
    /* ignore */
  }
  return out
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

// ═══ 测试用例 ═══════════════════════════════════════════════════

describe('CodeBuddyRuntimeSession V1 — 多轮与忙时输入', () => {
  it('两个 prompt 创建两个 query，并让第二轮 resume 首轮的 session id', async () => {
    mockConfig = {}
    const session = makeSession({})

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
    // 第二轮应 resume 真实生效的 session id。首轮为 new 模式（options.sessionId=sess-1），
    // launchTurn 后将 resumeId 修正为 sess-1，故第二轮 resume 的是 sess-1 而非初始 ext id。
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
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'turn1-out' }],
          },
        },
        { type: 'result', subtype: 'success', result: 'r1', is_error: false },
      ],
      [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'turn2-out' }],
          },
        },
        { type: 'result', subtype: 'success', result: 'r2', is_error: false },
      ],
    ]
    mockConfig = {}
    const session = makeSession({})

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

  it('SDK iterator 释放 session lock 后才串行 resume 忙时输入', async () => {
    let releaseIterator: (() => void) | undefined
    const iteratorExitGate = new Promise<void>((resolve) => {
      releaseIterator = resolve
    })
    mockConfig = { iteratorExitGate }
    const session = makeSession({})
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.prompt({ text: 'turn 1' })
    const resultBeforeCleanup = iterator.next()
    await tick()

    // 原生 iterator 仍停在 result 之后、SDK cleanup 之前：终态尚不可见，
    // 后续输入只记入当前 logical turn，不能创建会争抢同一 session lock 的 query。
    let resultVisible = false
    void resultBeforeCleanup.then(() => {
      resultVisible = true
    })
    await tick()
    expect(resultVisible).toBe(false)
    const whileLocked = await session.prompt({ text: 'too early' })
    expect(whileLocked.disposition).toBe('steered-turn')
    expect(mockQuery).toHaveBeenCalledTimes(1)

    releaseIterator?.()
    const intermediateResult = await resultBeforeCleanup
    expect(intermediateResult.value?.normalized).toEqual([])
    await tick()
    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(mockQuery.mock.calls[1][0].prompt).toBe('too early')

    const finalResult = await iterator.next()
    expect(finalResult.value?.normalized[0]).toEqual(expect.objectContaining({ type: 'result' }))
    const afterCleanup = await session.prompt({ text: 'turn 2' })
    expect(afterCleanup.disposition).toBe('started-turn')
    expect(mockQuery).toHaveBeenCalledTimes(3)
    await session.close()
  })

  it('同 id assistant 增量补全时只规范化最终完整版', async () => {
    perTurnMessages = [
      [
        {
          type: 'assistant',
          message: {
            id: 'assistant-1',
            role: 'assistant',
            content: [{ type: 'text', text: 'working' }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'assistant-1',
            role: 'assistant',
            content: [
              { type: 'text', text: 'working' },
              {
                type: 'tool_use',
                id: 'tool-1',
                name: 'Bash',
                input: { command: 'true' },
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-1',
                content: 'ok',
                is_error: false,
              },
            ],
          },
        },
        { type: 'result', subtype: 'success', result: 'ok', is_error: false },
      ],
    ]
    mockConfig = {}
    const session = makeSession({})

    const drained = drainOutputs(session)
    await session.prompt({ text: 'run the tool' })
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{
      raw: { type?: string }
      normalized: unknown[]
    }>
    const out = outputs.flatMap((output) => output.normalized)

    const assistants = out.filter((message) => (message as { type: string }).type === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(
      (
        assistants[0] as {
          message: { content: Array<{ type: string; id?: string }> }
        }
      ).message.content,
    ).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'tool-1' }))
    expect(outputs.filter((output) => output.raw.type === 'assistant')).toHaveLength(2)
  })

  it('interrupt：active query interrupt 后 iterator throw，产出 interrupted 且仍可接受下一轮', async () => {
    // 不产出 result → turn 保持 running，模拟 agent 执行中可被中断
    mockConfig = {
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
          },
        },
      ],
    }
    const session = makeSession({})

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

  it.each([
    [
      'error message',
      {
        type: 'error',
        error: 'Agent run startup was cancelled',
      },
    ],
    [
      'error result',
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Agent run startup was cancelled'],
      },
    ],
  ])(
    'startup-cancel %s：保留 raw、只发布一次 aborted，并沿同一 session 继续',
    async (_name, startupCancelMessage) => {
      perTurnMessages = [
        [
          {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'starting' }],
            },
          },
        ],
        [{ type: 'result', subtype: 'success', result: 'continued', is_error: false }],
      ]
      mockConfig = { interruptMessages: [startupCancelMessage] }
      const session = makeSession({})
      const drained = drainOutputs(session)

      await session.prompt({ text: 'turn 1' })
      await tick()
      await session.interrupt()
      await tick()

      const continued = await session.prompt({ text: 'turn 2' })
      expect(continued.disposition).toBe('started-turn')
      await tick()
      await session.close()
      const outputs = (await drained) as Array<{
        raw: Record<string, unknown>
        normalized: Array<{ type?: string; subtype?: string; terminal_reason?: string }>
      }>
      const normalized = outputs.flatMap((output) => output.normalized)

      expect(outputs.some((output) => output.raw === startupCancelMessage)).toBe(true)
      expect(
        normalized.filter(
          (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
        ),
      ).toHaveLength(1)
      expect(
        normalized.some(
          (message) => message.type === 'result' && message.subtype === 'error_during_execution',
        ),
      ).toBe(false)
      expect(mockQuery).toHaveBeenCalledTimes(2)
      expect(mockQuery.mock.calls[1][0].options.resume).toBe('cb-sess-1')
      const interruptedQuery = mockQuery.mock.results[0].value as FakeQuery
      expect(interruptedQuery.interrupt).toHaveBeenCalledOnce()
      expect(interruptedQuery.cleanup).toHaveBeenCalledOnce()
    },
  )

  it('startup-cancel waits for iterator cleanup before publishing the aborted terminal', async () => {
    let releaseIterator: (() => void) | undefined
    const iteratorExitGate = new Promise<void>((resolve) => {
      releaseIterator = resolve
    })
    perTurnMessages = [
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'starting' }] },
        },
      ],
    ]
    mockConfig = {
      iteratorExitGate,
      interruptMessages: [
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['Agent run startup was cancelled'],
        },
      ],
    }
    const session = makeSession({})
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.prompt({ text: 'turn 1' })
    await iterator.next()
    await session.interrupt()
    const rawCancel = await iterator.next()
    expect(rawCancel.value?.normalized).toEqual([])

    let terminalVisible = false
    const terminal = iterator.next().then((value) => {
      terminalVisible = true
      return value
    })
    await tick()
    expect(terminalVisible).toBe(false)

    releaseIterator?.()
    await expect(terminal).resolves.toEqual(
      expect.objectContaining({
        value: expect.objectContaining({
          normalized: [
            expect.objectContaining({ type: 'result', terminal_reason: 'aborted_streaming' }),
          ],
        }),
      }),
    )
    await session.close()
  })

  it('startup-cancel terminal cancels the fallback without closing transport prematurely', async () => {
    let releaseIterator: (() => void) | undefined
    const iteratorExitGate = new Promise<void>((resolve) => {
      releaseIterator = resolve
    })
    mockConfig = {
      iteratorExitGate,
      messages: [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'starting' }] },
        },
      ],
      interruptMessages: [
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['Agent run startup was cancelled'],
        },
      ],
    }
    const session = makeSession({ interruptAckTimeoutMs: 100 })
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.prompt({ text: 'turn 1' })
    await iterator.next()
    await session.interrupt()
    const interruptedQuery = mockQuery.mock.results[0].value as FakeQuery
    expect(interruptedQuery.interrupt).toHaveBeenCalledOnce()
    expect(interruptedQuery.transport.close).not.toHaveBeenCalled()
    await expect(iterator.next()).resolves.toEqual(
      expect.objectContaining({ value: expect.objectContaining({ normalized: [] }) }),
    )
    const terminal = iterator.next()
    await tick()
    expect(interruptedQuery.transport.close).not.toHaveBeenCalled()
    releaseIterator?.()
    await expect(terminal).resolves.toEqual(
      expect.objectContaining({
        value: expect.objectContaining({
          normalized: [
            expect.objectContaining({ type: 'result', terminal_reason: 'aborted_streaming' }),
          ],
        }),
      }),
    )
    expect(interruptedQuery.cleanup).toHaveBeenCalledOnce()
    expect(interruptedQuery.transport.close).toHaveBeenCalledOnce()
    await tick(120)
    expect(interruptedQuery.transport.close).toHaveBeenCalledOnce()
    await session.close()
  })

  it('startup-cancel closes a transport whose cancel ACK never arrives, then continues', async () => {
    const interruptAckGate = new Promise<void>(() => {})
    perTurnMessages = [
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'starting' }] },
        },
      ],
      [{ type: 'result', subtype: 'success', result: 'continued', is_error: false }],
    ]
    mockConfig = {
      interruptAckGate,
      interruptWaitsForTransportClose: true,
    }
    const session = makeSession({ interruptAckTimeoutMs: 20 })
    const drained = drainOutputs(session)

    await session.prompt({ text: 'turn 1' })
    await tick()
    await session.interrupt()
    const interruptedQuery = mockQuery.mock.results[0].value as FakeQuery
    await tick()
    expect(interruptedQuery.transport.close).toHaveBeenCalled()

    const continued = await session.prompt({ text: 'turn 2' })
    expect(continued.disposition).toBe('started-turn')
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{
      normalized: Array<{ type?: string; terminal_reason?: string }>
    }>
    expect(
      outputs
        .flatMap((output) => output.normalized)
        .filter(
          (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
        ),
    ).toHaveLength(1)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it('忙时输入不使用 CodeBuddy 会丢失竞态末尾消息的 streamInput', async () => {
    // 不产出 result → turn 保持 running，模拟 agent 执行中
    mockConfig = {
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
          },
        },
      ],
    }
    const session = makeSession({})

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()

    // 模拟 agent 仍 running（未产出 result）→ 注入第二条消息应走 steer
    const result = await session.prompt({ text: 'injected mid-turn' })
    expect(result.disposition).toBe('steered-turn')
    const activeQuery = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQuery.streamInput).not.toHaveBeenCalled()

    await session.close()
    await drained
  })

  it('session.close() 释放 active query 资源（closeQuery → transport.close）', async () => {
    mockConfig = {}
    const session = makeSession({})

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()
    // 显式关闭 session → doClose 必须真正关闭 CLI（而非仅 interrupt 留泄漏）
    await session.close()
    await drained

    const activeQ = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQ.transport.close).toHaveBeenCalled()
  })

  it('does not interrupt the active query twice after graceful turn interruption', async () => {
    mockConfig = {
      messages: [{ type: 'assistant', message: { role: 'assistant', content: [] } }],
    }
    const session = makeSession({})
    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick()

    await session.interrupt()
    await tick()
    await session.close()
    await drained

    const activeQ = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQ.interrupt).toHaveBeenCalledOnce()
    expect(activeQ.return).not.toHaveBeenCalled()
    expect(activeQ.cleanup).toHaveBeenCalledOnce()
  })

  it('session.close() exposes cleanup failure so the Worker can fail the close lifecycle', async () => {
    mockConfig = {
      messages: [{ type: 'assistant', message: { role: 'assistant', content: [] } }],
      cleanupRejects: true,
    }
    const session = makeSession({})

    await session.prompt({ text: 'turn 1' })
    await tick()

    await expect(session.close()).rejects.toThrow('session lock cleanup failed')
    const activeQ = mockQuery.mock.results[0].value as FakeQuery
    expect(activeQ.return).toHaveBeenCalledOnce()
    expect(activeQ.cleanup).toHaveBeenCalledOnce()
    expect(activeQ.transport.close).toHaveBeenCalledOnce()
  })

  it('query 迭代抛非中断错误 → markDead 且真正关闭 CLI（transport.close）', async () => {
    // 不产出 result（只给 assistant），且迭代器直接抛运行期异常（非用户 interrupt）。
    // 注意：必须提供 messages 且不含 result，否则会落到默认 success result 直接正常结束。
    mockConfig = {
      messages: [
        {
          type: 'assistant',
          message: {
            id: 'assistant-before-error',
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
          },
        },
      ],
      iteratorThrows: 'CLI crashed: ECONNRESET',
    }
    const session = makeSession({})

    const drained = drainMessages(session)
    await session.prompt({ text: 'turn 1' })
    await tick(60) // 等待后台迭代器抛错 → catch → markDead + closeQuery

    const out = await drained
    expect(
      out.some(
        (m) =>
          (m as { type: string }).type === 'assistant' &&
          (m as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]
            ?.text === 'hi',
      ),
    ).toBe(true)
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
