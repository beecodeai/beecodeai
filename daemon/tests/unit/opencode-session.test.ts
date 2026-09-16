/**
 * OpenCodeRuntimeSession 单元测试 — system 提示词注入
 *
 * 验证每轮 promptAsync 都携带 system 字段
 * （OpenCode 的 system 是 per-user-message，不复用历史）
 *
 * 输入通过 prompt() push（V1 新版 API），不再通过构造参数传递。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { OpenCodeRuntimeSession } from '../../src/runtime/opencode/OpenCodeRuntimeSession.bridge'
import { WorkerSession } from '../../src/runtime/worker/worker-session'
import type { AgentContext } from '../../src/services/system-prompt'
import { buildSystemPrompt } from '../../src/services/system-prompt'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'

/** 最小化 mock：使 messages() 走完一轮即结束 */
function mockClient(opts?: {
  streamEvents?: Array<{ type: string; properties?: Record<string, unknown> }>
}): {
  client: Record<string, unknown>
  promptAsyncSpy: ReturnType<typeof vi.fn>
} {
  const promptAsyncSpy = vi.fn().mockResolvedValue(undefined)
  const defaultStream = (async function* () {
    yield { type: 'session.idle', properties: { sessionID: 'ses_test' } }
  })()

  const stream = opts?.streamEvents
    ? (async function* () {
        for (const event of opts.streamEvents) {
          yield event
        }
      })()
    : defaultStream

  const client = {
    session: {
      promptAsync: promptAsyncSpy,
      abort: vi.fn().mockResolvedValue(undefined),
    },
    event: {
      subscribe: vi.fn().mockResolvedValue({ stream }),
    },
  }

  return { client, promptAsyncSpy }
}

const dummyContext: AgentContext = {
  agent: { id: 'test-agent', displayName: 'Test Agent', description: 'for testing' },
  repo: {
    id: 'test-repo',
    repoType: 'local_path',
    gitUrl: null,
    branch: 'main',
    description: null,
    subdirectory: null,
    localPath: '/tmp/test',
  },
  taskId: 1026,
  agentMemory: '<memory_scope><memory id="7">stable</memory></memory_scope>',
}

/** 通过 prompt() push 输入并 drain messages() */
async function drainMessages(
  session: OpenCodeRuntimeSession,
  inputs: string[],
): Promise<unknown[]> {
  const messagesPromise = (async () => {
    const msgs: unknown[] = []
    for await (const output of session.messages()) {
      const msg = output.normalized[0] // v4.3 unwrap {
      if (msg) msgs.push(msg)
    }
    return msgs
  })()
  for (const text of inputs) {
    await session.prompt({ inputId: crypto.randomUUID(), text })
  }
  await session.close()
  return messagesPromise
}

/** 框架生命周期信号（TurnStarted / InputConsumed）不参与 Runtime L1 断言。 */
function isLifecycleSignal(output: RuntimeOutput): boolean {
  if (output.rawContentType !== 'control_fact') return false
  const raw = output.raw as { type?: unknown } | null
  return raw?.type === 'TurnStarted' || raw?.type === 'InputConsumed'
}

async function nextOutput(
  iterator: AsyncIterator<RuntimeOutput>,
): Promise<IteratorResult<RuntimeOutput>> {
  for (;;) {
    const result = await iterator.next()
    if (result.done || !isLifecycleSignal(result.value)) return result
  }
}

function withoutTurnMarkers(outputs: RuntimeOutput[]): RuntimeOutput[] {
  return outputs.filter((output) => !isLifecycleSignal(output))
}

