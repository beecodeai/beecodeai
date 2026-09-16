import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { SessionStreamBuffer } from '../../src/session/buffer'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from '../../src/session/normalized-message-event'
import { SessionRegistry } from '../../src/session/registry'
import { SessionManager } from '../../src/session-manager/session-manager'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const dirs: string[] = []
const transports: DaemonTransport[] = []
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function start(storePath: string, buffer?: SessionStreamBuffer, busyTimeoutMs = 250) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const manager = new SessionManager({
    prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
    resolveMessageStorePath: async () => storePath,
    resolveLiveBuffer: () => buffer,
    messageStoreBusyTimeoutMs: busyTimeoutMs,
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    instanceId: 'instance-test',
    sessionManager: manager,
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken,
    }),
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return (await transport.start()).port
}

async function open(port: number, afterSeq = 0, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${port}/api/daemon/session/messagesStream`, {
    method: 'POST',
    headers: {
      authorization: `Computer ${computerToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({ sessionId: 335153, afterSeq: afterSeq, futureExtension: true }),
    signal,
  })
}

async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder()
  let text = ''
  while (!text.includes('\n\n')) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error('SSE ended before event')
    text += decoder.decode(chunk.value, { stream: true })
  }
  const id = Number(/^id: (\d+)$/m.exec(text)?.[1])
  const data = /^data: (.+)$/m.exec(text)?.[1]
  return { id, event: data ? JSON.parse(data) : null }
}

async function readEventIds(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
  const decoder = new TextDecoder()
  let text = ''
  while (text.split('\n\n').filter(Boolean).length < count) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error('SSE ended before expected events')
    text += decoder.decode(chunk.value, { stream: true })
  }
  return text
    .split('\n\n')
    .filter(Boolean)
    .slice(0, count)
    .map((block) => Number(/^id: (\d+)$/m.exec(block)?.[1]))
}

function append(writer: SessionMessageWriter, text: string) {
  return writer.append(
    { runtimeType: 'claude', kind: 'raw', contentType: 'user_prompt', refSeq: null, content: '{}' },
    [
      {
        runtimeType: 'claude',
        kind: 'normalized',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ text }),
      },
    ],
  )
}

async function expectListenerCount(
  buffer: SessionStreamBuffer,
  expected: number,
  timeoutMs = 1_000,
) {
  const deadline = Date.now() + timeoutMs
  while (buffer.listenerCount !== expected && Date.now() < deadline) await sleep(5)
  expect(buffer.listenerCount).toBe(expected)
}

