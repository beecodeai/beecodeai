import type { ComponentProps } from 'react'
import { CommentCard } from '@/components/tasks/comment-card'
import { crossTaskSourceTaskId } from '@/components/tasks/cross-task-tag'
import { PROCESS_ROW_HEIGHT, ProcessEventRow } from '@/components/tasks/process-event-row'
import {
  type ReactionAlign,
  type ReactionChip,
  ReactionChips,
  workflowActionEmoji,
} from '@/components/tasks/reaction-chips'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import type {
  CommentEvent,
  PullRequestLink,
  ReactionEvent,
  TaskCreatedEvent,
  TaskEvent,
} from '@/lib/schemas/task-events'
import { workflowActionLabel } from '@/lib/task-workflow'
import { estimateEventHeights } from '@/utils/comment-height-estimate'
import { hasTaskEventContent } from '@/utils/task-event-content'

/** 展示项：任务事件，可附带挂在它下面的轻回复 chip。 */
export type TaskDisplayItem = TaskEvent & { reactions?: ReactionChip[] }

/**
 * 呈报：Agent 发的、正文直接 @ 用户的评论。
 *
 * 判定在服务端读投影里算一次（task-briefing.ts），展示层只读 briefing 字段：
 * webapp、daemon、briefingDue 三处共用同一口径，不再各写一份正则。
 */
export function isBriefingEvent(item: TaskDisplayItem): boolean {
  return item.type === 'comment' && item.authorType === 'agent' && item.briefing === true
}

/**
 * 过程消息的类型标签（固定表，与正文无关）。
 *
 * 头部回答「谁在说」，标签回答「这是哪类消息」。只有两类不带标签：
 * Agent 普通评论（作者名 + 内容就够）、系统评论（头部已经是「系统」）。
 */
export function processEventTag(item: TaskDisplayItem): string | undefined {
  switch (item.type) {
    case 'auto_follow_up':
      return '自动跟进'
    case 'child_event':
      return '子任务'
    case 'pull_request_merged':
      return '变更合并'
    case 'task_triggered':
      return '任务触发'
    case 'workflow_action':
      return item.workflowAction
        ? workflowActionLabel(item.workflowAction, item.oldStage)
        : undefined
    case 'comment':
      if (item.authorType === 'programToken') return '程序'
      // 流程结论就是这条消息的类型；正文开头的同义前缀会被去掉。
      if (item.workflowAction === 'proposal') return '提案'
      if (item.workflowAction === 'acceptance') return '验收'
      if (item.workflowAction === 'accept') return '审查通过'
      if (item.workflowAction === 'reject') return '审查不通过'
      return undefined
    default:
      return undefined
  }
}

/** 过程消息的「谁 / 哪类」头。 */
export function processEventHeader(
  item: TaskDisplayItem,
  getAgentName: (agentId: number) => string,
): string {
  switch (item.type) {
    case 'comment':
      if (item.authorType === 'agent')
        return item.authorId === null ? '智能体' : getAgentName(item.authorId)
      if (item.authorType === 'programToken') return item.authorDisplayName ?? '程序令牌'
      if (item.authorType === 'user') return '我'
      return '系统'
    case 'workflow_action':
      // 动作发起人；动作名放到类型标签里。
      if (item.authorType === 'agent' && item.authorId !== null) return getAgentName(item.authorId)
      return '系统'
    default:
      return '系统'
  }
}

/**
 * 是否按两行过程消息展示。
 *
 * 任务描述、用户自己的评论（含用户提交的流程动作正文）、**已审的呈报**保持完整；
 * 其余带正文的事件（含未审呈报）折成两行；没有正文的系统状态保持现有单行。
 *
 * 未审呈报也折两行：汇报同样是呈报，同样要审过才算「给用户看的定稿」。
 * 「最后一条默认完整」由列表层单独处理，优先级高于这条（未审呈报作为最后一条仍完整显示）。
 */
export function isProcessItem(item: TaskDisplayItem): boolean {
  if (item.type === 'task_created' || item.type === 'reaction') return false
  // 完整层只包含：用户评论、用户自己的 workflow_action 正文。用户触发的 task_triggered
  // 仍然是过程消息（系统提示），不因为作者是用户就整条展开。
  if (item.authorType === 'user' && (item.type === 'comment' || item.type === 'workflow_action'))
    return false
  if (item.type === 'comment' && isBriefingEvent(item) && item.reviewed === true) return false
  return hasTaskEventContent(item)
}

export function taskDisplayItemKey(item: TaskDisplayItem): string {
  if (item.type === 'comment') return item.optimisticKey ?? String(item.id)
  return String(item.id)
}

/** chip 行高、390px 视口下 chip 行的可用宽度、chip 间距（估算用近似值）。 */
const REACTION_LINE_HEIGHT = 24
const REACTION_ROW_WIDTH = 360
const REACTION_CHIP_GAP = 4

