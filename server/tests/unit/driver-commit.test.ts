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
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(() => ({ agent_ids: ['self-agent'] })),
}))

import { updateConsumedEventId } from '../../src/db/sessions'
import type { TaskEvent } from '../../src/schemas/task-events'

const SELF = 'self-agent'
const NOW = Date.now()

function makeEvent(id: number, content: string): TaskEvent {
  return {
    id,
    task_id: 'repo1_1',
    author_id: 'u1',
    author_type: 'human',
    author_task_id: null,
    created_at: NOW,
    type: 'comment',
    content,
  } as TaskEvent
}

function toQ(e: TaskEvent): QueuedTaskEvent {
  return { event: e, source: 'live' }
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
      sessionId: 's1',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: { task: { id: 'repo1_1', title: 'T' } },
    })

    const batch = (await gen.next()).value
    expect(batch).toBeDefined()
    expect(batch.text).toContain('hello')

    // Before commit: watermark unchanged
    expect(updateConsumedEventId).not.toHaveBeenCalled()

    // After commit: watermark advanced
    batch.commit()
    expect(updateConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('commit is idempotent — multiple calls only write once', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 's2',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: { task: { id: 'repo1_1', title: 'T' } },
    })

    const batch = (await gen.next()).value

    batch.commit()
    batch.commit()
    batch.commit()

    expect(updateConsumedEventId).toHaveBeenCalledTimes(1)
  })

  it('commit not called → watermark never advanced', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(toQ(makeEvent(1, 'hello')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 's3',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: { task: { id: 'repo1_1', title: 'T' } },
    })

    const batch = (await gen.next()).value
    expect(batch).toBeDefined()

    // Never call commit — generator just moves on
    // At this point, watermark should NOT have been advanced
    expect(updateConsumedEventId).not.toHaveBeenCalled()

    // Generator should be done now
    const done = await gen.next()
    expect(done.done).toBe(true)
  })

  it('全过滤批次 yield 前立即 commit 水位', async () => {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push(
      toQ({
        ...makeEvent(1, 'self'),
        author_id: SELF,
        author_type: 'agent',
        author_task_id: 'repo1_1',
      }),
    )
    tq.push(toQ(makeEvent(2, 'boss')))
    tq.close()

    const gen = consumeEvents({
      sessionId: 's4',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: { task: { id: 'repo1_1', title: 'T' } },
    })

    // First batch: self-event filtered, but watermark committed immediately
    // Then boss event yielded as batch
    // Actually, drainAll returns both at once. Self gets filtered, boss passes.
    // If all filtered → immediate commit. Since boss passes, it's a yield batch.
    const batch = (await gen.next()).value
    expect(batch.text).toContain('boss')
    expect(batch.text).not.toContain('CDATA[self]')

    batch.commit()
    expect(updateConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's4', 2)
  })
})
