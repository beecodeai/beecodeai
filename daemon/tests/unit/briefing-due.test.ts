import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBriefingDueCandidateHandler } from '../../src/services/briefing-due'
import { SessionRegistry } from '../../src/session/registry'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'
import { ServerRequestError } from '../../src/session-manager/server-client'
import type { BriefingDueResponse } from '../../src/session-manager/server-client-contract'
import { createSessionComposition } from '../../src/session-manager/session-composition'

const SESSION_ID = 44295
const TASK_ID = 44295

function makeEntry(): SessionEntry {
  return {
    sessionId: SESSION_ID,
    agentId: 75,
    taskId: TASK_ID,
    runtimeType: 'deepseekharness',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: { broadcast: vi.fn(), markCompleted: vi.fn() } as never,
    status: 'idle',
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    lastActiveAt: Date.now(),
    turnActive: false,
    subagentActive: false,
    batchesDrained: 0,
  }
}

function result(overrides: Partial<BriefingDueResponse> = {}): BriefingDueResponse {
  return {
    due: true,
    state: 'missing',
    reminder: 'report',
    briefingEventId: null,
    humanEventId: 100,
    commentsSinceBriefing: 0,
    ...overrides,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.restoreAllMocks()
})

function handlerFor(entry: SessionEntry, briefingDue: () => Promise<BriefingDueResponse>) {
  return createBriefingDueCandidateHandler({
    registry: { get: (sessionId: number) => (sessionId === entry.sessionId ? entry : undefined) },
    briefingDue,
  })
}

