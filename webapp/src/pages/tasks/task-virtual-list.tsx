import {
  observeElementOffset,
  useVirtualizer,
  type VirtualizerOptions,
} from '@tanstack/react-virtual'
import {
  type ReactNode,
  type Ref,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  ScrollToBottomButton,
  useBackToLatestThreshold,
} from '@/components/ui/scroll-to-bottom-button'
import { type TaskDisplayItem, taskDisplayItemKey } from './task-display-items'

type Options = VirtualizerOptions<HTMLDivElement, HTMLDivElement, string>
// column-reverse 的 scrollTop 从底部的 0 向上变负。库和测量值统一用距底距离。
const observeFromBottom: Options['observeElementOffset'] = (instance, notify) =>
  observeElementOffset(instance, (offset, moving) => notify(Math.max(0, -offset), moving))
const scrollFromBottom: Options['scrollToFn'] = (
  offset,
  { adjustments = 0, behavior },
  instance,
) => {
  instance.scrollElement?.scrollTo({ top: -(offset + adjustments), behavior })
}

export interface TaskListHandle {
  scrollToIndex(
    target:
      | { index: 'LAST'; align: 'end'; behavior?: ScrollBehavior }
      | { index: number; align: 'start'; offset: number },
  ): void
}

interface Props {
  ref: Ref<TaskListHandle>
  data: TaskDisplayItem[]
  heightEstimates: number[]
  itemContent: (index: number, item: TaskDisplayItem) => ReactNode
}

interface Anchor {
  key: string
  // 该行上沿相对列表视口的位置
  top: number
  end?: number
  scrollTop?: number
}

export function TaskVirtualList({ ref, data, heightEstimates, itemContent }: Props) {
  const viewport = useRef<HTMLDivElement>(null)
  const threshold = useBackToLatestThreshold()
  const [showLatest, setShowLatest] = useState(false)
  const anchor = useRef<Anchor | null>(null)
  const keys = useCallback((i: number) => taskDisplayItemKey(data[data.length - 1 - i]!), [data])
  const list = useVirtualizer<HTMLDivElement, HTMLDivElement, string>({
    count: data.length,
    getScrollElement: () => viewport.current,
    getItemKey: keys,
    estimateSize: (i) => heightEstimates[data.length - 1 - i]!,
    observeElementOffset: observeFromBottom,
    scrollToFn: scrollFromBottom,
    // 两行摘要每条约 66px，多渲染约一屏。
    overscan: 10,
    // WebKit 惯性滚动中更改总高度会打断手势。这里只推迟滚动条总长更新。
    isScrollingResetDelay: 500,
  })
  list.shouldAdjustScrollPositionOnItemSizeChange = () => false
  const rows = list.getVirtualItems()
  const total = list.getTotalSize()
  const [settledHeight, setSettledHeight] = useState(total)
  const hold =
    list.isScrolling &&
    rows.at(-1)?.index !== data.length - 1 &&
    (list.scrollOffset ?? 0) + (list.scrollRect?.height ?? 0) < settledHeight
  const height = hold ? settledHeight : total
  const remember = () => {
    const el = viewport.current
    if (!el) return
    setShowLatest(-el.scrollTop > threshold)
    // 自动定位触发的 scroll 不能覆盖目标。用户滚离后才改用当前阅读位置。
    if (anchor.current?.scrollTop === el.scrollTop) return
    const row = list.getVirtualItemForOffset(el.clientHeight - el.scrollTop - 1)
    anchor.current = row
      ? { key: row.key, end: row.end, top: el.clientHeight - el.scrollTop - row.end }
      : null
  }
  const latest = (behavior: ScrollBehavior = 'auto') => {
    anchor.current = null
    viewport.current?.scrollTo({ top: 0, behavior })
    if (viewport.current?.scrollTop === 0) remember()
  }
  const align = (point: Anchor) => {
    const { key, top } = point
    const el = viewport.current
    if (!el) return
    const row =
      rows.find((r) => r.key === key) ??
      list.measurementsCache[
        data.length - 1 - data.findIndex((item) => taskDisplayItemKey(item) === key)
      ]
    if (!row || point.end === row.end) return
    point.end = row.end
    const next = Math.min(
      0,
      Math.max(el.clientHeight - el.scrollHeight, el.clientHeight - row.end - top),
    )
    if (Math.abs(el.scrollTop - next) > 0.5) el.scrollTop = next
    point.scrollTop = el.scrollTop
  }
  useImperativeHandle(ref, () => ({
    scrollToIndex(target) {
      if (target.index === 'LAST') {
        latest(target.behavior)
        return
      }
      const item = data[target.index]
      if (!item) return
      anchor.current = { key: taskDisplayItemKey(item), top: -target.offset }
      align(anchor.current)
    },
  }))

  useLayoutEffect(() => {
    if (!hold && settledHeight !== total) setSettledHeight(total)
    if (anchor.current) align(anchor.current)
    else remember()
  })

  return (
    <>
      <div
        ref={viewport}
        data-testid="task-event-list"
        className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto bg-muted/30 [overflow-anchor:none]"
        onScroll={remember}
      >
        <div className="relative mb-auto shrink-0" style={{ height }}>
          {rows
            .slice()
            .reverse()
            .map((row) => {
              const index = data.length - 1 - row.index
              return (
                <div
                  ref={list.measureElement}
                  key={row.key}
                  data-index={row.index}
                  className="absolute w-full"
                  style={{ bottom: row.start }}
                >
                  {itemContent(index, data[index]!)}
                </div>
              )
            })}
        </div>
      </div>
      <ScrollToBottomButton visible={showLatest && data.length > 0} onClick={() => latest()} />
    </>
  )
}
