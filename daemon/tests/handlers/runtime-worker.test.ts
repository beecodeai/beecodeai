import { afterEach, describe, expect, it, vi } from 'vitest'
import { RpcError } from '../../src/errors'
import {
  handleRuntimeWorkerAttach,
  handleRuntimeWorkerBootstrap,
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerStartupResult,
} from '../../src/handlers/runtime-worker'
import { runtimeWorkerRegistry } from '../../src/runtime/worker/runtime-worker-registry'
import type { WorkerStartConfig } from '../../src/runtime/worker/worker-protocol'

const registered: number[] = []
const startConfig: WorkerStartConfig = {
  runtimeType: 'pi',
  sessionId: 335153,
  workerInstanceId: 'test-worker',
  taskId: 1013,
  agentId: 603396,
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  cliBinDir: '/version',
  workdir: '/workdir',
  messageStorePath: '/sessions/s1.sqlite',
  runtimeEnv: {},
}

function registerSupervisor(instanceId = 'test-worker') {
  const supervisor = {
    attach: vi.fn().mockResolvedValue(undefined),
    bootstrap: vi.fn().mockResolvedValue(startConfig),
    reportStartupResult: vi.fn(),
    reportCommitted: vi.fn(),
  }
  runtimeWorkerRegistry.register(335153, supervisor, instanceId)
  registered.push(335153)
  return supervisor
}

afterEach(() => {
  for (const sessionId of registered.splice(0)) {
    const ownership = runtimeWorkerRegistry.ownership(sessionId)
    if (ownership) runtimeWorkerRegistry.unregister(sessionId, ownership.instanceId)
  }
})

describe('runtimeWorker daemon callbacks', () => {
  it('attaches the matching gate PID', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerAttach(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'test-worker', pid: 4312 },
      ),
    ).resolves.toBeNull()
    expect(supervisor.attach).toHaveBeenCalledWith(4312)
  })

  it('returns immutable start config from bootstrap', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerBootstrap(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'test-worker', port: 43123 },
      ),
    ).resolves.toEqual(startConfig)
    expect(supervisor.bootstrap).toHaveBeenCalledWith(43123)
  })

  it('routes a structured startup result', async () => {
    const supervisor = registerSupervisor()
    const result = {
      status: 'resume-invalid' as const,
      sessionId: 335153,
      workerInstanceId: 'test-worker',
      reason: 'not_found' as const,
      message: 'missing runtime session',
    }
    await expect(
      handleRuntimeWorkerStartupResult({ registry: {} as never, requestId: 'r1' }, result),
    ).resolves.toBeNull()
    expect(supervisor.reportStartupResult).toHaveBeenCalledWith(result)
  })

  it('rejects unknown sessions and invalid callback values explicitly', async () => {
    await expect(
      handleRuntimeWorkerAttach(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 549306, workerInstanceId: 'unknown', pid: 4312 },
      ),
    ).rejects.toThrow(/not found/i)
    await expect(
      handleRuntimeWorkerBootstrap(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'test-worker', port: 0 },
      ),
    ).rejects.toMatchObject({ data: { label: 'daemon/runtimeWorker/bootstrap' } })
  })

  it('projects a committed watermark through the active daemon registry', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerMessageCommitted(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'test-worker', committedThrough: 17 },
      ),
    ).resolves.toBeNull()
    expect(supervisor.reportCommitted).toHaveBeenCalledWith(17)
  })

  it('compare-and-deletes ownership so stale cleanup cannot remove a replacement Worker', () => {
    const first = registerSupervisor()
    const firstOwnership = runtimeWorkerRegistry.ownership(335153)!
    runtimeWorkerRegistry.unregister(335153, firstOwnership.instanceId)
    registered.splice(registered.indexOf(335153), 1)
    const second = registerSupervisor('replacement-worker')
    const secondOwnership = runtimeWorkerRegistry.ownership(335153)!

    expect(runtimeWorkerRegistry.unregister(335153, firstOwnership.instanceId)).toBe(false)
    expect(runtimeWorkerRegistry.ownership(335153)).toEqual(secondOwnership)
    expect(second).not.toBe(first)
  })

  it('rejects a callback from an unknown Worker instance', async () => {
    registerSupervisor()
    await expect(
      handleRuntimeWorkerMessageCommitted(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'stale-instance', committedThrough: 17 },
      ),
    ).rejects.toThrow(/instance stale-instance/)
  })

  it('preserves a projection error after Worker ownership is confirmed', async () => {
    const supervisor = registerSupervisor()
    supervisor.reportCommitted.mockImplementation(() => {
      throw new RpcError('MessageProjectionFailed', 'disk I/O error')
    })

    await expect(
      handleRuntimeWorkerMessageCommitted(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, workerInstanceId: 'test-worker', committedThrough: 17 },
      ),
    ).rejects.toMatchObject({ code: 'MessageProjectionFailed', message: 'disk I/O error' })
  })
})
