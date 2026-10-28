import type { ComponentProps } from 'react'
import { CommentCard } from '@/components/tasks/comment-card'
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
  TaskConfig,
  TaskEvent,
} from '@/lib/schemas/task-events'
import { estimateEventHeights } from '@/utils/comment-height-estimate'

interface TaskDescriptionItem {
  type: 'task_description'
  id: string
  description: string
  createdAt: number
  fileAccessPaths?: Record<string, string>
  createdByUserId?: number | null
  pullRequestLinks?: PullRequestLink[]
}

/** 展示项：任务描述或事件，可附带挂在它下面的轻回复 chip。 */
export type TaskDisplayItem = (TaskEvent | TaskDescriptionItem) & { reactions?: ReactionChip[] }

export function taskDisplayItemKey(item: TaskDisplayItem): string {
  if (item.type === 'task_description') return item.id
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

export function buildTaskDisplayItems(
  task:
    | Pick<
        TaskConfig,
        | 'id'
        | 'description'
        | 'createdAt'
        | 'fileAccessPaths'
        | 'createdByUserId'
        | 'pullRequestLinks'
      >
    | undefined,
  events: TaskEvent[],
): TaskDisplayItem[] {
  const visibleEvents = events.filter((event) => event.type !== 'task_created')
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

  const items: TaskDisplayItem[] = mainEvents.map((event) => {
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

  if (!task?.description) return items
  return [
    {
      type: 'task_description',
      id: `${task.id}__description`,
      description: task.description,
      createdAt: task.createdAt,
      fileAccessPaths: task.fileAccessPaths,
      createdByUserId: task.createdByUserId,
      pullRequestLinks: task.pullRequestLinks,
    },
    ...items,
  ]
}

export function estimateTaskDisplayItems(
  items: TaskDisplayItem[],
  getAgentName?: (agentId: number) => string,
): number[] {
  return items.map((item) => {
    const chipsExtra = estimateReactionExtra(item.reactions, getAgentName)
    if (item.type === 'task_description') {
      const base = estimateEventHeights([
        { type: 'comment', content: item.description, authorType: 'user' },
      ])[0]
      return base + chipsExtra
    }
    return estimateEventHeights([item])[0] + chipsExtra
  })
}

interface TaskDisplayItemContentProps {
  item: TaskDisplayItem
  taskId: number
  getAgentName: (agentId: number) => string
  getUserName: (userId: number) => string
  onMentionClick: ComponentProps<typeof CommentCard>['onMentionClick']
  onRetry: ComponentProps<typeof CommentCard>['onRetry']
  expanded: boolean
  onToggleExpand: () => void
  onPullRequestClick: (link: PullRequestLink) => void
  onPreviewRequest: ComponentProps<typeof CommentCard>['onPreviewRequest']
}

/** 归一进 CommentCard 的内容展示项：任务描述 + 三类内容事件。 */
type CommentDisplayItem =
  | Extract<TaskEvent, { type: 'comment' | 'auto_follow_up' | 'child_event' }>
  | TaskDescriptionItem

/** 展示项归一为 CommentCard 需要的 CommentEvent；任务描述用 createdByUserId 作为作者。 */
function toCommentEvent(
  item: CommentDisplayItem,
  taskId: number,
  getUserName: (userId: number) => string,
): CommentEvent {
  if (item.type === 'task_description') {
    return {
      id: 0,
      taskId,
      type: 'comment',
      authorType: 'user',
      authorId: item.createdByUserId ?? null,
      authorDisplayName:
        item.createdByUserId == null ? undefined : getUserName(item.createdByUserId),
      createdAt: item.createdAt,
      content: item.description,
      fileAccessPaths: item.fileAccessPaths,
      pullRequestLinks: item.pullRequestLinks,
    }
  }
  return item.type === 'comment' ? item : { ...item, type: 'comment' }
}

export function TaskDisplayItemContent({
  item,
  taskId,
  getAgentName,
  getUserName,
  onMentionClick,
  onRetry,
  expanded,
  onToggleExpand,
  onPullRequestClick,
  onPreviewRequest,
}: TaskDisplayItemContentProps) {
  const imagePreviewKeyPrefix = taskDisplayItemKey(item)
  const reactionChips = item.reactions
  const renderReactions =
    reactionChips && reactionChips.length > 0
      ? (align: ReactionAlign) => (
          <ReactionChips chips={reactionChips} getAgentName={getAgentName} align={align} />
        )
      : undefined

  if (
    item.type === 'comment' ||
    item.type === 'auto_follow_up' ||
    item.type === 'child_event' ||
    item.type === 'task_description'
  ) {
    const comment = toCommentEvent(item, taskId, getUserName)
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
      />
    </div>
  )
}
