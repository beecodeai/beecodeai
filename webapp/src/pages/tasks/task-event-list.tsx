import { type ComponentProps, type RefObject, useState } from 'react'
import type { VirtuosoHandle } from 'react-virtuoso'
import { Virtuoso } from 'react-virtuoso'
import {
  ScrollToBottomButton,
  scrollBackToLatest,
  useBackToLatestThreshold,
} from '@/components/ui/scroll-to-bottom-button'
import {
  type TaskDisplayItem,
  TaskDisplayItemContent,
  taskDisplayItemKey,
} from './task-display-items'

type DisplayItemContentProps = ComponentProps<typeof TaskDisplayItemContent>

interface TaskEventListProps
  extends Pick<
    DisplayItemContentProps,
    | 'taskId'
    | 'getAgentName'
    | 'onMentionClick'
    | 'onRetry'
    | 'onPullRequestClick'
    | 'onPreviewRequest'
  > {
  virtuosoRef: RefObject<VirtuosoHandle | null>
  items: TaskDisplayItem[]
  heightEstimates: number[]
  /** 定位后短暂高亮的展示项 key。 */
  focusedKey?: string | null
  expandedComments: Set<number>
  onToggleCommentExpand: (commentId: number) => void
}

export function TaskEventList({
  virtuosoRef,
  items,
  heightEstimates,
  focusedKey,
  taskId,
  getAgentName,
  onMentionClick,
  onRetry,
  expandedComments,
  onToggleCommentExpand,
  onPullRequestClick,
  onPreviewRequest,
}: TaskEventListProps) {
  const [atBottom, setAtBottom] = useState(true)
  const backToLatestThreshold = useBackToLatestThreshold()
  return (
    <div data-capture-region className="relative flex min-h-0 flex-1 flex-col">
      <Virtuoso
        ref={virtuosoRef}
        className="flex-1 bg-muted/30"
        data={items}
        heightEstimates={heightEstimates}
        defaultItemHeight={120}
        increaseViewportBy={{ top: 800, bottom: 800 }}
        minOverscanItemCount={4}
        skipAnimationFrameInResizeObserver
        atBottomStateChange={setAtBottom}
        atBottomThreshold={backToLatestThreshold}
        computeItemKey={(_index, item) => taskDisplayItemKey(item)}
        itemContent={(_index, item) => (
          <TaskDisplayItemContent
            item={item}
            taskId={taskId}
            getAgentName={getAgentName}
            onMentionClick={onMentionClick}
            onRetry={onRetry}
            focused={focusedKey === taskDisplayItemKey(item)}
            expanded={
              (item.type === 'comment' || item.type === 'task_created') &&
              expandedComments.has(item.id)
            }
            onToggleExpand={() => {
              if (item.type === 'comment' || item.type === 'task_created')
                onToggleCommentExpand(item.id)
            }}
            onPullRequestClick={onPullRequestClick}
            onPreviewRequest={onPreviewRequest}
          />
        )}
      />
      <ScrollToBottomButton
        visible={!atBottom && items.length > 0}
        onClick={() => scrollBackToLatest(virtuosoRef.current)}
      />
    </div>
  )
}
