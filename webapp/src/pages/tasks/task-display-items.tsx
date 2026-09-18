import type { ComponentProps } from 'react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { CommentCard } from '@/components/tasks/comment-card'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import type { PullRequestLink, TaskConfig, TaskEvent } from '@/lib/schemas/task-events'
import { estimateEventHeights } from '@/utils/comment-height-estimate'
import { formatDateTime } from '@/utils/time-format'

interface TaskDescriptionItem {
  type: 'task_description'
  id: string
  description: string
  createdAt: number
  fileAccessPaths?: Record<string, string>
}

export type TaskDisplayItem = TaskEvent | TaskDescriptionItem

export function taskDisplayItemKey(item: TaskDisplayItem): string {
  if (item.type === 'task_description') return item.id
  if (item.type === 'comment') return item.optimisticKey ?? String(item.id)
  return String(item.id)
}

export function buildTaskDisplayItems(
  task: Pick<TaskConfig, 'id' | 'description' | 'createdAt' | 'fileAccessPaths'> | undefined,
  events: TaskEvent[],
): TaskDisplayItem[] {
  const visibleEvents = events.filter((event) => event.type !== 'task_created')
  if (!task?.description) return visibleEvents
  return [
    {
      type: 'task_description',
      id: `${task.id}__description`,
      description: task.description,
      createdAt: task.createdAt,
      fileAccessPaths: task.fileAccessPaths,
    },
    ...visibleEvents,
  ]
}

export function estimateTaskDisplayItems(items: TaskDisplayItem[]): number[] {
  return items.map((item) => {
    if (item.type === 'task_description') {
      return estimateEventHeights([
        { type: 'comment', content: item.description, authorType: 'human' },
      ])[0]
    }
    return estimateEventHeights([item])[0]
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
    </div>
  )
}
