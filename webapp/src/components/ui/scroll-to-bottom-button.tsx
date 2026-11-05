import { ArrowDown } from 'lucide-react'

/**
 * 回到最新：对话列表离开底部时浮在右下角，点击平滑回到底部。
 *
 * 只负责显示与点击；可见性由列表的 atBottom 状态决定。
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
