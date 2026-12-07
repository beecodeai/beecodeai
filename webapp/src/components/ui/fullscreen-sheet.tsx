import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import * as React from 'react'
import { Button } from '@/components/ui'
import { useIsDesktop } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'

/**
 * 视口级弹层外壳，两种场景档（与 `modal.tsx` 的分档同一个断点）。
 *
 * - form：表单类（添加同步目标、分享到任务、开启无线调试、导出备份）。
 *   桌面 ≥768px 渲染居中对话框：黑色遮罩 + 卡片（宽度见 `FORM_DIALOG_MAX_WIDTH`、
 *   最高 85vh、标题左、关闭 X 在右上、正文内部滚动、底部动作固定）。
 *   手机 <768px 保持整页：左上 X、居中标题、无遮罩。
 * - viewer：查看器类（附件整屏预览、图表预览、画面查看），两端整页。
 *
 * 为什么用 `useIsDesktop()` 分两套 DOM 而不是只写 `md:` 类名：两套同时挂载会让
 * 焦点、返回键和滚动落到看不见的那一套上（`modal.tsx` 里同一个结论）。
 *
 * 宽度语义只属于内容组件（附件正文的 `document` = 1080），这一层不持有宽度，
 * 正文区永远通栏——否则滚动条会停在内容列的右缘而不是视口/卡片边缘。
 *
 * 关闭只有一条路：X / Esc / Android 返回都走 `onClose`，`closeDisabled` 时三条
 * 路都 no-op。返回注册在 `overlay-back` 栈上，后打开的层先关。
 * 两种档都不点遮罩关闭：表单有输入、查看器有位置，误点会丢状态。
 *
 * 焦点：打开时进内容容器（不落在 X 上），关闭由 Radix 还给触发元素。
 */

/** 桌面对话框宽度常量（CSS px）。三字段表单在这一宽度内一行收得住（输入框 736）。 */
export const FORM_DIALOG_MAX_WIDTH = 768

export interface FullscreenSheetProps {
  open: boolean
  /** 唯一关闭入口：X / Esc / Android 返回都走它。 */
  onClose: () => void
  /** 可访问名称；默认页头可见，自定义 header / 无页头时只留给屏幕阅读器。 */
  title: React.ReactNode
  /** 自定义头部（查看器工具栏）；null = 不渲染可见页头。 */
  header?: React.ReactNode | null
  /** 不能关闭的阶段（例如导出正在恢复服务）：X / Esc / 返回全部 no-op。 */
  closeDisabled?: boolean
  /**
   * 场景档：form 桌面为居中对话框、手机为整页；viewer 两端整页。
   * 默认 form——这个壳的既有用途都是「整页表单」。
   */
  variant?: 'form' | 'viewer'
  footer?: React.ReactNode
  /** 壳的背景 / 文字色（黑底查看器）。 */
  className?: string
  /** 内容区滚动 / 内边距覆盖。 */
  bodyClassName?: string
  children?: React.ReactNode
}

