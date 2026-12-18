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
  prepareResize(index: number, top?: number): void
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
  measureTarget?: boolean
}

export function TaskVirtualList({ ref, data, heightEstimates, itemContent }: Props) {
  const viewport = useRef<HTMLDivElement>(null)
  const threshold = useBackToLatestThreshold()
  const [showLatest, setShowLatest] = useState(false)
  // 图片可能在高亮消退后才加载。用户滚离前，定位行始终以上沿排版。
  const [targetKey, setTargetKey] = useState<string | null>(null)
  const anchor = useRef<Anchor | null>(null)
  const sending = useRef(false)
  const resizing = useRef<string | null>(null)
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
  })
  list.shouldAdjustScrollPositionOnItemSizeChange = () => false
  const rows = list.getVirtualItems()
  const total = list.getTotalSize()
  // WebKit 会把反向容器的高度差计入下一步滚动，停顿后继续滚动也会触发。
  // 回看期间保留滚动条的估算总长，行高和行位置始终用最新测量。
  // 到底、抵达首条或用完旧估长时再更新。裁掉超出估长的缓冲行，避免它们撑高容器。
  const [scrollHeight, setScrollHeight] = useState(total)
  const offset = list.scrollOffset ?? 0
  const atEdge =
    offset === 0 || offset + (list.scrollRect?.height ?? 0) >= Math.min(total, scrollHeight)
  const height = atEdge ? total : scrollHeight
  const remember = () => {
    const el = viewport.current
    if (!el) return
    setShowLatest(-el.scrollTop > threshold)
    // 平滑到底途中，末条首次测量也会改变高度。此时写 scrollTop 会中断浏览器动画。
    if (sending.current && el.scrollTop < 0) return
    sending.current = false
    // 自动定位触发的 scroll 不能覆盖目标。用户滚离后才改用当前阅读位置。
    if (anchor.current?.scrollTop === el.scrollTop) return
    setTargetKey(null)
    const row = list.getVirtualItemForOffset(el.clientHeight - el.scrollTop - 1)
    anchor.current = row
      ? { key: row.key, end: row.end, top: el.clientHeight - el.scrollTop - row.end }
      : null
  }
  const latest = (behavior: ScrollBehavior = 'auto') => {
    anchor.current = null
    setTargetKey(null)
    sending.current = behavior === 'smooth'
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
    // 搜索命中折叠行时，展开后的目标可能超出保留的滚动范围。
    // 先扩到实测总长，再定位，避免把被浏览器截断的位置当成已对齐。
    if (row.end + top > height && total > height) {
      setScrollHeight(total)
      return
    }
    point.end = row.end
    const next = Math.min(
      0,
      Math.max(el.clientHeight - el.scrollHeight, el.clientHeight - row.end - top),
    )
    // 忽略行高取整带来的 1px 差异，写回会中断 WebKit 正在进行的滚动。
    if (Math.abs(el.scrollTop - next) > 1) el.scrollTop = next
    point.scrollTop = el.scrollTop
  }
  useImperativeHandle(ref, () => ({
    prepareResize(index, top) {
      const row = list.measurementsCache[data.length - 1 - index]
      const el = viewport.current
      if (!el || !row) return
      // 展开向下延伸。过程行收起时调用方指定顶部间距。
      sending.current = false
      resizing.current = row.key
      anchor.current = { key: row.key, top: top ?? el.clientHeight - el.scrollTop - row.end }
    },
    scrollToIndex(target) {
      if (target.index === 'LAST') {
        latest(target.behavior)
        return
      }
      sending.current = false
      const item = data[target.index]
      if (!item) return
      anchor.current = { key: taskDisplayItemKey(item), top: -target.offset, measureTarget: true }
      setTargetKey(anchor.current.key)
      align(anchor.current)
    },
  }))

  useLayoutEffect(() => {
    if (scrollHeight !== height) setScrollHeight(height)
    // 跳转时库会延后测量新挂载的行。绘制前先量目标及其下方的缓冲行，
    // 否则展开长消息的第一帧会显示正文中段。
    const point = anchor.current
    if (point?.measureTarget && list.elementsCache.has(point.key)) {
      let changed = false
      for (const row of rows) {
        const node = list.elementsCache.get(row.key)
        const size = node?.offsetHeight
        if (size && size !== row.size) {
          list.resizeItem(row.index, size)
          changed = true
        }
        if (row.key === point.key) break
      }
      // 长卡片也会在布局阶段折叠，用更新后的行高对齐。
      if (changed) return
      point.measureTarget = false
    }
    // 主动收放在绘制前量完，避免先画出底边不动的长卡、下一帧才调回原位。
    const key = resizing.current
    if (key !== null) {
      resizing.current = null
      const node = list.elementsCache.get(key)
      if (node && anchor.current) {
        const size = node.offsetHeight
        // 当前阅读的段落已折起时保留卡片底边，不能把读者带到更新的消息。
        if (anchor.current.top + size <= 0) anchor.current = null
        list.resizeItem(list.indexFromElement(node), size)
        setScrollHeight(list.getTotalSize())
        return
      }
    }
    if (!list.isScrolling) sending.current = false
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
        <div className="relative mb-auto shrink-0 overflow-clip" style={{ height }}>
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
                  // 搜索定位时固定卡片上沿，图片和图表异步变高时向下延伸。
                  style={row.key === targetKey ? { top: height - row.end } : { bottom: row.start }}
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
