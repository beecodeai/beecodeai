import type { TaskEvent } from '../schemas/task-events'
import { isControlEvent, isSelfAuthoredEvent } from '../services/event-consumer'
import type { EventDeliveryContext } from '../services/event-delivery-context'
import { type AttachmentDelivery, formatBatch } from '../services/event-formatter'
import type { EnsureSessionRequest } from './session-manager'

export interface ReplyBarrierSelection {
  /** 别人的、非控制事件的可见事件（按 id 升序）。 */
  visible: TaskEvent[]
  /** visible 中需要触发拦截的事件：comment / workflow_action。 */
  gating: TaskEvent[]
}

/**
 * 选出「别人的、需要回复屏障关注的」事件。
 *
 * - 排除自己发的事件：与 event-consumer 的 self-echo 谓词同源，避免自己的评论拦自己。
 * - 排除 task_closed / task_reopened：与 event-consumer 的控制事件过滤同源。
 * - gating 只含 comment / workflow_action；reaction / 系统事件不触发拦截（仍作为 visible 返回）。
 */
export function selectReplyBarrierEvents(
  events: readonly TaskEvent[],
  agentId: number,
): ReplyBarrierSelection {
  const visible: TaskEvent[] = []
  const gating: TaskEvent[] = []
  for (const event of events) {
    if (isSelfAuthoredEvent(event, agentId)) continue
    if (isControlEvent(event)) continue
    visible.push(event)
    if (event.type === 'comment' || event.type === 'workflow_action') gating.push(event)
  }
  return { visible, gating }
}

export interface ReplyBarrierPage {
  items: TaskEvent[]
  agentIds: number[]
}

export interface ReplyBarrierCollection {
  visible: TaskEvent[]
  gating: TaskEvent[]
  agentIds: number[]
}

/**
 * 分页收集屏障候选事件。
 *
 * 与正常投递的 catch-up lane 一致：一直翻页到没有数据为止（不按单页结束），否则
 * 「前 N 条全是非 gating、gating 在下一页」时会误判 count=0 而漏拦。超过 maxPages
 * 仍未取完则显式报错，不静默按部分页判定。
 */
export async function collectReplyBarrierSelection(options: {
  afterEventId: number
  agentId: number
  fetchPage(afterEventId: number): Promise<ReplyBarrierPage>
  maxPages?: number
}): Promise<ReplyBarrierCollection> {
  const maxPages = options.maxPages ?? 100
  const visible: TaskEvent[] = []
  const gating: TaskEvent[] = []
  let agentIds: number[] = []
  let cursor = options.afterEventId
  for (let page = 0; page < maxPages; page++) {
    const fetched = await options.fetchPage(cursor)
    agentIds = fetched.agentIds
    const items = fetched.items.filter((event) => event.id > cursor)
    const selection = selectReplyBarrierEvents(items, options.agentId)
    visible.push(...selection.visible)
    gating.push(...selection.gating)
    const lastId = items.at(-1)?.id ?? cursor
    if (items.length === 0 || lastId <= cursor) return { visible, gating, agentIds }
    cursor = lastId
  }
  throw new Error(
    `Unread events after #${options.afterEventId} exceed ${maxPages} pages; refusing to decide the reply barrier on a partial page`,
  )
}

export interface ReplyBarrierClassification {
  /** 有他人 gating 事件 → 拦截，不发布。 */
  held: boolean
  /** 命中后应推进到的水位（visible 的最大 id）。 */
  throughEventId: number
  /**
   * queue 型需要作为 CLI 正文返回的未消费事件（id > durable 水位）；
   * steer 型为空数组（正文交给 runtime 在下一个 step 注入）。
   */
  pending: TaskEvent[]
  /** gating 中已进入 runtime 上下文（id <= durable 水位）的数量。 */
  injectedCount: number
}

/**
 * 回复屏障分流：无 gating 不拦；steer 型只提示、不动 durable 水位；
 * queue 型把未消费事件作为 pending 返回给 CLI，并（由调用方）推进 durable 水位防二次投递。
 */
export function classifyReplyBarrier(input: {
  selection: ReplyBarrierSelection
  afterEventId: number
  durableConsumedEventId: number
  runtimeSupportsSteer: boolean
}): ReplyBarrierClassification {
  const { selection, afterEventId, durableConsumedEventId, runtimeSupportsSteer } = input
  if (selection.gating.length === 0)
    return { held: false, throughEventId: afterEventId, pending: [], injectedCount: 0 }

  let throughEventId = afterEventId
  for (const event of selection.visible) {
    if (event.id > throughEventId) throughEventId = event.id
  }
  const injectedCount = selection.visible.filter(
    (event) => event.id <= durableConsumedEventId,
  ).length
  if (runtimeSupportsSteer) return { held: true, throughEventId, pending: [], injectedCount }
  const pending = selection.visible.filter((event) => event.id > durableConsumedEventId)
  return { held: true, throughEventId, pending, injectedCount }
}

export interface HeldReplyFormatInput {
  pending: TaskEvent[]
  agentId: number
  isSoleAgent: boolean
  context: EventDeliveryContext
  request: EnsureSessionRequest
  signal: AbortSignal
  materializeDeliveryContext(request: EnsureSessionRequest, events: TaskEvent[]): Promise<void>
  materializeAttachmentPaths(
    taskId: number,
    events: TaskEvent[],
    signal: AbortSignal,
  ): Promise<Record<string, AttachmentDelivery>>
}

/**
 * 命中后构造 CLI 交付文本。必须先物化 delivery context（repo/credential 节点）再
 * formatBatch，否则带新 mention 的评论正文会静默少掉 context；附件物化同理与正常投递同源。
 */
export async function formatHeldReply(input: HeldReplyFormatInput): Promise<string> {
  await input.materializeDeliveryContext(input.request, input.pending)
  const attachmentPaths = await input.materializeAttachmentPaths(
    input.request.taskId,
    input.pending,
    input.signal,
  )
  return formatBatch(
    input.pending,
    input.agentId,
    input.isSoleAgent,
    attachmentPaths,
    input.context,
  )
}
