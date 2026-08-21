import type { ComponentProps, RefObject } from 'react'
import type { VirtuosoHandle } from 'react-virtuoso'
import { Virtuoso } from 'react-virtuoso'
import { type TaskDisplayItem, TaskDisplayItemContent } from './task-display-items'

type DisplayItemContentProps = ComponentProps<typeof TaskDisplayItemContent>

interface TaskEventListProps
  extends Pick<
    DisplayItemContentProps,
    | 'taskId'
    | 'getAgentName'
    | 'onMentionClick'
    | 'onRetry'
    | 'onPullRequestClick'
    | 'pullRequestStates'
    | 'onPreviewRequest'
  > {
  virtuosoRef: RefObject<VirtuosoHandle | null>
  items: TaskDisplayItem[]
  heightEstimates: number[]
  expandedComments: Set<number>
  onToggleCommentExpand: (commentId: number) => void
}

export function TaskEventList({
  virtuosoRef,
  items,
  heightEstimates,
  taskId,
  getAgentName,
  onMentionClick,
  onRetry,
  expandedComments,
  onToggleCommentExpand,
  onPullRequestClick,
  pullRequestStates,
  onPreviewRequest,
}: TaskEventListProps) {
  return (
    <Virtuoso
      ref={virtuosoRef}
      className="flex-1 bg-muted/30"
      data={items}
      heightEstimates={heightEstimates}
      defaultItemHeight={120}
      increaseViewportBy={{ top: 800, bottom: 800 }}
      minOverscanItemCount={4}
      skipAnimationFrameInResizeObserver
      computeItemKey={(_index, item) => {
        if (item.type === 'task_description') return item.id
        if (item.type === 'comment') return item.optimisticKey ?? item.id
        return item.id
      }}
      itemContent={(_index, item) => (
        <TaskDisplayItemContent
          item={item}
          taskId={taskId}
          getAgentName={getAgentName}
          onMentionClick={onMentionClick}
          onRetry={onRetry}
          expanded={item.type === 'comment' && expandedComments.has(item.id)}
          onToggleExpand={() => {
            if (item.type === 'comment') onToggleCommentExpand(item.id)
          }}
          onPullRequestClick={onPullRequestClick}
          pullRequestStates={pullRequestStates}
          onPreviewRequest={onPreviewRequest}
        />
      )}
    />
  )
}
