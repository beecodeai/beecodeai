import { describe, expect, it, vi } from 'vitest'
import { parseWorkerGateArgs, runWorkerGate } from '../../../src/runtime/worker/worker-gate'

describe('managed Runtime Worker gate', () => {
  it('attaches its PID before replacing itself with the configured command', async () => {
    const events: string[] = []
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      events.push('attach')
      expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 335153, pid: 4312 })
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const execve = vi.fn(() => {
      events.push('exec')
      throw new Error('execve test boundary')
    })

    await expect(
      runWorkerGate({
        sessionId: 335153,
        daemonBaseUrl: 'http://127.0.0.1:9628/',
        command: [process.execPath, '--import', 'tsx', '/worker-entry.ts'],
        pid: 4312,
        env: { PATH: '/usr/bin' },
        fetchImpl,
        execve,
      }),
    ).rejects.toThrow('execve test boundary')

    expect(events).toEqual(['attach', 'exec'])
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:9628/api/daemon/runtimeWorker/attach',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(execve).toHaveBeenCalledWith(
      process.execPath,
      [process.execPath, '--import', 'tsx', '/worker-entry.ts'],
      { PATH: '/usr/bin' },
    )
  })

  it('does not execute the Worker command when attach fails', async () => {
    const execve = vi.fn()
    await expect(
      runWorkerGate({
        sessionId: 335153,
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: ['/absolute/node', '/worker-entry.js'],
        pid: 4312,
        env: {},
        fetchImpl: vi
          .fn()
          .mockResolvedValue(new Response('{"error":"attach denied"}', { status: 500 })),
        execve,
      }),
    ).rejects.toThrow(/attach failed with HTTP 500.*attach denied/)
    expect(execve).not.toHaveBeenCalled()
  })

  it('reports an invalid executable before calling process.execve', async () => {
    const execve = vi.fn()
    await expect(
      runWorkerGate({
        sessionId: 335153,
        daemonBaseUrl: 'http://127.0.0.1:9628',
        command: ['/definitely/missing/worker', '/worker-entry.js'],
        pid: 4312,
        env: {},
        fetchImpl: vi.fn().mockResolvedValue(new Response('null', { status: 200 })),
        execve,
      }),
    ).rejects.toThrow(/worker executable.*not executable/i)
    expect(execve).not.toHaveBeenCalled()
  })

  it('parses gate options separately from the exact post-attach argv', () => {
    expect(
      parseWorkerGateArgs([
        '--session-id',
        335153,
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
      daemonBaseUrl: 'http://127.0.0.1:9628',
      command: ['/absolute/node', '--import', 'tsx', '/worker-entry.ts', '--session-id', 335153],
    })
  })
})
