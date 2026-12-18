import { type ComponentProps, type RefObject, useMemo } from 'react'
import { ImageSizeContext } from '@/components/markdown/markdown-content'
import { type MermaidCache, MermaidCacheContext } from '@/components/markdown/mermaid-block'
import {
  isProcessItem,
  type TaskDisplayItem,
  TaskDisplayItemContent,
  taskDisplayItemKey,
} from './task-display-items'
import { type TaskListHandle, TaskVirtualList } from './task-virtual-list'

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
  listRef: RefObject<TaskListHandle | null>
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
  listRef,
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
  const cache = useMemo(
    () => ({
      taskId,
      diagrams: new Map() as MermaidCache,
      images: new Map<string, { width: number; height: number }>(),
    }),
    [taskId],
  )
  return (
    <div data-capture-region className="relative flex min-h-0 flex-1 flex-col">
      <ImageSizeContext.Provider value={cache.images}>
        <MermaidCacheContext.Provider value={cache.diagrams}>
          <TaskVirtualList
            ref={listRef}
            data={items}
            heightEstimates={heightEstimates}
            itemContent={(index, item) => {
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
                  onExpandProcess={() => {
                    listRef.current?.prepareResize(index)
                    onExpandProcess(item.id)
                  }}
                  processExpanded={processExpanded}
                  onCollapseProcess={() => {
                    listRef.current?.prepareResize(index, 8)
                    onCollapseProcess(item.id)
                  }}
                  expanded={expandedNow}
                  onToggleExpand={() => {
                    listRef.current?.prepareResize(index)
                    onToggleCommentExpand(item.id)
                  }}
                  onPullRequestClick={onPullRequestClick}
                  onPreviewRequest={onPreviewRequest}
                />
              )
            }}
          />
        </MermaidCacheContext.Provider>
      </ImageSizeContext.Provider>
    </div>
  )
}
