import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { MimoRuntimeSession } from '../../../src/runtime/mimo/MimoRuntimeSession'
import { WorkerSession } from '../../../src/runtime/worker/worker-session'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../../src/session/message-store/sqlite-store'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

/** 可控 V1 事件流：支持 push/next 阻塞，return 能唤醒挂起的 next。 */
class MockEventStream implements AsyncGenerator<unknown> {
  private readonly queued: unknown[] = []
  private waiter: ((value: IteratorResult<unknown>) => void) | null = null
  private closed = false

  push(event: unknown): void {
    if (this.waiter) {
      const resolve = this.waiter
      this.waiter = null
      resolve({ value: event, done: false })
      return
    }
    this.queued.push(event)
  }

  async next(): Promise<IteratorResult<unknown>> {
    if (this.queued.length > 0) return { value: this.queued.shift(), done: false }
    if (this.closed) return { value: undefined, done: true }
    return new Promise((resolve) => {
      this.waiter = resolve
    })
  }

  async return(): Promise<IteratorResult<unknown>> {
    this.closed = true
    this.waiter?.({ value: undefined, done: true })
    this.waiter = null
    return { value: undefined, done: true }
  }

  async throw(error: unknown): Promise<IteratorResult<unknown>> {
    this.closed = true
    throw error
  }

  [Symbol.asyncIterator](): AsyncGenerator<unknown> {
    return this
  }
}

function createFixture(options?: {
  model?: { providerID: string; modelID: string }
  contextWindow?: number
  server?: {
    close: () => void
    onExit?: (listener: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void
  }
  stream?: MockEventStream
}) {
  const stream = options?.stream ?? new MockEventStream()
  const promptAsync = vi.fn().mockResolvedValue(undefined)
  const abort = vi.fn().mockResolvedValue(undefined)
  const subscribe = vi.fn((subscribeOptions?: { signal?: AbortSignal }) => {
    subscribeOptions?.signal?.addEventListener('abort', () => void stream.return(), { once: true })
    return Promise.resolve({ stream })
  })
  const client = { session: { promptAsync, abort }, event: { subscribe } }
  const session = new MimoRuntimeSession({
    sessionId: 43792,
    opencodeSessionId: 'ses-current',
    client: client as never,
    model: options?.model,
    ...(options?.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    serverInstance: options?.server,
  })
  return { abort, promptAsync, session, stream, subscribe }
}

async function nextResultOutput(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
  for (;;) {
    const result = await nextBusinessOutput(iterator)
    if (result.done) throw new Error('message stream ended before result')
    const hasResult = result.value.normalized.some((message) => message.type === 'result')
    if (hasResult) return result.value
  }
}

describe('MimoRuntimeSession - system prompt 交付', () => {
  it('promptAsync 不携带 system 字段（规则改由 MiMo instructions 文件提供）', async () => {
    const { promptAsync, session } = createFixture()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 1' })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'turn 2' })

    expect(promptAsync).toHaveBeenCalledTimes(2)
    for (const call of promptAsync.mock.calls) {
      expect(call[0].body.system).toBeUndefined()
      expect(JSON.stringify(call[0].body)).not.toContain('beecodeai comment create')
    }
    await session.close()
  })
})

describe('MiMo V1 native event L1 fixture', () => {
  it('maps completed text and tool parts plus idle to one canonical turn', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'inspect the fixture' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'part-text', type: 'text', text: 'fixture answer', time: { start: 1, end: 2 } },
      },
    })
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: {
          id: 'part-tool',
          type: 'tool',
          callID: 'call-mimo-1',
          tool: 'Read file',
          state: { status: 'completed', input: { path: 'README.md' }, output: 'contents' },
        },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const text = await nextBusinessOutput(iterator)
    const tool = await nextBusinessOutput(iterator)
    const terminal = await nextBusinessOutput(iterator)

    expect(text.value.normalized).toEqual([
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'fixture answer' }] },
        parent_tool_use_id: null,
      },
    ])
    expect(tool.value.normalized).toEqual([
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
    ])
    expect(terminal.value.normalized).toEqual([
      expect.objectContaining({ type: 'result', subtype: 'success', is_error: false }),
    ])
    await session.close()
  })
})

