import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  handleRuntimeWorkerAttach,
  handleRuntimeWorkerBootstrap,
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerStartupResult,
} from '../../src/handlers/runtime-worker'
import { runtimeWorkerRegistry } from '../../src/runtime/worker/runtime-worker-registry'
import type { WorkerStartConfig } from '../../src/runtime/worker/worker-protocol'

const registered: string[] = []
const startConfig: WorkerStartConfig = {
  runtimeType: 'pi',
  sessionId: 335153,
  taskId: 1013,
  agentId: 603396,
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  cliBinDir: '/version',
  workdir: '/workdir',
  messageStorePath: '/sessions/s1.sqlite',
  runtimeEnv: {},
}

function registerSupervisor() {
  const supervisor = {
    attach: vi.fn().mockResolvedValue(undefined),
    bootstrap: vi.fn().mockResolvedValue(startConfig),
    reportStartupResult: vi.fn(),
    reportCommitted: vi.fn(),
  }
  runtimeWorkerRegistry.register(335153, supervisor)
  registered.push(335153)
  return supervisor
}

afterEach(() => {
  for (const sessionId of registered.splice(0)) runtimeWorkerRegistry.unregister(sessionId)
})

describe('runtimeWorker daemon callbacks', () => {
  it('attaches the matching gate PID', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerAttach(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, pid: 4312 },
      ),
    ).resolves.toBeNull()
    expect(supervisor.attach).toHaveBeenCalledWith(4312)
  })

  it('returns immutable start config from bootstrap', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerBootstrap(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, pid: 4312, port: 43123 },
      ),
    ).resolves.toEqual(startConfig)
    expect(supervisor.bootstrap).toHaveBeenCalledWith(4312, 43123)
  })

  it('routes a structured startup result', async () => {
    const supervisor = registerSupervisor()
    const result = {
      status: 'resume-invalid' as const,
      sessionId: 335153,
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
        { sessionId: 549306, pid: 4312 },
      ),
    ).rejects.toThrow(/not found/i)
    await expect(
      handleRuntimeWorkerBootstrap(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, pid: 4312, port: 0 },
      ),
    ).rejects.toThrow(/runtimeWorker\/bootstrap/)
  })

  it('projects a committed watermark through the active daemon registry', async () => {
    const supervisor = registerSupervisor()
    await expect(
      handleRuntimeWorkerMessageCommitted(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 335153, committedThrough: 17 },
      ),
    ).resolves.toBeNull()
    expect(supervisor.reportCommitted).toHaveBeenCalledWith(17)
  })
})