/** 按每个 chip 的估算宽度累加，除以可用宽度得到行数；Virtuoso 渲染后会以真实高度修正。 */
function estimateReactionExtra(
  chips: ReactionChip[] | undefined,
  getAgentName?: (agentId: number) => string,
): number {
  if (!chips?.length) return 0
  let width = 0
  for (const chip of chips) {
    const nameChars = chip.agentIds.reduce(
      (sum, agentId) => sum + (getAgentName?.(agentId) ?? 'AgentXX').length,
      0,
    )
    width += 16 /* emoji */ + 4 /* emoji 与名称间距 */ + nameChars * 12.5 + 16 /* chip padding */
    width += REACTION_CHIP_GAP
  }
  const rows = Math.max(1, Math.ceil(width / REACTION_ROW_WIDTH))
  return rows * REACTION_LINE_HEIGHT
}

/** 按 (目标事件, content) 聚合审查信号，同 content 内按 Agent 去重。 */
function collectReactionChips(
  events: (ReactionEvent | CommentEvent)[],
): Map<number, ReactionChip[]> {
  const byTarget = new Map<number, ReactionChip[]>()
  const seen = new Set<string>()
  const grouped = new Map<number, Map<string, number[]>>()
  const contentOrder = new Map<number, string[]>()
  for (const event of events) {
    if (event.authorType !== 'agent' || event.authorId === null) continue
    const target = event.reactionToEventId
    if (target === undefined) continue
    // 审查信号（accept / reject 评论）用 workflowAction emoji；accept 的轻回复
    // （≤8 字节）显示自己的短正文，空正文才用默认 ✅；普通 reaction 也用正文。
    const emoji = workflowActionEmoji(event.workflowAction)
    const content =
      event.type === 'comment'
        ? (emoji ?? '')
        : event.workflowAction
          ? event.content.trim() || emoji || ''
          : event.content || ''
    if (!content) continue
    // 每条信号独立一个 chip；精确重复（同目标、同 content、同作者）展示层去重。
    const key = `${target}:${content}:${event.authorId}`
    if (seen.has(key)) continue
    seen.add(key)
    let byContent = grouped.get(target)
    if (!byContent) {
      byContent = new Map()
      grouped.set(target, byContent)
    }
    let order = contentOrder.get(target)
    if (!order) {
      order = []
      contentOrder.set(target, order)
    }
    if (!byContent.has(content)) order.push(content)
    const authors = byContent.get(content) ?? []
    authors.push(event.authorId)
    byContent.set(content, authors)
  }
  // 同一 content 的 chip 相邻：按 content 首次出现顺序分组，组内按作者首次出现顺序。
  for (const [target, byContent] of grouped) {
    const chips: ReactionChip[] = []
    for (const content of contentOrder.get(target) ?? [])
      for (const authorId of byContent.get(content) ?? [])
        chips.push({ content, agentIds: [authorId] })
    byTarget.set(target, chips)
  }
  return byTarget
}

/** accept 是评论上的派生关系；只在展示层从事件流计算，不依赖服务端投影。 */
function collectAcceptedEventIds(events: TaskEvent[]): Set<number> {
  const ids = new Set<number>()
  for (const event of events) {
    if (
      (event.type === 'reaction' || event.type === 'comment') &&
      event.workflowAction === 'accept' &&
      event.reactionToEventId !== undefined &&
      !('optimisticStatus' in event)
    )
      ids.add(event.reactionToEventId)
  }
  return ids
}

/**
 * 事件流 → 时间线展示项。
 *
 * 任务描述就是 task_created 事件：正文、作者、时间、附件路径、变更链接都在事件上。
 * 没有正文的创建事件不展示（空描述不出卡）；没有创建事件就不出描述卡，不从任务行兜底。
 */
export function buildTaskDisplayItems(events: TaskEvent[]): TaskDisplayItem[] {
  const visibleEvents = events.filter(
    (event) => event.type !== 'task_created' || hasTaskEventContent(event),
  )
  // 审查信号：reaction（accept）与带指针的 accept/reject 评论都挂 chip；评论本身仍留在时间线。
  type ChipEvent = ReactionEvent | CommentEvent
  const chipEvents = visibleEvents.filter(
    (event): event is ChipEvent =>
      event.type === 'reaction' ||
      (event.type === 'comment' &&
        (event.workflowAction === 'accept' || event.workflowAction === 'reject') &&
        event.reactionToEventId !== undefined),
  )
  // accept 的轻回复（空或 ≤8 字节）是 reaction，不占时间线；较长的 accept 是 comment，正常展示审查意见。
  const mainEvents = visibleEvents.filter((event) => event.type !== 'reaction')
  const chipsByTarget = collectReactionChips(chipEvents)
  const acceptedEventIds = collectAcceptedEventIds(visibleEvents)

  return mainEvents.map((event) => {
    const displayEvent =
      event.type === 'comment' &&
      event.authorType === 'agent' &&
      event.reviewed !== true &&
      acceptedEventIds.has(event.id)
        ? { ...event, reviewed: true }
        : event
    const chips = chipsByTarget.get(event.id)
    return chips ? { ...displayEvent, reactions: chips } : displayEvent
  })
}

