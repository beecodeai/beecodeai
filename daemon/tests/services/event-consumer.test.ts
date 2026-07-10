/**
 * services/event-consumer.ts 单元测试
 *
 * consumeEvents 产出 EventBatch { text, maxEventId, commit() }。
 * commit() 只在 prompt() accepted 后调用；自回声/重复事件在 maxEventId 中覆盖但不 yield。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { getLastConsumedEventId, updateConsumedEventId } from '../../src/db/sessions'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents, type EventBatch } from '../../src/services/event-consumer'
import type { FirstPromptContext } from '../../src/services/event-formatter'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const SELF = 'self-agent'
const NOW = 1_700_000_000_000

function makeEvent(overrides: Partial<TaskEvent> & { type: TaskEvent['type'] }): TaskEvent {
  return {
    id: 1,
    task_id: 'repo1_1',
    author_id: null,
    author_type: 'human',
    author_task_id: null,
    created_at: NOW,
    ...overrides,
  } as TaskEvent
}

function makeCtx(overrides: Partial<FirstPromptContext> = {}): FirstPromptContext {
  return { task: { id: 'repo1_1', title: 'T' }, isResume: false, ...overrides }
}

function L(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'live' }
}
function H(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'history' }
}

async function takeN(
  iter: AsyncGenerator<EventBatch>,
  n: number,
  onFirstYield?: (batch: EventBatch) => void,
): Promise<EventBatch[]> {
  const out: EventBatch[] = []
  for (let i = 0; i < n; i++) {
    const r = await iter.next()
    if (r.done) break
    out.push(r.value)
    if (out.length === 1 && onFirstYield) onFirstYield(r.value)
  }
  return out
}

describe('consumeEvents', () => {
  let tq: TurnQueue<QueuedTaskEvent>

  beforeEach(() => {
    vi.clearAllMocks()
    tq = new TurnQueue()
  })

  it('首批事件触发 buildFirstPrompt', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toHaveLength(1)
    expect(batches[0].text).toContain('T')
    expect(batches[0].text).toContain('hello')
    expect(batches[0].maxEventId).toBe(1)

    // 提交水位
    batches[0].commit()
    expect(updateConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('后续批次走 formatBatch', async () => {
    const gen = consumeEvents({
      sessionId: 's1',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: makeCtx(),
    })

    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'first', author_id: 'u1' })))
    // 让 consemeEvents 先消费第一条 → 再推第二条（模拟不同时刻到达）
    // push 第二条后立即 close → drainAll 返回 [event2]
    setTimeout(() => {
      tq.push(L(makeEvent({ type: 'comment', id: 2, content: 'second', author_id: 'u1' })))
      tq.close()
    }, 10)

    const batches = await takeN(gen, 2)

    expect(batches).toHaveLength(2)
    expect(batches[0].text).toContain('T')
    expect(batches[0].text).toContain('first')
    expect(batches[1].text).not.toContain('T')
    expect(batches[1].text).toContain('second')

    batches[0].commit()
    batches[1].commit()
  })

  it('isResume=true 跳过 buildFirstPrompt', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'boss' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx({ isResume: true }),
      }),
      1,
    )

    expect(batches[0].text).not.toContain('当前任务')
    expect(batches[0].text).toContain('hello')
    batches[0].commit()
  })

  it('live 源 author=self 同 Task → 过滤', async () => {
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 2,
          content: 'boss',
          author_id: 'boss',
          author_type: 'human',
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('boss')
    expect(batches[0].text).not.toContain('self')
    expect(batches[0].maxEventId).toBe(2) // includes filtered self event
    batches[0].commit()
  })

  it('history 源 author=self 同 Task → 不过滤', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-history',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('self-history')
    batches[0].commit()
  })

  it('live 源全 self → 不 yield, 继续等', async () => {
    const gen = consumeEvents({
      sessionId: 's1',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: makeCtx(),
    })

    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )

    // 不应该立刻 yield（会被过滤），推送一个 boss 消息后应该 yield
    setTimeout(() => {
      tq.push(L(makeEvent({ type: 'comment', id: 2, content: 'boss', author_id: 'boss' })))
      tq.close()
    }, 10)

    const batches = await takeN(gen, 1)
    expect(batches[0].text).toContain('boss')
    expect(batches[0].text).not.toContain('self')
    batches[0].commit()
  })

  it('live 源 author=self 但 author_task_id=null → 不过滤', async () => {
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-null',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: null,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('self-null')
    batches[0].commit()
  })

  it('live 源 author=self 跨 Task → 不过滤', async () => {
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'cross-task',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo2_2',
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('cross-task')
    batches[0].commit()
  })

  it('不 commit 不推进水位', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    // 在 commit 前不应推进水位
    expect(updateConsumedEventId).not.toHaveBeenCalled()

    batches[0].commit()
    expect(updateConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('全过滤批次不 yield 但推进水位', async () => {
    const gen = consumeEvents({
      sessionId: 's1',
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: makeCtx(),
    })

    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )

    // 全 self 事件: 过滤 → 不 yield → 但水位推进（全过滤时立即 commit）
    setTimeout(() => {
      tq.push(L(makeEvent({ type: 'comment', id: 2, content: 'boss', author_id: 'boss' })))
      tq.close()
    }, 10)

    const batches = await takeN(gen, 1)
    expect(batches[0].text).toContain('boss')
    // 全过滤批的水位会立即 commit
    expect(updateConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
    batches[0].commit()
  })

  it('批量 drainAll 合并为一条', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'm1', author_id: 'u1' })))
    tq.push(L(makeEvent({ type: 'comment', id: 2, content: 'm2', author_id: 'u1' })))
    tq.push(L(makeEvent({ type: 'comment', id: 3, content: 'm3', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toHaveLength(1)
    expect(batches[0].text).toContain('m1')
    expect(batches[0].text).toContain('m2')
    expect(batches[0].text).toContain('m3')
    expect(batches[0].maxEventId).toBe(3)
    batches[0].commit()
  })

  it('TurnQueue close → consumeEvents 结束', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      10,
    )

    expect(batches).toHaveLength(1)
    batches[0].commit()
  })

  it('空 TurnQueue close → 立即结束', async () => {
    tq.close()
    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )
    expect(batches).toHaveLength(0)
  })

  it('commit 容错：updateConsumedEventId 抛错不崩溃', async () => {
    const mockUpdate = updateConsumedEventId as ReturnType<typeof vi.fn>
    mockUpdate.mockImplementationOnce(() => {
      throw new Error('DB write failed')
    })

    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    // commit 不应抛错
    expect(() => batches[0].commit()).not.toThrow()
  })

  it('多次 commit 只写一次', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    batches[0].commit()
    batches[0].commit() // second call should not throw or double-write
    // commit closure has already been called; second call throws on closed-over state? Let's verify it doesn't double-call
    expect(updateConsumedEventId).toHaveBeenCalledTimes(1)
  })

  it('id 去重：同 event.id 只消费一次', async () => {
    // snapshot with lastConsumed=1
    vi.mocked(getLastConsumedEventId).mockReturnValue(1)

    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'dup', author_id: 'u1' }))) // <= lastConsumed
    tq.push(L(makeEvent({ type: 'comment', id: 2, content: 'new', author_id: 'u1' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('new')
    expect(batches[0].text).not.toContain('dup')
    batches[0].commit()
  })

  it('跨批次重复 id 也只消费一次', async () => {
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'first', author_id: 'u1' })))
    tq.push(L(makeEvent({ type: 'comment', id: 1, content: 'dup', author_id: 'u1' }))) // same id!
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      10,
    )

    expect(batches).toHaveLength(1)
    expect(batches[0].text).toContain('first')
    expect(batches[0].text).not.toContain('dup')
    batches[0].commit()
  })

  it('混合批：history 自己事件保留 + live 自己事件过滤', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-history',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 2,
          content: 'self-live',
          author_id: SELF,
          author_type: 'agent',
          author_task_id: 'repo1_1',
        }),
      ),
    )
    tq.push(L(makeEvent({ type: 'comment', id: 3, content: 'boss', author_id: 'boss' })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's1',
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('self-history') // history retained
    expect(batches[0].text).not.toContain('self-live') // live self filtered
    expect(batches[0].text).toContain('boss') // boss retained
    batches[0].commit()
  })
})
