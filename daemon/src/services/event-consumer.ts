/**
 * EventConsumer — TaskEvent → SDKUserMessage 转换层
 *
 * 包装 TurnQueue<TaskEvent>，产出 SDK query() 能消费的 SDKUserMessage。
 *
 * 核心逻辑（批量消费 + 过滤 + 更新消费点）：
 *
 *   while (true):
 *     1. drainAll() 批量取走队列所有事件（阻塞等至少一条）
 *     2. 过滤掉 author=self 的事件（防回声死循环）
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
import { getDatabase } from '../db/database'
import { updateConsumedEventId } from '../db/sessions'
import type { TaskEvent } from '../schemas/task-events'
import type { TurnQueue } from '../session/turn-queue'
import { buildFirstPrompt, type FirstPromptContext, formatBatch } from './event-formatter'

/** 判断事件是否由当前 Agent 自己发出（用于回声过滤）。
 *
 * 规则：
 * 1. author_task_id 为空（历史事件 / human / system）→ 不过滤，让 agent 看到完整上下文
 * 2. author_task_id 非空 → 仅在 author 匹配 + author_task_id 匹配当前 task 时过滤
 *    即：只过滤 agent 在同一 task 的当前 session 中自己产出的事件，防止回声死循环。
 *    跨 task 的事件（例：agent 在 task B 的 session 中给 task A 发评论）不过滤。
 */
function isSelfAuthored(event: TaskEvent, agentId: string, taskId: string): boolean {
  if (event.author_type !== 'agent' || event.author_id !== agentId) return false
  // 历史事件（无 author_task_id）不过滤，保留完整上下文
  if (!event.author_task_id) return false
  // 仅在当前 task 上下文中产出的事件才过滤
  return event.author_task_id === taskId
}

/** 把字符串包装成 SDKUserMessage */
function coercePrompt(prompt: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: prompt },
    parent_tool_use_id: null,
  } as unknown as SDKUserMessage
}

export interface ConsumeEventsOptions {
  sessionId: string
  agentId: string
  turnQueue: TurnQueue<TaskEvent>
  /** Task / Agent / Repo 上下文，用于 buildFirstPrompt */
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
  const taskId = firstPromptContext.task.id
  let hasDeliveredFirst = false

  while (true) {
    // 1. 批量取走所有事件（阻塞等至少一条）
    const batch = await turnQueue.drainAll()
    if (batch.length === 0) return // 队列已关闭

    // 2. 过滤 author=self（防回声死循环）
    const filtered = batch.filter((e) => !isSelfAuthored(e, agentId, taskId))

    // 3. 更新消费点（传给 SDK 前；用 batch 最后一条的 event.id）
    const lastEventId = batch[batch.length - 1].id
    try {
      updateConsumedEventId(getDatabase(), sessionId, lastEventId)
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
    if (!hasDeliveredFirst) {
      hasDeliveredFirst = true
      prompt = buildFirstPrompt(filtered, agentId, firstPromptContext)
    } else {
      prompt = formatBatch(filtered, agentId)
    }

    // 6. 标记 turn 开始（过滤后 + yield 前，确保只有真正传给 SDK 时才标记 turn-running）
    onTurnStart?.()

    // 7. 传给 SDK
    yield coercePrompt(prompt)
  }
}
