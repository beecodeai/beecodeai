/**
 * EventConsumer — QueuedTaskEvent → EventBatch 转换层
 *
 * 包装 TurnQueue<QueuedTaskEvent>，产出 EventBatch（含文本 + 延迟 commit）。
 *
 * 核心逻辑（批量消费 + 延迟水位提交）：
 *
 *   while (true):
 *     1. drainAll() 批量取走队列所有事件（阻塞等至少一条）
 *     2. 按 durable checkpoint 去重
 *     3. 过滤 live self-echo；若整批均被过滤则直接提交水位并继续
 *     4. 合并成一条提示词（首批用 buildFirstPrompt，后续用 formatBatch）
 *     5. yield EventBatch { text, commit() } — prompt batch 只在 accepted 后提交
 *
 * 为什么水位延迟 commit：
 *  - 旧模型：yield 前 commit → SDK 可靠消费
 *  - 新模型：prompt() 可能返回 dropped/failed → 未 accept 就 commit 会丢消息
 *  - 有 prompt 的 batch 只在 prompt() 返回 accepted disposition 后调用
 *  - 无 prompt 的 self-echo batch 已作最终消费决定，立即提交 durable checkpoint
 */

import { getDatabase } from '../db/database'
import { advanceConsumedEventId, getOrCreateSessionCheckpoint } from '../db/session-checkpoints'
import type { TaskEvent } from '../schemas/task-events'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { buildFirstPrompt, type FirstPromptContext } from './event-first-prompt'
import { type AttachmentDelivery, formatBatch } from './event-formatter'
import type { OpeningHistoryOmission } from './opening-history-selector'

/** 合成输入来源（非 Task Event）。永不推进 Task Event 水位，session-local best-effort。 */
export type SyntheticInputSource =
  | 'reply-reminder'
  | 'background-command-continuation'
  | 'session-notice'

/** consumeEvents 产出的一批事件 */
export interface EventBatch {
  /** 格式化后的提示词文本 */
  text: string
  /** 本批次最大 event ID（含被过滤的事件） */
  maxEventId: number
  /**
   * 输入标识（命名空间化）：含真实事件时 `evt:<maxEventId>`（全局单调、可对账）；
   * 仅合成 prompt（无 event id）时 `syn:<n>`。消费回执按它配对。
   */
  inputId: string
  /** 本批包含的合成输入来源（无合成项时为空数组）。 */
  syntheticSources: readonly SyntheticInputSource[]
  /**
   * 提交水位：只在收到该 `inputId` 的消费回执后调用。
   * 调用后 advanceConsumedEventId 推进本地 durable checkpoint。
   */
  commit(): void
}

export interface ConsumeEventsOptions {
  sessionId: number
  agentId: number
  turnQueue: TurnQueue<QueuedTaskEvent>
  firstPromptContext: FirstPromptContext
  onCommitted?(maxEventId: number): void
}

/** 是否为本 Agent 在本任务内自己发的任务事件。self-echo 过滤与回复屏障共用同一谓词。 */
export function isSelfAuthoredEvent(event: TaskEvent, agentId: number): boolean {
  return (
    event.authorType === 'agent' &&
    event.authorId === agentId &&
    event.authorTaskId !== null &&
    event.authorTaskId === event.taskId
  )
}

/** 任务终态控制事件：不进入 prompt，也不触发回复屏障。 */
export function isControlEvent(event: TaskEvent): boolean {
  return event.type === 'task_closed' || event.type === 'task_reopened'
}

function shouldFilterSelfEcho(
  item: Extract<QueuedTaskEvent, { kind: 'task-event' }>,
  agentId: number,
): boolean {
  if (item.source !== 'live') return false
  return isSelfAuthoredEvent(item.event, agentId)
}

/**
 * 消费 TurnQueue<TaskEvent>，产出 EventBatch（含延迟 commit）。
 *
 * 调用方：prompt driver 循环 → 逐批调 session.prompt()
 * → accepted → batch.commit()（推进水位）
 * → dropped/failed → 不 commit（消息可在 resume 后重新读到）
 */