describe('MimoRuntimeSession - SSE error handling', () => {
  it('message.updated with error, no parts -> session.idle 产 error result', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.updated',
      properties: {
        sessionID: 'ses-current',
        info: {
          role: 'assistant',
          error: {
            name: 'APIError',
            data: { message: 'Not Found', metadata: { url: 'https://example.com/messages' } },
          },
        },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const result = await nextResultOutput(iterator)
    const normalized = result.normalized[0] as Record<string, unknown>
    expect(normalized.subtype).toBe('error_during_execution')
    expect(normalized.is_error).toBe(true)
    expect(normalized.result).toContain('Not Found')
    expect(normalized.result).toContain('https://example.com/messages')
    await session.close()
  })

  it('session.idle without prior error -> 正常 success result', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const result = await nextResultOutput(iterator)
    expect((result.normalized[0] as Record<string, unknown>).subtype).toBe('success')
    await session.close()
  })

  it('message.updated with error but parts received -> success', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'p1', type: 'text', text: 'partial', time: { start: 1, end: 2 } },
      },
    })
    stream.push({
      type: 'message.updated',
      properties: {
        sessionID: 'ses-current',
        info: { role: 'assistant', error: { name: 'WarningError', data: { message: 'warning' } } },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const result = await nextResultOutput(iterator)
    expect((result.normalized[0] as Record<string, unknown>).subtype).toBe('success')
    await session.close()
  })
})

describe('MimoRuntimeSession - managed server lifecycle', () => {
  it('turns an idle mimo server exit into a durable error output and a fatal message stream', async () => {
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const server = {
      close: vi.fn(),
      onExit: vi.fn((listener) => {
        onExit = listener
        return vi.fn()
      }),
    }
    const { session } = createFixture({ server })
    await session.ready()

    onExit?.(null, 'SIGKILL')

    const first = await nextBusinessOutput(session.messages()[Symbol.asyncIterator]())
    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({
      raw: { code: null, signal: 'SIGKILL' },
      rawContentType: 'error',
    })
    expect(first.value.normalized[0]).toMatchObject({ type: 'result', is_error: true })
    await expect(nextBusinessOutput(session.messages()[Symbol.asyncIterator]())).rejects.toThrow(
      /MiMo server exited unexpectedly.*SIGKILL/,
    )
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'after death' }),
    ).resolves.toEqual({ disposition: 'dropped', reason: 'session-dead' })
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
    const { session } = createFixture({ server })
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const first = nextBusinessOutput(iterator)

    onExit?.(1, null)

    await expect(first).resolves.toMatchObject({
      value: { raw: { code: 1, signal: null }, rawContentType: 'error' },
    })
    await expect(nextBusinessOutput(iterator)).rejects.toThrow(
      /MiMo server exited unexpectedly.*code 1/,
    )
  })

  it('unsubscribes the server exit listener before normal close and exposes cleanup errors', async () => {
    const order: string[] = []
    const closeError = new Error('server close failed')
    const server = {
      onExit: vi.fn(() => () => order.push('unsubscribe')),
      close: vi.fn(() => {
        order.push('server-close')
        throw closeError
      }),
    }
    const { session } = createFixture({ server })
    await session.ready()

    await expect(session.close()).rejects.toBe(closeError)
    expect(order[0]).toBe('unsubscribe')
    expect(order).toContain('server-close')
  })

  it('ends an active message stream cleanly when normal close cancels a hung SSE read', async () => {
    const { session } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    const next = nextBusinessOutput(iterator)

    await session.close()

    await expect(next).resolves.toEqual({ done: true, value: undefined })
  })

  it('makes a V1 session.error fatal after preserving its error result', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: { message: 'provider exploded' } },
    })

    const first = await nextBusinessOutput(iterator)
    expect(first.value.normalized).toEqual([
      expect.objectContaining({ type: 'result', is_error: true }),
    ])
    await expect(nextBusinessOutput(iterator)).rejects.toThrow('provider exploded')
  })

  it('treats the session.error emitted by abort as an interrupt and keeps the session reusable', async () => {
    const { abort, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.interrupt()
    expect(abort).toHaveBeenCalledWith({ path: { id: 'ses-current' }, throwOnError: true })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: { message: 'Request aborted' } },
    })

    const first = await nextBusinessOutput(iterator)
    expect(first.value.normalized).toEqual([
      expect.objectContaining({ terminal_reason: 'aborted_streaming' }),
    ])
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'next turn' }),
    ).resolves.toEqual({ disposition: 'accepted' })
    await session.close()
  })
})

