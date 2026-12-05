import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import * as React from 'react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'

/**
 * 整页弹层外壳（视口级）。
 *
 * 这一层承接 `modal.tsx` 里已经写明的分类：整页表单 / 整页层不是 Modal。
 * 它只服务「用户进入一个任务态页面」的层：设备配对、添加同步目标、导出备份、
 * 系统分享选任务，以及整屏的附件 / 图表 / 画面查看器。任务详情里的附件预览是
 * 面板内层（`TaskAttachmentPreview`），不是视口层，不要用这个壳。
 *
 * 与 Modal 的边界：
 * - 两端都是全窗口，没有手机抽屉 / 桌面对话框分支；
 * - 不点遮罩关闭、不做 zoom/fade 动画；
 * - 页头只有一个默认形态（52px、左 X、居中标题）；查看器用 `header` 插槽保留
 *   自己的工具栏（`AttachmentPreviewToolbar`），不强行统一。
 *
 * 关闭只有一条路：X / Esc / Android 返回都走 `onClose`，`closeDisabled` 时三条
 * 路都 no-op。返回注册在 `overlay-back` 栈上，后打开的层先关。
 *
 * 焦点：打开时进内容容器（不落在 X 上），关闭由 Radix 还给触发元素。
 */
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
  footer?: React.ReactNode
  /** 壳的背景 / 文字色（黑底查看器）。 */
  className?: string
  /** 内容区滚动 / 内边距覆盖。 */
  bodyClassName?: string
  /**
   * 内容列宽度：
   * - readable：桌面 ≥768px 收敛到 max-w-3xl 居中，表单不长行横跨整屏；
   * - full：查看器通栏（图片 / 视频 / 图表）。
   */
  contentWidth?: 'readable' | 'full'
  children?: React.ReactNode
}

export function FullscreenSheet({
  open,
  onClose,
  title,
  header,
  closeDisabled = false,
  footer,
  className,
  bodyClassName,
  contentWidth = 'readable',
  children,
}: FullscreenSheetProps) {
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

  const defaultHeader = (
    <header
      className="shrink-0 border-b border-border bg-background"
      style={{ marginTop: 'var(--safe-area-top)' }}
    >
      <div className="grid h-[52px] grid-cols-[44px_minmax(0,1fr)_44px] items-center px-2 md:mx-auto md:w-full md:max-w-3xl">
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
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background" />
        <DialogPrimitive.Content
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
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
          // 整页层没有「外面」：遮罩/内容外的点击不关闭，也不影响上层 Modal 自己处理外点。
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          className={cn(
            'fixed inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-background text-foreground outline-none',
            className,
          )}
          style={
            {
              height: 'var(--app-height, 100%)',
              // 查看器工具栏（AttachmentPreviewToolbar）读这个变量：由壳承接根节点，
              // 调用方不再各自设置。
              '--preview-safe-top': 'var(--safe-area-top)',
            } as React.CSSProperties
          }
        >
          {header === undefined ? null : (
            <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          )}
          {header === undefined ? defaultHeader : header}
          <div
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              contentWidth === 'readable' && 'md:mx-auto md:w-full md:max-w-3xl',
            )}
          >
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
