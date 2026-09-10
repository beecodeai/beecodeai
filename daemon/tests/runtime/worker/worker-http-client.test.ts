import { describe, expect, it, vi } from 'vitest'
import { WorkerHttpClient } from '../../../src/runtime/worker/worker-http-client'
import { RUNTIME_INTERRUPT_FAILED_MESSAGE } from '../../../src/runtime/worker/worker-protocol'

describe('WorkerHttpClient', () => {
  it('rejects a malformed input success response instead of treating arbitrary JSON as accepted', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ disposition: 'accepted' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/api/worker/input', { text: 'hello' })).rejects.toThrow(
      /invalid worker response/i,
    )
  })

  it('turns non-success HTTP responses into explicit control failures', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi.fn().mockResolvedValue(new Response('worker died', { status: 503 })),
    })

    await expect(client.request('/api/worker/interrupt')).rejects.toThrow(/HTTP 503/)
  })

  it('preserves a standard error code for every failed Worker control response', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi.fn().mockResolvedValue(
        Response.json(
          {
            code: 'SessionNotReady',
            message: 'Worker session is not ready',
            data: { retry: true },
          },
          { status: 409 },
        ),
      ),
    })

    await expect(client.request('/api/worker/input', { text: 'hello' })).rejects.toMatchObject({
      code: 'SessionNotReady',
      message: 'Worker session is not ready',
      data: { retry: true },
    })
  })

  it('does not scan a 2xx success response for an error envelope', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi
        .fn()
        .mockResolvedValue(
          Response.json({ code: 'SessionNotReady', message: 'Worker session is not ready' }),
        ),
    })

    await expect(client.request('/api/worker/input', { text: 'hello' })).rejects.toThrow(
      /invalid worker response/i,
    )
  })

  it('preserves the stable interrupt failure code without exposing an internal cause', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: 'RuntimeInterruptFailed',
            message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
          }),
          { status: 500 },
        ),
      ),
    })

    await expect(client.request('/api/worker/interrupt')).rejects.toMatchObject({
      code: 'RuntimeInterruptFailed',
      message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
    })
  })

  it('rejects non-canonical interrupt errors as generic Worker failures', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: 'RuntimeInterruptFailed',
            message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
            cause: 'raw-worker-cause-must-not-pass',
          }),
          { status: 500 },
        ),
      ),
    })

    await expect(client.request('/api/worker/interrupt')).rejects.toThrow(/HTTP 500/)
  })

  it('strictly validates close lifecycle responses', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ committedThrough: 17 })))
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/api/worker/close')).resolves.toEqual({ committedThrough: 17 })
  })

  it('rejects malformed close lifecycle responses', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ committedThrough: -1 })))
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/api/worker/close')).rejects.toThrow(/invalid worker response/)
  })

  it('rejects the removed start control path before issuing a request', async () => {
    const fetchImpl = vi.fn()
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/start' as never, {})).rejects.toThrow(/unsupported worker path/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects unknown control paths before issuing a request', async () => {
    const fetchImpl = vi.fn()
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/unknown' as never)).rejects.toThrow(/unsupported worker path/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('combines caller cancellation with the request timeout', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }) as unknown as typeof fetch
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl,
      timeoutMs: 30_000,
    })
    const controller = new AbortController()

    const pending = client.request('/api/worker/interrupt', undefined, controller.signal)
    controller.abort(new Error('supervisor closing'))

    await expect(pending).rejects.toThrow('supervisor closing')
  })
})
