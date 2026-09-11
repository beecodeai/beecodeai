import { ArrowLeft, X } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AttachmentPreviewToolbarProps {
  title: string
  onClose: () => void
  actions?: React.ReactNode
  titleContent?: React.ReactNode
  tone?: 'light' | 'dark' | 'white'
  nested?: boolean
}

export function AttachmentPreviewToolbar({
  title,
  onClose,
  actions,
  titleContent,
  tone = 'light',
  nested = false,
}: AttachmentPreviewToolbarProps) {
  const dark = tone === 'dark'
  const white = tone === 'white'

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
      <button
        type="button"
        onClick={onClose}
        className={cn(
          'flex size-9 shrink-0 items-center justify-center rounded-full transition-all active:scale-95',
          dark ? 'bg-white/10 hover:bg-white/20' : 'bg-slate-100 hover:bg-slate-200',
        )}
        aria-label={nested ? '返回上一层' : '关闭预览'}
      >
        {nested ? (
          <ArrowLeft size={18} className={dark ? 'text-white' : 'text-slate-700'} />
        ) : (
          <X size={18} className={dark ? 'text-white' : 'text-slate-700'} />
        )}
      </button>
      <div className="min-w-0 flex-1">
        {titleContent ?? (
          <div className="truncate text-center text-sm font-medium" title={title}>
            {title}
          </div>
        )}
      </div>
      <div className="flex size-9 shrink-0 items-center justify-center">{actions}</div>
    </div>
  )
}