describe('MimoRuntimeSession - 供应商内容审查', () => {
  const contentFilterError = {
    name: 'ContentFilterError',
    data: { message: "The response was withheld by the model provider's content safety filter." },
  }

  async function nextNormalized(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
    for (;;) {
      const result = await nextBusinessOutput(iterator)
      if (result.done) throw new Error('message stream ended before normalized output')
      if (result.value.normalized.length > 0) return result.value
    }
  }

  it('首个 step 被拦：重试一次、留痕通知、吞掉陈旧 idle、会话保持可用', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-1', type: 'step-start' } },
    })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })

    const notification = await nextNormalized(iterator)
    expect(notification.normalized).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'notification',
        key: 'content_filter_retry',
      }),
    ])
    expect(promptAsync).toHaveBeenCalledTimes(2)

    // 失败尝试的收尾 idle 被吞，不产出 result
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const staleIdle = await nextBusinessOutput(iterator)
    expect(staleIdle.value?.normalized).toEqual([])

    // 重试正常产出 → 本轮成功
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'part-retry', type: 'text', text: 'retry ok', time: { start: 1, end: 2 } },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const result = await nextResultOutput(iterator)
    expect(result.normalized).toEqual([
      expect.objectContaining({ type: 'result', is_error: false }),
    ])

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('重试仍被拦：结束本轮并给「自动重试后仍未通过」文案，不判死', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-1', type: 'step-start' } },
    })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    await nextNormalized(iterator)

    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    await nextBusinessOutput(iterator)

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    const result = await nextResultOutput(iterator)
    const text = (result.normalized[0] as { result?: string }).result ?? ''
    expect(text).toContain('自动重试后仍未通过')
    expect(promptAsync).toHaveBeenCalledTimes(2)

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('多 step 被拦：不重试，中文 turn-error 说明「未自动重试」，会话保持可用', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-1', type: 'step-start' } },
    })
    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'tool-1', type: 'tool' } },
    })
    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-2', type: 'step-start' } },
    })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })

    const result = await nextResultOutput(iterator)
    const text = (result.normalized[0] as { result?: string }).result ?? ''
    expect(text).toContain('未自动重试')
    expect(text).not.toContain('自动重试后')
    expect(promptAsync).toHaveBeenCalledTimes(1)

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('拦截前有 steer：不重试，文案说明「本轮已收到新的输入」', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'steer' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })

    const result = await nextResultOutput(iterator)
    const text = (result.normalized[0] as { result?: string }).result ?? ''
    expect(text).toContain('本轮已收到新的输入')
    expect(text).toContain('未自动重试')
    expect(promptAsync).toHaveBeenCalledTimes(2)

    await session.close()
  })
})

