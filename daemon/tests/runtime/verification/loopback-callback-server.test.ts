import { describe, expect, it, vi } from 'vitest'
import { startRuntimeVerificationCallbackServer } from '../../../src/runtime/verification/loopback-callback-server'

describe('Runtime verification loopback callback server', () => {
  it('bridges the four Worker callbacks to the production registry contract', async () => {
    const registry = {
      attach: vi.fn(async () => undefined),
      bootstrap: vi.fn(async () => ({ runtimeType: 'pi' }) as never),
      reportStartupResult: vi.fn(),
      reportCommitted: vi.fn(),
    }
    const onAttach = vi.fn()
    const server = await startRuntimeVerificationCallbackServer(registry, { onAttach })

    try {
      const attach = await post(server.baseUrl, 'attach', {
        sessionId: 101,
        workerInstanceId: 'worker-1',
        pid: 202,
      })
      const bootstrap = await post(server.baseUrl, 'bootstrap', {
        sessionId: 101,
        workerInstanceId: 'worker-1',
        port: 3030,
      })
      const startup = await post(server.baseUrl, 'startupResult', {
        status: 'started',
        sessionId: 101,
        workerInstanceId: 'worker-1',
        runtimeSessionId: 'runtime-1',
        warnings: [],
      })
      const committed = await post(server.baseUrl, 'messageCommitted', {
        sessionId: 101,
        workerInstanceId: 'worker-1',
        committedThrough: 7,
      })

      expect(await attach.json()).toBeNull()
      expect(await bootstrap.json()).toEqual({ runtimeType: 'pi' })
      expect(await startup.json()).toBeNull()
      expect(await committed.json()).toBeNull()
      expect(registry.attach).toHaveBeenCalledWith(101, 202, 'worker-1')
      expect(onAttach).toHaveBeenCalledWith({
        sessionId: 101,
        pid: 202,
        workerInstanceId: 'worker-1',
      })
      expect(registry.bootstrap).toHaveBeenCalledWith(101, 3030, 'worker-1')
      expect(registry.reportStartupResult).toHaveBeenCalledWith(
        101,
        expect.objectContaining({ status: 'started', runtimeSessionId: 'runtime-1' }),
        'worker-1',
      )
      expect(registry.reportCommitted).toHaveBeenCalledWith(101, 7, 'worker-1')
    } finally {
      await server.close()
    }
  })

  it('uses the same standard 404/500 error envelopes as the production callback server', async () => {
    const registry = {
      attach: vi.fn(async () => {
        throw new Error('private detail')
      }),
      bootstrap: vi.fn(),
      reportStartupResult: vi.fn(),
      reportCommitted: vi.fn(),
    }
    const server = await startRuntimeVerificationCallbackServer(registry as never)

    try {
      const unknown = await post(server.baseUrl, 'missing', {})
      expect(unknown.status).toBe(404)
      await expect(unknown.json()).resolves.toEqual({
        code: 'MethodNotFound',
        message: 'Method not found',
      })

      const failed = await post(server.baseUrl, 'attach', {
        sessionId: 101,
        workerInstanceId: 'worker-1',
        pid: 202,
      })
      expect(failed.status).toBe(500)
      await expect(failed.json()).resolves.toEqual({
        code: 'InternalError',
        message: 'Internal error',
      })
    } finally {
      await server.close()
    }
  })
})

function post(baseUrl: string, action: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/daemon/runtimeWorker/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
