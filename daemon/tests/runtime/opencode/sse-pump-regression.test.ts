import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createOpencodeClient } from '@opencode-ai/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { OpenCodeRuntimeSession } from '../../../src/runtime/opencode/OpenCodeRuntimeSession'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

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

function createFixture() {
  const stream = new MockEventStream()
  const promptAsync = vi.fn().mockResolvedValue(undefined)
  const abort = vi.fn().mockResolvedValue(undefined)
  const subscribe = vi.fn((options?: { signal?: AbortSignal }) => {
    options?.signal?.addEventListener('abort', () => void stream.return(), { once: true })
    return Promise.resolve({ stream })
  })
  const client = { session: { promptAsync, abort }, event: { subscribe } }
  const server = { close: vi.fn(), onExit: vi.fn(() => vi.fn()) }
  const session = new OpenCodeRuntimeSession({
    sessionId: 698589,
    opencodeSessionId: 'ses-current',
    client: client as never,
    model: { providerID: 'provider-a', modelID: 'model-a' },
    systemPrompt: 'system-a',
    serverInstance: server,
  })
  return { abort, promptAsync, server, session, stream, subscribe }
}

async function nextOutput(session: OpenCodeRuntimeSession): Promise<RuntimeOutput> {
  const result = await nextBusinessOutput(session.messages())
  expect(result.done).toBe(false)
  return result.value
}

describe('OpenCodeRuntimeSession standard V1 event pump', () => {
  it('closes a real SDK V1 subscription without entering abort retry', async () => {
    let response: import('node:http').ServerResponse | undefined
    let requestCount = 0
    let connected!: () => void
    const connection = new Promise<void>((resolve) => {
      connected = resolve
    })
    const httpServer = createServer((_request, nextResponse) => {
      requestCount += 1
      response = nextResponse
      nextResponse.writeHead(200, {
        'content-type': 'text/event-stream',
        connection: 'keep-alive',
      })
      nextResponse.write(': connected\n\n')
      connected()
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const port = (httpServer.address() as AddressInfo).port
    const client = createOpencodeClient({
      baseUrl: `http://127.0.0.1:${port}`,
    })
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)

    const readerPrototype = ReadableStreamDefaultReader.prototype
    const originalCancel = readerPrototype.cancel
    readerPrototype.cancel = function cancel(reason?: unknown): Promise<void> {
      return originalCancel.call(this, reason).then(() => {
        throw new Error('synthetic reader.cancel rejection')
      })
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 698589,
      opencodeSessionId: 'ses-current',
      client,
      model: { providerID: 'provider-a', modelID: 'model-a' },
      serverInstance: {
        close: vi.fn(),
      },
    })

    try {
      await session.ready()
      await connection

      const startedAt = Date.now()
      await expect(session.close()).resolves.toBeUndefined()
      const elapsedMs = Date.now() - startedAt
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(requestCount).toBe(1)
      expect(elapsedMs).toBeLessThan(1_000)
      expect(unhandled).toEqual([])
    } finally {
      readerPrototype.cancel = originalCancel
      process.off('unhandledRejection', onUnhandled)
      response?.end()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })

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
    const session = new OpenCodeRuntimeSession({
      sessionId: 698589,
      opencodeSessionId: 'ses-current',
      client: client as never,
      model: { providerID: 'provider-a', modelID: 'model-a' },
      serverInstance: server,
    })

    await expect(session.ready()).rejects.toBe(failure)
    await vi.waitFor(() => expect(server.close).toHaveBeenCalledOnce())
  })

  it('sends model and system on every prompt and admits busy input immediately', async () => {
    const { promptAsync, session } = createFixture()
    await session.ready()

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'first' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'second' })).resolves.toEqual(
      {
        disposition: 'accepted',
      },
    )

    expect(promptAsync).toHaveBeenNthCalledWith(1, {
      path: { id: 'ses-current' },
      body: {
        model: { providerID: 'provider-a', modelID: 'model-a' },
        system: 'system-a',
        parts: [{ type: 'text', text: 'first' }],
      },
      throwOnError: true,
    })
    expect(promptAsync).toHaveBeenNthCalledWith(2, {
      path: { id: 'ses-current' },
      body: {
        model: { providerID: 'provider-a', modelID: 'model-a' },
        system: 'system-a',
        parts: [{ type: 'text', text: 'second' }],
      },
      throwOnError: true,
    })
    await session.close()
  })

  it('ignores foreign and unowned events, then completes the current session turn once', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const output = nextOutput(session)

    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-foreign' } })
    stream.push({ type: 'installation.updated', properties: { version: '1.18.23' } })
    const currentIdle = { type: 'session.idle', properties: { sessionID: 'ses-current' } }
    stream.push(currentIdle)

    await expect(output).resolves.toMatchObject({
      raw: currentIdle,
      normalized: [expect.objectContaining({ type: 'result', subtype: 'success' })],
    })
    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('converts terminal text and tool parts before the idle terminal', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'inspect' })
    const messages = session.messages()

    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: { id: 'text-1', type: 'text', text: 'done', time: { end: 1 } },
      },
    })
    stream.push({
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses-current',
        part: {
          id: 'tool-1',
          type: 'tool',
          callID: 'call-1',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'pwd' }, output: '/workspace' },
        },
      },
    })
    stream.push({ type: 'session.idle', properties: { sessionID: 'ses-current' } })

    const text = await nextBusinessOutput(messages)
    const tool = await nextBusinessOutput(messages)
    const terminal = await nextBusinessOutput(messages)
    expect(text.value.normalized).toEqual([expect.objectContaining({ type: 'assistant' })])
    expect(tool.value.normalized).toHaveLength(2)
    expect(tool.value.normalized).toEqual([
      expect.objectContaining({ type: 'assistant' }),
      expect.objectContaining({ type: 'user' }),
    ])
    expect(terminal.value.normalized).toEqual([
      expect.objectContaining({ type: 'result', subtype: 'success' }),
    ])
    await session.close()
  })

  it('preserves a non-interrupt session error result before making the session fatal', async () => {
    const { session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run' })
    const messages = session.messages()

    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: { message: 'provider exploded' } },
    })

    await expect(nextBusinessOutput(messages)).resolves.toMatchObject({
      value: { normalized: [expect.objectContaining({ type: 'result', is_error: true })] },
    })
    await expect(nextBusinessOutput(messages)).rejects.toThrow('provider exploded')
  })

  it('maps the terminal event after abort to one interrupt and keeps the session reusable', async () => {
    const { abort, session, stream } = createFixture()
    await session.ready()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'long run' })
    const messages = session.messages()

    await session.interrupt()
    expect(abort).toHaveBeenCalledWith({
      path: { id: 'ses-current' },
      throwOnError: true,
    })
    stream.push({
      type: 'session.error',
      properties: { sessionID: 'ses-current', error: { message: 'Request aborted' } },
    })

    await expect(nextBusinessOutput(messages)).resolves.toMatchObject({
      value: {
        normalized: [expect.objectContaining({ terminal_reason: 'aborted_streaming' })],
      },
    })
    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await session.close()
  })

  it('turns an unexpected server exit into a durable fatal output', async () => {
    const { server, session } = createFixture()
    await session.ready()
    const exitListener = server.onExit.mock.calls[0][0]
    const messages = session.messages()

    exitListener(null, 'SIGKILL')

    await expect(nextBusinessOutput(messages)).resolves.toMatchObject({
      value: { rawContentType: 'error', raw: { signal: 'SIGKILL' } },
    })
    await expect(nextBusinessOutput(messages)).rejects.toThrow(
      'OpenCode server exited unexpectedly',
    )
  })
})
