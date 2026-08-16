import { describe, expect, it, vi } from 'vitest'
import { waitForServerReady } from '../../../src/acceptance/production/readiness'

describe('production Server readiness', () => {
  it('posts the canonical health RPC and accepts only the strict ready response', async () => {
    const fetchImpl = vi.fn(async (_url, _init) =>
      Response.json({
        service: 'beecodeai-server',
        ready: true,
        buildId: '20260816051456-6a335a4155d9',
      }),
    )

    const result = await waitForServerReady('http://127.0.0.1:3210', {
      fetchImpl,
      deadlineMs: 100,
      pollMs: 1,
    })

    expect(result).toEqual({
      service: 'beecodeai-server',
      ready: true,
      buildId: '20260816051456-6a335a4155d9',
    })
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:3210/api/server/health', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  })

  it('accepts a canonical development health response without buildId', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ service: 'beecodeai-server', ready: true }))
    await expect(
      waitForServerReady('http://127.0.0.1:3210', { fetchImpl, deadlineMs: 100, pollMs: 1 }),
    ).resolves.toEqual({ service: 'beecodeai-server', ready: true })
  })

  it.each([
    { ready: true },
    { service: 'beecodeai-server', buildId: '1.0.0', ready: true },
    { service: 'beecodeai-server', buildId: '20260230051456-6a335a4155d9', ready: true },
    { service: 'beecodeai-server', ready: false },
    { service: 'beecodeai-server', ready: true, legacy: true },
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
