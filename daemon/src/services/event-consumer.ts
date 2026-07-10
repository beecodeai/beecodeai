/**
 * EventConsumer — QueuedTaskEvent → SDKUserMessage 转换层
 *
 * 包装 TurnQueue<QueuedTaskEvent>，产出 SDK query() 能消费的 SDKUserMessage。
 *
 * 核心逻辑（批量消费 + 过滤 + 更新消费点）：
 *
 *   while (true):
 *     1. drainAll() 批量取走队列所有事件（阻塞等至少一条）
 *     2. 过滤掉实时回声（shouldFilterSelfEcho，history 源永不过滤）
 *     3. 更新 session.last_consumed_event_id（传给 SDK 前的那一刻）
 *        - 用 batch 最后一条的 event.id（最大值）
 *        - 包括被过滤的事件也"已消费"，避免恢复时重复拉取
 *     4. 如果全部被过滤 → continue（不 yield，继续等下一批）
 *     5. 合并成一条提示词（首批用 buildFirstPrompt，后续用 formatBatch）
 *     6. yield SDKUserMessage 给 SDK
 *
 * 为什么在"传给 SDK 前"更新消费点（而不是入队时 / SDK 执行完后）：
 *  - 入队 ≠ 消费：队列里的消息还没到 SDK
 *  - SDK 执行完太迟：执行一个 turn 可能几分钟，期间崩溃就丢消费点
 *  - 传给 SDK 前 = 消息即将被 SDK 消费，SDK 是可靠的接收方
 *
 * 为什么批量合并：
 *  - SDK 处理一个 turn 期间可能堆积多个事件
 *  - 合并成一条提示词让 Agent 一次处理完，避免逐条浪费 token 和上下文
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { getDataSource } from '../db/data-sources'
import { getDatabase } from '../db/database'
import { getLastConsumedEventId, updateConsumedEventId } from '../db/sessions'
import type { TaskEvent } from '../schemas/task-events'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { extractMentionedDataSourceIds } from '../utils/markdown-mentions'
import { type DataSourceContextMap, formatDataSourceContext } from './event-data-source-context'
import { buildFirstPrompt, type FirstPromptContext } from './event-first-prompt'
import { formatBatch } from './event-formatter'

/**
 * 判断是否应该过滤掉自己发出的回声（防死循环）。
 *
 * 区分两条投递路径：
 * - history（DB 历史回放）→ 永不过滤（agent 需要看到自己的历史上下文）
 * - live（实时 push）→ 走三层规则防回声：
 *   1. author_task_id 为空（null/undefined）→ 不过滤（历史数据/human/system 事件）
 *   2. author_task_id === event.task_id → 过滤（同 Task 实时回声）
 *   3. author_task_id !== event.task_id → 不过滤（跨 Task 操作）
 */
function shouldFilterSelfEcho(q: QueuedTaskEvent, agentId: string): boolean {
  // 历史回放不是回声，永不过滤
  if (q.source === 'history') return false
  // 实时路径：三层规则防回声死循环
  if (q.event.author_type !== 'agent' || q.event.author_id !== agentId) return false
  if (!q.event.author_task_id) return false
  return q.event.author_task_id === q.event.task_id
}

/** 把字符串包装成 SDKUserMessage */
function coercePrompt(prompt: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: prompt },
    parent_tool_use_id: null,
  } as unknown as SDKUserMessage
}

/**
 * 从一批事件中提取所有 data-source mention，构建 DataSourceContextMap。
 * 每个 data source 的节点只生成一次（去重）。
 */
function buildDataSourceContextMap(events: TaskEvent[], taskId: string): DataSourceContextMap {
  const db = getDatabase()
  const dsIds = new Set<string>()
  for (const event of events) {
    const content = (event as { content?: string }).content
    if (content) {
      for (const id of extractMentionedDataSourceIds(content)) {
        dsIds.add(id)
      }
    }
  }
  const map: DataSourceContextMap = {}
  for (const id of dsIds) {
    const ds = getDataSource(db, id)
    if (ds) {
      map[id] = formatDataSourceContext({
        id: ds.id,
        name: ds.name,
        instructions: ds.instructions,
        env_text: ds.env_text,
        taskId,
      })
    }
  }
  return map
}

