/**
 * #190 新语义测试: prompt driver commit semantics
 *
 * 验证 prompt driver 的 accepted→commit / dropped→no-commit / failed 行为。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeEvents } from '../../src/services/event-consumer'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

// Mock DB
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/session-checkpoints.js', () => ({
  advanceConsumedEventId: vi.fn(),
  getOrCreateSessionCheckpoint: vi.fn(() => ({ lastConsumedEventId: 0 })),
}))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(() => ({ agentIds: [515536] })),
}))

import { advanceConsumedEventId } from '../../src/db/session-checkpoints'
import type { TaskEvent } from '../../src/schemas/task-events'

const SELF = 'self-agent'
const NOW = Date.now()
const DRIVER_AGENT = { id: 529838, name: 'example', description: '' }
const DRIVER_REPO = {
  id: 323794,
  name: 'example-repo',
  repoType: 'git',
  gitUrl: null,
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
}
const DRIVER_TEAM = { id: 1, name: 'example-team', description: null }

function makeEvent(id: number, content: string): TaskEvent {
  return {
    id,
    taskId: 1005,
    authorId: 114423,
    authorType: 'user',
    authorTaskId: null,
    createdAt: NOW,
    type: 'comment',
    content,
  } as TaskEvent
}

function toQ(e: TaskEvent): QueuedTaskEvent {
  return { event: e, source: 'history' }
}

describe('prompt driver commit semantics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  it('prompt accepted → commit called → watermark advanced', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 335153,
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 'repo1_1', title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
        team: DRIVER_TEAM,
      },
    })

    const batch = (await gen.next()).value
    expect(batch).toBeDefined()
    expect(batch.text).toContain('hello')

    // Before commit: watermark unchanged
    expect(advanceConsumedEventId).not.toHaveBeenCalled()

    // After commit: watermark advanced
    batch.commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
  })

  it('notifies admission ledger only after durable checkpoint succeeds', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()
    const onCommitted = vi.fn()
    const gen = consumeEvents({
      sessionId: 335153,
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 'repo1_1', title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
        team: DRIVER_TEAM,
      },
      onCommitted,
    })
    const batch = (await gen.next()).value

    vi.mocked(advanceConsumedEventId).mockImplementationOnce(() => {
      throw new Error('sqlite failed')
    })
    expect(() => batch.commit()).toThrow('sqlite failed')
    expect(onCommitted).not.toHaveBeenCalled()

    vi.mocked(advanceConsumedEventId).mockImplementationOnce(() => undefined)
    batch.commit()
    expect(onCommitted).toHaveBeenCalledWith(1)
  })

  it('commit is idempotent — multiple calls only write once', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 449419,
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 'repo1_1', title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
        team: DRIVER_TEAM,
      },
    })

    const batch = (await gen.next()).value

    batch.commit()
    batch.commit()
    batch.commit()

    expect(advanceConsumedEventId).toHaveBeenCalledTimes(1)
  })

  it('commit not called → watermark never advanced', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 296477,
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 'repo1_1', title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
        team: DRIVER_TEAM,
      },
    })

    const batch = (await gen.next()).value
    expect(batch).toBeDefined()

    // Never call commit — generator just moves on
    // At this point, watermark should NOT have been advanced
    expect(advanceConsumedEventId).not.toHaveBeenCalled()

    // Generator should be done now
    const done = await gen.next()
    expect(done.done).toBe(true)
  })
})