describe('OpenCodeRuntimeSession — system prompt injection', () => {
  it('首轮 promptAsync 携带 system 字段', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 335153,
      opencodeSessionId: 'ses_test',
      client: client as never,
      agentContext: dummyContext,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })
    await session.close()
    for await (const _ of session.messages()) {
      // drain
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(1)
    const callBody = promptAsyncSpy.mock.calls[0][0].body
    expect(callBody.system).toBeDefined()
    expect(callBody.system).toBe(buildSystemPrompt())
    expect(callBody.system).toContain('beecodeai comment create')
    expect(callBody.system).not.toContain('<memory id="7"')
  })

  it('第二轮 promptAsync 仍然携带 system 字段（不复用历史）', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 449419,
      opencodeSessionId: 'ses_test',
      client: client as never,
      agentContext: dummyContext,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 1' })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 2' })
    await session.close()
    for await (const _ of session.messages()) {
      // drain all turns
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(2)

    // Turn 1
    const body1 = promptAsyncSpy.mock.calls[0][0].body
    expect(body1.system).toBeDefined()
    expect(body1.system).toContain('beecodeai comment create')

    // Turn 2 — 仍然有 system
    const body2 = promptAsyncSpy.mock.calls[1][0].body
    expect(body2.system).toBeDefined()
    expect(body2.system).toContain('beecodeai comment create')
  })

  it('无 agentContext 时不注入 system 字段（向后兼容）', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 296477,
      opencodeSessionId: 'ses_test',
      client: client as never,
      // agentContext 未提供
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })
    await session.close()
    for await (const _ of session.messages()) {
      // drain
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(1)
    const callBody = promptAsyncSpy.mock.calls[0][0].body
    expect(callBody.system).toBeUndefined()
  })
})

// ─── SSE 错误事件处理 ──────────────────────────────────────────────

describe('MiMo V1 native event L1 fixture', () => {
  it('maps completed text and tool parts plus idle to one canonical turn', async () => {
    const { client } = mockClient({
      streamEvents: [
        {
          type: 'message.part.updated',
          properties: {
            sessionID: 'ses_mimo_fixture',
            part: {
              id: 'part-text',
              type: 'text',
              text: 'fixture answer',
              time: { start: 1, end: 2 },
            },
          },
        },
        {
          type: 'message.part.updated',
          properties: {
            sessionID: 'ses_mimo_fixture',
            part: {
              id: 'part-tool',
              type: 'tool',
              callID: 'call-mimo-1',
              tool: 'Read file',
              state: {
                status: 'completed',
                input: { path: 'README.md' },
                output: 'contents',
              },
            },
          },
        },
        { type: 'session.idle', properties: { sessionID: 'ses_mimo_fixture' } },
      ],
    })
    const session = new OpenCodeRuntimeSession({
      sessionId: 236022,
      opencodeSessionId: 'ses_mimo_fixture',
      client: client as never,
    })
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'inspect the fixture' })
    await vi.waitFor(() => {
      const terminals = outputs
        .flatMap((output) => output.normalized)
        .filter((message) => message.type === 'result')
      expect(terminals).toHaveLength(1)
    })
    await session.close()
    await consumer

    expect(withoutTurnMarkers(outputs).map((output) => output.rawContentType)).toEqual([
      'durable_event',
      'durable_event',
      'durable_event',
      'durable_event',
    ])
    expect(
      withoutTurnMarkers(outputs).map((output) => (output.raw as { type: string }).type),
    ).toEqual([
      'message.part.updated',
      'message.part.updated',
      'message.part.updated',
      'session.idle',
    ])
    expect(outputs.flatMap((output) => output.normalized)).toEqual([
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'fixture answer' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-mimo-1',
              name: 'Read file',
              input: { path: 'README.md' },
            },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-mimo-1',
              content: 'contents',
              is_error: undefined,
            },
          ],
        },
        parent_tool_use_id: null,
      },
      expect.objectContaining({ type: 'result', subtype: 'success', is_error: false }),
    ])
  })
})

