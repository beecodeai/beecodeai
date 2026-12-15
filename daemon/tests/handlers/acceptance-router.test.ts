import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { makeHandlerCtx } from '../../src/rpc'
import { SessionRegistry } from '../../src/session/registry'
import { Methods } from '../../src/wire/methods'

const ctx = makeHandlerCtx({} as never, 'request')

describe('daemon acceptance router', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each(['dev', 'prod'])('omits fault-injection routes in %s', async (environment) => {
    vi.stubEnv('BEECODEAI_ENV', environment)
    const router = createRouter({
      acceptanceOperations: {
        getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
        terminateWorker: vi.fn(),
        scheduleAbnormalExit: vi.fn(),
      },
    })

    expect(router.list()).not.toContain(Methods.acceptance.terminateWorker)
    expect(router.list()).not.toContain(Methods.acceptance.terminateSelf)
    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateWorker, {
        computerId: 41,
        daemonInstanceId: 'daemon-instance-1',
        sessionId: 335153,
      }),
    ).rejects.toMatchObject({ code: 'MethodNotFound' })
  })

  it('omits fault-injection routes on Android even when the deployment is acceptance', async () => {
    // APK 代号可以是 acceptance；宿主透传 ENV 后，Android 接入器不能凭空多出
    // 终止 Worker / 退出接入器的能力。
    vi.stubEnv('BEECODEAI_ENV', 'acceptance')
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'android' })
    try {
      const router = createRouter({
        acceptanceOperations: {
          getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
          terminateWorker: vi.fn(),
          scheduleAbnormalExit: vi.fn(),
        },
      })
      expect(router.list()).not.toContain(Methods.acceptance.terminateWorker)
      expect(router.list()).not.toContain(Methods.acceptance.terminateSelf)
      await expect(
        router.dispatch(ctx, Methods.acceptance.terminateWorker, {
          computerId: 41,
          daemonInstanceId: 'daemon-instance-1',
          sessionId: 335153,
        }),
      ).rejects.toMatchObject({ code: 'MethodNotFound' })
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }
  })

  it('registers the two narrow fault-injection routes in acceptance', async () => {
    vi.stubEnv('BEECODEAI_ENV', 'acceptance')
    const scheduleAbnormalExit = vi.fn()
    const router = createRouter({
      acceptanceOperations: {
        getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
        terminateWorker: vi.fn(async (sessionId) => ({
          sessionId,
          instanceId: 'worker-instance-1',
        })),
        scheduleAbnormalExit,
      },
    })

    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateWorker, {
        computerId: 41,
        daemonInstanceId: 'daemon-instance-1',
        sessionId: 335153,
      }),
    ).resolves.toEqual({
      status: 'terminated',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      sessionId: 335153,
      workerInstanceId: 'worker-instance-1',
    })
    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateSelf, {
        computerId: 41,
        daemonInstanceId: 'daemon-instance-1',
      }),
    ).resolves.toEqual({
      status: 'scheduled',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      exitCode: 1,
    })
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
  })

  it('rejects a stale generation immediately before either fault action', async () => {
    vi.stubEnv('BEECODEAI_ENV', 'acceptance')
    const terminateWorker = vi.fn()
    const scheduleAbnormalExit = vi.fn()
    const router = createRouter({
      acceptanceOperations: {
        getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-current' }),
        terminateWorker,
        scheduleAbnormalExit,
      },
    })

    const stale = { computerId: 41, daemonInstanceId: 'daemon-instance-stale' }
    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateWorker, {
        ...stale,
        sessionId: 335153,
      }),
    ).rejects.toMatchObject({ code: 'DaemonInstanceSuperseded' })
    await expect(
      router.dispatch(ctx, Methods.acceptance.terminateSelf, stale),
    ).rejects.toMatchObject({ code: 'DaemonInstanceSuperseded' })
    expect(terminateWorker).not.toHaveBeenCalled()
    expect(scheduleAbnormalExit).not.toHaveBeenCalled()
  })

  it('serves both contracts through the acceptance HTTP route shape', async () => {
    vi.stubEnv('BEECODEAI_ENV', 'acceptance')
    const scheduleAbnormalExit = vi.fn()
    const app = buildApp({
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      instanceId: 'daemon-instance-1',
      router: createRouter({
        acceptanceOperations: {
          getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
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
      body: JSON.stringify({
        computerId: 41,
        daemonInstanceId: 'daemon-instance-1',
        sessionId: 335153,
      }),
    })
    expect(worker.status).toBe(200)
    expect(await worker.json()).toEqual({
      status: 'terminated',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      sessionId: 335153,
      workerInstanceId: 'worker-instance-1',
    })

    const daemon = await app.request('/api/daemon/acceptance/terminateSelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
    })
    expect(daemon.status).toBe(200)
    expect(scheduleAbnormalExit).not.toHaveBeenCalled()
    expect(await daemon.json()).toEqual({
      status: 'scheduled',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      exitCode: 1,
    })
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
  })
})