describe('MimoRuntimeSession - unknown raw durability', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('persists unknown typed and malformed known V1 events without extra turn terminals', async () => {
    const unknownEvent = {
      type: 'mimo.future.event',
      properties: { sessionID: 'ses-current', payload: { future: true } },
    }
    const malformedKnownEvent = {
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', unexpected: { preserved: true } },
    }
    const { session, stream } = createFixture()
    await session.ready()
    const dir = mkdtempSync(join(tmpdir(), 'mimo-unknown-raw-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session,
      runtimeType: 'mimocode',
      writer: new SessionMessageWriter('s_unknown_raw', storePath),
      notifyCommitted,
    })
    worker.startOutputConsumer()

    await worker.input({ inputId: 'mimo:unknown-raw', text: 'exercise unknown raw preservation' })
    stream.push(unknownEvent)
    stream.push(malformedKnownEvent)
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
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
      { type: 'session.idle', properties: { sessionID: 'ses-current' } },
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

describe('MimoRuntimeSession - persistent V1 subscription', () => {
  it('establishes one persistent V1 subscription before ready resolves', async () => {
    const { session, subscribe } = createFixture()

    await session.ready()

    expect(subscribe).toHaveBeenCalledOnce()
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(Object) }))
    await session.close()
  })

  it('closes its server once when the initial V1 subscription fails', async () => {
    const failure = new Error('SSE unavailable')
    const server = { close: vi.fn(), onExit: vi.fn(() => vi.fn()) }
    const client = {
      session: { promptAsync: vi.fn(), abort: vi.fn() },
      event: { subscribe: vi.fn().mockRejectedValue(failure) },
    }
    const session = new MimoRuntimeSession({
      sessionId: 43792,
      opencodeSessionId: 'ses-current',
      client: client as never,
      serverInstance: server,
    })

    await expect(session.ready()).rejects.toBe(failure)
    await vi.waitFor(() => expect(server.close).toHaveBeenCalledOnce())
  })

  it('ignores foreign and unowned events, then completes the current session turn once', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-foreign' } })
    stream.push({ type: 'installation.updated', properties: { version: '0.1.15' } })
    const currentIdle = { type: 'session.idle', properties: { sessionID: 'ses-current' } }
    stream.push(currentIdle)

    const output = await nextBusinessOutput(iterator)
    expect(output.value).toMatchObject({
      raw: currentIdle,
      normalized: [expect.objectContaining({ type: 'result', subtype: 'success' })],
    })
    await session.close()
  })
})

describe('MimoRuntimeSession - interrupt keeps the persistent subscription', () => {
  it('does not tear down the persistent V1 subscription on interrupt and emits a single interrupted terminal', async () => {
    const { abort, session, stream, subscribe } = createFixture()
    const returnSpy = vi.spyOn(stream, 'return')
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'long run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.interrupt()
    expect(abort).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledOnce()
    expect(returnSpy).not.toHaveBeenCalled()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: { message: 'Request aborted' } },
    })
    const interrupted = await nextBusinessOutput(iterator)
    expect(interrupted.value.normalized).toEqual([
      expect.objectContaining({ terminal_reason: 'aborted_streaming' }),
    ])

    // abort 终态之后再来的 idle 只能作为 raw，不能再产第二个 interrupted
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const afterIdle = await nextBusinessOutput(iterator)
    expect(afterIdle.value.normalized).toEqual([])
    expect(subscribe).toHaveBeenCalledOnce()
    expect(returnSpy).not.toHaveBeenCalled()

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'next turn' }),
    ).resolves.toEqual({ disposition: 'accepted' })
    await session.close()
  })
})

