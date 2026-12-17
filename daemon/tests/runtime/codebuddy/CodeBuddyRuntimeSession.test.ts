/** CodeBuddy continuous Session adapter unit tests. */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCreateSession = vi.fn()
const mockResumeSession = vi.fn()
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: (...args: unknown[]) => mockCreateSession(...args),
  unstable_v2_resumeSession: (...args: unknown[]) => mockResumeSession(...args),
}))

import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'
import { RuntimeInterruptFailedError } from '../../../src/runtime/worker/worker-protocol'

interface MockSessionConfig {
  turns?: Array<Array<Record<string, unknown>>>
  firstMessageGate?: Promise<void>
  secondMessageGate?: Promise<void>
  interruptMessages?: Array<Record<string, unknown>>
  interruptThrows?: Error
  interruptAckGate?: Promise<void>
  streamThrows?: Error
  closeThrows?: Error
}

interface FakeSession {
  sessionId: string
  connect: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
  stream: ReturnType<typeof vi.fn>
  interrupt: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  sent: string[]
}

let config: MockSessionConfig = {}
let fake: FakeSession

function makeFakeSession(sessionId: string): FakeSession {
  let streamIndex = 0
  let interruptResolve: (() => void) | undefined
  let interruptPromise = new Promise<void>((resolve) => {
    interruptResolve = resolve
  })
  const session: FakeSession = {
    sessionId,
    connect: vi.fn().mockResolvedValue(undefined),
    sent: [],
    send: vi.fn(async (text: string) => {
      session.sent.push(text)
      interruptPromise = new Promise<void>((resolve) => {
        interruptResolve = resolve
      })
    }),
    stream: vi.fn(() => {
      const index = streamIndex++
      return (async function* () {
        const messages =
          config.turns?.[index] ??
          ([{ type: 'result', subtype: 'success', result: 'ok', is_error: false }] as Array<
            Record<string, unknown>
          >)
        await config.firstMessageGate
        let ended = false
        for (const [messageIndex, message] of messages.entries()) {
          if (messageIndex === 1) await config.secondMessageGate
          yield message
          if (message.type === 'result') ended = true
        }
        if (config.streamThrows) throw config.streamThrows
        if (ended) return
        await interruptPromise
        if (config.interruptThrows) throw config.interruptThrows
        for (const message of config.interruptMessages ?? []) yield message
      })()
    }),
    interrupt: vi.fn(async () => {
      interruptResolve?.()
      await config.interruptAckGate
    }),
    close: config.closeThrows
      ? vi.fn(() => {
          throw config.closeThrows
        })
      : vi.fn(),
  }
  return session
}

beforeEach(() => {
  config = {}
  fake = makeFakeSession('cb-sess-1')
  mockCreateSession.mockReset().mockReturnValue(fake)
  mockResumeSession.mockReset().mockReturnValue(fake)
})

function makeSession(
  options: {
    initialMode?: 'new' | 'resume'
    interruptReadyTimeoutMs?: number
    contextWindow?: number
  } = {},
): CodeBuddyRuntimeSession {
  return new CodeBuddyRuntimeSession({
    sessionId: 754848,
    baseOptions: { cwd: '/tmp', permissionMode: 'bypassPermissions' } as never,
    codebuddySessionId: 'cb-sess-1',
    initialMode: options.initialMode ?? 'new',
    interruptReadyTimeoutMs: options.interruptReadyTimeoutMs,
    contextWindow: options.contextWindow,
  })
}

