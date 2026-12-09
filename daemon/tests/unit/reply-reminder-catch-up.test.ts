import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { observeReplyReminderEvents } from '../../src/services/reply-reminder'
import { SessionRegistry } from '../../src/session/registry'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'
import {
  type CatchUpOutcome,
  EventAdmissionCoordinator,
} from '../../src/session-manager/event-admission-coordinator'
import { EventCatchUpLane } from '../../src/session-manager/event-catch-up-lane'
import {
  createSessionComposition,
} from '../../src/session-manager/session-composition'
import { createReplyReminderCandidateHandler } from '../../src/session-manager/session-reply-reminder'
import { SessionManager } from '../../src/session-manager/session-manager'

const SESSION_ID = 44133
const TASK_ID = 44133
const AGENT_ID = 80

function makeEntry(): SessionEntry {
  return {
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    taskId: TASK_ID,
    runtimeType: 'codex',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: { broadcast: vi.fn(), markCompleted: vi.fn() } as never,
    status: 'idle',
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    lastActiveAt: Date.now(),
    turnActive: false,
    subagentActive: false,
    jobActive: false,
    batchesDrained: 0,
    replyReminder: { agentIds: [AGENT_ID], pending: [{ id: 1, strong: true }] },
  }
}

function comment(overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: 1,
    taskId: TASK_ID,
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: 1,
    type: 'comment',
    content: 'please answer',
    ...overrides,
  } as TaskEvent
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.restoreAllMocks()
})

function handlerFor(
  entry: SessionEntry,
  catchUp: (sessionId: number, deadlineMs: number) => Promise<CatchUpOutcome>,
  deadlineMs = 5_000,
) {
  return createReplyReminderCandidateHandler({
    registry: { get: (sessionId: number) => (sessionId === entry.sessionId ? entry : undefined) },
    catchUp,
    deadlineMs,
  })
}

