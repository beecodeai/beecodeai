import { describe, expect, it, vi } from 'vitest'
import { OpenCodeRuntimeSession } from '../../../src/runtime/opencode/OpenCodeRuntimeSession'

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
  return { session, stream }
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
