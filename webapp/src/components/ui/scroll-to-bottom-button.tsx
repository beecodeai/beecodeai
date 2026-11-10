import { ArrowDown } from 'lucide-react'
import { useState } from 'react'
import type { VirtuosoHandle } from 'react-virtuoso'

/**
 * 「回到最新」的显示阈值：列表挂载时的整屏高度。
 *
 * 不用当前可视高度：键盘弹出会把页面压矮，按压矮后的高度算，剩余距离（约等于键盘
 * 高度）会超过阈值，仍会误判成离开底部。手机竖屏键盘约半屏，整屏高度始终大于它。
 */
export function useBackToLatestThreshold(): number {
  const [height] = useState(() => window.innerHeight)
  return height
}

/** 长列表平滑滚动会逐条渲染并反复校正；按钮只在距底超过一屏时出现，直接跳到底。 */
export function scrollBackToLatest(handle: VirtuosoHandle | null): void {
  handle?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' })
}

/**
 * 回到最新：列表距底超过一屏时浮在右下角，点击直接回到底部。
 *
 * 只负责显示与点击；可见性由列表按整屏阈值给出的 atBottom 状态决定。
 */
export function ScrollToBottomButton({
  visible,
  onClick,
}: {
  visible: boolean
  onClick: () => void
}) {
  if (!visible) return null
  return (
    <button
      type="button"
      aria-label="回到最新"
      title="回到最新"
      onClick={onClick}
      className="animate-scroll-button-enter absolute right-3 bottom-3 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/85 text-slate-500 shadow-[0_2px_10px_rgba(15,23,42,0.14)] ring-1 ring-black/5 backdrop-blur-md transition-transform active:scale-95 lg:right-4 lg:bottom-4"
    >
      <ArrowDown size={18} />
    </button>
  )
}