describe('daemon session message SSE', () => {
  it('returns JSON MessageStoreNotFound before committing SSE headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-missing-'))
    dirs.push(dir)
    const port = await start(join(dir, 'missing.sqlite'))

    const response = await open(port)

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
    await expect(response.json()).resolves.toMatchObject({ code: 'MessageStoreNotFound' })
  })

  it('replays Store events then delivers live events and releases listener on abort', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-live-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'replay')
    const buffer = new SessionStreamBuffer(335153)
    const port = await start(storePath, buffer)
    const abort = new AbortController()

    const response = await open(port, 0, abort.signal)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 2, event: { seq: 2 } })
    const live = append(writer, 'live').normalizedMessages[0]!
    buffer.broadcast(normalizedSessionMessageToSequencedEvent(live))
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 4, event: { seq: 4 } })
    expect(buffer.listenerCount).toBe(1)

    abort.abort()
    await reader.cancel().catch(() => undefined)
    await expectListenerCount(buffer, 0)
    writer.close()
  })

  it('deduplicates a live event captured after subscribe but before Store replay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-overlap-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'replay')
    class HookedBuffer extends SessionStreamBuffer {
      override addListener(callback: Parameters<SessionStreamBuffer['addListener']>[0]) {
        super.addListener(callback)
        const overlap = append(writer, 'overlap').normalizedMessages[0]!
        this.broadcast(normalizedSessionMessageToSequencedEvent(overlap))
      }
    }
    const buffer = new HookedBuffer(335153)
    const port = await start(storePath, buffer)
    const abort = new AbortController()
    const response = await open(port, 0, abort.signal)
    const reader = response.body!.getReader()

    await expect(readEventIds(reader, 2)).resolves.toEqual([2, 4])
    const direct = append(writer, 'direct').normalizedMessages[0]!
    buffer.broadcast(normalizedSessionMessageToSequencedEvent(direct))
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 6 })
    abort.abort()
    await reader.cancel().catch(() => undefined)
    writer.close()
  })

  it('replays completed history then reaches EOF without retaining a listener', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-completed-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'history')
    writer.close()
    const buffer = new SessionStreamBuffer(335153)
    buffer.markCompleted()
    const port = await start(storePath, buffer)
    const response = await open(port)
    const reader = response.body!.getReader()

    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 2 })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
    expect(buffer.listenerCount).toBe(0)
  })

  it('ends an active stream after a recoverable dead terminal completes its live buffer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-dead-completed-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'before worker crash')
    const buffer = new SessionStreamBuffer(335153)
    const port = await start(storePath, buffer)
    const response = await open(port)
    const reader = response.body!.getReader()
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 2 })
    await expectListenerCount(buffer, 1)

    // 终态事实本身不产生 client 事件（终态事件由 normalized 行派生，见 43414 命名统一）
    buffer.broadcast({
      sessionId: 335153,
      seq: 3,
      timestamp: Date.now(),
      event: {
        kind: 'control_fact',
        data: {
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_EXITED',
          message: 'worker exited',
        },
      },
    })
    buffer.broadcast({
      sessionId: 335153,
      seq: 4,
      timestamp: Date.now(),
      event: {
        kind: 'terminal',
        reason: 'dead',
        sessionId: 335153,
        error: { code: 'RUNTIME_WORKER_EXITED', message: 'worker exited' },
      },
    })
    buffer.markCompleted()

    await expect(nextEvent(reader)).resolves.toMatchObject({
      id: 4,
      event: {
        seq: 4,
        type: 'SessionTerminated',
        data: {
          reason: 'dead',
          error: { code: 'RUNTIME_WORKER_EXITED', message: 'worker exited' },
        },
      },
    })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
    expect(buffer.listenerCount).toBe(0)
    writer.close()
  })

  it('relays committed lifecycle control facts in replay then live order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-lifecycle-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    const turn = writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )
    const buffer = new SessionStreamBuffer(335153)
    const port = await start(storePath, buffer)
    const abort = new AbortController()
    const response = await open(port, 0, abort.signal)
    const reader = response.body!.getReader()

    await expect(nextEvent(reader)).resolves.toEqual({
      id: turn.committedThrough,
      event: {
        sessionId: 335153,
        seq: turn.committedThrough,
        timestamp: expect.any(Number),
        type: 'TurnEnded',
        data: { type: 'TurnEnded', outcome: 'completed' },
      },
    })
    buffer.broadcast({
      sessionId: 335153,
      seq: turn.committedThrough + 1,
      timestamp: Date.now(),
      event: {
        kind: 'control_fact',
        data: { type: 'TurnStarted', turnId: 1 },
      },
    })
    await expect(nextEvent(reader)).resolves.toEqual({
      id: turn.committedThrough + 1,
      event: {
        sessionId: 335153,
        seq: turn.committedThrough + 1,
        timestamp: expect.any(Number),
        type: 'TurnStarted',
        data: { type: 'TurnStarted', turnId: 1 },
      },
    })
    // 终态事实不投影；client 终态事件由 normalized 行派生
    buffer.broadcast({
      sessionId: 335153,
      seq: turn.committedThrough + 2,
      timestamp: Date.now(),
      event: {
        kind: 'terminal',
        reason: 'closed',
        sessionId: 335153,
      },
    })
    await expect(nextEvent(reader)).resolves.toEqual({
      id: turn.committedThrough + 2,
      event: {
        sessionId: 335153,
        seq: turn.committedThrough + 2,
        timestamp: expect.any(Number),
        type: 'SessionTerminated',
        data: { reason: 'closed' },
      },
    })
    abort.abort()
    await reader.cancel().catch(() => undefined)
    writer.close()
  })

  it('keeps replay and live state private for concurrent subscribers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-concurrent-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'replay')
    const buffer = new SessionStreamBuffer(335153)
    const port = await start(storePath, buffer)
    const abortOne = new AbortController()
    const abortTwo = new AbortController()

    const [one, two] = await Promise.all([
      open(port, 0, abortOne.signal),
      open(port, 0, abortTwo.signal),
    ])
    const readerOne = one.body!.getReader()
    const readerTwo = two.body!.getReader()
    await expect(nextEvent(readerOne)).resolves.toMatchObject({ id: 2 })
    await expect(nextEvent(readerTwo)).resolves.toMatchObject({ id: 2 })
    expect(buffer.listenerCount).toBe(2)

    const live = append(writer, 'live').normalizedMessages[0]!
    buffer.broadcast(normalizedSessionMessageToSequencedEvent(live))
    await expect(nextEvent(readerOne)).resolves.toMatchObject({ id: 4 })
    await expect(nextEvent(readerTwo)).resolves.toMatchObject({ id: 4 })
    abortOne.abort()
    await readerOne.cancel().catch(() => undefined)
    await expectListenerCount(buffer, 1)
    abortTwo.abort()
    await readerTwo.cancel().catch(() => undefined)
    await expectListenerCount(buffer, 0)
    writer.close()
  })

  it('disconnects after a post-header serialization fault without an error event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-stream-error-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'replay')
    const buffer = new SessionStreamBuffer(335153)
    const port = await start(storePath, buffer)
    const response = await open(port)
    const reader = response.body!.getReader()
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 2 })

    buffer.broadcast({
      seq: 4,
      sessionId: 335153,
      timestamp: Date.now(),
      event: { kind: 'user_prompt', data: { text: 1 as never } },
    })

    const remaining = await reader.read()
    expect(remaining.done).toBe(true)
    if (remaining.value) {
      const text = new TextDecoder().decode(remaining.value)
      expect(text).not.toContain('event: error')
      expect(text).not.toContain('InternalError')
    }
    expect(buffer.listenerCount).toBe(0)
    writer.close()
  })

  it('resumes after lastSeq without replaying an acknowledged event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-sse-resume-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    append(writer, 'one')
    append(writer, 'two')
    writer.close()
    const port = await start(storePath)

    const response = await open(port, 2)
    const reader = response.body!.getReader()
    await expect(nextEvent(reader)).resolves.toMatchObject({ id: 4, event: { seq: 4 } })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
  })
})

it('returns JSON OutcomeUnknown before SSE headers after the explicit busy deadline and replays after unlock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'message-sse-locked-'))
  dirs.push(dir)
  const storePath = join(dir, 's1.sqlite')
  const writer = new SessionMessageWriter(335153, storePath)
  append(writer, 'one')
  writer.close()
  const locker = new Database(storePath)
  locker.exec('PRAGMA journal_mode=DELETE')
  locker.exec(
    'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE messages SET content = content',
  )
  const port = await start(storePath, undefined, 25)
  const started = Date.now()
  const locked = await open(port)
  expect(locked.status).toBe(504)
  expect(locked.headers.get('content-type')).toContain('application/json')
  await expect(locked.json()).resolves.toMatchObject({ code: 'OutcomeUnknown' })
  expect(Date.now() - started).toBeGreaterThanOrEqual(20)
  expect(Date.now() - started).toBeLessThan(1_000)
  locker.exec('ROLLBACK')
  locker.close()
  const response = await open(port)
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  await expect(nextEvent(reader)).resolves.toMatchObject({ id: 2, event: { seq: 2 } })
  await expect(reader.read()).resolves.toMatchObject({ done: true })
})