async function drainOutputs(session: CodeBuddyRuntimeSession): Promise<unknown[]> {
  const outputs: unknown[] = []
  try {
    for await (const output of session.messages()) outputs.push(output)
  } catch {
    // Error-path tests assert normalized output before the stream closes.
  }
  return outputs
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

describe('CodeBuddyRuntimeSession continuous Session API', () => {
  it('preconnects the long-lived native session on request', async () => {
    const session = makeSession()

    await session.connect()

    expect(fake.connect).toHaveBeenCalledOnce()
    await session.close()
  })

  it('creates one native session and reuses it for multiple turns', async () => {
    config.turns = [
      [{ type: 'result', subtype: 'success', result: 'one', is_error: false }],
      [{ type: 'result', subtype: 'success', result: 'two', is_error: false }],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)

    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 1' })
    await tick()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 2' })
    await tick()
    await session.close()
    await drained

    expect(mockCreateSession).toHaveBeenCalledOnce()
    expect(mockResumeSession).not.toHaveBeenCalled()
    expect(fake.sent).toEqual(['turn 1', 'turn 2'])
    expect(fake.stream).toHaveBeenCalledTimes(2)
    expect(fake.close).toHaveBeenCalledOnce()
  })

  it('resumes the persisted native session once, then keeps the same live session', async () => {
    const session = makeSession({ initialMode: 'resume' })
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'continued input' })
    await tick()
    await session.close()
    await drained

    expect(mockResumeSession).toHaveBeenCalledWith(
      'cb-sess-1',
      expect.objectContaining({ cwd: '/tmp' }),
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('keeps one messages consumer alive across native turns', async () => {
    config.turns = [
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
        },
        { type: 'result', subtype: 'success', result: 'one', is_error: false },
      ],
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
        },
        { type: 'result', subtype: 'success', result: 'two', is_error: false },
      ],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'one' })
    await tick()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'two' })
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{ normalized: Array<Record<string, unknown>> }>

    const texts = outputs
      .flatMap((output) => output.normalized)
      .filter((message) => message.type === 'assistant')
      .map((message) => (message.message as { content: Array<{ text?: string }> }).content[0]?.text)
    expect(texts).toEqual(['first', 'second'])
  })

  it('serializes busy input after the active native turn without replaying its result', async () => {
    let releaseResult!: () => void
    const resultGate = new Promise<void>((resolve) => {
      releaseResult = resolve
    })
    config.turns = [
      [
        { type: 'assistant', message: { role: 'assistant', content: [] } },
        { type: 'result', subtype: 'success', result: 'intermediate', is_error: false },
      ],
      [{ type: 'result', subtype: 'success', result: 'final', is_error: false }],
    ]
    fake.stream.mockImplementationOnce(() =>
      (async function* () {
        yield config.turns![0][0]
        await resultGate
        yield config.turns![0][1]
      })(),
    )
    const session = makeSession()
    const drained = drainOutputs(session)

    await session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    await tick()
    expect(await session.prompt({ inputId: crypto.randomUUID(), text: 'steered' })).toEqual({
      disposition: 'accepted',
    })
    expect(fake.sent).toEqual(['first'])
    releaseResult()
    await tick()
    expect(fake.sent).toEqual(['first', 'steered'])
    await session.close()
    const outputs = (await drained) as Array<{ raw: { result?: string }; normalized: unknown[] }>
    expect(outputs.find((output) => output.raw.result === 'intermediate')?.normalized).toEqual([])
  })

  it('normalizes only the final copy of an incrementally repeated assistant id', async () => {
    config.turns = [
      [
        {
          type: 'assistant',
          message: {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'text', text: 'working' }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'a1',
            role: 'assistant',
            content: [
              { type: 'text', text: 'working' },
              { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'true' } },
            ],
          },
        },
        { type: 'result', subtype: 'success', result: 'ok', is_error: false },
      ],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'tool' })
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{ raw: { type?: string }; normalized: unknown[] }>

    expect(outputs.filter((output) => output.raw.type === 'assistant')).toHaveLength(2)
    expect(
      outputs
        .flatMap((output) => output.normalized)
        .filter((message) => (message as { type?: string }).type === 'assistant'),
    ).toHaveLength(1)
  })

  it('merges separate thinking, text, and tool blocks that reuse one assistant message id', async () => {
    const thinking = {
      type: 'assistant',
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '先分析问题' }],
      },
    }
    const text = {
      type: 'assistant',
      message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '开始执行' }] },
    }
    const firstTool = {
      type: 'assistant',
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }],
      },
    }
    const secondTool = {
      type: 'assistant',
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: 'x' } }],
      },
    }
    config.turns = [
      [
        thinking,
        text,
        firstTool,
        secondTool,
        { type: 'result', subtype: 'success', result: 'ok', is_error: false },
      ],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'tool' })
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{
      raw: { type?: string }
      normalized: Array<{ type?: string; message?: { content?: unknown[] } }>
    }>
    const assistantOutputs = outputs.filter((output) => output.raw.type === 'assistant')

    expect(assistantOutputs).toHaveLength(4)
    expect(assistantOutputs.slice(0, 3).map((output) => output.normalized)).toEqual([[], [], []])
    expect(assistantOutputs[3]?.raw).toBe(secondTool)
    expect(
      assistantOutputs
        .flatMap((output) => output.normalized)
        .flatMap((message) => message.message?.content ?? []),
    ).toEqual([
      { type: 'thinking', thinking: '先分析问题' },
      { type: 'text', text: '开始执行' },
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: 'x' } },
    ])
  })

  it('keeps usage_update and unknown messages raw-only, then reads contextUsed from result', async () => {
    const usageUpdate = {
      type: 'system',
      subtype: 'usage_update',
      uuid: 'uuid-usage',
      session_id: 'cb-sess-1',
      _meta: {
        'codebuddy.ai/turnUsage': {
          version: 1,
          scope: 'turn',
          kind: 'stage',
          requestId: 'req-1',
          stage: {
            id: 'model:m1',
            source: 'model',
            usage: {
              input_tokens: 1200,
              output_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
          total: {
            usage: {
              input_tokens: 1200,
              output_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            creditStatus: 'known',
          },
        },
      },
    }
    const unknownMessage = { type: 'keepalive', ts: 123 }
    config.turns = [
      [
        usageUpdate,
        unknownMessage,
        {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          is_error: false,
          _meta: { 'codebuddy.ai/contextUsed': 1234 },
          modelUsage: { model: { contextWindow: 200_000 } },
        },
      ],
    ]
    const session = makeSession({ contextWindow: 100_000 })
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'usage' })
    await tick()
    await session.close()
    const outputs = (await drained) as Array<{
      raw: Record<string, unknown>
      normalized: Array<Record<string, unknown>>
    }>

    const usageOutput = outputs.find((output) => output.raw.subtype === 'usage_update')
    expect(usageOutput?.normalized).toEqual([])
    expect(usageOutput?.raw).toEqual(usageUpdate)
    const unknownOutput = outputs.find((output) => output.raw.type === 'keepalive')
    expect(unknownOutput?.normalized).toEqual([])
    expect(unknownOutput?.raw).toEqual(unknownMessage)
    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 1234, maxTokens: 100_000 },
    })
  })

  it('falls back to result modelUsage contextWindow when the session has no window', async () => {
    config.turns = [
      [
        {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          is_error: false,
          _meta: { 'codebuddy.ai/contextUsed': 1234 },
          modelUsage: { model: { contextWindow: 200_000 } },
        },
      ],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'usage' })
    await tick()
    await session.close()
    await drained

    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 1234, maxTokens: 200_000 },
    })
  })

  it.each([
    ['error message', { type: 'error', error: 'Agent run startup was cancelled' }, undefined],
    ['SDK ExecutionError', undefined, new Error('Agent run startup was cancelled')],
  ])(
    'startup-cancel %s becomes exactly one canonical aborted result and can continue',
    async (_name, interruptMessage, interruptError) => {
      config.turns = [
        [
          {
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'starting' }] },
          },
        ],
        [{ type: 'result', subtype: 'success', result: 'continued', is_error: false }],
      ]
      config.interruptMessages = interruptMessage ? [interruptMessage] : undefined
      config.interruptThrows = interruptError
      const session = makeSession()
      const drained = drainOutputs(session)

      await session.prompt({
        inputId: crypto.randomUUID(),
        text: 'Remember 7209 and run a long tool',
      })
      await tick()
      await session.interrupt()
      await tick()
      expect(await session.prompt({ inputId: crypto.randomUUID(), text: 'What number?' })).toEqual({
        disposition: 'accepted',
      })
      await tick()
      await session.close()
      const outputs = (await drained) as Array<{
        raw: unknown
        normalized: Array<{ type?: string; subtype?: string; terminal_reason?: string }>
      }>
      const normalized = outputs.flatMap((output) => output.normalized)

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
      expect(outputs.some((output) => output.raw === (interruptMessage ?? interruptError))).toBe(
        true,
      )
      expect(fake.sent).toEqual(['Remember 7209 and run a long tool', 'What number?'])
      expect(mockCreateSession).toHaveBeenCalledOnce()
      expect(fake.interrupt).toHaveBeenCalledOnce()
    },
  )

  it('waits for actionable assistant content before sending interrupt control', async () => {
    let releaseActionableMessage!: () => void
    config.secondMessageGate = new Promise<void>((resolve) => {
      releaseActionableMessage = resolve
    })
    config.turns = [
      [
        {
          type: 'assistant',
          message: { id: 'a1', role: 'assistant', content: [] },
        },
        {
          type: 'assistant',
          message: {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }],
          },
        },
      ],
    ]
    config.interruptMessages = [{ type: 'error', error: 'Agent run startup was cancelled' }]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'long tool' })

    const interrupting = session.interrupt()
    await tick()
    expect(fake.interrupt).not.toHaveBeenCalled()
    releaseActionableMessage()
    await interrupting
    expect(fake.interrupt).toHaveBeenCalledOnce()
    await tick()
    await session.close()
    await drained
  })

  it('hands the interrupt to close instead of waiting for actionable content', async () => {
    // turn 刚起步、还没有 assistant 内容：普通中断要等 barrier，关闭路径等不起。
    config.secondMessageGate = new Promise<void>(() => {})
    config.turns = [
      [
        {
          type: 'assistant',
          message: { id: 'a1', role: 'assistant', content: [] },
        },
      ],
    ]
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'starting turn' })

    // 关闭路径立即交回 settled=false（turn 由随后的 close 收口），不能阻塞在 barrier 上。
    await expect(session.interrupt({ forClose: true })).resolves.toEqual({ settled: false })
    expect(fake.interrupt).toHaveBeenCalledOnce()

    await session.close()
    await drained
  })

  it('does not wait for the SDK control ACK after dispatching interrupt', async () => {
    let releaseAck!: () => void
    config.interruptAckGate = new Promise<void>((resolve) => {
      releaseAck = resolve
    })
    config.turns = [
      [
        {
          type: 'assistant',
          message: {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }],
          },
        },
      ],
    ]
    config.interruptMessages = [{ type: 'error', error: 'Agent run startup was cancelled' }]
    const session = makeSession()
    const drained = drainOutputs(session)

    await session.prompt({ inputId: crypto.randomUUID(), text: 'long tool' })
    await tick()
    await session.interrupt()
    expect(fake.interrupt).toHaveBeenCalledOnce()

    await tick()
    releaseAck()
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
  })

  it('closes the native session exactly once and propagates close failure', async () => {
    config.closeThrows = new Error('native close failed')
    fake = makeFakeSession('cb-sess-1')
    mockCreateSession.mockReturnValue(fake)
    const session = makeSession()

    await expect(session.close()).rejects.toThrow('native close failed')
    expect(fake.close).toHaveBeenCalledOnce()
  })

  it('non-interrupt stream failure marks the session dead and closes the native process', async () => {
    config.turns = [
      [
        {
          type: 'assistant',
          message: {
            id: 'before-error',
            role: 'assistant',
            content: [{ type: 'text', text: 'before error' }],
          },
        },
      ],
    ]
    config.streamThrows = new Error('CLI crashed: ECONNRESET')
    const session = makeSession()
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn' })
    await tick(60)
    const outputs = (await drained) as Array<{
      normalized: Array<{ type?: string; subtype?: string; terminal_reason?: string }>
    }>

    expect(
      outputs
        .flatMap((output) => output.normalized)
        .some((message) => message.subtype === 'error_during_execution'),
    ).toBe(true)
    expect(
      outputs
        .flatMap((output) => output.normalized)
        .some((message) => message.terminal_reason === 'aborted_streaming'),
    ).toBe(false)
    await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce())
  })

  it('fails the interrupt when the agent run never becomes interruptable', async () => {
    config.turns = [[{ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [] } }]]
    const session = makeSession({ interruptReadyTimeoutMs: 20 })
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'stuck run' })

    await expect(session.interrupt()).rejects.toBeInstanceOf(RuntimeInterruptFailedError)
    expect(fake.interrupt).not.toHaveBeenCalled()

    await session.close()
    await drained
  })

  it('does not dispatch interrupt when the turn ends normally while the request is pending', async () => {
    let releaseResult!: () => void
    const resultGate = new Promise<void>((resolve) => {
      releaseResult = resolve
    })
    config.turns = [[{ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [] } }]]
    fake.stream.mockImplementationOnce(() =>
      (async function* () {
        yield config.turns![0][0]
        await resultGate
        yield { type: 'result', subtype: 'success', result: 'done', is_error: false }
      })(),
    )
    const session = makeSession({ interruptReadyTimeoutMs: 1_000 })
    const drained = drainOutputs(session)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'normal turn' })

    const interrupting = session.interrupt()
    await tick()
    releaseResult()
    await interrupting

    expect(fake.interrupt).not.toHaveBeenCalled()
    await session.close()
    await drained
  })
})
