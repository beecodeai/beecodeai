import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { PiWorkerSupervisor } from '../../../src/runtime/worker/pi-worker-supervisor'

class FakeChild extends EventEmitter {
  pid = 4312
  kill = vi.fn(() => true)
}

describe('PiWorkerSupervisor', () => {
  it('cleans the already-created scope when bootstrap spawn itself throws', async () => {
    const scope = {
      sessionId: 's1',
      attachPid: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new PiWorkerSupervisor({
      scope,
      spawn: () => {
        throw new Error('ENOENT worker entry')
      },
    })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('ENOENT worker entry')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('fails closed before start when attaching the worker root PID fails', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      attachPid: vi.fn().mockRejectedValue(new Error('cgroup.procs EACCES')),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const spawn = vi.fn(() => child)
    const supervisor = new PiWorkerSupervisor({ scope, spawn })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('attach worker pid=4312 failed')
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('rejects a bootstrap child without a PID before it can report ready', async () => {
    const child = new FakeChild()
    child.pid = undefined as never
    const scope = {
      sessionId: 's1',
      attachPid: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new PiWorkerSupervisor({ scope, spawn: () => child })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('without a PID')
    expect(scope.attachPid).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })
})
