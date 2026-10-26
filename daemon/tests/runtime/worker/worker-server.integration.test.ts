import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession, RuntimeOutput } from '../../../src/runtime/interface'
import { WorkerHttpClient } from '../../../src/runtime/worker/worker-http-client'
import {
  RUNTIME_INTERRUPT_FAILED_MESSAGE,
  RuntimeInterruptFailedError,
  RuntimeWorkerResumeInvalidError,
} from '../../../src/runtime/worker/worker-protocol'
import { WorkerRuntimeSessionHandle } from '../../../src/runtime/worker/worker-runtime-session-handle'
import { createWorkerServer, sendJsonAndWait } from '../../../src/runtime/worker/worker-server'
import { SessionMessageReader } from '../../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../../src/session/registry'

const dirs: string[] = []

const workerControlFields = {
  workerInstanceId: 'test-worker-instance',
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  cliBinDir: '/version',
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeSession(): IRuntimeSession {
  let close!: () => void
  let interrupt!: () => void
  const closed = new Promise<void>((resolve) => (close = resolve))
  const interrupted = new Promise<void>((resolve) => (interrupt = resolve))
  let activeTurn = false
  return {
    sessionId: 335153,
    runtimeSessionId: 'pi-native-1',
    prompt: vi.fn(async () => {
      activeTurn = true
      return { disposition: 'accepted' }
    }),
    interrupt: vi.fn(async () => {
      interrupt()
      return { settled: true }
    }),
    close: vi.fn(async () => close()),
    async *messages(): AsyncIterable<RuntimeOutput> {
      // 适配器声明 turn 真正开始（框架据此落 TurnStarted 事实、打开 activeTurn）。
      yield {
        raw: { type: 'TurnStarted' },
        normalized: [],
        rawContentType: 'control_fact',
      }
      const signal = await Promise.race([
        interrupted.then(() => 'interrupted' as const),
        closed.then(() => 'closed' as const),
      ])
      if (signal === 'interrupted' && activeTurn) {
        activeTurn = false
        yield {
          raw: { type: 'turn/interrupted' },
          normalized: [{ type: 'result', subtype: 'success', is_error: false }],
          rawContentType: 'durable_event',
        }
      }
      await closed
    },
    getContextUsage: vi.fn().mockResolvedValue({
      status: 'unavailable',
      reason: 'no_data',
      message: 'none',
    }),
  }
}

describe('managed Runtime Worker HTTP server', () => {
  it('waits for the close response to finish before releasing the Worker server', async () => {
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    }) as unknown as ServerResponse
    let released = false

    const sending = sendJsonAndWait(response, 200, { committedThrough: 17 }).then(() => {
      released = true
    })
    await Promise.resolve()

    expect(released).toBe(false)
    expect(response.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'application/json',
      connection: 'close',
    })
    expect(response.end).toHaveBeenCalledWith('{"committedThrough":17}')

    response.emit('finish')
    await sending
    expect(released).toBe(true)
  })

  it('signals the process boundary after fatal output cleanup closes the control server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-server-fatal-close-'))
    dirs.push(dir)
    const session = makeSession()
    session.messages = async function* () {
      yield* [] as RuntimeOutput[]
      throw new Error('runtime event stream failed')
    }
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'mimocode' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: join(dir, 'messages.sqlite'),
      providerEnv: { OPENCODE_PROVIDER_ID: 'test-provider' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime: session, warnings: [] }),
    })
    await worker.start()

    await worker.closed
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('loads Pi from bootstrap and serves the full control lifecycle on a random loopback port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-worker-server-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'pi' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      provider: 'openai',
      modelId: 'model',
      systemPrompt: 'system',
    }
    const callbacks: Array<{ path: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      callbacks.push({
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      return url.pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    }) as unknown as typeof fetch
    const loadSession = vi.fn().mockResolvedValue({ runtime: makeSession(), warnings: [] })
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession,
    })

    const port = await worker.start()
    expect(port).toBeGreaterThan(0)
    expect(loadSession).toHaveBeenCalledWith(startConfig, {
      daemonBaseUrl: 'http://127.0.0.1:9628',
    })
    expect(callbacks[0]).toEqual({
      path: '/api/daemon/runtimeWorker/bootstrap',
      body: { sessionId: 335153, workerInstanceId: 'test-worker-instance', port },
    })

    const baseUrl = `http://127.0.0.1:${port}`

    const oldInputResponse = await fetch(`${baseUrl}/input`, { method: 'POST' })
    expect(oldInputResponse.status).toBe(404)
    await expect(oldInputResponse.json()).resolves.toEqual({
      code: 'MethodNotFound',
      message: 'Worker method not found: /input',
    })

    const inputResponse = await fetch(`${baseUrl}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', inputId: 'worker-server:1' }),
    })
    await expect(inputResponse.json()).resolves.toEqual({ disposition: 'accepted' })

    const usageResponse = await fetch(`${baseUrl}/api/worker/contextUsage`, { method: 'POST' })
    await expect(usageResponse.json()).resolves.toMatchObject({ status: 'unavailable' })
    const runtimeInfoResponse = await fetch(`${baseUrl}/api/worker/runtimeInfo`, { method: 'POST' })
    await expect(runtimeInfoResponse.json()).resolves.toEqual({
      runtime: 'pi',
      context: { status: 'unavailable', reason: 'no_data', message: 'none' },
      model: { status: 'unavailable', reason: 'no_data', message: 'none' },
      reasoningEffort: { status: 'unavailable', reason: 'no_data', message: 'none' },
    })
    const invalidInterruptResponse = await fetch(`${baseUrl}/api/worker/interrupt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unexpected: true }),
    })
    expect(invalidInterruptResponse.status).toBe(500)
    await expect(invalidInterruptResponse.json()).resolves.toMatchObject({ code: 'InvalidParams' })
    const interruptResponse = await fetch(`${baseUrl}/api/worker/interrupt`, { method: 'POST' })
    await expect(interruptResponse.json()).resolves.toBeNull()

    const closeResponse = await fetch(`${baseUrl}/api/worker/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        closeInfo: {
          closeCause: 'manual',
          status: 'turn-running',
          lastActiveAt: 4,
          lastTurnAt: 3,
          lastRuntimeOutputAt: 2,
        },
        details: { source: 'cli' },
      }),
    })
    const closeResult = (await closeResponse.json()) as { committedThrough: number }
    expect(closeResult.committedThrough).toBeGreaterThan(0)
    await worker.closed

    const reader = new SessionMessageReader(335153, storePath)
    expect(reader.maxSeq()).toBe(closeResult.committedThrough)
    expect(reader.listNormalizedAfter(0).map((row) => row.contentType)).toEqual([
      'user_prompt',
      'sdk_message',
      'SessionTerminated',
    ])
    expect(
      reader
        .listAfter(0, reader.maxSeq())
        .find(
          (row) =>
            row.kind === 'raw' &&
            row.contentType === 'control_fact' &&
            row.content.type === 'SessionTerminated',
        )?.content,
    ).toEqual({
      type: 'SessionTerminated',
      reason: 'closed',
      closeInfo: {
        closeCause: 'manual',
        status: 'turn-running',
        lastActiveAt: 4,
        lastTurnAt: 3,
        lastRuntimeOutputAt: 2,
      },
      details: { source: 'cli' },
    })
    expect(
      reader
        .listAfter(0, reader.maxSeq())
        .filter(
          (row) =>
            row.kind === 'raw' &&
            row.contentType === 'control_fact' &&
            row.content.type === 'TurnStarted',
        ),
    ).toHaveLength(1)
    // user_prompt + TurnStarted 事实 + 该 turn 的原始输出 + TurnEnded：固定 1s 合并窗口
    // 把它们折叠成更少的单调上报；最后一次必须覆盖 close 屏障前的全部 turn 事实
    // （SessionTerminated 由 close 响应交付，不单独通知）。
    const lastTurnCommittedThrough = reader
      .listAfter(0, reader.maxSeq())
      .filter(
        (row) =>
          row.contentType !== 'SessionTerminated' &&
          !(
            row.kind === 'raw' &&
            row.contentType === 'control_fact' &&
            (row.content as { type?: string }).type === 'SessionTerminated'
          ),
      )
      .reduce((max, row) => Math.max(max, row.seq), 0)
    reader.close()
    const notifiedWatermarks = callbacks
      .filter((callback) => callback.path.endsWith('/messageCommitted'))
      .map((callback) => (callback.body as { committedThrough: number }).committedThrough)
    expect(notifiedWatermarks).toEqual([...notifiedWatermarks].sort((a, b) => a - b))
    expect(notifiedWatermarks.at(-1)).toBe(lastTurnCommittedThrough)
  })

  it('reports an unsettled interrupt to the daemon without failing the session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goose-worker-interrupt-unsettled-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    let releaseMessages!: () => void
    const messagesReleased = new Promise<void>((resolve) => {
      releaseMessages = resolve
    })
    let emitInterrupted!: () => void
    const interrupted = new Promise<void>((resolve) => {
      emitInterrupted = resolve
    })
    const runtime: IRuntimeSession = {
      sessionId: 335153,
      runtimeSessionId: 'goose-native-1',
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => {
        emitInterrupted()
        return { settled: false }
      }),
      close: vi.fn(async () => releaseMessages()),
      async *messages(): AsyncIterable<RuntimeOutput> {
        yield {
          raw: { type: 'TurnStarted' },
          normalized: [],
          rawContentType: 'control_fact',
        }
        await interrupted
        yield {
          raw: { type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming' },
          normalized: [
            {
              type: 'result',
              subtype: 'success',
              result: 'Turn interrupted',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            },
          ],
          rawContentType: 'sdk_message',
        }
        await messagesReleased
        yield* [] as RuntimeOutput[]
      },
    }
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'goose' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      providerEnv: { OPENAI_API_KEY: 'test' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime, warnings: [] }),
    })
    const port = await worker.start()
    const baseUrl = `http://127.0.0.1:${port}`
    await fetch(`${baseUrl}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'sleep 30', inputId: 'goose:interrupt' }),
    })

    // 受理即返回：不阻塞到 turn 终态。
    const response = await fetch(`${baseUrl}/api/worker/interrupt`, { method: 'POST' })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toBeNull()

    // 适配器未收口：Worker 请 Daemon 正常结束 Session，自己不能写 dead 终态。
    await vi.waitFor(() => {
      const paths = fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname)
      expect(paths).toContain('/api/daemon/runtimeWorker/interruptUnsettled')
    })
    expect(runtime.close).not.toHaveBeenCalled()

    const closeResponse = await fetch(`${baseUrl}/api/worker/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(closeResponse.status).toBe(200)
    await worker.closed

    expect(runtime.close).toHaveBeenCalledOnce()
    const reader = new SessionMessageReader(335153, storePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    reader.close()
    const terminals = messages.filter(
      (message) =>
        message.kind === 'raw' &&
        message.contentType === 'control_fact' &&
        typeof message.content === 'object' &&
        message.content !== null &&
        (message.content as { type?: unknown }).type === 'SessionTerminated',
    )
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.content).toMatchObject({ reason: 'closed' })
  })

  it('treats an unexpected interrupt error as fatal and records a dead terminal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goose-worker-interrupt-unexpected-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    let releaseMessages!: () => void
    const messagesReleased = new Promise<void>((resolve) => {
      releaseMessages = resolve
    })
    const runtime: IRuntimeSession = {
      sessionId: 335153,
      runtimeSessionId: 'goose-native-1',
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn().mockRejectedValue(new Error('unexpected-interrupt-boom')),
      close: vi.fn(async () => releaseMessages()),
      async *messages(): AsyncIterable<RuntimeOutput> {
        yield {
          raw: { type: 'TurnStarted' },
          normalized: [],
          rawContentType: 'control_fact',
        }
        await messagesReleased
        yield* [] as RuntimeOutput[]
      },
    }
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'goose' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      providerEnv: { OPENAI_API_KEY: 'test' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime, warnings: [] }),
    })
    const port = await worker.start()
    const baseUrl = `http://127.0.0.1:${port}`
    await fetch(`${baseUrl}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'run', inputId: 'goose:unexpected' }),
    })

    const response = await fetch(`${baseUrl}/api/worker/interrupt`, { method: 'POST' })
    expect(response.status).toBe(200)
    await worker.closed

    const reader = new SessionMessageReader(335153, storePath)
    const terminals = reader
      .listAfter(0, reader.maxSeq())
      .filter(
        (message) =>
          message.kind === 'raw' &&
          message.contentType === 'control_fact' &&
          (message.content as { type?: unknown }).type === 'SessionTerminated',
      )
    reader.close()
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.content).toMatchObject({
      reason: 'dead',
      code: 'RUNTIME_WORKER_EVENT_STREAM_FAILED',
      message: 'unexpected-interrupt-boom',
    })
  })

  it('acknowledges interrupt before the active turn terminal is durable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-worker-interrupt-ack-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    let releaseTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const runtime: IRuntimeSession = {
      sessionId: 335153,
      runtimeSessionId: 'pi-native-1',
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      async *messages(): AsyncIterable<RuntimeOutput> {
        yield {
          raw: { type: 'TurnStarted' },
          normalized: [],
          rawContentType: 'control_fact',
        }
        await turnGate
        yield {
          raw: { type: 'turn/interrupted' },
          normalized: [
            {
              type: 'result',
              subtype: 'success',
              result: 'Turn interrupted',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            },
          ],
          rawContentType: 'durable_event',
        }
      },
    }
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'pi' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      provider: 'openai',
      modelId: 'model',
      systemPrompt: 'system',
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime, warnings: [] }),
    })
    const port = await worker.start()
    const baseUrl = `http://127.0.0.1:${port}`
    await fetch(`${baseUrl}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'run', inputId: 'pi:ack' }),
    })

    // 若 handler await 适配器/终态，这里就拿不到 200（turn 尚未放行）。
    const response = await fetch(`${baseUrl}/api/worker/interrupt`, { method: 'POST' })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toBeNull()

    const turnEndedFacts = () => {
      const reader = new SessionMessageReader(335153, storePath)
      const facts = reader
        .listAfter(0, reader.maxSeq())
        .filter(
          (message) =>
            message.kind === 'raw' &&
            message.contentType === 'control_fact' &&
            (message.content as { type?: unknown }).type === 'TurnEnded',
        )
      reader.close()
      return facts
    }
    expect(turnEndedFacts()).toHaveLength(0)

    releaseTurn()
    await vi.waitFor(() => expect(turnEndedFacts()).toHaveLength(1))
    expect(turnEndedFacts()[0]?.content).toMatchObject({ type: 'TurnEnded', interrupted: true })

    await fetch(`${baseUrl}/api/worker/close`, { method: 'POST' })
    await worker.closed
  })

  it('returns resume-invalid only for a classified Pi resume failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-worker-resume-invalid-'))
    dirs.push(dir)
    const error = new RuntimeWorkerResumeInvalidError('not_found', 'session was not found')
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'pi' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: join(dir, 'messages.sqlite'),
      runtimeSessionId: 'missing',
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockRejectedValue(error),
    })
    await expect(worker.start()).rejects.toThrow('session was not found')
    await new Promise<void>((resolve) => worker.closed.then(resolve))

    const reader = new SessionMessageReader(335153, startConfig.messageStorePath)
    expect(reader.maxSeq()).toBe(0)
    reader.close()
  })

  it('persists a shared Runtime startup failure before the Worker is published', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-worker-startup-failure-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const error = new Error('login environment failed: repository mise config is not trusted')
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'codex' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
    }
    const callbacks: Array<{ path: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      callbacks.push({
        path,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      return path.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 })
    }) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockRejectedValue(error),
    })

    await expect(worker.start()).rejects.toThrow(error.message)
    await worker.closed

    expect(callbacks.at(-1)).toEqual({
      path: '/api/daemon/runtimeWorker/startupResult',
      body: {
        status: 'failed',
        sessionId: 335153,
        workerInstanceId: 'test-worker-instance',
        message: error.message,
      },
    })
    const reader = new SessionMessageReader(335153, storePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    reader.close()
    expect(messages).toContainEqual(
      expect.objectContaining({
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'control_fact',
        content: expect.objectContaining({
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_START_FAILED',
          message: error.message,
          workerInstanceId: 'test-worker-instance',
          cause: expect.objectContaining({ message: error.message }),
        }),
      }),
    )
    expect(messages).toContainEqual(
      expect.objectContaining({
        runtimeType: 'codex',
        kind: 'normalized',
        contentType: 'SessionTerminated',
        content: {
          reason: 'dead',
          code: 'RUNTIME_WORKER_START_FAILED',
          message: error.message,
        },
      }),
    )
  })

  it('writes Kimi worker input with the Kimi runtime type while retaining the shared protocol', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kimi-worker-server-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'kimicode' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      providerEnv: { KIMI_API_KEY: 'test' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime: makeSession(), warnings: [] }),
    })
    const port = await worker.start()
    const input = await fetch(`http://127.0.0.1:${port}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', inputId: 'worker-server:1' }),
    })
    expect(input.status).toBe(200)
    await fetch(`http://127.0.0.1:${port}/api/worker/close`, { method: 'POST' })
    await worker.closed

    const reader = new SessionMessageReader(335153, storePath)
    expect(reader.listAfter(0, reader.maxSeq())[0]?.runtimeType).toBe('kimicode')
    reader.close()
  })

  it('accepts an OpenCode worker start and preserves its runtime type in Worker-owned input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode-worker-server-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'opencode' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith('/bootstrap')
        ? new Response(JSON.stringify(startConfig), { status: 200 })
        : new Response('null', { status: 200 }),
    ) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime: makeSession(), warnings: [] }),
    })
    const port = await worker.start()

    const input = await fetch(`http://127.0.0.1:${port}/api/worker/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', inputId: 'worker-server:1' }),
    })
    expect(input.status).toBe(200)
    await fetch(`http://127.0.0.1:${port}/api/worker/close`, { method: 'POST' })
    await worker.closed

    const reader = new SessionMessageReader(335153, storePath)
    expect(reader.listAfter(0, reader.maxSeq())[0]?.runtimeType).toBe('opencode')
    reader.close()
  })

  it('projects the final close watermark exactly once before daemon reader cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-worker-close-barrier-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'pi' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), { status: 200 })
      }
      if (url.pathname.endsWith('/messageCommitted')) {
        const body = JSON.parse(String(init?.body)) as {
          sessionId: string
          committedThrough: number
        }
        registry.projectWorkerMessages(body.sessionId, body.committedThrough)
      }
      return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime: makeSession(), warnings: [] }),
    })
    const port = await worker.start()
    const client = new WorkerHttpClient(`http://127.0.0.1:${port}`)
    const handle = new WorkerRuntimeSessionHandle('pi-native-1', async (path, body) => {
      if (path !== '/api/worker/close') return client.request(path, body)
      const result = (await client.request('/api/worker/close', body)) as {
        committedThrough: number
      }
      expect(registry.get(335153)).toBeDefined()
      registry.projectWorkerMessages(335153, result.committedThrough)
      return null
    })
    registry.registerPlaceholder(335153, { taskId: 1013, agentId: 603396, runtimeType: 'pi' })
    registry.attachTurnQueue(335153)
    registry.openWorkerSession({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      runtimeType: 'pi',
      runtimeSession: handle,
      messageStorePath: storePath,
    })

    await expect(handle.prompt({ inputId: crypto.randomUUID(), text: 'hello' })).resolves.toEqual({
      disposition: 'accepted',
    })
    await registry.close(335153)
    await worker.closed

    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionClosed).toHaveBeenCalledOnce()
  })

  it('projects a dead terminal and closes the server when runtime close fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mimo-worker-close-failure-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    const committedWatermarks: number[] = []
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    let deliverCommitNotification = true
    const startConfig = {
      ...workerControlFields,
      runtimeType: 'mimocode' as const,
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      workdir: dir,
      messageStorePath: storePath,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(JSON.stringify(startConfig), { status: 200 })
      }
      if (url.pathname.endsWith('/messageCommitted')) {
        const body = JSON.parse(String(init?.body)) as {
          sessionId: string
          committedThrough: number
        }
        committedWatermarks.push(body.committedThrough)
        if (deliverCommitNotification) {
          registry.projectWorkerMessages(body.sessionId, body.committedThrough)
        }
      }
      return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const closeError = new Error('mimo close exploded')
    const runtime: IRuntimeSession = {
      sessionId: 335153,
      runtimeSessionId: 'mimo-native-1',
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      close: vi.fn().mockRejectedValue(closeError),
      async *messages(): AsyncIterable<RuntimeOutput> {
        yield* [] as RuntimeOutput[]
      },
    }
    const worker = createWorkerServer({
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      daemonBaseUrl: 'http://127.0.0.1:9628',
      fetchImpl,
      loadSession: vi.fn().mockResolvedValue({ runtime, warnings: [] }),
    })
    const port = await worker.start()
    const client = new WorkerHttpClient(`http://127.0.0.1:${port}`)
    const handle = new WorkerRuntimeSessionHandle(runtime.runtimeSessionId, (path, body) =>
      client.request(path, body),
    )
    registry.registerPlaceholder(335153, { taskId: 1013, agentId: 603396, runtimeType: 'pi' })
    registry.attachTurnQueue(335153)
    registry.openWorkerSession({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/task/session/wrappers',
      runtimeType: 'mimocode',
      runtimeSession: handle,
      messageStorePath: storePath,
      workerInstanceId: 'test-worker-instance',
    })
    const projected: unknown[] = []
    registry.get(335153)!.buffer.addListener((event) => projected.push(event.event))
    deliverCommitNotification = false

    await expect(registry.close(335153)).rejects.toThrow('mimo close exploded')
    await worker.closed

    const reader = new SessionMessageReader(335153, storePath)
    const maxSeq = reader.maxSeq()
    const messages = reader.listAfter(0, maxSeq)
    reader.close()
    expect(committedWatermarks.at(-1)).toBe(maxSeq)
    expect(messages).toContainEqual(
      expect.objectContaining({
        kind: 'raw',
        contentType: 'control_fact',
        content: expect.objectContaining({
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_CLOSE_FAILED',
          closeCause: 'manual',
          message: expect.stringContaining('mimo close exploded'),
          cause: expect.objectContaining({ message: 'mimo close exploded' }),
        }),
      }),
    )
    expect(
      messages.filter(
        (message) =>
          message.kind === 'raw' &&
          message.contentType === 'control_fact' &&
          typeof message.content === 'object' &&
          message.content !== null &&
          (message.content as { code?: unknown }).code === 'RUNTIME_WORKER_CLOSE_FAILED',
      ),
    ).toHaveLength(1)
    expect(projected).toContainEqual(
      expect.objectContaining({
        kind: 'terminal',
        reason: 'dead',
        closeCause: 'manual',
        error: expect.objectContaining({ code: 'RUNTIME_WORKER_CLOSE_FAILED' }),
      }),
    )
    expect(onSessionDead).toHaveBeenCalledOnce()
    expect(messages).toContainEqual(
      expect.objectContaining({
        kind: 'normalized',
        contentType: 'SessionTerminated',
        content: expect.objectContaining({
          reason: 'dead',
          code: 'RUNTIME_WORKER_CLOSE_FAILED',
          closeCause: 'manual',
        }),
      }),
    )
    expect(registry.get(335153)).toBeUndefined()
    expect(existsSync(`${storePath}.writer-lease`)).toBe(false)
    await expectPortClosed(port)
  })
})

function expectPortClosed(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`worker port ${port} did not reject the connection`))
    }, 1_000)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      reject(new Error(`worker port ${port} still accepts connections`))
    })
    socket.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}
