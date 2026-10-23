import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { WorkerSession } from '../../src/runtime/worker/worker-session'
import type { TaskEvent } from '../../src/schemas/task-events'
import { observeReplyReminderEvents } from '../../src/services/reply-reminder'
import { createBufferSink } from '../../src/session/sink-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'

function makeEntry(): SessionEntry {
  return {
    sessionId: 434159,
    agentId: 282554,
    taskId: 1017,
    runtimeType: 'codex',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: { broadcast: vi.fn(), markCompleted: vi.fn() } as never,
    status: 'turn-running',
    turnActive: false,
    subagentActive: false,
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    lastActiveAt: Date.now(),
    batchesDrained: 0,
  }
}

function makeStore() {
  let nextSeq = 1
  const rows: Array<Record<string, unknown>> = []
  const append = vi.fn((raw, normalized) => {
    const rawSeq = nextSeq++
    rows.push({
      sessionId: 434159,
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
        sessionId: 434159,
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
    onReplyReminderCandidate: vi.fn(),
    scheduleIdleTimer: vi.fn(),
  }
}

const turnStartedSignal: RuntimeOutput = {
  raw: { type: 'TurnStarted' },
  normalized: [],
  rawContentType: 'control_fact',
}

const outputWithContinuation: RuntimeOutput = {
  raw: { type: 'ContinuationRequested', text: 'continue command 123' },
  normalized: [],
  rawContentType: 'control_fact',
}

describe('background command continuation queue', () => {
  it('skips reply reminders for an interrupted turn without consuming reminder state', () => {
    const entry = makeEntry()
    entry.runtimeType = 'pi'
    entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    entry.replyReminderSent = true
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const cleanup = makeCleanup()
    createBufferSink(entry, cleanup)

    const interrupted = store.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed', interrupted: true }),
      },
      [],
    )
    entry.projector!.projectThrough(interrupted.committedThrough)

    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminder).toEqual({ agentIds: [282554], strong: 1, soft: 0 })
    expect(entry.replyReminderSent).toBe(true)
    expect(cleanup.onReplyReminderCandidate).not.toHaveBeenCalled()
  })

  it.each(['deepseekharness', 'claude', 'pi', 'codebuddy'] as const)(
    'suppresses the reply reminder after an interrupted %s turn through WorkerSession',
    async (runtimeType) => {
      const entry = makeEntry()
      entry.runtimeType = runtimeType
      entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
      const store = makeStore()
      entry.messageWriter = store.writer as never
      entry.messageReader = store.reader as never
      createBufferSink(entry, makeCleanup())

      async function* messages() {
        yield {
          raw: { type: 'turn/interrupted' },
          rawContentType: 'durable_event' as const,
          normalized: [
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            },
          ],
        }
      }
      const worker = new WorkerSession({
        session: { runtimeSessionId: `${runtimeType}-interrupt-1`, messages } as never,
        runtimeType,
        writer: store.writer as never,
        notifyCommitted: async (committedThrough) => {
          entry.projector!.projectThrough(committedThrough)
        },
      })

      await worker.startOutputConsumer()

      expect(entry.status).toBe('idle')
      expect(entry.turnQueue).toMatchObject({ queue: [] })
      expect(entry.replyReminder).toEqual({ agentIds: [282554], strong: 1, soft: 0 })
    },
  )

  it('does not issue a duplicate reminder after a continuation receives a real Agent reply', () => {
    const entry = makeEntry()
    entry.runtimeType = 'pi'
    entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    createBufferSink(entry, makeCleanup())

    const interrupted = store.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed', interrupted: true }),
      },
      [],
    )
    entry.projector!.projectThrough(interrupted.committedThrough)

    observeReplyReminderEvents(entry, [
      {
        id: 2,
        taskId: entry.taskId,
        authorId: null,
        authorType: 'user',
        authorTaskId: null,
        createdAt: 2,
        type: 'comment',
        content: 'What number did I ask you to remember?',
      } as TaskEvent,
      {
        id: 3,
        taskId: entry.taskId,
        authorId: entry.agentId,
        authorType: 'agent',
        authorTaskId: entry.taskId,
        createdAt: 3,
        type: 'comment',
        content: '5540',
      } as TaskEvent,
    ])
    expect(entry.replyReminder).toEqual({ agentIds: [282554], strong: 0, soft: 0 })

    entry.status = 'turn-running'
    const continued = store.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )
    entry.projector!.projectThrough(continued.committedThrough)

    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('hands a normal completed turn to the reply reminder candidate handler', () => {
    const entry = makeEntry()
    entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const cleanup = makeCleanup()
    createBufferSink(entry, cleanup)

    const completed = store.writer.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )
    entry.projector!.projectThrough(completed.committedThrough)

    expect(cleanup.onReplyReminderCandidate).toHaveBeenCalledWith(entry.sessionId)
    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminderSent).toBeUndefined()
  })

  it('does not ask for adjudication when the unread count is zero', () => {
    const entry = makeEntry()
    entry.replyReminder = { agentIds: [282554], strong: 0, soft: 0 }
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const cleanup = makeCleanup()
    createBufferSink(entry, cleanup)

    const completed = store.writer.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )
    entry.projector!.projectThrough(completed.committedThrough)

    expect(cleanup.onReplyReminderCandidate).not.toHaveBeenCalled()
    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('does not ask for adjudication when the self comment was admitted before the turn ended', () => {
    const entry = makeEntry()
    entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    observeReplyReminderEvents(entry, [
      {
        id: 2,
        taskId: entry.taskId,
        authorId: entry.agentId,
        authorType: 'agent',
        authorTaskId: entry.taskId,
        createdAt: 2,
        type: 'comment',
        content: 'answered',
      } as TaskEvent,
    ])
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const cleanup = makeCleanup()
    createBufferSink(entry, cleanup)

    const completed = store.writer.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )
    entry.projector!.projectThrough(completed.committedThrough)

    expect(cleanup.onReplyReminderCandidate).not.toHaveBeenCalled()
    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('only asks the target Session to adjudicate and honors the sent cooldown', async () => {
    const target = makeEntry()
    const other = makeEntry()
    other.sessionId = 42
    target.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    const targetStore = makeStore()
    target.messageWriter = targetStore.writer as never
    target.messageReader = targetStore.reader as never
    const targetCleanup = makeCleanup()
    const otherCleanup = makeCleanup()
    const targetSink = createBufferSink(target, targetCleanup)
    createBufferSink(other, otherCleanup)

    targetSink.onRuntimeOutput({
      raw: { method: 'turn/completed' },
      normalized: [],
      rawContentType: 'thread_item',
    })
    targetSink.onTerminal({ status: 'completed' })
    expect(targetCleanup.onReplyReminderCandidate).toHaveBeenCalledWith(target.sessionId)
    expect(otherCleanup.onReplyReminderCandidate).not.toHaveBeenCalled()
    expect(target.turnQueue).toMatchObject({ queue: [] })

    // handler 已推送提醒后的下一轮：只清安全阀，不重复触发
    target.replyReminderSent = true
    target.status = 'turn-running'
    targetSink.onRuntimeOutput({
      raw: { method: 'turn/completed' },
      normalized: [],
      rawContentType: 'thread_item',
    })
    targetSink.onTerminal({ status: 'completed' })
    expect(targetCleanup.onReplyReminderCandidate).toHaveBeenCalledTimes(1)
    expect(target.replyReminderSent).toBe(false)
  })

  it('enqueues the continuation only after the completed turn reaches the sink', async () => {
    const entry = makeEntry()
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    const sink = createBufferSink(entry, makeCleanup())

    sink.onRuntimeOutput(turnStartedSignal)
    expect(entry.status).toBe('turn-running')
    sink.onRuntimeOutput(outputWithContinuation)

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

    sink.onRuntimeOutput(turnStartedSignal)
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
