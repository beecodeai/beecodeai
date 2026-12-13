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
  const continuePromptFragment = '请基于已有上下文从中断处继续完成当前任务'

  async function nextNormalized(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
    for (;;) {
      const result = await nextBusinessOutput(iterator)
      if (result.done) throw new Error('message stream ended before normalized output')
      if (result.value.normalized.length > 0) return result.value
    }
  }

  it('首次拦截：同轮发「继续」提示（info 含提示词原文）、吞陈旧 idle、会话保持可用', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })

    const notification = await nextNormalized(iterator)
    expect(notification.normalized).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'notification',
        key: 'content_filter_continue',
      }),
    ])
    // info 文案必须含实际发送的续跑提示词原文（同一常量）
    expect((notification.normalized[0] as { message?: string }).message).toContain(
      continuePromptFragment,
    )
    expect(promptAsync).toHaveBeenCalledTimes(2)
    const sentText = (
      promptAsync.mock.calls[1]?.[0] as { body?: { parts?: Array<{ text?: string }> } }
    )?.body?.parts?.[0]?.text
    expect(sentText).toContain(continuePromptFragment)

    // 失败尝试的收尾 idle 被吞（在 status 判断之前），不产出 result
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const staleIdle = await nextBusinessOutput(iterator)
    expect(staleIdle.value?.normalized).toEqual([])

    // 续跑正常产出 → 本轮正常成功
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'part-ok', type: 'text', text: 'continued', time: { start: 1, end: 2 } },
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

  it('继续后又被拦：终态 result(error) 保留原始错误、无第二次 send、不判死', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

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
    expect(text).toContain('自动继续后仍被拦截')
    expect(text).toContain('原始错误：')
    expect(text).toContain('withheld by the model provider')
    expect(result.normalized[0]).toEqual(
      expect.objectContaining({ type: 'result', is_error: true }),
    )
    expect(promptAsync).toHaveBeenCalledTimes(2)

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('续跑后 steer、再拦：不得第二次续跑（steer 不重置配额）', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    await nextNormalized(iterator)
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    await nextBusinessOutput(iterator)

    // 本轮已续跑过，用户中途插话（steer）不会重置配额
    await session.prompt({ inputId: crypto.randomUUID(), text: 'steer' })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    const result = await nextResultOutput(iterator)
    const text = (result.normalized[0] as { result?: string }).result ?? ''
    expect(text).toContain('自动继续后仍被拦截')
    // initial + continue + steer = 3，第二次拦截不再发
    expect(promptAsync).toHaveBeenCalledTimes(3)

    await session.close()
  })

  it('顺序假设：真实产出之后的 idle 不被吞（走正常收尾）', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    await nextNormalized(iterator)
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'part-ok', type: 'text', text: 'continued', time: { start: 1, end: 2 } },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const result = await nextResultOutput(iterator)
    expect(result.normalized).toEqual([
      expect.objectContaining({ type: 'result', is_error: false }),
    ])

    await session.close()
  })

  it('非内容拦截的 session.error 仍致命（markDead）', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.error',
      properties: {
        sessionID: 'ses-current',
        error: { name: 'OtherError', data: { message: 'boom' } },
      },
    })
    const result = await nextResultOutput(iterator)
    expect(result.normalized).toEqual([expect.objectContaining({ type: 'result', is_error: true })])
    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  function filterMessage(id: string) {
    return {
      type: 'message.updated',
      properties: {
        sessionID: 'ses-current',
        info: {
          id,
          finish: 'content-filter',
          error: { name: 'ContentFilterError', data: { message: 'withheld' } },
        },
      },
    }
  }

  it('兜底：message.updated 报拦截但无 session.error，idle 触发首次继续、第二次收口 turn-error', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push(filterMessage('msg-1'))
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const notification = await nextNormalized(iterator)
    expect(notification.normalized).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'notification',
        key: 'content_filter_continue',
      }),
    ])
    expect(promptAsync).toHaveBeenCalledTimes(2)

    stream.push(filterMessage('msg-2'))
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const result = await nextResultOutput(iterator)
    expect((result.normalized[0] as { result?: string }).result ?? '').toContain(
      '自动继续后仍被拦截',
    )
    expect(result.normalized[0]).toEqual(
      expect.objectContaining({ type: 'result', is_error: true }),
    )
    expect(promptAsync).toHaveBeenCalledTimes(2)

    await session.close()
  })

  it('idle→error 顺序：同一次拦截只处理一次，迟到的 error 不判死', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push(filterMessage('msg-1'))
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const notification = await nextNormalized(iterator)
    expect(notification.normalized).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'notification',
        key: 'content_filter_continue',
      }),
    ])

    // 迟到的 session.error 属于同一次尝试：忽略，不触发收口、不 markDead
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    // 续跑正常产出 → 本轮成功，只有一个 result
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'part-ok', type: 'text', text: 'continued', time: { start: 1, end: 2 } },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const result = await nextResultOutput(iterator)
    expect(result.normalized).toEqual([
      expect.objectContaining({ type: 'result', is_error: false }),
    ])
    expect(promptAsync).toHaveBeenCalledTimes(2)

    await session.close()
  })
  it('二次拦截 idle→error：收口只产一条 error result，迟到的 error 不再产终态', async () => {
    const { promptAsync, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const iterator = session.messages()[Symbol.asyncIterator]()

    // 第一次：message.updated + idle → 继续
    stream.push(filterMessage('msg-1'))
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    await nextNormalized(iterator)
    // 第二次：message.updated + idle → 收口
    stream.push(filterMessage('msg-2'))
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const result = await nextResultOutput(iterator)
    expect(result.normalized[0]).toEqual(
      expect.objectContaining({ type: 'result', is_error: true }),
    )
    expect(promptAsync).toHaveBeenCalledTimes(2)

    // 同一次（第二次）尝试迟到的 session.error：不得再产第二条 error result
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: contentFilterError },
    })
    const after = await nextBusinessOutput(iterator)
    expect(after.value?.normalized).toEqual([])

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

  it('内容拦截：继续一次后又被拦 → TurnEnded(turn-error)，不落 SessionTerminated(dead)', async () => {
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
    const filterError = { name: 'ContentFilterError', data: { message: 'withheld' } }
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: filterError },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const reader = new SessionMessageReader('s_content_filter', storePath)
    // 首次拦截只续跑（info 通知），不落终态
    await vi.waitFor(() => {
      const continued = reader
        .listAfter(0, reader.maxSeq())
        .some(
          (message) =>
            message.kind === 'normalized' &&
            message.contentType === 'sdk_message' &&
            (message.content as { key?: unknown }).key === 'content_filter_continue',
        )
      expect(continued).toBe(true)
    })
    // 续跑又被拦 → 终态 turn-error
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: filterError },
    })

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
    const text = (results[0].content as { result?: string }).result ?? ''
    expect(text).toContain('自动继续后仍被拦截')
    expect(text).toContain('原始错误：')
  })
})