describe('MimoRuntimeSession - context usage', () => {
  it('is unavailable before any completed assistant message', async () => {
    const { session } = createFixture({ contextWindow: 1000000 })
    await session.ready()

    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'no_data',
    })
    await session.close()
  })

  it('reports basic usage from the last finished assistant message', async () => {
    const { session, stream } = createFixture({ contextWindow: 1000000 })
    await session.ready()

    stream.push({
      type: 'message.updated',
      properties: {
        sessionID: 'ses-current',
        info: {
          role: 'assistant',
          finish: 'stop',
          providerID: 'xiaomi',
          modelID: 'mimo-v2.6-pro',
          tokens: {
            total: 1127,
            input: 100,
            output: 20,
            reasoning: 5,
            cache: { read: 1000, write: 2 },
          },
        },
      },
    })

    await vi.waitFor(async () => {
      await expect(session.getContextUsage()).resolves.toMatchObject({
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: 1127,
          maxTokens: 1000000,
          source: 'mimocode.v1.assistant.tokens',
          model: 'mimo-v2.6-pro',
        },
      })
    })
    await session.close()
  })
})

describe('MimoRuntimeSession - busy input steer', () => {
  it('treats a second prompt during the turn as steer (one TurnStarted, two InputConsumed)', async () => {
    const { session } = createFixture()
    await session.ready()
    const iterator = session.messages()[Symbol.asyncIterator]()

    await session.prompt({ inputId: 'evt:1', text: 'first' })
    await session.prompt({ inputId: 'evt:2', text: 'second' })

    const facts: string[] = []
    while (facts.length < 3) {
      const result = await iterator.next()
      if (result.done) throw new Error('message stream ended before the control facts')
      const output = result.value
      if (output.rawContentType !== 'control_fact') continue
      const raw = output.raw as { type?: unknown; inputId?: unknown }
      facts.push(
        raw.type === 'InputConsumed' ? `InputConsumed:${String(raw.inputId)}` : String(raw.type),
      )
    }
    expect(facts).toEqual(['TurnStarted', 'InputConsumed:evt:1', 'InputConsumed:evt:2'])

    await session.close()
  })
})

describe('MimoRuntimeSession - content-filter worker terminal', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('多 step 内容拦截落 TurnEnded(turn-error)，不落 SessionTerminated(dead)', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    const dir = mkdtempSync(join(tmpdir(), 'mimo-content-filter-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session,
      runtimeType: 'mimocode',
      writer: new SessionMessageWriter('s_content_filter', storePath),
      notifyCommitted,
    })
    worker.startOutputConsumer()

    await worker.input({ inputId: 'mimo:content-filter', text: 'run' })
    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-1', type: 'step-start' } },
    })
    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'tool-1', type: 'tool' } },
    })
    stream.push({
      type: 'message.part.updated',
      properties: { sessionID: 'ses-current', part: { id: 'step-2', type: 'step-start' } },
    })
    stream.push({
      type: 'session.error',
      properties: {
        sessionID: 'ses-current',
        error: { name: 'ContentFilterError', data: { message: 'withheld' } },
      },
    })

    const reader = new SessionMessageReader('s_content_filter', storePath)
    await vi.waitFor(() => {
      const ended = reader
        .listAfter(0, reader.maxSeq())
        .some(
          (message) =>
            message.kind === 'raw' &&
            message.contentType === 'control_fact' &&
            (message.content as { type?: unknown }).type === 'TurnEnded',
        )
      expect(ended).toBe(true)
    })
    const messages = reader.listAfter(0, reader.maxSeq())
    reader.close()
    await worker.close()

    const controlFacts = messages
      .filter((message) => message.kind === 'raw' && message.contentType === 'control_fact')
      .map((message) => message.content as { type?: string; outcome?: string })
    expect(
      controlFacts.some((fact) => fact.type === 'TurnEnded' && fact.outcome === 'turn-error'),
    ).toBe(true)
    expect(controlFacts.some((fact) => fact.type === 'SessionTerminated')).toBe(false)

    const results = messages.filter(
      (message) =>
        message.kind === 'normalized' &&
        message.contentType === 'sdk_message' &&
        (message.content as { type?: unknown }).type === 'result',
    )
    expect(results).toHaveLength(1)
    expect((results[0].content as { is_error?: boolean }).is_error).toBe(true)
  })
})
