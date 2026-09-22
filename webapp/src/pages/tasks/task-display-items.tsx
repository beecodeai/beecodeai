import type { ComponentProps } from 'react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { CommentCard } from '@/components/tasks/comment-card'
import { ReactionChips, type ReactionChip } from '@/components/tasks/reaction-chips'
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
}

/** 展示项：任务描述或事件，可附带挂在它下面的轻回复 chip。 */
export type TaskDisplayItem = (TaskEvent | TaskDescriptionItem) & { reactions?: ReactionChip[] }

export function taskDisplayItemKey(item: TaskDisplayItem): string {
  if (item.type === 'task_description') return item.id
  if (item.type === 'comment') return item.optimisticKey ?? String(item.id)
  return String(item.id)
}

/** 预估一条轻回复 chip 行占用的高度；Virtuoso 渲染后会以真实高度修正。 */
const REACTION_CHIP_EXTRA = 28

/** 按 (目标事件, content) 聚合轻回复，同 content 内按 Agent 去重。 */
function collectReactionChips(reactions: ReactionEvent[]): Map<number, ReactionChip[]> {
  const byTarget = new Map<number, ReactionChip[]>()
  for (const reaction of reactions) {
    if (reaction.authorType !== 'agent' || reaction.authorId === null) continue
    const chips = byTarget.get(reaction.reactionToEventId) ?? []
    let chip = chips.find((item) => item.content === reaction.content)
    if (!chip) {
      chip = { content: reaction.content, agentIds: [] }
      chips.push(chip)
    }
    if (!chip.agentIds.includes(reaction.authorId)) chip.agentIds.push(reaction.authorId)
    byTarget.set(reaction.reactionToEventId, chips)
  }
  return byTarget
}

function singleReactionChip(reaction: ReactionEvent): ReactionChip | null {
  if (reaction.authorType !== 'agent' || reaction.authorId === null) return null
  return { content: reaction.content, agentIds: [reaction.authorId] }
}

export function buildTaskDisplayItems(
  task: Pick<TaskConfig, 'id' | 'description' | 'createdAt' | 'fileAccessPaths'> | undefined,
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
    },
    ...items,
  ]
}

export function estimateTaskDisplayItems(items: TaskDisplayItem[]): number[] {
  return items.map((item) => {
    if (item.type === 'task_description') {
      const base = estimateEventHeights([
        { type: 'comment', content: item.description, authorType: 'human' },
      ])[0]
      return base + (item.reactions?.length ? REACTION_CHIP_EXTRA : 0)
    }
    const base = estimateEventHeights([item])[0]
    return item.reactions?.length ? base + REACTION_CHIP_EXTRA : base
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
  onPullRequestClick: (link: PullRequestLink) => void
  pullRequestStates: ComponentProps<typeof CommentCard>['pullRequestStates']
  onPreviewRequest: ComponentProps<typeof CommentCard>['onPreviewRequest']
}

export function TaskDisplayItemContent({
  item,
  taskId,
  getAgentName,
  onMentionClick,
  onRetry,
  expanded,
  onToggleExpand,
  onPullRequestClick,
  pullRequestStates,
  onPreviewRequest,
}: TaskDisplayItemContentProps) {
  const imagePreviewKeyPrefix = taskDisplayItemKey(item)
  const chipsNode = item.reactions?.length ? (
    <div className="mt-1">
      <ReactionChips chips={item.reactions} getAgentName={getAgentName} />
    </div>
  ) : null

  if (item.type === 'task_description') {
    return (
      <div className="px-3 py-2 lg:px-4 flex flex-col items-end">
        <div className="flex items-center gap-2 mb-1 flex-row-reverse">
          <span className="text-[16px] font-medium text-slate-600">Boss</span>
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
        {chipsNode}
      </div>
    )
  }

  // 被回复事件没有可展示卡片时的独立 chip 行。
  if (item.type === 'reaction') {
    const chips = item.reactions ?? [singleReactionChip(item)].filter((chip) => chip !== null)
    return (
      <div className="px-3 py-2 lg:px-4 flex flex-col items-start gap-1">
        <span className="text-[12px] text-slate-400">回复 #{item.reactionToEventId}</span>
        <ReactionChips chips={chips} getAgentName={getAgentName} />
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
        />
        {chipsNode}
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
      />
      {chipsNode}
    </div>
  )
}