describe('MimoRuntimeSession - part 去重（upsert 语义）', () => {
  it('同一 compaction part 多次 updated 只产一条 context_compaction，raw 全保留', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    const outputs: RuntimeOutput[] = []
    const done = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    const part = {
      id: 'part-c1',
      sessionID: 'ses-current',
      messageID: 'msg-c1',
      type: 'compaction',
      auto: true,
    }
    stream.push({ type: 'message.part.updated', properties: { sessionID: 'ses-current', part } })
    stream.push({ type: 'message.part.updated', properties: { sessionID: 'ses-current', part } })

    await vi.waitFor(() => {
      const markers = outputs
        .flatMap((output) => output.normalized)
        .filter((message) => (message as { subtype?: string }).subtype === 'context_compaction')
      expect(markers).toHaveLength(1)
    })
    expect(
      outputs.filter(
        (output) => (output.raw as { type?: string })?.type === 'message.part.updated',
      ),
    ).toHaveLength(2)

    await session.close()
    await done
  })

  it('同一 completed tool part 连投 3 次只产一组 tool_use/tool_result，raw 全保留', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    const outputs: RuntimeOutput[] = []
    const done = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    const part = {
      id: 'part-tool-dup',
      sessionID: 'ses-current',
      messageID: 'msg-tool-dup',
      type: 'tool',
      callID: 'call-dup-1',
      tool: 'Read file',
      state: { status: 'completed', input: { path: 'README.md' }, output: 'contents' },
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      stream.push({ type: 'message.part.updated', properties: { sessionID: 'ses-current', part } })
    }

    const blocksOfType = (type: string) =>
      outputs
        .flatMap((output) => output.normalized)
        .flatMap(
          (message) =>
            (message as { message?: { content?: Array<{ type?: string }> } }).message?.content ??
            [],
        )
        .filter((block) => block.type === type)

    await vi.waitFor(() => {
      expect(blocksOfType('tool_use')).toHaveLength(1)
    })
    // 每个 tool_use 必须恰好一条成功 tool_result：重复投递会让 L2 的一对一配对直接失败。
    expect(blocksOfType('tool_result')).toHaveLength(1)
    expect(
      outputs.filter(
        (output) => (output.raw as { type?: string })?.type === 'message.part.updated',
      ),
    ).toHaveLength(3)

    await session.close()
    await done
  })
})