export function estimateTaskDisplayItems(
  items: TaskDisplayItem[],
  getAgentName?: (agentId: number) => string,
  isProcess?: (item: TaskDisplayItem) => boolean,
): number[] {
  return items.map((item) => {
    const reactions = estimateReactionExtra(item.reactions, getAgentName)
    // 过程项按固定两行高度预估；展开后由 ResizeObserver 用真实高度修正。
    if (isProcess?.(item)) return PROCESS_ROW_HEIGHT + 8 + reactions
    return estimateEventHeights([item])[0] + reactions
  })
}

interface TaskDisplayItemContentProps {
  item: TaskDisplayItem
  taskId: number
  getAgentName: (agentId: number) => string
  onMentionClick: ComponentProps<typeof CommentCard>['onMentionClick']
  onRetry: ComponentProps<typeof CommentCard>['onRetry']
  expanded: boolean
  onToggleExpand: () => void
  /** 过程项已展开：展开就是全文，不设 160vh；气泡内无条件有「收起」。 */
  processExpanded?: boolean
  onCollapseProcess?: () => void
  /** 折叠成两行过程记录（由列表按「是否过程项 / 是否最后一条」决定）。 */
  processRow?: boolean
  onExpandProcess?: () => void
  onPullRequestClick: (link: PullRequestLink) => void
  onPreviewRequest: ComponentProps<typeof CommentCard>['onPreviewRequest']
  /** 定位后短暂高亮：只作用于气泡 / 事件文本。 */
  focused?: boolean
}

/** 归一进 CommentCard 的内容展示项：任务创建事件 + 三类内容事件。 */
type CommentDisplayItem =
  | Extract<TaskEvent, { type: 'comment' | 'auto_follow_up' | 'child_event' }>
  | TaskCreatedEvent

/** 展示项归一为 CommentCard 需要的 CommentEvent；task_created 保留事件作者/时间/附件/链接。 */
function toCommentEvent(item: CommentDisplayItem): CommentEvent {
  if (item.type === 'task_created') return { ...item, type: 'comment', content: item.content ?? '' }
  return item.type === 'comment' ? item : { ...item, type: 'comment' }
}

export function TaskDisplayItemContent({
  item,
  taskId,
  getAgentName,
  onMentionClick,
  onRetry,
  expanded,
  onToggleExpand,
  processExpanded = false,
  onCollapseProcess,
  processRow = false,
  onExpandProcess,
  onPullRequestClick,
  onPreviewRequest,
  focused = false,
}: TaskDisplayItemContentProps) {
  const imagePreviewKeyPrefix = taskDisplayItemKey(item)
  const reactionChips = item.reactions
  const renderReactions =
    reactionChips && reactionChips.length > 0
      ? (align: ReactionAlign) => (
          <ReactionChips chips={reactionChips} getAgentName={getAgentName} align={align} />
        )
      : undefined

  if (processRow) {
    return (
      <div className="px-3 py-1 lg:px-4">
        <ProcessEventRow
          header={processEventHeader(item, getAgentName)}
          tag={processEventTag(item)}
          createdAt={item.createdAt}
          content={'content' in item ? (item.content ?? '') : ''}
          onExpand={() => onExpandProcess?.()}
          isProgram={item.type === 'comment' && item.authorType === 'programToken'}
          sourceTaskId={crossTaskSourceTaskId(item, taskId)}
          focused={focused}
        />
      </div>
    )
  }

  if (
    item.type === 'comment' ||
    item.type === 'auto_follow_up' ||
    item.type === 'child_event' ||
    item.type === 'task_created'
  ) {
    const comment = toCommentEvent(item)
    return (
      <div className="px-3 py-2 lg:px-4 comment-card-container">
        <CommentCard
          comment={comment}
          agentName={comment.authorId === null ? undefined : getAgentName(comment.authorId)}
          onMentionClick={onMentionClick}
          onRetry={onRetry}
          expanded={expanded}
          onToggleExpand={onToggleExpand}
          currentTaskId={taskId}
          onPullRequestClick={onPullRequestClick}
          onPreviewRequest={onPreviewRequest}
          imagePreviewKeyPrefix={imagePreviewKeyPrefix}
          reactions={renderReactions}
          highlighted={focused}
          processExpanded={processExpanded}
          onCollapseProcess={onCollapseProcess}
        />
      </div>
    )
  }

  return (
    <div className="px-3 py-2 lg:px-4">
      <SystemEventCard
        event={item}
        getAgentName={getAgentName}
        currentTaskId={taskId}
        onMentionClick={onMentionClick}
        onPullRequestClick={onPullRequestClick}
        onRetry={onRetry}
        onPreviewRequest={onPreviewRequest}
        imagePreviewKeyPrefix={imagePreviewKeyPrefix}
        reactions={renderReactions}
        highlighted={focused}
        processExpanded={processExpanded}
        onCollapseProcess={onCollapseProcess}
      />
    </div>
  )
}
