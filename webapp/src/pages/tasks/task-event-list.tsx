import { type ComponentProps, type RefObject, useState } from 'react'
import type { VirtuosoHandle } from 'react-virtuoso'
import { Virtuoso } from 'react-virtuoso'
import {
  ScrollToBottomButton,
  scrollBackToLatest,
  useBackToLatestThreshold,
} from '@/components/ui/scroll-to-bottom-button'
import {
  isProcessItem,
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
  /** 手动展开的过程消息（默认两行）。 */
  expandedProcess: Set<number>
  onExpandProcess: (itemId: number) => void
  onCollapseProcess: (itemId: number) => void
  /** 最后一条展示项：按完整卡片渲染，不折成两行。 */
  lastItemId: number | null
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
  expandedProcess,
  onExpandProcess,
  onCollapseProcess,
  lastItemId,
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
        itemContent={(_index, item) => {
          const process = isProcessItem(item)
          // 最后一条不走「两行」：它按完整卡片的规则渲染（默认铺开、超过 160vh 才出现「展开全文」）。
          // 其余过程项只有「两行 / 全文」两种形态，展开后不套 160vh。
          const isLast = item.id === lastItemId
          const processExpanded = process && !isLast && expandedProcess.has(item.id)
          // 过程项（非最后）走 expandedProcess；最后一条和其余卡片走 expandedComments。
          const cardExpanded = expandedComments.has(item.id)
          const expandedNow = process && !isLast ? processExpanded : cardExpanded
          return (
            <TaskDisplayItemContent
              item={item}
              taskId={taskId}
              getAgentName={getAgentName}
              onMentionClick={onMentionClick}
              onRetry={onRetry}
              focused={focusedKey === taskDisplayItemKey(item)}
              processRow={process && !isLast && !processExpanded}
              onExpandProcess={() => onExpandProcess(item.id)}
              processExpanded={processExpanded}
              onCollapseProcess={() => onCollapseProcess(item.id)}
              expanded={expandedNow}
              onToggleExpand={() => onToggleCommentExpand(item.id)}
              onPullRequestClick={onPullRequestClick}
              onPreviewRequest={onPreviewRequest}
            />
          )
        }}
      />
      <ScrollToBottomButton
        visible={!atBottom && items.length > 0}
        onClick={() => scrollBackToLatest(virtuosoRef.current)}
      />
    </div>
  )
}