export interface ConsumeEventsOptions {
  sessionId: string
  agentId: string
  turnQueue: TurnQueue<QueuedTaskEvent>
  /** Task 上下文，用于 buildFirstPrompt */
  firstPromptContext: FirstPromptContext
  /**
   * 即将 yield 给 SDK 前调用，让上层标记 turn 开始。
   *
   * 触发时机：消费点已更新 + 提示词已生成 + 马上要传给 SDK 的那一刻。
   * 用途：把 LongLivedSession.status / SessionEntry.status 切换到 'turn-running'，
   *      让 interrupt()、subscribe-response 等能正确反映 turn 状态。
   */
  onTurnStart?: () => void
}

/**
 * 消费 TurnQueue<TaskEvent>，产出 SDKUserMessage。
 *
 * 用法：作为 SDK query() 的 prompt 参数：
 *   query({ prompt: consumeEvents(opts), options })
 */
export async function* consumeEvents(opts: ConsumeEventsOptions): AsyncGenerator<SDKUserMessage> {
  const { sessionId, agentId, turnQueue, firstPromptContext, onTurnStart } = opts
  // 恢复 session：SDK resume 已恢复完整对话历史，跳过 buildFirstPrompt（避免重复输出 header）
  let hasDeliveredFirst = firstPromptContext?.isResume ?? false
  // 消费水位（id 去重安全网）：初始从 DB 读（新建 session = 0；恢复 = 上次消费点，
  // 与 doOpen 的 listTaskEvents 起点一致）。处理 listTaskEvents 历史快照与
  // pushEventToActiveSessions 实时投递在极端并发下拉到同一事件的情况 —— 只处理
  // id > lastConsumed 的事件。
  let lastConsumed = getLastConsumedEventId(getDatabase(), sessionId)

  while (true) {
    // 1. 批量取走所有事件（阻塞等至少一条）
    const batch = await turnQueue.drainAll()
    if (batch.length === 0) return // 队列已关闭

    // 2. 过滤 + 去重：回声过滤；event.id <= lastConsumed 视为已消费
    //    （同 batch 内重复 id 也会被去掉，因为处理时 lastConsumed 已推进）
    const filtered: TaskEvent[] = []
    for (const item of batch) {
      if (shouldFilterSelfEcho(item, agentId)) continue
      if (item.event.id <= lastConsumed) continue
      lastConsumed = item.event.id
      filtered.push(item.event)
    }

    // 3. 水位推进到 batch 末尾 event.id（含被过滤的 self/重复事件，避免恢复时重复拉取）
    lastConsumed = Math.max(lastConsumed, batch[batch.length - 1].event.id)
    try {
      updateConsumedEventId(getDatabase(), sessionId, lastConsumed)
    } catch (e) {
      console.error(
        `[event-consumer] Failed to update consumed event id for session ${sessionId}:`,
        e,
      )
    }

    // 4. 全部被过滤 → 不 yield，继续等下一批（状态保持 idle）
    if (filtered.length === 0) continue

    // 5. 生成提示词（首批 / 后续）
    let prompt: string
    const taskId = firstPromptContext.task.id
    const dsContexts = buildDataSourceContextMap(filtered, taskId)
    if (!hasDeliveredFirst) {
      hasDeliveredFirst = true
      prompt = buildFirstPrompt(filtered, agentId, firstPromptContext, dsContexts)
    } else {
      prompt = formatBatch(filtered, agentId, dsContexts)
    }

    // 6. 标记 turn 开始（过滤后 + yield 前，确保只有真正传给 SDK 时才标记 turn-running）
    onTurnStart?.()

    // 7. 传给 SDK
    yield coercePrompt(prompt)
  }
}
