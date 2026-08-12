/**
 * services/event-consumer.ts 单元测试
 *
 * consumeEvents 产出 EventBatch { text, maxEventId, commit() }。
 * commit() 只在 prompt() accepted 后调用；中心 catch-up history 不做 self-echo 过滤。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getCredential, listCredentialFileMeta } = vi.hoisted(() => ({
  getCredential: vi.fn(),
  listCredentialFileMeta: vi.fn(),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/credentials.js', () => ({ getCredential, listCredentialFileMeta }))
vi.mock('../../src/db/session-checkpoints.js', () => ({
  advanceConsumedEventId: vi.fn(),
  getOrCreateSessionCheckpoint: vi.fn(() => ({ last_consumed_event_id: 0 })),
}))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(() => ({ id: 'repo1_1', repo_id: 'repo1', title: 'T', agent_ids: [] })),
}))

import {
  advanceConsumedEventId,
  getOrCreateSessionCheckpoint,
} from '../../src/db/session-checkpoints'
import { getTask } from '../../src/db/tasks'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents, type EventBatch } from '../../src/services/event-consumer'
import type { FirstPromptContext } from '../../src/services/event-first-prompt'
import { taskRoot } from '../../src/services/task-paths'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const SELF = 'self-agent'
const NOW = 1_700_000_000_000
const TASK_DIR = taskRoot('repo1_1')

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
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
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
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('运行中提及含文件的 credential 时注入文件路径而不泄露内容', async () => {
    ;(getCredential as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'vertex',
      name: 'Vertex 服务账号',
      description: '',
      instructions: '使用服务账号文件',
      env_text: '',
      created_at: NOW,
      updated_at: NOW,
    })
    ;(listCredentialFileMeta as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: 1,
        credential_id: 'vertex',
        name: 'service-account.json',
        content_encoding: 'utf8',
        size_bytes: 42,
        created_at: NOW,
        updated_at: NOW,
      },
    ])
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          author_id: 'boss',
          content: '使用 [Vertex](mention://credential/vertex) 验证。',
        }),
      ),
    )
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

    expect(batches[0].text).toContain(
      `<file name="service-account.json" path="${TASK_DIR}/credentials/vertex/service-account.json"/>`,
    )
    expect(batches[0].text).toContain('直接读取上述文件路径')
    expect(batches[0].text).not.toContain('super-secret-file-content')
  })

  it('文件元数据读取失败时仍投递运行中的 credential mention', async () => {
    ;(getCredential as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'vertex',
      name: 'Vertex 服务账号',
      description: '',
      instructions: '',
      env_text: '',
      created_at: NOW,
      updated_at: NOW,
    })
    ;(listCredentialFileMeta as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('database unavailable')
    })
    tq.push(
      H(
        makeEvent({
          type: 'comment',
          id: 1,
          author_id: 'boss',
          content: '使用 [Vertex](mention://credential/vertex) 验证。',
        }),
      ),
    )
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

    expect(batches[0].text).toContain('<credential id="vertex"')
    expect(batches[0].text).not.toContain('<files>')
  })

  it('isResume=true 跳过 buildFirstPrompt', async () => {
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'boss' })))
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

  it('中心 history 的 self-authored Event 也进入 accepted prompt', async () => {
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
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('不 commit 不推进水位', async () => {
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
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
    expect(advanceConsumedEventId).not.toHaveBeenCalled()

    batches[0].commit()
    expect(advanceConsumedEventId).toHaveBeenCalledWith(expect.anything(), 's1', 1)
  })

  it('批量 drainAll 合并为一条', async () => {
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'm1', author_id: 'u1' })))
    tq.push(H(makeEvent({ type: 'comment', id: 2, content: 'm2', author_id: 'u1' })))
    tq.push(H(makeEvent({ type: 'comment', id: 3, content: 'm3', author_id: 'u1' })))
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
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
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

  it('commit durable write failure propagates', async () => {
    const mockUpdate = advanceConsumedEventId as ReturnType<typeof vi.fn>
    mockUpdate.mockImplementationOnce(() => {
      throw new Error('DB write failed')
    })

    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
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

    expect(() => batches[0].commit()).toThrow('DB write failed')
  })

  it('多次 commit 只写一次', async () => {
    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'hello', author_id: 'u1' })))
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
    expect(advanceConsumedEventId).toHaveBeenCalledTimes(1)
  })

  it('id 去重：同 event.id 只消费一次', async () => {
    // snapshot with lastConsumed=1
    vi.mocked(getOrCreateSessionCheckpoint).mockReturnValue({ last_consumed_event_id: 1 } as never)

    tq.push(H(makeEvent({ type: 'comment', id: 1, content: 'dup', author_id: 'u1' }))) // <= lastConsumed
    tq.push(H(makeEvent({ type: 'comment', id: 2, content: 'new', author_id: 'u1' })))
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

  // ========================================================================
  // isSoleAgent 实时获取（单Agent → 多Agent）
  // 锁住"isSoleAgent 在 while 循环内实时 getTask"而非"generator 入口缓存"
  // ========================================================================
  it('单 Agent 任务：isSoleAgent=true → mention-targets 含 (你)', async () => {
    ;(getTask as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      title: 'T',
      agent_ids: ['agent-a'],
    })
    // 重置 getOrCreateSessionCheckpoint 到 0（避免其他测试的 mock 泄漏导致事件被过滤）
    ;(getOrCreateSessionCheckpoint as ReturnType<typeof vi.fn>).mockReturnValue({
      last_consumed_event_id: 0,
    })

    const q = new TurnQueue<QueuedTaskEvent>()
    q.push(H(makeEvent({ type: 'comment', id: 100, content: '分析一下', author_id: 'boss' })))
    q.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's-sole',
        agentId: 'agent-a',
        turnQueue: q,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toHaveLength(1)
    expect(batches[0].text).toContain('<mention-targets>agent-a(你)</mention-targets>')
    expect(batches[0].text).not.toContain('未 @ 任何人')
    batches[0].commit()
  })

  it('多 Agent 任务：isSoleAgent=false → mention-targets 含"未 @ 任何人"', async () => {
    ;(getTask as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      title: 'T',
      agent_ids: ['agent-a', 'agent-b'],
    })
    ;(getOrCreateSessionCheckpoint as ReturnType<typeof vi.fn>).mockReturnValue({
      last_consumed_event_id: 0,
    })

    const q = new TurnQueue<QueuedTaskEvent>()
    q.push(H(makeEvent({ type: 'comment', id: 200, content: '分析一下', author_id: 'boss' })))
    q.close()

    const batches = await takeN(
      consumeEvents({
        sessionId: 's-multi',
        agentId: 'agent-a',
        turnQueue: q,
        firstPromptContext: makeCtx(),
      }),
      1,
    )

    expect(batches).toHaveLength(1)
    expect(batches[0].text).toContain('<mention-targets>未 @ 任何人</mention-targets>')
    expect(batches[0].text).not.toContain('agent-a(你)')
    batches[0].commit()
  })
})