describe('OpenCodeRuntimeSession — SSE error handling', () => {
  it('message.updated with error, no parts → session.idle 产 error result', async () => {
    const { client } = mockClient({
      streamEvents: [
        {
          type: 'message.updated',
          properties: {
            sessionID: 'ses_test',
            // 真实 SSE: properties.info = MessageInfo，不含 parts
            info: {
              role: 'assistant',
              error: {
                name: 'APIError',
                data: {
                  message: 'Not Found',
                  metadata: { url: 'https://example.com/messages' },
                },
              },
            },
          },
        },
        { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      ],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 189210,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })

    const messages = await drainMessages(session, ['hi'])

    // 应该产出 error result，不是 success
    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('error_during_execution')
    expect(result.is_error).toBe(true)
    expect(result.result).toContain('Not Found')
    expect(result.result).toContain('https://example.com/messages')
  })

  it('session.idle without prior error → 正常 success result', async () => {
    const { client } = mockClient({
      streamEvents: [{ type: 'session.idle', properties: { sessionID: 'ses_test' } }],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 588860,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })

    const messages = await drainMessages(session, ['hi'])

    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('success')
  })

  it('message.updated with error but parts received → success（不触发 error）', async () => {
    const { client } = mockClient({
      streamEvents: [
        // 先收到 part → hasReceivedParts = true
        {
          type: 'message.part.updated',
          properties: {
            sessionID: 'ses_test',
            part: { type: 'text', text: 'partial', time: { start: 1, end: 2 } },
          },
        },
        // 后收到 message.updated with error → 但因 hasReceivedParts，不覆盖
        {
          type: 'message.updated',
          properties: {
            sessionID: 'ses_test',
            info: {
              role: 'assistant',
              error: { name: 'WarningError', data: { message: 'warning' } },
            },
          },
        },
        { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      ],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 697008,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })

    const messages = await drainMessages(session, ['hi'])

    // 已收到 parts，不触发 error result
    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('success')
  })
})

describe('OpenCodeRuntimeSession legacy bridge — managed server lifecycle', () => {
  it('turns an idle mimo server exit into a durable error output and a fatal message stream', async () => {
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const server = {
      close: vi.fn(),
      onExit: vi.fn((listener) => {
        onExit = listener
        return vi.fn()
      }),
    }
    const { client } = mockClient()
    const session = new OpenCodeRuntimeSession({
      sessionId: 655003,
      opencodeSessionId: 'ses_test',
      client: client as never,
      serverInstance: server,
    })
    const iterator = session.messages()[Symbol.asyncIterator]()

    onExit?.(null, 'SIGKILL')

    const first = await nextOutput(iterator)
    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({
      raw: { code: null, signal: 'SIGKILL' },
      rawContentType: 'error',
    })
    expect(first.value.normalized[0]).toMatchObject({ type: 'result', is_error: true })
    await expect(nextOutput(iterator)).rejects.toThrow(/MiMo server exited unexpectedly.*SIGKILL/)
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'after death' }),
    ).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('does not wait for a hung V1 SSE next after the mimo server exits', async () => {
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const server = {
      close: vi.fn(),
      onExit: vi.fn((listener) => {
        onExit = listener
        return vi.fn()
      }),
    }
    const subscribe = vi.fn().mockResolvedValue({
      stream: {
        next: vi.fn(() => new Promise<IteratorResult<unknown>>(() => undefined)),
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
        [Symbol.asyncIterator]() {
          return this
        },
      },
    })
    const client = {
      session: { promptAsync: vi.fn().mockResolvedValue(undefined), abort: vi.fn() },
      event: { subscribe },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 14125,
      opencodeSessionId: 'ses_test',
      client: client as never,
      serverInstance: server,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const first = nextOutput(iterator)
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce())

    onExit?.(1, null)

    await expect(first).resolves.toMatchObject({
      value: { raw: { code: 1, signal: null }, rawContentType: 'error' },
    })
    await expect(nextOutput(iterator)).rejects.toThrow(/MiMo server exited unexpectedly.*code 1/)
  })

  it('unsubscribes the server exit listener before normal close and exposes cleanup errors', async () => {
    const order: string[] = []
    const streamReturnError = new Error('stream return failed')
    const closeError = new Error('server close failed')
    const stream = {
      next: vi.fn(() => new Promise<IteratorResult<unknown>>(() => undefined)),
      return: vi.fn(async () => {
        order.push('stream-return')
        throw streamReturnError
      }),
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const server = {
      onExit: vi.fn(() => () => order.push('unsubscribe')),
      close: vi.fn(() => {
        order.push('server-close')
        throw closeError
      }),
    }
    const client = {
      session: { promptAsync: vi.fn().mockResolvedValue(undefined), abort: vi.fn() },
      event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 325833,
      opencodeSessionId: 'ses_test',
      client: client as never,
      serverInstance: server,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const consumer = nextOutput(session.messages()[Symbol.asyncIterator]())
    await vi.waitFor(() => expect(client.event.subscribe).toHaveBeenCalledOnce())

    await expect(session.close()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.includes(streamReturnError) &&
        error.errors.includes(closeError),
    )
    expect(order[0]).toBe('unsubscribe')
    expect(order).toContain('server-close')
    await consumer.catch(() => undefined)
  })

  it('ends an active message stream cleanly when normal close cancels a hung SSE read', async () => {
    const stream = {
      next: vi.fn(() => new Promise<IteratorResult<unknown>>(() => undefined)),
      return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const client = {
      session: { promptAsync: vi.fn().mockResolvedValue(undefined), abort: vi.fn() },
      event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 729953,
      opencodeSessionId: 'ses_test',
      client: client as never,
      serverInstance: { close: vi.fn(), onExit: vi.fn(() => vi.fn()) },
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const next = nextOutput(iterator)
    await vi.waitFor(() => expect(client.event.subscribe).toHaveBeenCalledOnce())

    await session.close()

    await expect(next).resolves.toEqual({ done: true, value: undefined })
  })

  it('makes a V1 session.error fatal after preserving its error result', async () => {
    const { client } = mockClient({
      streamEvents: [
        {
          type: 'session.error',
          properties: { sessionID: 'ses_test', error: { message: 'provider exploded' } },
        },
      ],
    })
    const session = new OpenCodeRuntimeSession({
      sessionId: 384733,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    await expect(nextOutput(iterator)).resolves.toMatchObject({
      value: { normalized: [expect.objectContaining({ type: 'result', is_error: true })] },
    })
    await expect(nextOutput(iterator)).rejects.toThrow('provider exploded')
  })

  it('treats the session.error emitted by abort as an interrupt and keeps the session reusable', async () => {
    let emitEvent!: (event: unknown) => void
    let finishAbort!: () => void
    const stream = (async function* () {
      yield await new Promise<unknown>((resolve) => {
        emitEvent = resolve
      })
    })()
    const client = {
      session: {
        promptAsync: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishAbort = resolve
            }),
        ),
      },
      event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 467935,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const interrupted = nextOutput(iterator)
    await vi.waitFor(() => expect(client.event.subscribe).toHaveBeenCalledOnce())

    const interrupt = session.interrupt()
    emitEvent({
      type: 'session.error',
      properties: { sessionID: 'ses_test', error: { message: 'Request aborted' } },
    })
    const first = await interrupted
    finishAbort()
    await interrupt

    expect(first).toMatchObject({
      done: false,
      value: {
        raw: { type: 'interrupted' },
        normalized: [
          expect.objectContaining({ type: 'result', terminal_reason: 'aborted_streaming' }),
        ],
      },
    })
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'next turn' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('waits for the abort terminal event before force-closing the V1 event stream', async () => {
    let emitEvent!: (event: unknown) => void
    const stream = {
      next: vi.fn(
        () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            emitEvent = (event) => resolve({ done: false, value: event })
          }),
      ),
      return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const client = {
      session: {
        promptAsync: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
      },
      event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 691825,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const output = nextOutput(iterator)
    await vi.waitFor(() => expect(stream.next).toHaveBeenCalledOnce())

    const interrupt = session.interrupt()
    await client.session.abort.mock.results[0].value
    await Promise.resolve()
    expect(stream.return).not.toHaveBeenCalled()

    emitEvent({
      type: 'session.error',
      properties: { sessionID: 'ses_test', error: { message: 'Request aborted' } },
    })
    await interrupt
    expect(stream.return).toHaveBeenCalledOnce()
    await expect(output).resolves.toMatchObject({ value: { raw: { type: 'interrupted' } } })
    await session.close()
  })

  it('does not clear a replacement turn stream while the interrupted stream is closing', async () => {
    let finishReturn!: () => void
    const interruptedStream = {
      next: vi.fn(),
      return: vi.fn(
        () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            finishReturn = () => resolve({ done: true, value: undefined })
          }),
      ),
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const replacementStream = {
      next: vi.fn(),
      return: vi.fn(),
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const client = {
      session: { abort: vi.fn().mockResolvedValue(undefined) },
      event: { subscribe: vi.fn() },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 257121,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })
    const internal = session as unknown as {
      _status: string
      _currentStream: typeof interruptedStream | typeof replacementStream | null
      _resolveInterruptObserved: (() => void) | null
    }
    internal._status = 'turn-running'
    internal._currentStream = interruptedStream

    const interrupt = session.interrupt()
    await vi.waitFor(() => expect(client.session.abort).toHaveBeenCalledOnce())
    internal._resolveInterruptObserved?.()
    await vi.waitFor(() => expect(interruptedStream.return).toHaveBeenCalledOnce())
    internal._currentStream = replacementStream
    finishReturn()
    await interrupt

    expect(internal._currentStream).toBe(replacementStream)
  })
})

describe('OpenCodeRuntimeSession legacy bridge — unknown raw durability', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('persists unknown typed and malformed known V1 events without extra turn terminals', async () => {
    const unknownEvent = {
      type: 'mimo.future.event',
      properties: { sessionID: 'ses_test', payload: { future: true } },
    }
    const malformedKnownEvent = {
      type: 'message.part.updated',
      properties: { sessionID: 'ses_test', unexpected: { preserved: true } },
    }
    const { client } = mockClient({
      streamEvents: [
        unknownEvent,
        malformedKnownEvent,
        { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      ],
    })
    const runtime = new OpenCodeRuntimeSession({
      sessionId: 640446,
      opencodeSessionId: 'ses_test',
      client: client as never,
    })
    const dir = mkdtempSync(join(tmpdir(), 'mimo-unknown-raw-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: runtime,
      runtimeType: 'mimocode',
      writer: new SessionMessageWriter('s_unknown_raw', storePath),
      notifyCommitted,
    })
    worker.startOutputConsumer()

    await worker.input({ inputId: 'mimo:unknown-raw', text: 'exercise unknown raw preservation' })
    // user_prompt + TurnStarted + InputConsumed + 3 durable raw + TurnEnded
    await vi.waitFor(() => expect(notifyCommitted).toHaveBeenCalledTimes(7))
    await worker.close()

    const reader = new SessionMessageReader('s_unknown_raw', storePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    reader.close()
    const durableEvents = messages.filter(
      (message) => message.kind === 'raw' && message.contentType === 'durable_event',
    )
    expect(durableEvents.map((message) => message.content)).toEqual([
      unknownEvent,
      malformedKnownEvent,
      { type: 'session.idle', properties: { sessionID: 'ses_test' } },
    ])
    expect(
      messages.filter(
        (message) =>
          message.kind === 'normalized' &&
          message.contentType === 'sdk_message' &&
          (message.content as { type?: unknown }).type === 'result',
      ),
    ).toHaveLength(1)
    expect(
      messages.filter(
        (message) =>
          message.kind === 'raw' &&
          message.contentType === 'control_fact' &&
          (message.content as { type?: unknown }).type === 'TurnEnded',
      ),
    ).toHaveLength(1)
    expect(
      messages.filter(
        (message) =>
          message.kind === 'raw' &&
          message.contentType === 'control_fact' &&
          (message.content as { type?: unknown }).type === 'TurnStarted',
      ),
    ).toHaveLength(1)
  })
})
