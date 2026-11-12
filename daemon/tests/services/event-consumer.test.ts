/**
 * services/event-consumer.ts 单元测试
 *
 * consumeEvents 产出 EventBatch { text, maxEventId, commit() }。
 * commit() 只在 prompt() accepted 后调用；self-only live echo 直接提交 durable watermark。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))

vi.mock('../../src/db/session-checkpoints.js', () => ({
  advanceConsumedEventId: vi.fn(),
  getOrCreateSessionCheckpoint: vi.fn(() => ({ lastConsumedEventId: 0 })),
}))

import {
  advanceConsumedEventId,
  getOrCreateSessionCheckpoint,
} from '../../src/db/session-checkpoints'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents, type EventBatch } from '../../src/services/event-consumer'
import type { FirstPromptContext } from '../../src/services/event-first-prompt'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const SELF = 529838
const NOW = 1_700_000_000_000

function makeEvent(overrides: Partial<TaskEvent> & { type: TaskEvent['type'] }): TaskEvent {
  return {
    id: 1,
    taskId: 1005,
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: NOW,
    ...overrides,
  } as TaskEvent
}

function makeCtx(overrides: Partial<FirstPromptContext> = {}): FirstPromptContext {
  return {
    task: { id: 1005, title: 'T' },
    agent: { id: 529838, name: 'example', description: '' },
    repo: {
      id: 323794,
      name: 'example-repo',
      repoType: 'git',
      gitUrl: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      localPath: null,
    },
    team: { id: 1, name: 'example-team', description: null },
    isResume: false,
    ...overrides,
  }
}

function H(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'history' }
}

function L(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'live' }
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
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: 114423,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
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
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
  })

  it('isResume=true 跳过 buildFirstPrompt', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: null,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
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

  it('中心 history 的 self-authored Event 也进入 accepted prompt', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-history',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('self-history')
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
  })

  it('live self-authored Event 不触发 prompt 但推进 durable watermark', async () => {
    let durableCursor = 0
    vi.mocked(advanceConsumedEventId).mockImplementationOnce((_db, _sessionId, eventId) => {
      durableCursor = eventId
    })
    const onCommitted = vi.fn((eventId: number) => {
      expect(durableCursor).toBe(eventId)
    })
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
        onCommitted,
      }),
      1,
    )

    expect(batches).toEqual([])
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
    expect(onCommitted).toHaveBeenCalledWith(1)
  })

  it('task close and reopen stay out of the prompt but advance the durable watermark', async () => {
    tq.pushBatch([
      H(makeEvent({ type: 'task_closed', id: 1 })),
      H(makeEvent({ type: 'task_reopened', id: 2 })),
    ])
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toEqual([])
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 2)
  })

  it('drain 后重读 durable checkpoint，跳过 readUnread 已推进的事件', async () => {
    const checkpoint = (lastConsumedEventId: number) => ({
      sessionId: 335153,
      taskId: 1005,
      agentId: SELF,
      runtimeType: null,
      runtimeSessionId: null,
      lastConsumedEventId,
    })
    // 事件已入队，但在 drain 与本批处理之间 readUnread 把水位推到了 1
    vi.mocked(getOrCreateSessionCheckpoint)
      .mockImplementationOnce(() => checkpoint(0))
      .mockImplementationOnce(() => checkpoint(1))
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'already-read', authorId: null })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toEqual([])
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
  })

  it('live self-only durable write failure rejects the consumer without acknowledging the lane', async () => {
    vi.mocked(advanceConsumedEventId).mockImplementationOnce(() => {
      throw new Error('DB write failed')
    })
    const onCommitted = vi.fn()
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
    )
    tq.close()

    const iterator = consumeEvents({
      sessionId: 335153,
      agentId: SELF,
      turnQueue: tq,
      firstPromptContext: makeCtx(),
      onCommitted,
    })

    await expect(iterator.next()).rejects.toThrow('DB write failed')
    expect(onCommitted).not.toHaveBeenCalled()
  })

  it('mixed live batch filters self echo and commits the whole batch after acceptance', async () => {
    tq.pushBatch([
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
      L(makeEvent({ type: 'comment', id: 2, content: 'incoming', authorId: 114423 })),
    ])
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).not.toContain('self-live')
    expect(batches[0].text).toContain('incoming')
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 2)
  })

  it('mixed live batch dropped before acceptance keeps the durable watermark unchanged', async () => {
    tq.pushBatch([
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
      L(makeEvent({ type: 'comment', id: 2, content: 'incoming', authorId: 114423 })),
    ])
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('incoming')
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
  })

  it('live self-authored Event from another Task is not filtered', async () => {
    tq.push(
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'cross-task-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 2006,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('cross-task-live')
  })

  it('synthetic prompt keeps filtered live watermark on the accepted prompt path', async () => {
    tq.pushBatch([
      L(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'self-live',
          authorId: SELF,
          authorType: 'agent',
          authorTaskId: 1005,
        }),
      ),
      { kind: 'synthetic-prompt', source: 'reply-reminder', text: 'reminder' },
    ])
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches[0].text).toContain('reminder')
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
  })

  it('不 commit 不推进水位', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: 114423,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    // 在 commit 前不应推进水位
    expect(advanceConsumedEventId).not.toHaveBeenCalled()

    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 335153, 1)
  })

  it('批量 drainAll 合并为一条', async () => {
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'm1', authorId: 114423 })))
    tq.push(H(makeEvent({ type: 'comment', id: 2, content: 'm2', authorId: 114423 })))
    tq.push(H(makeEvent({ type: 'comment', id: 3, content: 'm3', authorId: 114423 })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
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
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: 114423,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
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
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )
    expect(batches).toHaveLength(0)
  })

  it('commit durable write failure propagates', async () => {
    const mockUpdate = advanceConsumedEventId as ReturnType<typeof vi.fn>
    mockUpdate.mockImplementationOnce(() => {
      throw new Error('DB write failed')
    })

    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: 114423,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(() => batches[0].commit()).toThrow('DB write failed')
  })

  it('多次 commit 只写一次', async () => {
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          content: 'hello',
          authorId: 114423,
        }),
      ),
    )
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
        agentId: SELF,
        turnQueue: tq,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    batches[0].commit()
    batches[0].commit() // second call should not throw or double-write
    // commit closure has already been called; second call throws on closed-over state? Let's verify it doesn't double-call
    expect(advanceConsumedEventId).toHaveBeenCalledTimes(1)
  })

  it('id 去重：同 event.id 只消费一次', async () => {
    // snapshot with lastConsumed=1
    vi.mocked(getOrCreateSessionCheckpoint).mockReturnValue({
      lastConsumedEventId: 1,
    } as never)

    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'dup', authorId: 114423 }))) // <= lastConsumed
    tq.push(H(makeEvent({ type: 'comment', id: 2, content: 'new', authorId: 114423 })))
    tq.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 335153,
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

  it('单 Agent 上下文：mention-targets 含 (你)', async () => {
    const q = new TurnQueue<QueuedTaskEvent>()
    q.push(
      H(
        makeEvent({
          type: 'comment',
          id: 100,
          content: '分析一下',
          authorId: null,
        }),
      ),
    )
    q.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 273227,
        agentId: 529838,
        turnQueue: q,
        firstPromptContext: makeCtx({
          task: { id: 1005, title: 'T', agentIds: [529838] },
        }),
      }),
      1,
    )

    expect(batches[0].text).toContain(
      '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
    )
  })

  it('多 Agent 上下文：mention-targets 含“未 @ 任何人”', async () => {
    const q = new TurnQueue<QueuedTaskEvent>()
    q.push(
      H(
        makeEvent({
          type: 'comment',
          id: 200,
          content: '分析一下',
          authorId: null,
        }),
      ),
    )
    q.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 39897,
        agentId: 529838,
        turnQueue: q,
        firstPromptContext: makeCtx({
          task: {
            id: 'repo1_1',
            title: 'T',
            agentIds: [529838, 657382],
          },
        }),
      }),
      1,
    )

    expect(batches[0].text).toContain(
      '<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>',
    )
  })

  it('成员中途变化：广播标注跟随投递上下文的实时名单', async () => {
    const q = new TurnQueue<QueuedTaskEvent>()
    const deliveryContext = {
      agentIds: [529838],
      credentials: new Map<number, string>(),
      referencedRepos: new Map<number, string>(),
    }
    const iter = consumeEvents({
      sessionId: 51229,
      agentId: 529838,
      turnQueue: q,
      firstPromptContext: makeCtx({
        task: { id: 1005, title: 'T', agentIds: [529838] },
        deliveryContext,
      }),
    })
    const deliver = async (id: number, content: string): Promise<string> => {
      q.push(H(makeEvent({ type: 'comment', id, content, authorId: null })))
      const next = await iter.next()
      if (next.done) throw new Error('consumeEvents ended early')
      next.value.commit()
      return next.value.text
    }

    expect(await deliver(301, '只我一个 Agent')).toContain(
      '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
    )

    // 任务中途加入 reviewer：下一批投递改用实时名单，广播不再隐式 @ 自己
    deliveryContext.agentIds = [529838, 657382]
    expect(await deliver(302, '全员注意')).toContain(
      '<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>',
    )

    // reviewer 被暂停后只剩一个在岗 Agent：恢复隐式 @
    deliveryContext.agentIds = [529838]
    expect(await deliver(303, '继续做')).toContain(
      '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
    )

    q.close()
    await iter.next()
  })
})
