import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { parseWorkerGateArgs, runWorkerGate } from '../../../src/runtime/worker/worker-gate'
import { resolveWorkerOwnerPid } from '../../../src/runtime/worker/worker-gate-entry'

class FakeChild extends EventEmitter {
  pid = 5312
  kill = vi.fn(() => true)
}

describe('managed Runtime Worker gate', () => {
  it('uses the native worker host PID on Windows for the attach handshake', () => {
    expect(resolveWorkerOwnerPid('win32', { BEECODEAI_WORKER_OWNER_PID: '4312' }, 5312)).toBe(4312)
    expect(resolveWorkerOwnerPid('linux', {}, 5312)).toBe(5312)
  })

  it('attaches its PID before spawning and supervising the configured command', async () => {
    const events: string[] = []
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      events.push('attach')
      expect(JSON.parse(String(init?.body))).toEqual({
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        pid: 4312,
      })
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const child = new FakeChild()
    const spawnWorker = vi.fn(() => {
      events.push('spawn')
      queueMicrotask(() => child.emit('exit', 7, null))
      return child
    })

    await expect(
      runWorkerGate({
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        daemonBaseUrl: 'http://127.0.0.1:9628/',
        command: [process.execPath, '--import', 'tsx', '/worker-entry.ts'],
        pid: 4312,
        env: { PATH: '/usr/bin' },
        fetchImpl,
        spawnWorker,
      }),
    ).resolves.toEqual({ exitCode: 7, signal: null })

    expect(events).toEqual(['attach', 'spawn'])
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:9628/api/daemon/runtimeWorker/attach',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(spawnWorker).toHaveBeenCalledWith(
      process.execPath,
      ['--import', 'tsx', '/worker-entry.ts'],
      expect.objectContaining({
        env: { PATH: '/usr/bin' },
        stdio: 'inherit',
      }),
    )
  })

  it('does not spawn the Worker command when attach fails', async () => {
    const spawnWorker = vi.fn()
    await expect(
      runWorkerGate({
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: [process.execPath, '/worker-entry.js'],
        pid: 4312,
        env: {},
        fetchImpl: vi
          .fn()
          .mockResolvedValue(new Response('{"error":"attach denied"}', { status: 500 })),
        spawnWorker,
      }),
    ).rejects.toThrow(/attach failed with HTTP 500.*attach denied/)
    expect(spawnWorker).not.toHaveBeenCalled()
  })

  it('reports a standard attach error by business code instead of HTTP status', async () => {
    const spawnWorker = vi.fn()
    await expect(
      runWorkerGate({
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: [process.execPath, '/worker-entry.js'],
        pid: 4312,
        env: {},
        fetchImpl: vi
          .fn()
          .mockResolvedValue(
            Response.json(
              { code: 'SessionNotReady', message: 'Worker session is not ready' },
              { status: 409 },
            ),
          ),
        spawnWorker,
      }),
    ).rejects.toThrow('SessionNotReady: Worker session is not ready')
    expect(spawnWorker).not.toHaveBeenCalled()
  })

  it('executes the Worker in the attached gate on POSIX', async () => {
    const spawnWorker = vi.fn()
    const execWorker = vi.fn(async () => ({ exitCode: 0, signal: null }))
    await expect(
      runWorkerGate({
        sessionId: 335153,
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: [process.execPath, '/worker-entry.js'],
        pid: 4312,
        env: { PATH: '/usr/bin' },
        fetchImpl: vi.fn().mockResolvedValue(new Response('null', { status: 200 })),
        spawnWorker,
        execWorker,
      }),
    ).resolves.toEqual({ exitCode: 0, signal: null })
    expect(execWorker).toHaveBeenCalledWith(process.execPath, ['/worker-entry.js'], {
      PATH: '/usr/bin',
    })
    expect(spawnWorker).not.toHaveBeenCalled()
  })

  it('reports an invalid executable before spawning the Worker', async () => {
    const spawnWorker = vi.fn()
    await expect(
      runWorkerGate({
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: ['/definitely/missing/worker', '/worker-entry.js'],
        pid: 4312,
        env: {},
        fetchImpl: vi.fn().mockResolvedValue(new Response('null', { status: 200 })),
        spawnWorker,
      }),
    ).rejects.toThrow(/worker executable.*not executable/i)
    expect(spawnWorker).not.toHaveBeenCalled()
  })

  it('forwards catchable termination signals while the Worker is running', async () => {
    const child = new FakeChild()
    const listeners = new Map<NodeJS.Signals, () => void>()
    const running = runWorkerGate({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      command: [process.execPath],
      pid: 4312,
      env: {},
      fetchImpl: vi.fn().mockResolvedValue(new Response('null', { status: 200 })),
      spawnWorker: () => child,
      addSignalListener: (signal, listener) => listeners.set(signal, listener),
      removeSignalListener: (signal) => listeners.delete(signal),
    })
    await vi.waitFor(() => expect(listeners.has('SIGTERM')).toBe(true))

    listeners.get('SIGTERM')?.()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    child.emit('exit', null, 'SIGTERM')
    await expect(running).resolves.toEqual({ exitCode: null, signal: 'SIGTERM' })
    expect(listeners.size).toBe(0)
  })

  it('parses gate options separately from the exact post-attach argv', () => {
    expect(
      parseWorkerGateArgs([
        '--session-id',
        335153,
        '--worker-instance-id',
        'test-worker-instance',
        '--daemon-url',
        'http://127.0.0.1:9628',
        '--',
        '/absolute/node',
        '--import',
        'tsx',
        '/worker-entry.ts',
        '--session-id',
        335153,
      ]),
    ).toEqual({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      command: ['/absolute/node', '--import', 'tsx', '/worker-entry.ts', '--session-id', 335153],
    })
  })
})