export async function* consumeEvents(opts: ConsumeEventsOptions): AsyncGenerator<EventBatch> {
  const { sessionId, agentId, turnQueue, firstPromptContext, onCommitted } = opts
  let hasDeliveredFirst = firstPromptContext?.isResume ?? false
  let lastConsumed = getOrCreateSessionCheckpoint(getDatabase(), sessionId).lastConsumedEventId
  let syntheticInputCounter = 0

  while (true) {
    const batch = await turnQueue.drainAll()
    if (batch.length === 0) return

    // readUnread 屏障可能在本批入队后、本批处理前推进了 durable checkpoint；
    // 重读一次并取较大值，跳过已读事件，避免同一事件二次投递。
    lastConsumed = Math.max(
      lastConsumed,
      getOrCreateSessionCheckpoint(getDatabase(), sessionId).lastConsumedEventId,
    )

    const isSoleAgent = firstPromptContext.task.agentIds?.length === 1

    // 保存批量处理前的水位，供 commit 判断是否推进
    const previousLastConsumed = lastConsumed

    // 分离合成 prompt 和真实事件
    const syntheticTexts: string[] = []
    const syntheticSources: SyntheticInputSource[] = []
    const realItems: Extract<QueuedTaskEvent, { kind: 'task-event' }>[] = []
    for (const item of batch) {
      if (item.kind === 'synthetic-prompt') {
        syntheticTexts.push(item.text)
        syntheticSources.push(item.source)
      } else {
        realItems.push(item)
      }
    }

    // 过滤 + 去重（仅真实事件）
    const filtered: TaskEvent[] = []
    const attachmentPaths: Record<string, AttachmentDelivery> = {}
    const openingHistoryOmissions: OpeningHistoryOmission[] = []
    for (const item of realItems) {
      if (item.event.id <= lastConsumed) continue
      lastConsumed = item.event.id
      Object.assign(attachmentPaths, item.attachmentPaths)
      if (item.openingHistoryOmissions)
        openingHistoryOmissions.push(...item.openingHistoryOmissions)
      if (shouldFilterSelfEcho(item, agentId)) continue
      if (isControlEvent(item.event)) continue
      filtered.push(item.event)
    }

    // maxEventId 覆盖 batch 中所有真实事件
    // synthetic prompt 不参与水位计算（id 为 0 不影响 Math.max）
    const maxEventId =
      realItems.length > 0
        ? Math.max(lastConsumed, realItems[realItems.length - 1].event.id)
        : lastConsumed

    // 合成 prompt 文本拼到 prompt 末尾
    const syntheticSuffix = syntheticTexts.length > 0 ? `\n\n${syntheticTexts.join('\n\n')}` : ''

    if (filtered.length === 0 && syntheticTexts.length === 0) {
      if (maxEventId > previousLastConsumed) {
        advanceConsumedEventId(getDatabase(), sessionId, maxEventId)
        onCommitted?.(maxEventId)
      }
      continue
    }

    // 生成提示词
    let prompt: string
    if (filtered.length > 0) {
      if (!hasDeliveredFirst) {
        hasDeliveredFirst = true
        prompt = buildFirstPrompt(
          filtered,
          agentId,
          firstPromptContext,
          isSoleAgent,
          attachmentPaths,
          openingHistoryOmissions,
        )
      } else {
        prompt = formatBatch(
          filtered,
          agentId,
          isSoleAgent,
          attachmentPaths,
          firstPromptContext.deliveryContext,
        )
      }
    } else {
      // 仅有合成 prompt，无真实事件
      prompt = ''
    }

    // 拼接合成 prompt
    if (syntheticSuffix) {
      prompt = prompt ? prompt + syntheticSuffix : syntheticSuffix.slice(2) // 去掉开头的 \n\n
    }

    // 有 prompt 的 batch 延迟 commit：只在收到该 inputId 的消费回执后推进 durable checkpoint。
    // synthetic-only batch 的 maxEventId === previousLastConsumed → 跳过。
    let committed = false
    const commit = (): void => {
      if (committed) return
      if (maxEventId > previousLastConsumed) {
        advanceConsumedEventId(getDatabase(), sessionId, maxEventId)
        onCommitted?.(maxEventId)
      }
      committed = true
    }

    // 命名空间化 inputId：真实事件批用 `evt:<maxEventId>`；纯合成批用 `syn:<n>`（避免与上一批同号）。
    const inputId = realItems.length > 0 ? `evt:${maxEventId}` : `syn:${++syntheticInputCounter}`

    yield { text: prompt, maxEventId, inputId, syntheticSources, commit }
  }
}
