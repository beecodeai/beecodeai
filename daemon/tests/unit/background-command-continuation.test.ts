import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { createBufferSink } from '../../src/session/sink-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'

function makeEntry(): SessionEntry {
  return {
    sessionId: 'session-1',
    agentId: 'agent-1',
    taskId: 'task-1',
    runtimeType: 'codex',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: { broadcast: vi.fn(), markCompleted: vi.fn() } as never,
    status: 'turn-running',
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    lastActiveAt: Date.now(),
  }
}

function makeStore() {
  let nextSeq = 1
  const rows: Array<Record<string, unknown>> = []
  const append = vi.fn((raw, normalized) => {
    const rawSeq = nextSeq++
    rows.push({
      sessionId: 'session-1',
      seq: rawSeq,
      runtimeType: raw.runtimeType,
      kind: 'raw',
      contentType: raw.contentType,
      refSeq: null,
      content: JSON.parse(raw.content),
      createdAt: Date.now(),
    })
    const normalizedMessages = normalized.map((item) => {
      const seq = nextSeq++
      const row = {
        sessionId: 'session-1',
        seq,
        runtimeType: item.runtimeType,
        kind: 'normalized' as const,
        contentType: item.contentType,
        refSeq: rawSeq,
        content: JSON.parse(item.content),
        createdAt: Date.now(),
      }
      rows.push(row)
      return row
    })
    return {
      rawSeq,
      normalizedSeqs: normalizedMessages.map((row) => row.seq),
      normalizedMessages,
      committedThrough: nextSeq - 1,
    }
  })
  const listAfter = vi.fn((afterSeq, throughSeq) =>
    rows.filter((row) => row.seq > afterSeq && row.seq <= throughSeq),
  )
  const maxSeq = vi.fn(() => nextSeq - 1)
  return {
    writer: { append, close: vi.fn() },
    reader: { listAfter, maxSeq, close: vi.fn() },
  }
}

function makeCleanup() {
  return {
    entries: new Map<string, SessionEntry>(),
    buffers: { remove: vi.fn() },
    clearIdleTimer: vi.fn(),
    onSessionDead: undefined,
    onTurnError: undefined,
    onStatusChange: undefined,
    scheduleIdleTimer: vi.fn(),
  }
}

const outputWithContinuation: RuntimeOutput = {
  raw: { method: 'turn/completed' },
  normalized: [],
  rawContentType: 'thread_item',
  continuationPrompt: 'continue command 123',
}

describe('background command continuation queue', () => {
  it('injects a reply reminder only into the target Session and suppresses the next turn-end loop', async () => {
    const target = makeEntry()
    const other = makeEntry()
    other.sessionId = 'session-2'
    target.replyReminder = { agentIds: ['agent-1'], strong: 1, soft: 0 }
    const targetStore = makeStore()
    target.messageWriter = targetStore.writer as never
    target.messageReader = targetStore.reader as never
    const targetSink = createBufferSink(target, makeCleanup())

    targetSink.onRuntimeOutput({
      raw: { method: 'turn/completed' },
      normalized: [],
      rawContentType: 'thread_item',
    })
    targetSink.onTerminal({ status: 'completed' })
    const first = await target.turnQueue.drainAll()
    expect(first).toEqual([
      expect.objectContaining({ kind: 'synthetic-prompt', source: 'reply-reminder' }),
    ])
    expect(other.turnQueue).toMatchObject({ queue: [] })

    target.status = 'turn-running'
    targetSink.onRuntimeOutput({
      raw: { method: 'turn/completed' },
      normalized: [],
      rawContentType: 'thread_item',
    })
    targetSink.onTerminal({ status: 'completed' })
    expect(target.replyReminderSent).toBe(false)
    expect(target.turnQueue).toMatchObject({ queue: [] })
  })

  it('enqueues the continuation only after the completed turn reaches the sink', async () => {
    const entry = makeEntry()
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const sink = createBufferSink(entry, makeCleanup())

    sink.onRuntimeOutput(outputWithContinuation)
    expect(entry.status).toBe('turn-running')

    sink.onTerminal({ status: 'completed' })

    await expect(entry.turnQueue.drainAll()).resolves.toEqual([
      {
        kind: 'synthetic-prompt',
        text: 'continue command 123',
        source: 'background-command-continuation',
      },
    ])
  })

  it('drops the pending continuation when the turn ends with an error', () => {
    const entry = makeEntry()
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const sink = createBufferSink(entry, makeCleanup())

    sink.onRuntimeOutput(outputWithContinuation)
    sink.onTerminal({ status: 'turn-error', errorMessage: 'failed' })

    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('does not throw when the session queue is already closed', () => {
    const entry = makeEntry()
    entry.turnQueue.close()
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const sink = createBufferSink(entry, makeCleanup())

    sink.onRuntimeOutput(outputWithContinuation)
    expect(() => sink.onTerminal({ status: 'completed' })).not.toThrow()
  })
})
