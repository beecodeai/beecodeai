/**
 * services/event-consumer.ts 单元测试
 *
 * consumeEvents 是 QueuedTaskEvent → SDKUserMessage 的转换层，包装 TurnQueue：
 *  - 首批触发 buildFirstPrompt（任务 header + 事件）
 *  - 恢复 session（isResume）跳过 buildFirstPrompt，直接 formatBatch
 *  - 批量 drainAll 合并 / shouldFilterSelfEcho 过滤（区分 live/history）
 *  - 消费点更新 / close 退出
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// mock db（consumeEvents 用 getDatabase 拿 db 句柄传给 updateConsumedEventId）
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { updateConsumedEventId } from '../../src/db/sessions'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents } from '../../src/services/event-consumer'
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
  return {
    task: { id: 'repo1_1', title: 'T' },
    isResume: false,
    ...overrides,
  }
}

/** 包装 TaskEvent 为 QueuedTaskEvent（live = 实时 push） */
function L(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'live' }
}
/** 包装 TaskEvent 为 QueuedTaskEvent（history = DB 历史回放） */
function H(event: TaskEvent): QueuedTaskEvent {
  return { event, source: 'history' }
}

/** 从 async generator 拉取 n 条 yield，期间允许通过 push 推事件 */
async function takeN(
  iter: AsyncGenerator<SDKUserMessage>,
  n: number,
  onFirstYield?: () => void,
): Promise<SDKUserMessage[]> {
  const out: SDKUserMessage[] = []
  for (let i = 0; i < n; i++) {
    const r = await iter.next()
    if (r.done) break
    out.push(r.value)
    if (out.length === 1 && onFirstYield) onFirstYield()
  }
  return out
}

/** 从消息里取出 prompt 字符串 */
function promptOf(m: SDKUserMessage): string {
  const content = (m.message as { content: unknown }).content
  return typeof content === 'string' ? content : ''
}

/** 断言消费点被更新到指定 eventId */
function expectConsumed(eventId: number) {
  expect(updateConsumedEventId).toHaveBeenCalledWith(
    expect.objectContaining({ __mock: true }),
    's1',
    eventId,
  )
}

function setup(opts?: { onTurnStart?: () => void; isResume?: boolean }) {
  const q = new TurnQueue<QueuedTaskEvent>()
  const ctx = makeCtx({ isResume: opts?.isResume ?? false })
  const iter = consumeEvents({
    sessionId: 's1',
    agentId: SELF,
    turnQueue: q,
    firstPromptContext: ctx,
    onTurnStart: opts?.onTurnStart,
  })
  return { q, ctx, iter }
}

