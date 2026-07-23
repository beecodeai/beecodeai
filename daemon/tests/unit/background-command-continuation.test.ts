import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import type { IMessageStore } from '../../src/session/message-store/interface'
import { createBufferSink } from '../../src/session/sink-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'

vi.mock('../../src/services/reply-reminder', () => ({ checkReplyReminder: () => null }))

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

function makeStore(): IMessageStore {
  return {
    append: vi.fn(() => ({ rawSeq: 1, normalizedSeqs: [], normalizedMessages: [] })),
    listNormalizedPage: vi.fn(),
    listNormalizedAfter: vi.fn(),
    maxSeq: vi.fn(),
    close: vi.fn(),
  } as never
}

function makeCleanup(store: IMessageStore) {
  return {
    entries: new Map<string, SessionEntry>(),
    buffers: { remove: vi.fn() },
    clearIdleTimer: vi.fn(),
    store,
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
  it('enqueues the continuation only after the completed turn reaches the sink', async () => {
    const entry = makeEntry()
    const sink = createBufferSink(entry, makeCleanup(makeStore()))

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
    const sink = createBufferSink(entry, makeCleanup(makeStore()))

    sink.onRuntimeOutput(outputWithContinuation)
    sink.onTerminal({ status: 'turn-error', errorMessage: 'failed' })

    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('does not throw when the session queue is already closed', () => {
    const entry = makeEntry()
    entry.turnQueue.close()
    const sink = createBufferSink(entry, makeCleanup(makeStore()))

    sink.onRuntimeOutput(outputWithContinuation)
    expect(() => sink.onTerminal({ status: 'completed' })).not.toThrow()
  })
})