describe('briefing due candidate', () => {
  it('queues the reminder and records the situation key', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const entry = makeEntry()
    handlerFor(entry, async () => result())(entry.sessionId)
    await flush()

    const queued = await entry.turnQueue.drainAll()
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'synthetic-prompt', source: 'briefing-due' }),
    ])
    expect(entry.briefingReminder).toEqual({ state: 'missing', eventId: 100 })
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"state":"missing"'))
  })

  it('does not remind the same situation twice', async () => {
    const entry = makeEntry()
    const handler = handlerFor(entry, async () => result())
    handler(entry.sessionId)
    await flush()
    await entry.turnQueue.drainAll()

    handler(entry.sessionId)
    await flush()
    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('reminds again when the situation changes to a pending briefing', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => result())(entry.sessionId)
    await flush()
    await entry.turnQueue.drainAll()

    handlerFor(entry, async () => result({ state: 'reviewing', briefingEventId: 101 }))(
      entry.sessionId,
    )
    await flush()

    expect(entry.turnQueue).toMatchObject({
      queue: [expect.objectContaining({ source: 'briefing-due' })],
    })
    expect(entry.briefingReminder).toEqual({ state: 'reviewing', eventId: 101 })
  })

  it('reminds again when a rejected briefing turns into a new review', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => result({ state: 'rework', briefingEventId: 101 }))(
      entry.sessionId,
    )
    await flush()
    await entry.turnQueue.drainAll()

    // 同一份呈报、同样的 rework：不重复。
    handlerFor(entry, async () => result({ state: 'rework', briefingEventId: 101 }))(
      entry.sessionId,
    )
    await flush()
    expect(entry.turnQueue).toMatchObject({ queue: [] })

    // 新呈报：再提醒一次。
    handlerFor(entry, async () => result({ state: 'rework', briefingEventId: 102 }))(
      entry.sessionId,
    )
    await flush()
    expect(entry.briefingReminder).toEqual({ state: 'rework', eventId: 102 })
  })

  it('reminds again when a new human event starts another round', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => result({ humanEventId: 100 }))(entry.sessionId)
    await flush()
    await entry.turnQueue.drainAll()

    handlerFor(entry, async () => result({ humanEventId: 200 }))(entry.sessionId)
    await flush()
    expect(entry.briefingReminder).toEqual({ state: 'missing', eventId: 200 })
  })

  it('stays silent when the task is settled', async () => {
    const entry = makeEntry()
    handlerFor(entry, async () => result({ due: false, state: 'settled', briefingEventId: 101 }))(
      entry.sessionId,
    )
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.briefingReminder).toBeUndefined()
  })

  it('skips while the turn or a subagent is still active', async () => {
    const entry = makeEntry()
    const briefingDue = vi.fn(async () => result())
    entry.turnActive = true
    handlerFor(entry, briefingDue)(entry.sessionId)
    entry.turnActive = false
    entry.subagentActive = true
    handlerFor(entry, briefingDue)(entry.sessionId)
    await flush()

    expect(briefingDue).not.toHaveBeenCalled()
  })

  it('skips when the queue already has pending input', async () => {
    const entry = makeEntry()
    const briefingDue = vi.fn(async () => result())
    entry.turnQueue.push({ kind: 'synthetic-prompt', text: 'x', source: 'session-notice' })
    handlerFor(entry, briefingDue)(entry.sessionId)
    await flush()

    expect(briefingDue).not.toHaveBeenCalled()
  })

  it('skips when a new turn drains input during the check', async () => {
    const entry = makeEntry()
    let release!: (value: BriefingDueResponse) => void
    const gate = new Promise<BriefingDueResponse>((resolve) => {
      release = resolve
    })
    handlerFor(entry, () => gate)(entry.sessionId)
    entry.batchesDrained += 1
    release(result())
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
    expect(entry.briefingReminder).toBeUndefined()
  })

  it('skips when a new turn started while the check was in flight', async () => {
    const entry = makeEntry()
    let release!: (value: BriefingDueResponse) => void
    const gate = new Promise<BriefingDueResponse>((resolve) => {
      release = resolve
    })
    handlerFor(entry, () => gate)(entry.sessionId)
    entry.turnActive = true
    release(result())
    await flush()

    expect(entry.turnQueue).toMatchObject({ queue: [] })
  })

  it('skips a closed turn queue', async () => {
    const entry = makeEntry()
    entry.turnQueue.close()
    const briefingDue = vi.fn(async () => result())
    handlerFor(entry, briefingDue)(entry.sessionId)
    await flush()
    expect(briefingDue).not.toHaveBeenCalled()
  })

  it('ignores an unknown session', async () => {
    const briefingDue = vi.fn(async () => result())
    createBriefingDueCandidateHandler({ registry: { get: () => undefined }, briefingDue })(1)
    await flush()
    expect(briefingDue).not.toHaveBeenCalled()
  })

  it('logs and skips a failed check without recording the key', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const entry = makeEntry()
    handlerFor(entry, async () => {
      throw new Error('server down')
    })(entry.sessionId)
    await flush()

    expect(entry.briefingReminder).toBeUndefined()
    expect(error).toHaveBeenCalled()
  })

  it('stays quiet when the Server has no such method yet', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const entry = makeEntry()
    handlerFor(entry, async () => {
      throw new ServerRequestError('MethodNotFound', 404)
    })(entry.sessionId)
    await flush()

    expect(error).not.toHaveBeenCalled()
    expect(entry.briefingReminder).toBeUndefined()
  })

  it('is wired by the production composition', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.registerPlaceholder(44295, {
      taskId: TASK_ID,
      agentId: 75,
      runtimeType: 'deepseekharness',
    })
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
      rollback: vi.fn(),
      credentialRoot: '/unused',
      createWorker: vi.fn(),
      prepareWorkdir: vi.fn(),
    })

    const handler = (
      registry as unknown as { briefingDueCandidateHandler?: (sessionId: number) => void }
    ).briefingDueCandidateHandler
    expect(handler).toBeTypeOf('function')
  })

  it('does not record the key when the queue closes during the check', async () => {
    const entry = makeEntry()
    let release!: (value: BriefingDueResponse) => void
    const gate = new Promise<BriefingDueResponse>((resolve) => {
      release = resolve
    })
    handlerFor(entry, () => gate)(entry.sessionId)
    release(result())
    entry.turnQueue.close()
    await flush()

    expect(entry.briefingReminder).toBeUndefined()
  })
})