describe('consumeEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('首批事件触发 buildFirstPrompt（含任务 header，不含分配标签）', async () => {
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 1, type: 'agents_updated', add: [SELF], remove: [] })))
    q.push(L(makeEvent({ id: 2, type: 'comment', author_type: 'human', content: 'hi' })))

    const msgs = await takeN(iter, 1)
    q.close()

    expect(msgs).toHaveLength(1)
    const text = promptOf(msgs[0])
    expect(text).toContain('## 当前任务')
    expect(text).toContain('repo1_1') // task id
    expect(text).toContain('<boss-comment')
    expect(text).toContain('hi')
    // 不含分配标签
    expect(text).not.toContain('你已被分配到此任务')
    expect(text).not.toContain('中途加入')
    // 首批含当前阶段 + 阶段规则引用行（ctx 缺字段 → 默认普通任务 discussing）
    expect(text).toContain('**当前阶段**: discussing（讨论）')
    expect(text).toContain('**阶段规则**: 按系统提示词的讨论阶段规则执行。')
  })

  it('首批事件不含 agents_updated → 仍输出 header（不含分配标签）', async () => {
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 1, type: 'task_created', new_title: 'x', repo_id: 'r' })))

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    expect(text).toContain('## 当前任务')
    expect(text).toContain('**任务 ID**: repo1_1')
    expect(text).not.toContain('你已被分配')
    expect(text).not.toContain('中途加入')
  })

  it('后续批次走 formatBatch（无 header）', async () => {
    const { q, iter } = setup()
    // 首批
    q.push(L(makeEvent({ id: 1, type: 'agents_updated', add: [SELF], remove: [] })))
    const first = await takeN(iter, 1)
    expect(promptOf(first[0])).toContain('## 当前任务')

    // 第二批：push 触发 drainAll
    q.push(L(makeEvent({ id: 2, type: 'comment', author_type: 'human', content: 'next' })))
    const second = await takeN(iter, 1)
    q.close()

    const text2 = promptOf(second[0])
    expect(text2).not.toContain('## 当前任务')
    expect(text2).toContain('<boss-comment')
    expect(text2).toContain('next')
  })

  it('手动 trigger 复用 session 的后续批次不加首批阶段 header（已知边界）', async () => {
    const { q, iter } = setup()
    // 首批：agents_updated 建立 session
    q.push(L(makeEvent({ id: 1, type: 'agents_updated', add: [SELF], remove: [] })))
    await takeN(iter, 1)

    // 第二批：task_triggered（手动触发复用 session）
    q.push(L(makeEvent({ id: 2, type: 'task_triggered', author_type: 'system' })))
    const second = await takeN(iter, 1)
    q.close()

    const text = promptOf(second[0])
    expect(text).toContain('<task-triggered')
    // 后续批次不加首批 header（已知边界：手动 trigger 复用 session 不重新投递阶段指引）
    expect(text).not.toContain('## 当前任务')
    expect(text).not.toContain('当前阶段')
  })

  it('isResume=true 跳过 buildFirstPrompt，首批直接走 formatBatch', async () => {
    const { q, iter } = setup({ isResume: true })
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'resume-event' })))

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    // 无 header，直接是事件内容
    expect(text).not.toContain('## 当前任务')
    expect(text).not.toContain('## 说明')
    // resume 不输出阶段 header（SDK 已恢复完整历史，agent 知道自己状态）
    expect(text).not.toContain('当前阶段')
    expect(text).toContain('<boss-comment')
    expect(text).toContain('resume-event')
  })

  it('isResume=true 后续批次仍然走 formatBatch', async () => {
    const { q, iter } = setup({ isResume: true })
    // 第一批
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'first' })))
    const m1 = await takeN(iter, 1)
    expect(promptOf(m1[0])).not.toContain('## 当前任务')

    // 第二批
    q.push(L(makeEvent({ id: 2, type: 'comment', author_type: 'human', content: 'second' })))
    const m2 = await takeN(iter, 1)
    q.close()
    expect(promptOf(m2[0])).not.toContain('## 当前任务')
    expect(promptOf(m2[0])).toContain('second')
  })

  it('批量 drainAll 合并：3 个事件 → 1 条消息', async () => {
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'a' })))
    q.push(L(makeEvent({ id: 2, type: 'comment', author_type: 'human', content: 'b' })))
    q.push(L(makeEvent({ id: 3, type: 'comment', author_type: 'human', content: 'c' })))

    const msgs = await takeN(iter, 1)
    // 让 generator 回到 drainAll 等待再 close，否则 vitest 报 unhandled
    q.close()
    await iter.next().catch(() => {})

    expect(msgs).toHaveLength(1)
    const text = promptOf(msgs[0])
    expect(text).toContain('<boss-comment')
    expect(text).toContain('a')
    expect(text).toContain('b')
    expect(text).toContain('c')
  })

  // ═══════ 以下为 shouldFilterSelfEcho 测试 ═══════

  it('live 源：author=self 同 Task → 过滤（防回声死循环）', async () => {
    const { q, iter } = setup()
    // 自己的评论（live + 同 Task）+ Boss 的评论
    q.push(
      L(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1', // === event.task_id → 过滤
          content: 'me',
        }),
      ),
    )
    q.push(
      L(
        makeEvent({
          id: 2,
          type: 'comment',
          author_type: 'human',
          author_id: null,
          content: 'boss',
        }),
      ),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    // self-comment 内容 'me' 被过滤（不含 CDATA[me]），只保留 boss 的评论
    expect(text).not.toContain('CDATA[me]')
    expect(text).toContain('CDATA[boss]')
  })

  it('history 源：author=self 同 Task → 不过滤（恢复上下文）⭐ 金标准1', async () => {
    const { q, iter } = setup()
    // 自己的评论（history + 同 Task）— 模拟 reopen 加载历史
    q.push(
      H(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1', // === event.task_id，但 history 源不检查
          content: 'my-past-work',
        }),
      ),
    )
    q.push(
      L(
        makeEvent({
          id: 2,
          type: 'comment',
          author_type: 'human',
          author_id: null,
          content: 'boss',
        }),
      ),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    // history 源自己的事件不被过滤，保留在输出中
    expect(text).toContain('CDATA[my-past-work]')
    expect(text).toContain('CDATA[boss]')
  })

  it('history 源：全部是自己的事件 → 不跳过，正常 yield ⭐ 金标准1b', async () => {
    const { q, iter } = setup()
    q.push(
      H(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1',
          content: 'my-only-event',
        }),
      ),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    expect(msgs).toHaveLength(1)
    const text = promptOf(msgs[0])
    expect(text).toContain('CDATA[my-only-event]')
  })

  it('live 源：全部 author=self 同 Task → 不 yield，继续等下一批 ⭐ 金标准2', async () => {
    const { q, iter } = setup()
    q.push(
      L(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1', // 同 Task → 过滤
          content: 'a',
        }),
      ),
    )
    q.push(
      L(
        makeEvent({
          id: 2,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1', // 同 Task → 过滤
          content: 'b',
        }),
      ),
    )

    // 启动 generator：drainAll 拿到事件后过滤 → 更新消费点 → continue 又回到 drainAll 阻塞
    const pending = iter.next()
    let yielded = false
    pending.then(() => {
      yielded = true
    })
    await new Promise((r) => setTimeout(r, 30))

    // 此时 generator 已处理完这批 self 事件，但没 yield（pending 还没 resolve）
    expect(yielded).toBe(false)
    expectConsumed(2)

    // 推一个非 self 事件 → 应该 yield
    q.push(
      L(
        makeEvent({
          id: 3,
          type: 'comment',
          author_type: 'human',
          author_id: null,
          content: 'real',
        }),
      ),
    )
    const r1 = await pending
    q.close()
    const text = promptOf(r1.value as SDKUserMessage)
    // 只含第 3 条
    expect(text).toContain('real')
    expect(text).not.toMatch(/\ba\b/)
    expect(text).not.toMatch(/\bb\b/)
  })

  it('live 源：author=self 但 author_task_id=null → 不过滤（历史数据兼容）', async () => {
    const { q, iter } = setup()
    q.push(
      L(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: null, // 历史数据 → 不过滤
          content: 'self-but-no-task-id',
        }),
      ),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    expect(text).toContain('CDATA[self-but-no-task-id]')
  })

  it('live 源：author=self 但 author_task_id 不同（跨 Task）→ 不过滤 ⭐ 金标准3', async () => {
    const { q, iter } = setup()
    q.push(
      L(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'other_task_999', // 不同 Task → 不过滤
          content: 'self-cross-task',
        }),
      ),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    expect(text).toContain('CDATA[self-cross-task]')
  })

  // ═══════ 消费点 / 去重 / 边界 ═══════

  it('消费点更新：yield 后 lastConsumedEventId = batch 末尾 event.id', async () => {
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 10, type: 'comment', author_type: 'human', content: 'x' })))
    q.push(L(makeEvent({ id: 11, type: 'comment', author_type: 'human', content: 'y' })))
    await takeN(iter, 1)
    q.close()
    expectConsumed(11)
  })

  it('消费点更新包含被过滤的事件（live self 事件也算已消费）⭐ 金标准4', async () => {
    const { q, iter } = setup()
    // Boss 评论 + 自己评论（live + 同 Task，id 更大）→ 应记录最大 event.id（含被过滤的）
    q.push(
      L(
        makeEvent({
          id: 5,
          type: 'comment',
          author_type: 'human',
          author_id: null,
          content: 'boss',
        }),
      ),
    )
    q.push(
      L(
        makeEvent({
          id: 99,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1',
          content: 'me',
        }),
      ),
    )
    await takeN(iter, 1)
    q.close()
    expectConsumed(99) // 即使被过滤，仍按 batch 末尾 event.id 标记
  })

  it('updateConsumedEventId 抛错时不阻塞 yield（容错）', async () => {
    vi.mocked(updateConsumedEventId).mockImplementationOnce(() => {
      throw new Error('db locked')
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'ok' })))
    const msgs = await takeN(iter, 1)
    q.close()
    errSpy.mockRestore()

    expect(msgs).toHaveLength(1)
    expect(promptOf(msgs[0])).toContain('ok')
  })

  it('close 后 drainAll 返回 [] → generator 退出', async () => {
    const { q, iter } = setup()
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'x' })))
    await takeN(iter, 1)
    q.close()

    // drainAll 返回 [] → generator return
    const r = await iter.next()
    expect(r.done).toBe(true)
  })

  it('首批就被 close 之前没事件 → 直接退出', async () => {
    const { q, iter } = setup()
    q.close()
    const r = await iter.next()
    expect(r.done).toBe(true)
    expect(updateConsumedEventId).not.toHaveBeenCalled()
  })

  it('onTurnStart 在每次 yield 前调用', async () => {
    const onTurnStart = vi.fn()
    const { q, iter } = setup({ onTurnStart })
    q.push(L(makeEvent({ id: 1, type: 'comment', author_type: 'human', content: 'a' })))
    await takeN(iter, 1)
    expect(onTurnStart).toHaveBeenCalledTimes(1)

    q.push(L(makeEvent({ id: 2, type: 'comment', author_type: 'human', content: 'b' })))
    await takeN(iter, 1)
    q.close()
    expect(onTurnStart).toHaveBeenCalledTimes(2)
  })

  it('全过滤批次不触发 onTurnStart', async () => {
    const onTurnStart = vi.fn()
    const { q, iter } = setup({ onTurnStart })
    q.push(
      L(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1', // 同 Task → 过滤
          content: 'me',
        }),
      ),
    )
    void iter.next()
    await new Promise((r) => setTimeout(r, 30))
    q.close()
    expect(onTurnStart).not.toHaveBeenCalled()
  })

  it('id 去重安全网：同 event.id 事件只消费一次（listTaskEvents 历史快照与 enqueue 实时投递重叠）', async () => {
    const { q, iter } = setup()
    // 同一事件 id=5 被 push 两次（一次 history，一次 live）：模拟历史快照 + 实时投递重叠
    q.push(
      H(makeEvent({ id: 5, type: 'comment', author_type: 'human', content: 'unique-dup-token' })),
    )
    q.push(
      L(makeEvent({ id: 5, type: 'comment', author_type: 'human', content: 'unique-dup-token' })),
    )

    const msgs = await takeN(iter, 1)
    q.close()

    expect(msgs).toHaveLength(1)
    const text = promptOf(msgs[0])
    expect((text.match(/unique-dup-token/g) ?? []).length).toBe(1)
  })

  it('id 去重：跨批次重复 event.id 也只消费一次', async () => {
    const { q, iter } = setup()
    // 首批：id=5
    q.push(L(makeEvent({ id: 5, type: 'comment', author_type: 'human', content: 'first' })))
    const first = await takeN(iter, 1)
    expect(promptOf(first[0])).toContain('first')

    // 第二批：id=5（重复，应被去重跳过）+ id=6（新，应消费）
    q.push(L(makeEvent({ id: 5, type: 'comment', author_type: 'human', content: 'first' })))
    q.push(L(makeEvent({ id: 6, type: 'comment', author_type: 'human', content: 'second' })))
    const second = await takeN(iter, 1)
    q.close()

    const text2 = promptOf(second[0])
    expect(text2).not.toContain('first')
    expect(text2).toContain('second')
  })

  it('混合批：history 自己事件保留 + live 自己事件过滤（同 batch）', async () => {
    const { q, iter } = setup()
    // 模拟 reopen 加载历史（history 源）后立即收到实时回声（live 源）
    q.push(
      H(
        makeEvent({
          id: 1,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1',
          content: 'my-history',
        }),
      ),
    )
    q.push(
      L(
        makeEvent({
          id: 2,
          type: 'comment',
          author_type: 'agent',
          author_id: SELF,
          author_task_id: 'repo1_1',
          content: 'my-live-echo',
        }),
      ),
    )
    q.push(L(makeEvent({ id: 3, type: 'comment', author_type: 'human', content: 'boss-msg' })))

    const msgs = await takeN(iter, 1)
    q.close()

    const text = promptOf(msgs[0])
    // history 自己事件保留
    expect(text).toContain('CDATA[my-history]')
    // live 自己事件过滤
    expect(text).not.toContain('CDATA[my-live-echo]')
    // boss 消息保留
    expect(text).toContain('CDATA[boss-msg]')
  })
})
