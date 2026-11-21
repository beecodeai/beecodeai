import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RpcError } from '../../src/errors'
import type { RuntimeSessionHandle } from '../../src/runtime/interface'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeHandle(): RuntimeSessionHandle {
  return {
    runtimeSessionId: 'pi-native-1',
    prompt: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(),
  }
}

function setup(
  handle = makeHandle(),
  registry = new SessionRegistry({ idleTimeoutMs: 0 }),
  workerInstanceId?: string,
) {
  const dir = mkdtempSync(join(tmpdir(), 'worker-projection-'))
  dirs.push(dir)
  const storePath = join(dir, 'session.sqlite')
  const writer = new SessionMessageWriter(335153, storePath)
  registry.registerPlaceholder(335153, { taskId: 1013, agentId: 603396, runtimeType: 'pi' })
  registry.attachTurnQueue(335153)
  const entry = registry.openWorkerSession({
    sessionId: 335153,
    agentId: 603396,
    taskId: 1013,
    runtimeType: 'pi',
    runtimeSession: handle,
    messageStorePath: storePath,
    workerInstanceId,
  })
  return { registry, entry, writer }
}

describe('Pi Worker committed message projection', () => {
  it('publishes committed result and turn terminal facts to lifecycle observers', () => {
    const { registry, writer } = setup()
    const subscribe = (
      registry as unknown as {
        subscribeProjectedLifecycle?: (listener: (event: unknown) => void) => () => void
      }
    ).subscribeProjectedLifecycle
    expect(subscribe).toBeTypeOf('function')
    if (!subscribe) return

    const events: unknown[] = []
    const unsubscribe = subscribe.call(registry, (event) => events.push(event))
    const result = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({ type: 'result', status: 'success' }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'done',
          }),
        },
      ],
    )
    const terminal = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )

    registry.projectWorkerMessages(335153, result.committedThrough)
    registry.projectWorkerMessages(335153, terminal.committedThrough)
    registry.projectWorkerMessages(335153, terminal.committedThrough)

    expect(events).toEqual([
      expect.objectContaining({
        type: 'result',
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        seq: result.committedThrough,
        data: expect.objectContaining({ type: 'result', subtype: 'success' }),
      }),
      {
        type: 'TurnEnded',
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        seq: terminal.committedThrough,
        fact: { type: 'TurnEnded', outcome: 'completed' },
      },
    ])

    unsubscribe()
    registry.failMessageStore(335153, new Error('test cleanup'))
    writer.close()
  })

  it('opens only a readonly reader and projects each committed sequence once', () => {
    const { registry, entry, writer } = setup()
    const events: unknown[] = []
    entry.buffer.addListener((event) => events.push(event))

    expect(entry.messageWriter).toBeUndefined()
    expect(entry.messageReader).toBeDefined()
    expect(entry.projector).toBeDefined()

    const result = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ role: 'user', content: 'hello' }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: JSON.stringify({ text: 'hello' }),
        },
      ],
    )

    registry.projectWorkerMessages(335153, result.committedThrough)
    registry.projectWorkerMessages(335153, result.committedThrough)
    registry.projectWorkerMessages(335153, result.committedThrough - 1)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      seq: result.committedThrough,
      event: { kind: 'user_prompt' },
    })
    registry.failMessageStore(335153, new Error('test cleanup'))
    writer.close()
  })

  it('keeps Runtime active when a projection watermark has no matching rows', () => {
    const onSessionDead = vi.fn()
    const dir = mkdtempSync(join(tmpdir(), 'worker-projection-invalid-'))
    dirs.push(dir)
    const storePath = join(dir, 'session.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    registry.registerPlaceholder(335153, { taskId: 1013, agentId: 603396, runtimeType: 'pi' })
    registry.attachTurnQueue(335153)
    registry.openWorkerSession({
      sessionId: 335153,
      runtimeType: 'pi',
      runtimeSession: makeHandle(),
      messageStorePath: storePath,
    })

    expect(() => registry.projectWorkerMessages(335153, 1)).not.toThrow()
    expect(registry.get(335153)).toBeDefined()
    expect(onSessionDead).not.toHaveBeenCalled()
    writer.close()
  })

  it('requires Worker close to project its final terminal before releasing the daemon reader', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    let writer!: SessionMessageWriter
    const handle = makeHandle()
    handle.close = vi.fn(async () => {
      const result = writer.append(
        {
          runtimeType: 'pi',
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify({ type: 'SessionTerminated', reason: 'closed' }),
        },
        [
          {
            runtimeType: 'pi',
            kind: 'normalized',
            contentType: 'SessionTerminated',
            refSeq: null,
            content: JSON.stringify({ reason: 'closed' }),
          },
        ],
      )
      registry.projectWorkerMessages(335153, result.committedThrough)
      writer.close()
    })
    const opened = setup(handle, registry)
    writer = opened.writer

    await registry.close(335153)

    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionClosed).toHaveBeenCalledOnce()
  })

  it('uses the same final-watermark close barrier for a Kimi managed Worker', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    const dir = mkdtempSync(join(tmpdir(), 'kimi-worker-projection-'))
    dirs.push(dir)
    const storePath = join(dir, 'session.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    registry.registerPlaceholder(335153, { taskId: 1013, agentId: 603396, runtimeType: 'kimicode' })
    registry.attachTurnQueue(335153)
    const handle = makeHandle()
    handle.close = vi.fn(async () => {
      const result = writer.append(
        {
          runtimeType: 'kimicode',
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify({ type: 'SessionTerminated', reason: 'closed' }),
        },
        [
          {
            runtimeType: 'kimicode',
            kind: 'normalized',
            contentType: 'SessionTerminated',
            refSeq: null,
            content: JSON.stringify({ reason: 'closed' }),
          },
        ],
      )
      registry.projectWorkerMessages(335153, result.committedThrough)
      writer.close()
    })
    registry.openWorkerSession({
      sessionId: 335153,
      runtimeType: 'kimicode' as never,
      runtimeSession: handle,
      messageStorePath: storePath,
    })

    await expect(registry.close(335153)).resolves.toBeUndefined()
    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionClosed).toHaveBeenCalledOnce()
  })

  it('exposes Worker close projection failure instead of swallowing it', async () => {
    const handle = makeHandle()
    handle.close = vi.fn().mockRejectedValue(new Error('final watermark projection failed'))
    const { registry, writer } = setup(handle)

    await expect(registry.close(335153)).rejects.toThrow('final watermark projection failed')
    registry.failMessageStore(335153, new Error('test cleanup'))
    writer.close()
  })

  it('finishes a normal close when only the daemon final projection fails', async () => {
    const onSessionClosed = vi.fn()
    const onSessionDead = vi.fn()
    const handle = makeHandle()
    handle.close = vi
      .fn()
      .mockRejectedValue(new RpcError('MessageProjectionFailed', 'disk I/O error'))
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed, onSessionDead })
    const { writer } = setup(handle, registry)

    await expect(registry.close(335153)).resolves.toBeUndefined()

    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionClosed).toHaveBeenCalledOnce()
    expect(onSessionDead).not.toHaveBeenCalled()
    writer.close()
  })

  it('keeps a closed session terminal when local final projection fails', async () => {
    const onSessionClosed = vi.fn()
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed, onSessionDead })
    const { entry, writer } = setup(makeHandle(), registry)
    entry.messageReader!.listAfter = vi.fn(() => {
      throw new Error('SQLiteError: disk I/O error')
    })

    await expect(registry.close(335153)).resolves.toBeUndefined()

    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionClosed).toHaveBeenCalledOnce()
    expect(onSessionDead).not.toHaveBeenCalled()
    writer.close()
  })

  it('reconciles durable rows and marks the session dead after an unexpected Worker exit', () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const { entry, writer } = setup(makeHandle(), registry)
    const events: unknown[] = []
    entry.buffer.addListener((event) => events.push(event))
    writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'durable_event',
        refSeq: null,
        content: JSON.stringify({ type: 'assistant_output' }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ type: 'assistant', message: { content: 'committed' } }),
        },
      ],
    )

    registry.failWorkerSession(335153, new Error('worker exited code=9'), 'worker-instance-1')

    expect(events).toHaveLength(1)
    expect(registry.get(335153)).toBeUndefined()
    expect(onSessionDead).toHaveBeenCalledWith(335153, {
      code: 'RUNTIME_WORKER_EXITED',
      message: 'worker exited code=9',
    })
    writer.close()
  })

  it('persists a durable dead terminal after the Worker writer has exited', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const { entry, writer } = setup(makeHandle(), registry)
    const storePath = entry.messageStorePath!
    writer.close()

    registry.failWorkerSession(335153, new Error('worker exited code=9'), 'worker-instance-1')

    const reader = new SessionMessageReader(335153, storePath)
    const terminals = reader
      .listAfter(0, reader.maxSeq())
      .filter((message) => message.contentType === 'control_fact')
      .map(
        (message) =>
          (typeof message.content === 'string'
            ? JSON.parse(message.content)
            : message.content) as Record<string, unknown>,
      )
      .filter((message) => message.type === 'SessionTerminated')
    reader.close()
    expect(terminals).toEqual([
      expect.objectContaining({
        type: 'SessionTerminated',
        reason: 'dead',
        code: 'RUNTIME_WORKER_EXITED',
      }),
    ])
  })

  it('does not append a second failure terminal when the same Worker already committed one', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const { entry, writer } = setup(makeHandle(), registry, 'worker-instance-1')
    const storePath = entry.messageStorePath!
    writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_EXITED',
          message: 'worker exited',
          workerInstanceId: 'worker-instance-1',
        }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'SessionTerminated',
          refSeq: null,
          content: JSON.stringify({
            reason: 'dead',
            code: 'RUNTIME_WORKER_EXITED',
            message: 'worker exited',
          }),
        },
      ],
    )
    writer.close()
    entry.projector!.projectRemaining = vi.fn()

    registry.failWorkerSession(335153, new Error('worker exited'), 'worker-instance-1')

    const reader = new SessionMessageReader(335153, storePath)
    const terminals = reader
      .listAfter(0, reader.maxSeq())
      .filter((message) => message.kind === 'raw' && message.contentType === 'control_fact')
      .filter(
        (message) =>
          typeof message.content === 'object' &&
          message.content !== null &&
          (message.content as { type?: unknown }).type === 'SessionTerminated',
      )
    reader.close()
    expect(terminals).toHaveLength(1)
  })

  it('does not append a second failure terminal after the Worker terminal was already projected', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const { entry, writer } = setup(makeHandle(), registry, 'worker-instance-1')
    const storePath = entry.messageStorePath!
    writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_EXITED',
          message: 'worker exited',
          workerInstanceId: 'worker-instance-1',
        }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'SessionTerminated',
          refSeq: null,
          content: JSON.stringify({
            reason: 'dead',
            code: 'RUNTIME_WORKER_EXITED',
            message: 'worker exited',
          }),
        },
      ],
    )
    entry.projector!.projectRemaining()
    writer.close()

    registry.failWorkerSession(335153, new Error('worker exited'), 'worker-instance-1')

    const reader = new SessionMessageReader(335153, storePath)
    const terminals = reader
      .listAfter(0, reader.maxSeq())
      .filter((message) => message.kind === 'raw' && message.contentType === 'control_fact')
      .filter(
        (message) =>
          typeof message.content === 'object' &&
          message.content !== null &&
          (message.content as { type?: unknown }).type === 'SessionTerminated',
      )
    reader.close()
    expect(terminals).toHaveLength(1)
  })

  it('logs structured SQLite details when unexpected-exit tail projection fails', () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const { entry, writer } = setup(makeHandle(), registry)
    const sqliteError = Object.assign(new Error('disk I/O error'), {
      code: 'SQLITE_IOERR',
      errno: 10,
    })
    entry.projector!.projectRemaining = () => {
      throw sqliteError
    }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    registry.failWorkerSession(335153, new Error('worker exited code=9'), 'worker-instance-1')

    expect(consoleError).toHaveBeenCalledWith(
      '[session-registry] final Worker message projection failed',
      expect.objectContaining({
        sessionId: 335153,
        workerInstanceId: 'worker-instance-1',
        operation: 'projectRemaining',
        observedThrough: 0,
        committedThrough: null,
        messageStorePath: expect.stringContaining('session.sqlite'),
        error: expect.objectContaining({
          name: 'Error',
          message: 'disk I/O error',
          code: 'SQLITE_IOERR',
          errno: 10,
        }),
      }),
    )
    expect(onSessionDead).toHaveBeenCalledWith(335153, {
      code: 'RUNTIME_WORKER_EXITED',
      message: 'worker exited code=9; final message reconciliation failed: disk I/O error',
    })
    consoleError.mockRestore()
    writer.close()
  })

  it('cleans a Worker session when failure-triggered close rejects', async () => {
    const onSessionDead = vi.fn()
    const handle = makeHandle()
    handle.close = vi.fn().mockRejectedValue(new Error('worker close transport failed'))
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const { writer } = setup(handle, registry)

    registry.markSessionFailed(335153, 'prompt transport failed')

    await vi.waitFor(() => expect(registry.get(335153)).toBeUndefined())
    expect(onSessionDead).toHaveBeenCalledTimes(1)
    expect(onSessionDead).toHaveBeenCalledWith(335153, {
      code: 'SESSION_FAILED',
      message: 'prompt transport failed',
    })
    writer.close()
  })

  it('drives the session status from TurnStarted and TurnEnded facts', () => {
    const { registry, writer } = setup()
    const statuses: string[] = []
    registry.subscribeStatus((_sessionId, status) => statuses.push(status))

    const started = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }),
      },
      [],
    )
    registry.projectWorkerMessages(335153, started.committedThrough)
    expect(registry.get(335153)?.status).toBe('turn_running')
    expect(registry.get(335153)?.lastTurnAt).toBeGreaterThan(0)

    const ended = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed', turnId: 1 }),
      },
      [],
    )
    registry.projectWorkerMessages(335153, ended.committedThrough)
    expect(registry.get(335153)?.status).toBe('idle')
    expect(statuses).toEqual(['turn_running', 'idle'])
  })

  it('does not use the terminal fallback when the dead-terminal fact is already committed', () => {
    const { registry, writer } = setup(makeHandle(), undefined, 'worker-9')
    const fallback = vi.fn()
    registry.subscribeTerminalFallback(fallback)
    const committed = writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_EXITED',
          message: 'worker died',
          workerInstanceId: 'worker-9',
        }),
      },
      [],
    )
    registry.projectWorkerMessages(335153, committed.committedThrough)

    registry.failWorkerSession(335153, new Error('worker died'), 'worker-9')

    expect(fallback).not.toHaveBeenCalled()
    writer.close()
  })

  it('falls back to a terminal status when the dead-terminal fact cannot be persisted', () => {
    // setup 持有的 writer 占住 store lease ⇒ worker 死亡时无法落终态事实
    const { registry, writer } = setup(makeHandle(), undefined, 'worker-9')
    const fallback = vi.fn()
    registry.subscribeTerminalFallback(fallback)

    registry.failWorkerSession(335153, new Error('worker died'), 'worker-9')

    expect(fallback).toHaveBeenCalledTimes(1)
    expect(fallback.mock.calls[0]?.[0]).toBe(335153)
    expect(fallback.mock.calls[0]?.[1]).toMatchObject({ code: 'RUNTIME_WORKER_EXITED' })
    writer.close()
  })
})