export function FullscreenSheet({
  open,
  onClose,
  title,
  header,
  closeDisabled = false,
  variant = 'form',
  footer,
  className,
  bodyClassName,
  children,
}: FullscreenSheetProps) {
  const desktop = useIsDesktop()
  // 只有表单档在桌面换对话框；查看器两端整页（全屏看图是惯例）。
  const dialog = variant === 'form' && desktop

  const contentRef = React.useRef<HTMLDivElement>(null)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const closeDisabledRef = React.useRef(closeDisabled)
  closeDisabledRef.current = closeDisabled

  const requestClose = React.useCallback(() => {
    if (closeDisabledRef.current) return
    onCloseRef.current()
  }, [])

  // 关闭后焦点回到打开它的元素（键盘 / 鼠标打开时；触屏点按不会给按钮焦点）。
  // 关闭态持续记录 focusin：Radix 的 FocusScope 在打开时会把焦点移进内容，
  // 等 open 变 true 再读 activeElement 已经晚了。关闭时拦下 Radix 默认的
  // 「还给 Trigger / body」，改还给我们记录的元素。
  const lastFocusedRef = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => {
    if (open) return
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) lastFocusedRef.current = event.target
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [open])

  // 只按 open 注册；回调用 ref 读最新值，调用方每次渲染传新函数也不会反复重注册。
  React.useEffect(() => {
    if (!open) return
    return pushOverlayBackHandler(requestClose)
  }, [open, requestClose])

  const closeButton = (
    <DialogPrimitive.Close asChild>
      <Button
        variant="ghost"
        size="icon"
        className="size-11"
        aria-label="关闭"
        disabled={closeDisabled}
      >
        <X size={20} />
      </Button>
    </DialogPrimitive.Close>
  )

  const defaultHeader = dialog ? (
    // 对话框：标题左、关闭在右（桌面弹层的通行排布）。
    <header className="shrink-0 border-b border-border bg-background">
      <div className="grid h-[52px] grid-cols-[minmax(0,1fr)_44px] items-center gap-2 px-4">
        <DialogPrimitive.Title className="min-w-0 truncate text-left text-[17px] font-semibold text-foreground">
          {title}
        </DialogPrimitive.Title>
        {closeButton}
      </div>
    </header>
  ) : (
    // 整页：左上 X、居中标题（手机上的既有形态）。
    <header
      className="shrink-0 border-b border-border bg-background"
      style={{ marginTop: 'var(--safe-area-top)' }}
    >
      <div className="grid h-[52px] grid-cols-[44px_minmax(0,1fr)_44px] items-center px-2">
        {closeButton}
        <DialogPrimitive.Title className="min-w-0 truncate text-center text-[17px] font-semibold text-foreground">
          {title}
        </DialogPrimitive.Title>
        <span aria-hidden="true" />
      </div>
    </header>
  )

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && requestClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-testid="sheet-overlay"
          className={cn('fixed inset-0 z-50', dialog ? 'bg-black/25' : 'bg-background')}
        />
        <DialogPrimitive.Content
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-shell={dialog ? 'dialog' : 'page'}
          onOpenAutoFocus={(event) => {
            // 焦点进容器，不落到 X；屏幕阅读器先读标题。
            event.preventDefault()
            contentRef.current?.focus()
          }}
          onEscapeKeyDown={(event) => {
            // 交给 Radix 走 onOpenChange(false) → requestClose；只有不能关闭的阶段才拦下。
            if (closeDisabled) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            const opener = lastFocusedRef.current
            if (!opener || !document.contains(opener) || opener === document.body) return
            event.preventDefault()
            opener.focus()
          }}
          // 两种档都没有「外面」可按：表单有输入、查看器有位置，误点不关闭。
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          className={cn(
            'fixed z-50 flex min-h-0 flex-col overflow-hidden bg-background text-foreground outline-none',
            dialog
              ? 'left-1/2 top-1/2 max-h-[85vh] w-[calc(100vw-48px)] -translate-x-1/2 -translate-y-1/2 rounded-2xl shadow-2xl'
              : 'inset-0',
            className,
          )}
          style={
            dialog
              ? ({ maxWidth: FORM_DIALOG_MAX_WIDTH } as React.CSSProperties)
              : ({
                  height: 'var(--app-height, 100%)',
                  // 查看器工具栏（AttachmentPreviewToolbar）读这个变量：由壳承接根节点，
                  // 调用方不再各自设置。
                  '--preview-safe-top': 'var(--safe-area-top)',
                } as React.CSSProperties)
          }
        >
          {header === undefined ? null : (
            <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          )}
          {header === undefined ? defaultHeader : header}
          {/* 正文区永远通栏：宽度约束属于内容组件，不属于外壳。 */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div className={cn('min-h-0 flex-1 overflow-y-auto', bodyClassName)}>{children}</div>
            {footer ? (
              <footer
                className="shrink-0 border-t border-border bg-background px-4 pt-3"
                style={{ paddingBottom: 'calc(16px + var(--safe-area-bottom))' }}
              >
                {footer}
              </footer>
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
