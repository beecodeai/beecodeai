import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { OpenCodeRuntimeSession } from '../../../src/runtime/opencode/OpenCodeRuntimeSession'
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

function createFixture(options?: { contextWindow?: number }) {
  const stream = new MockEventStream()
  const promptAsync = vi.fn().mockResolvedValue(undefined)
  const abort = vi.fn().mockResolvedValue(undefined)
  const subscribe = vi.fn((subscribeOptions?: { signal?: AbortSignal }) => {
    subscribeOptions?.signal?.addEventListener('abort', () => void stream.return(), { once: true })
    return Promise.resolve({ stream })
  })
  const client = { session: { promptAsync, abort }, event: { subscribe } }
  const session = new OpenCodeRuntimeSession({
    sessionId: 698589,
    opencodeSessionId: 'ses-current',
    client: client as never,
    model: { providerID: 'provider-a', modelID: 'model-a' },
    ...(options?.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    serverInstance: { close: vi.fn() },
  })
  return { session, stream, promptAsync }
}

function assistantUpdated(info: Record<string, unknown>) {
  return { type: 'message.updated', properties: { sessionID: 'ses-current', info } }
}

describe('OpenCodeRuntimeSession - context usage', () => {
  it('is unavailable before any completed assistant message', async () => {
    const { session } = createFixture({ contextWindow: 128000 })
    await session.ready()

    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'no_data',
    })
    await session.close()
  })

  it('reports basic usage from the last finished assistant message', async () => {
    const { session, stream } = createFixture({ contextWindow: 128000 })
    await session.ready()

    stream.push(
      assistantUpdated({
        role: 'assistant',
        finish: 'stop',
        providerID: 'provider-a',
        modelID: 'model-a',
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 2 } },
      }),
    )

    await vi.waitFor(async () => {
      await expect(session.getContextUsage()).resolves.toMatchObject({
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: 1122,
          maxTokens: 128000,
          source: 'opencode.v1.assistant.tokens',
          model: 'model-a',
        },
      })
    })
    await session.close()
  })

  it('is unavailable when the model window is not declared', async () => {
    const { session, stream } = createFixture()
    await session.ready()

    stream.push(
      assistantUpdated({
        role: 'assistant',
        finish: 'stop',
        providerID: 'provider-a',
        modelID: 'model-a',
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
      }),
    )

    await vi.waitFor(async () => {
      await expect(session.getContextUsage()).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'no_data',
      })
    })
    await session.close()
  })
})

describe('OpenCodeRuntimeSession - 供应商内容审查', () => {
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

  async function nextResultOutput(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
    for (;;) {
      const result = await nextBusinessOutput(iterator)
      if (result.done) throw new Error('message stream ended before result')
      const first = result.value.normalized[0] as { type?: string } | undefined
      if (first?.type === 'result') return result.value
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
    expect((notification.normalized[0] as { message?: string }).message).toContain(
      continuePromptFragment,
    )
    expect(promptAsync).toHaveBeenCalledTimes(2)
    const sentText = (
      promptAsync.mock.calls[1]?.[0] as { body?: { parts?: Array<{ text?: string }> } }
    )?.body?.parts?.[0]?.text
    expect(sentText).toContain(continuePromptFragment)

    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })
    const staleIdle = await nextBusinessOutput(iterator)
    expect(staleIdle.value?.normalized).toEqual([])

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

describe('OpenCodeRuntimeSession - compaction part 去重', () => {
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
})
