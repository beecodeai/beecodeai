import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  observeReplyReminderEvents,
  PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS,
} from '../../src/services/reply-reminder'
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
    scheduleIdleTimer: vi.fn(),
  }
}

const outputWithContinuation: RuntimeOutput = {
  raw: { method: 'turn/completed' },
  normalized: [],
  rawContentType: 'thread_item',
  continuationPrompt: 'continue command 123',
}

afterEach(() => vi.useRealTimers())

describe('background command continuation queue', () => {
  it('lets a Pi continuation run before issuing a reply reminder after interruption', async () => {
    vi.useFakeTimers()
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
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed', interrupted: true }),
      },
      [],
    )
    entry.projector!.projectThrough(interrupted.committedThrough)

    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminder).toEqual({ agentIds: [282554], strong: 1, soft: 0 })

    // The real continuation arrives inside the delay boundary and cancels the fallback timer.
    observeReplyReminderEvents(entry, [
      {
        id: 2,
        taskId: entry.taskId,
        authorId: null,
        authorType: 'human',
        authorTaskId: null,
        createdAt: 2,
        type: 'comment',
        content: 'What number did I ask you to remember?',
      } as TaskEvent,
    ])
    await vi.advanceTimersByTimeAsync(PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS)
    expect(entry.turnQueue).toMatchObject({ queue: [] })

    // Pi produces a readable internal assistant message but no Agent Task comment.
    entry.status = 'turn-running'
    const internalMessage = store.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'durable_event',
        refSeq: null,
        content: JSON.stringify({ type: 'message_end' }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: '5540' }] },
          }),
        },
      ],
    )
    entry.projector!.projectThrough(internalMessage.committedThrough)
    expect(entry.buffer.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ event: expect.objectContaining({ kind: 'sdk' }) }),
    )
    expect(entry.replyReminder).toEqual({ agentIds: [282554], strong: 2, soft: 0 })

    // The continuation remains unanswered after its first turn, so the ordinary terminal reminds.
    const continued = store.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed' }),
      },
      [],
    )
    entry.projector!.projectThrough(continued.committedThrough)

    await expect(entry.turnQueue.drainAll()).resolves.toEqual([
      expect.objectContaining({
        kind: 'synthetic-prompt',
        source: 'reply-reminder',
        text: expect.stringContaining('2 条评论未回复'),
      }),
    ])
  })

  it('issues one delayed reminder when no Pi continuation arrives', async () => {
    vi.useFakeTimers()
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
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed', interrupted: true }),
      },
      [],
    )
    entry.projector!.projectThrough(interrupted.committedThrough)

    await vi.advanceTimersByTimeAsync(PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS)
    const reminder = await entry.turnQueue.drainAll()
    expect(reminder).toEqual([
      expect.objectContaining({ kind: 'synthetic-prompt', source: 'reply-reminder' }),
    ])
    await vi.advanceTimersByTimeAsync(PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS * 2)
    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('keeps the existing immediate reminder behavior for non-Pi turns', async () => {
    const entry = makeEntry()
    entry.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
    const store = makeStore()
    entry.messageWriter = store.writer as never
    entry.messageReader = store.reader as never
    createBufferSink(entry, makeCleanup())

    const terminal = store.writer.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed', interrupted: true }),
      },
      [],
    )
    entry.projector!.projectThrough(terminal.committedThrough)

    await expect(entry.turnQueue.drainAll()).resolves.toEqual([
      expect.objectContaining({ kind: 'synthetic-prompt', source: 'reply-reminder' }),
    ])
  })

  it('injects a reply reminder only into the target Session and suppresses the next turn-end loop', async () => {
    const target = makeEntry()
    const other = makeEntry()
    other.sessionId = 'session-2'
    target.replyReminder = { agentIds: [282554], strong: 1, soft: 0 }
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