describe('reply reminder candidate adjudication', () => {
  it('does not remind when the self comment is admitted during catch-up', async () => {
    const entry = makeEntry()
    const gate = deferred<CatchUpOutcome>()
    handlerFor(entry, () => gate.promise)(entry.sessionId)

    observeReplyReminderEvents(entry, [
      comment({
        id: 2,
        authorType: 'agent',
        authorId: AGENT_ID,
        authorTaskId: TASK_ID,
        content: 'answered',
      }),
    ])
    gate.resolve('ok')
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminder).toMatchObject({ pending: [] })
  })

  it('reminds when the Agent really did not reply', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => 'ok')(entry.sessionId)
    await flush()

    const queued = await entry.turnQueue.drainAll()
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'synthetic-prompt', source: 'reply-reminder' }),
    ])
    expect(entry.replyReminder).toMatchObject({ pending: [] })
  })

  it('does not remind the same batch twice', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => 'ok')(entry.sessionId)
    await flush()

    const first = await entry.turnQueue.drainAll()
    expect(first).toHaveLength(1)
    expect(entry.replyReminder).toMatchObject({ pending: [] })

    handlerFor(entry, async () => 'ok')(entry.sessionId)
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it.each(['timeout', 'error', 'closed', 'lane-unavailable'] as const)(
    'skips the reminder when catch-up returns %s',
    async (outcome) => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      const entry = makeEntry()
      handlerFor(entry, async () => outcome)(entry.sessionId)
      await flush()

      expect(entry.turnQueue).toMatchObject({ queue: [] })
      expect(entry.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
      expect(info).toHaveBeenCalledWith(expect.stringContaining(`"reason":"${outcome}"`))
      info.mockRestore()
    },
  )

  it('skips when a new turn started during catch-up', async () => {
    const entry = makeEntry()
    const gate = deferred<CatchUpOutcome>()
    handlerFor(entry, () => gate.promise)(entry.sessionId)

    entry.batchesDrained += 1
    gate.resolve('ok')
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
  })

  it('skips when a new event is queued during catch-up', async () => {
    const entry = makeEntry()
    const gate = deferred<CatchUpOutcome>()
    handlerFor(entry, () => gate.promise)(entry.sessionId)

    entry.turnQueue.push({ kind: 'synthetic-prompt', text: 'new event', source: 'session-notice' })
    gate.resolve('ok')
    await flush()

    const queued = await entry.turnQueue.drainAll()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ source: 'session-notice' })
    expect(entry.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
  })

  it('does not remind when the count was cleared before adjudication', async () => {
    const entry = makeEntry()
    entry.replyReminder = { agentIds: [AGENT_ID], pending: [] }
    handlerFor(entry, async () => 'ok')(entry.sessionId)
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.replyReminder).toMatchObject({ pending: [] })
  })

  it('does not start catch-up for a closed queue', async () => {
    const entry = makeEntry()
    entry.turnQueue.close()
    const catchUp = vi.fn(async () => 'ok' as const)
    handlerFor(entry, catchUp)(entry.sessionId)
    await flush()

    expect(catchUp).not.toHaveBeenCalled()
  })

  it('passes the configured deadline to catch-up', async () => {
    const manager = new SessionManager({
      prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
    })
    expect(manager.operationDeadlineMs).toBe(5_000)

    const entry = makeEntry()
    const catchUp = vi.fn(async (_sessionId: number, deadlineMs: number) => {
      expect(deadlineMs).toBe(5_000)
      return 'ok' as const
    })
    createReplyReminderCandidateHandler({
      registry: { get: (sessionId: number) => (sessionId === entry.sessionId ? entry : undefined) },
      catchUp,
      deadlineMs: manager.operationDeadlineMs,
    })(entry.sessionId)
    await flush()

    expect(catchUp).toHaveBeenCalledTimes(1)
    expect(entry.turnQueue).toMatchObject({
      queue: [expect.objectContaining({ source: 'reply-reminder' })],
    })
  })

  it('wires the production composition to the SessionManager effective deadline', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.registerPlaceholder(434159, {
      taskId: TASK_ID,
      agentId: AGENT_ID,
      runtimeType: 'claude',
    })
    entry.replyReminder = { agentIds: [AGENT_ID], pending: [{ id: 1, strong: true }] }
    registry.attachTurnQueue(entry.sessionId)

    createSessionComposition({
      db: {} as never,
      registry,
      getComputerConfig: () => ({
        computerId: 859458,
        serverUrl: 'https://server.example',
        computerToken: '1.AAAA',
      }),
      materialize: vi.fn(),
      createWorker: vi.fn(),
      prepareWorkdir: vi.fn(),
    })

    const catchUp = vi
      .spyOn(EventAdmissionCoordinator.prototype, 'catchUp')
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return 'ok'
      })
    const handler = (
      registry as unknown as { replyReminderCandidateHandler?: (sessionId: number) => void }
    ).replyReminderCandidateHandler
    expect(handler).toBeTypeOf('function')
    handler!(entry.sessionId)
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(catchUp).toHaveBeenCalledWith(entry.sessionId, 5_000)
    expect(entry.turnQueue).toMatchObject({
      queue: [expect.objectContaining({ source: 'reply-reminder' })],
    })
  })
})

describe('catch-up drain', () => {
  function page(items: TaskEvent[] = []) {
    return {
      items,
      readThroughEventId: items.at(-1)?.id ?? 0,
      hasMore: false,
      agentIds: [AGENT_ID],
      agentIdentities: [],
      userIdentities: [],
      ownerUserId: 1,
      createdByUserId: 1,
    }
  }

  it('reports lane-unavailable when the session has no lane', async () => {
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async () => page(),
      queueForSession: () => undefined,
    })

    expect(await coordinator.catchUp(1, 5)).toBe('lane-unavailable')
  })

  it('times out a slow catch-up and succeeds within a longer deadline', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        return page()
      },
      queueForSession: () => queue,
    })
    coordinator.wake({ sessionId: 1, taskId: 1, agentId: 1 })

    expect(await coordinator.catchUp(1, 5)).toBe('timeout')
    expect(await coordinator.catchUp(1, 200)).toBe('ok')
  })

  it('reports closed and error', async () => {
    const closed = new EventCatchUpLane<TaskEvent>({
      sessionId: 1,
      taskId: 1,
      persistedCursor: () => 0,
      fetchPage: async () => ({ items: [], readThroughEventId: 0, hasMore: false }),
      admitBatch: async () => undefined,
    })
    closed.close()
    expect(await closed.drainUntilIdle(10)).toBe('closed')

    const failing = new EventCatchUpLane<TaskEvent>({
      sessionId: 2,
      taskId: 1,
      persistedCursor: () => 0,
      fetchPage: async () => {
        throw new Error('server unavailable')
      },
      admitBatch: async () => undefined,
      retryWindowMs: 0,
      sleep: async () => undefined,
    })
    expect(await failing.drainUntilIdle(50)).toBe('error')
  })
})
