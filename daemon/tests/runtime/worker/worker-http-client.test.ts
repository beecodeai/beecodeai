import { describe, expect, it, vi } from 'vitest'
import { WorkerHttpClient } from '../../../src/runtime/worker/worker-http-client'

describe('WorkerHttpClient', () => {
  it('rejects a malformed input success response instead of treating arbitrary JSON as accepted', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ disposition: 'accepted' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/input', { text: 'hello' })).rejects.toThrow(
      /invalid worker response/i,
    )
  })

  it('turns non-success HTTP responses into explicit control failures', async () => {
    const client = new WorkerHttpClient('http://127.0.0.1:12345', {
      fetchImpl: vi.fn().mockResolvedValue(new Response('worker died', { status: 503 })),
    })

    await expect(client.request('/interrupt')).rejects.toThrow(/HTTP 503/)
  })

  it('strictly validates start and close lifecycle responses', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'started', runtimeSessionId: 'pi-native-1' })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ committedThrough: 17 })))
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/start', {})).resolves.toEqual({
      status: 'started',
      runtimeSessionId: 'pi-native-1',
    })
    await expect(client.request('/close')).resolves.toEqual({ committedThrough: 17 })
  })

  it('rejects malformed start and close lifecycle responses', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ runtimeSessionId: '' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ committedThrough: -1 })))
    const client = new WorkerHttpClient('http://127.0.0.1:12345', { fetchImpl })

    await expect(client.request('/start', {})).rejects.toThrow(/invalid worker response/)
    await expect(client.request('/close')).rejects.toThrow(/invalid worker response/)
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

    const pending = client.request('/interrupt', undefined, controller.signal)
    controller.abort(new Error('supervisor closing'))

    await expect(pending).rejects.toThrow('supervisor closing')
  })
})
