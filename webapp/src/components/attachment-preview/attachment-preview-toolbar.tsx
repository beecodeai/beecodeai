import { ArrowLeft, X } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AttachmentPreviewToolbarProps {
  title: string
  onClose: () => void
  actions?: React.ReactNode
  titleContent?: React.ReactNode
  tone?: 'light' | 'dark' | 'white'
  nested?: boolean
  /**
   * 右侧动作位预留几个 36px 按钮的宽度；左右两侧始终等宽，标题才在屏幕正中。
   * 默认一个：既有预览的标题可用宽度不受影响，只有右侧真放两个按钮的预览
   * （外链预览的刷新 / 更多）才需要放宽。
   */
  actionSlots?: 1 | 2
  /** 右侧动作前的附加控件（例如图片预览的缩放控件）。 */
  trailing?: React.ReactNode
  /**
   * 桌面端给左右两侧同一个固定宽度，标题才能在工具栏正中。
   * 图片预览加了缩放控件时传入；不传时沿用 actionSlots 的窄槽。
   */
  balancedSlotClass?: string
}

export function AttachmentPreviewToolbar({
  title,
  onClose,
  actions,
  titleContent,
  tone = 'light',
  nested = false,
  actionSlots = 1,
  trailing,
  balancedSlotClass,
}: AttachmentPreviewToolbarProps) {
  const dark = tone === 'dark'
  const white = tone === 'white'
  const sideSlot = balancedSlotClass ?? (actionSlots === 2 ? 'min-w-[4.5rem]' : 'size-9')

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-2 border-b px-3 pb-2',
        dark
          ? 'border-white/10 bg-black/95 text-white'
          : white
            ? 'border-slate-200 bg-white text-slate-900'
            : 'border-border bg-background',
      )}
      style={{ paddingTop: 'calc(8px + var(--preview-safe-top, 0px))' }}
    >
      <div className={cn('flex shrink-0 items-center', sideSlot)}>
        <button
          type="button"
          onClick={onClose}
          className={cn(
            'flex size-11 shrink-0 items-center justify-center rounded-full transition-all active:scale-95',
            dark ? 'bg-white/10 hover:bg-white/20' : 'bg-slate-100 hover:bg-slate-200',
          )}
          aria-label={nested ? '返回上一层' : '关闭预览'}
        >
          {nested ? (
            <ArrowLeft size={18} className={dark ? 'text-white' : 'text-slate-700'} />
          ) : (
            <X size={20} className={dark ? 'text-white' : 'text-slate-700'} />
          )}
        </button>
      </div>
      <div className="min-w-0 flex-1">
        {titleContent ?? (
          <div className="truncate text-center text-sm font-medium" title={title}>
            {title}
          </div>
        )}
      </div>
      <div className={cn('flex shrink-0 items-center justify-end gap-2', sideSlot)}>
        {trailing}
        {actions}
      </div>
    </div>
  )
}
