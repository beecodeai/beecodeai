import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { makeHandlerCtx } from '../../src/rpc'
import { SessionRegistry } from '../../src/session/registry'
import { Methods } from '../../src/wire/methods'

const ctx = makeHandlerCtx({} as never, 'request')

describe('daemon acceptance router', () => {
  it('registers the two narrow fault-injection routes with injected operations', async () => {
    const scheduleAbnormalExit = vi.fn()
    const router = createRouter({
      acceptanceOperations: {
        terminateWorker: vi.fn(async (sessionId) => ({
          sessionId,
          instanceId: 'worker-instance-1',
        })),
        scheduleAbnormalExit,
      },
    })

    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateWorker, { sessionId: 335153 }),
    ).resolves.toMatchObject({ status: 'terminated', workerInstanceId: 'worker-instance-1' })
    await expect(router.dispatch(ctx, Methods.acceptance.terminateSelf, {})).resolves.toEqual({
      status: 'scheduled',
      exitCode: 1,
    })
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
  })

  it('serves both contracts through the production HTTP route shape', async () => {
    const scheduleAbnormalExit = vi.fn()
    const app = buildApp({
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      router: createRouter({
        acceptanceOperations: {
          terminateWorker: vi.fn(async (sessionId) => ({
            sessionId,
            instanceId: 'worker-instance-1',
          })),
          scheduleAbnormalExit,
        },
      }),
    })

    const worker = await app.request('/api/daemon/acceptance/terminateWorker', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 335153 }),
    })
    expect(worker.status).toBe(200)
    expect(await worker.json()).toEqual({
      status: 'terminated',
      sessionId: 335153,
      workerInstanceId: 'worker-instance-1',
    })

    const daemon = await app.request('/api/daemon/acceptance/terminateSelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(daemon.status).toBe(200)
    expect(scheduleAbnormalExit).not.toHaveBeenCalled()
    expect(await daemon.json()).toEqual({ status: 'scheduled', exitCode: 1 })
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
  })
})
