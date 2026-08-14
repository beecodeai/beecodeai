import { describe, expect, it, vi } from 'vitest'
import { waitForServerReady } from '../../../src/acceptance/production/readiness'

describe('production Server readiness', () => {
  it('posts the canonical health RPC and accepts only the strict ready response', async () => {
    const fetchImpl = vi.fn(async (_url, _init) =>
      Response.json({ service: 'beecodeai-server', version: '0.1.0', ready: true }),
    )

    const result = await waitForServerReady('http://127.0.0.1:3210', {
      fetchImpl,
      deadlineMs: 100,
      pollMs: 1,
    })

    expect(result).toEqual({ service: 'beecodeai-server', version: '0.1.0', ready: true })
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:3210/api/server/health', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  })

  it.each([
    { ready: true },
    { service: 'beecodeai-server', version: '', ready: true },
    { service: 'beecodeai-server', version: '0.1.0', ready: false },
    { service: 'beecodeai-server', version: '0.1.0', ready: true, legacy: true },
  ])('does not accept non-canonical health body %j', async (body) => {
    const fetchImpl = vi.fn(async () => Response.json(body))
    await expect(
      waitForServerReady('http://127.0.0.1:3210', {
        fetchImpl,
        deadlineMs: 5,
        pollMs: 1,
      }),
    ).rejects.toThrow(/Server readiness deadline exceeded/)
    expect(fetchImpl.mock.calls.every(([url]) => String(url).endsWith('/api/server/health'))).toBe(
      true,
    )
  })

  it('keeps polling transport failures until the deadline', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused')
    })
    await expect(
      waitForServerReady('http://127.0.0.1:3210', {
        fetchImpl,
        deadlineMs: 5,
        pollMs: 1,
      }),
    ).rejects.toThrow(/connection refused/)
  })
})
