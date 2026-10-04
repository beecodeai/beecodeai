import type { ComponentProps } from 'react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { CommentCard } from '@/components/tasks/comment-card'
import {
  type ReactionAlign,
  type ReactionChip,
  ReactionChips,
} from '@/components/tasks/reaction-chips'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import type {
  PullRequestLink,
  ReactionEvent,
  TaskConfig,
  TaskEvent,
} from '@/lib/schemas/task-events'
import { estimateEventHeights } from '@/utils/comment-height-estimate'
import { formatDateTime } from '@/utils/time-format'

interface TaskDescriptionItem {
  type: 'task_description'
  id: string
  description: string
  createdAt: number
  fileAccessPaths?: Record<string, string>
  createdByUserId?: number | null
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

/** 按 (目标事件, content) 聚合轻回复，同 content 内按 Agent 去重。 */
function collectReactionChips(reactions: ReactionEvent[]): Map<number, ReactionChip[]> {
  const byTarget = new Map<number, ReactionChip[]>()
  const seen = new Set<string>()
  const grouped = new Map<number, Map<string, number[]>>()
  const contentOrder = new Map<number, string[]>()
  for (const reaction of reactions) {
    if (reaction.authorType !== 'agent' || reaction.authorId === null) continue
    // 每条轻回复独立一个 chip；精确重复（同目标、同 content、同作者）展示层去重。
    const key = `${reaction.reactionToEventId}:${reaction.content}:${reaction.authorId}`
    if (seen.has(key)) continue
    seen.add(key)
    const target = reaction.reactionToEventId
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
    if (!byContent.has(reaction.content)) order.push(reaction.content)
    const authors = byContent.get(reaction.content) ?? []
    authors.push(reaction.authorId)
    byContent.set(reaction.content, authors)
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

function singleReactionChip(reaction: ReactionEvent): ReactionChip | null {
  if (reaction.authorType !== 'agent' || reaction.authorId === null) return null
  return { content: reaction.content, agentIds: [reaction.authorId] }
}

export function buildTaskDisplayItems(
  task:
    | Pick<TaskConfig, 'id' | 'description' | 'createdAt' | 'fileAccessPaths' | 'createdByUserId'>
    | undefined,
  events: TaskEvent[],
): TaskDisplayItem[] {
  const visibleEvents = events.filter((event) => event.type !== 'task_created')
  const reactions = visibleEvents.filter(
    (event): event is ReactionEvent => event.type === 'reaction',
  )
  const mainEvents = visibleEvents.filter((event) => event.type !== 'reaction')
  const chipsByTarget = collectReactionChips(reactions)
  const mainIds = new Set(mainEvents.map((event) => event.id))

  const items: TaskDisplayItem[] = mainEvents.map((event) => {
    const chips = chipsByTarget.get(event.id)
    return chips ? { ...event, reactions: chips } : event
  })

  // 被回复事件本身不展示（例如被过滤的 task_created）时，退化为带目标引用的独立 chip 行。
  const orphanTargets = [...new Set(reactions.map((event) => event.reactionToEventId))].filter(
    (target) => !mainIds.has(target),
  )
  for (const target of orphanTargets) {
    const source = reactions.find((event) => event.reactionToEventId === target)
    const chips = chipsByTarget.get(target)
    if (source && chips) items.push({ ...source, reactions: chips })
  }

  if (!task?.description) return items
  return [
    {
      type: 'task_description',
      id: `${task.id}__description`,
      description: task.description,
      createdAt: task.createdAt,
      fileAccessPaths: task.fileAccessPaths,
      createdByUserId: task.createdByUserId,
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
        { type: 'comment', content: item.description, authorType: 'human' },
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
  currentUserId: number | undefined
  onMentionClick: ComponentProps<typeof CommentCard>['onMentionClick']
  onRetry: ComponentProps<typeof CommentCard>['onRetry']
  expanded: boolean
  onToggleExpand: () => void
  onPullRequestClick: (link: PullRequestLink) => void
  pullRequestStates: ComponentProps<typeof CommentCard>['pullRequestStates']
  onPreviewRequest: ComponentProps<typeof CommentCard>['onPreviewRequest']
}

export function TaskDisplayItemContent({
  item,
  taskId,
  getAgentName,
  getUserName,
  currentUserId,
  onMentionClick,
  onRetry,
  expanded,
  onToggleExpand,
  onPullRequestClick,
  pullRequestStates,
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

  if (item.type === 'task_description') {
    const authorName =
      item.createdByUserId == null
        ? '未知用户'
        : item.createdByUserId === currentUserId
          ? '我'
          : getUserName(item.createdByUserId)
    return (
      <div className="px-3 py-2 lg:px-4 flex flex-col items-end">
        <div className="flex items-center gap-2 mb-1 flex-row-reverse">
          <span className="text-[16px] font-medium text-slate-600">{authorName}</span>
          <span className="text-[12px] text-slate-400">{formatDateTime(item.createdAt)}</span>
        </div>
        <div className="w-full rounded-2xl bg-primary/10 text-foreground rounded-tr-md px-4 py-2.5 break-words">
          <MarkdownRenderer
            content={item.description}
            className="text-[16px] leading-relaxed"
            enableImagePreview
            onMentionClick={onMentionClick}
            onPreviewRequest={onPreviewRequest}
            fileAccessPaths={item.fileAccessPaths}
            imagePreviewKeyPrefix={imagePreviewKeyPrefix}
          />
        </div>
        {renderReactions && <div className="mt-1 w-full">{renderReactions('end')}</div>}
      </div>
    )
  }

  // 被回复事件没有可展示卡片时的独立 chip 行。
  if (item.type === 'reaction') {
    const standaloneChips =
      item.reactions ?? [singleReactionChip(item)].filter((chip) => chip !== null)
    return (
      <div className="px-3 py-2 lg:px-4 flex flex-col items-start gap-1">
        <span className="text-[12px] text-slate-400">回复 #{item.reactionToEventId}</span>
        <ReactionChips chips={standaloneChips} getAgentName={getAgentName} />
      </div>
    )
  }

  if (item.type === 'comment' || item.type === 'auto_follow_up' || item.type === 'child_event') {
    const comment = item.type === 'comment' ? item : { ...item, type: 'comment' as const }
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
          pullRequestStates={pullRequestStates}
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
        pullRequestStates={pullRequestStates}
        onRetry={onRetry}
        onPreviewRequest={onPreviewRequest}
        imagePreviewKeyPrefix={imagePreviewKeyPrefix}
        reactions={renderReactions}
      />
    </div>
  )
}
