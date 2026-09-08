import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../../src/runtime/interface'
import {
  RuntimeWorkerResumeInvalidError,
  type WorkerStartConfig,
} from '../../../src/runtime/worker/worker-protocol'
import { createWorkerServer } from '../../../src/runtime/worker/worker-server'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function config(workdir: string): WorkerStartConfig {
  return {
    runtimeType: 'pi',
    sessionId: 335153,
    workerInstanceId: 'test-worker-instance',
    taskId: 1013,
    agentId: 603396,
    serverUrl: 'https://server.example.test',
    daemonUrl: 'http://127.0.0.1:9689',
    cliBinDir: '/version',
    wrappersDir: '/task/session/wrappers',
    workdir,
    messageStorePath: join(workdir, 'messages.sqlite'),
    computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  }
}

function session(): IRuntimeSession {
  return {
    sessionId: 335153,
    runtimeSessionId: 'pi-native-1',
    prompt: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(async () => undefined),
    async *messages() {},
  }
}

describe('managed Runtime Worker startup handshake', () => {
  it('bootstraps from the daemon response and reports the runtime startup result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-startup-'))
    dirs.push(dir)
    const callbacks: Array<{ path: string; body: unknown }> = []
    const startConfig = config(dir)
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const body = init?.body ? JSON.parse(String(init.body)) : null
      callbacks.push({ path, body })
      if (path.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const loadSession = vi.fn().mockResolvedValue({ runtime: session(), warnings: [] })
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession,
    })

    const port = await worker.start()
    expect(loadSession).toHaveBeenCalledWith(startConfig, {
      daemonBaseUrl: 'http://127.0.0.1:9628',
    })
    expect(callbacks[0]).toEqual({
      path: '/api/daemon/runtimeWorker/bootstrap',
      body: {
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        port: expect.any(Number),
      },
    })
    expect(callbacks.at(-1)).toEqual({
      path: '/api/daemon/runtimeWorker/startupResult',
      body: {
        status: 'started',
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        runtimeSessionId: 'pi-native-1',
        warnings: [],
      },
    })

    await fetch(`http://127.0.0.1:${port}/api/worker/close`, { method: 'POST' })
    await worker.closed
  })

  it('reports resume-invalid without loading a usable Worker session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-resume-'))
    dirs.push(dir)
    const startConfig = { ...config(dir), runtimeSessionId: 'missing' }
    const callbacks: Array<{ path: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      callbacks.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), { status: 200 })
      }
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const loadSession = vi
      .fn()
      .mockRejectedValue(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing runtime session'),
      )
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession,
    })

    await expect(worker.start()).rejects.toThrow('missing runtime session')
    expect(loadSession).toHaveBeenCalledOnce()
    expect(callbacks.at(-1)).toEqual({
      path: '/api/daemon/runtimeWorker/startupResult',
      body: {
        status: 'resume-invalid',
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        reason: 'not_found',
        message: 'missing runtime session',
      },
    })
  })

  it('fails closed when bootstrap is rejected and does not load Runtime', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-bootstrap-failure-'))
    dirs.push(dir)
    const fetchImpl = vi.fn(
      async () => new Response('{"error":"attach failed"}', { status: 503 }),
    ) as unknown as typeof fetch
    const loadSession = vi.fn().mockResolvedValue({ runtime: session(), warnings: [] })
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession,
    })

    await expect(worker.start()).rejects.toThrow(/HTTP 503/)
    expect(loadSession).not.toHaveBeenCalled()
    await worker.closed
  })

  it('reports failed when Runtime startup throws an ordinary error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-runtime-failure-'))
    dirs.push(dir)
    const startConfig = config(dir)
    const callbacks: Array<{ path: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      callbacks.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), { status: 200 })
      }
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const loadSession = vi.fn().mockRejectedValue(new Error('boom'))
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession,
    })

    await expect(worker.start()).rejects.toThrow('boom')
    expect(callbacks.at(-1)).toEqual({
      path: '/api/daemon/runtimeWorker/startupResult',
      body: {
        status: 'failed',
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        message: 'boom',
      },
    })
    await worker.closed
  })

  it('closes the initialized Runtime when reporting startup success fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-report-failure-'))
    dirs.push(dir)
    const startConfig = config(dir)
    const runtime = session()
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), { status: 200 })
      }
      if (path.endsWith('/startupResult')) {
        return new Response('{"error":"daemon rejected startup"}', { status: 500 })
      }
      return new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime, warnings: [] }),
    })

    await expect(worker.start()).rejects.toBeInstanceOf(AggregateError)
    await worker.closed
    expect(runtime.close).toHaveBeenCalledOnce()
  })
})
