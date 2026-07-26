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
})
