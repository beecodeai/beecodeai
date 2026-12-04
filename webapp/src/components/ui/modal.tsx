import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import * as React from 'react'
import { useIsDesktop } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from './drawer'

/**
 * 弹层外壳：一个组件、两种平台外壳。
 *
 * - 桌面（≥ 768px）用居中对话框，遮罩盖满整个窗口；
 * - 手机（< 768px）用底部抽屉，接 Android 返回键。
 *
 * 页面只声明「这是什么场景」，不写平台判断：
 * - confirm：确认与公告（关闭任务、删除团队、只读提示、更新服务器、导出 PDF）。标题居中、
 *   说明左对齐；按钮全宽上下排（主操作在上、取消在下）。没有选择时只有单个「好的」，同样全宽。
 * - content：只读详情 / 筛选 / 设置。桌面右上角 X 关闭；底部只放该场景的动作（详情没有、
 *   筛选是「重置 / 应用」）。手机底部抽屉靠遮罩 / 返回键 / 把手关闭。
 * - edit：单字段编辑。标题居中；桌面整窗居中，手机锚在界面上部 12%（软键盘弹起时输入框不被遮挡）。
 * 整页表单（添加同步目标、设备配对、备份导出）不是 Modal，走整页 + 左上返回。
 *
 * 高度：
 * - content 变体桌面居中对话框与手机底部抽屉同一口径：min-h-[33vh] 下限、max-h-[85vh] 上限，
 *   超出由内容区内部滚动。短内容也有一致体量，避免同一个弹层高度忽大忽小。
 *   （手机抽屉的 33vh 下限在 drawer.tsx；这里补齐桌面。）
 * - 确实要随内容收缩的短弹层（错误详情、单行提示）传 fitContent 退出下限。
 * - confirm / edit 不加下限（两端一致）：确认弹层和单字段编辑本来就跟着内容走。
 *
 * 关闭：
 * - confirm / edit：不加右上角 X，底部必须有「取消 / 关闭」。
 * - content：桌面右上角 X；手机底部抽屉，靠遮罩 / 返回键 / 把手关闭。没有头部返回按钮，
 *   需要「返回上一层」时用底部动作区（如筛选的「返回」）。
 * - 点遮罩：桌面只有 content 关闭（confirm 是有后果的决定、edit 有输入）；手机 content / confirm
 *   关闭；有未提交输入的弹层传 maskClosable={false}；busy 时两端都不关。
 * 焦点：打开时焦点进弹层容器（不落在危险按钮上），关闭后回到触发元素。
 * 提交中（busy）：遮罩、Esc、返回键都不关闭。
 */
export type ModalVariant = 'confirm' | 'content' | 'edit'

interface ModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  variant?: ModalVariant
  /** 提交中：禁止关闭 */
  busy?: boolean
  /**
   * 点遮罩是否关闭。
   * - 桌面：只对 content 生效；confirm（有后果的决定）和 edit（输入中）不参与。
   * - 手机：对 content / confirm 生效；edit 不参与。
   * 有未提交输入的弹层传 false，防误丢；busy 时任何变体都不关。
   *
   * 只拦「点遮罩」——拖拽 / 把手不受影响（vaul 的同名 dismissible 会一起禁掉拖拽，
   * 那样手机只剩返回键能关，是出口陷阱，所以这里单独命名）。
   */
  maskClosable?: boolean
  title: React.ReactNode
  description?: React.ReactNode
  /** 标题行上方的自定义行（如变更详情的链接行）；不在 h2 里，标题语义仍只有 title */
  headerTop?: React.ReactNode
  /** 与标题同行的右侧动作（如状态 + 刷新）；同样不在 h2 里 */
  titleAction?: React.ReactNode
  /**
   * 标题对齐：默认跟随变体（confirm/edit 居中、content 左对齐、手机抽屉一律居中）。
   * 传 start 让手机抽屉也左对齐——多行标题栏（链接行 + 标题 + 右侧动作）不能居中排。
   */
  titleAlign?: 'start' | 'center'
  /** 标题/说明之后的自定义行（如错误行、阻塞原因、复制引用） */
  headerExtra?: React.ReactNode
  /**
   * 关闭后的焦点回收。传了它，Modal 不再自己把焦点还给打开它的元素，改由调用方决定
   * （例如任务流程要把焦点交还编辑器，Ctrl/⌘+Enter 才能继续用）。
   * 对应 Radix / vaul 的 onCloseAutoFocus，两种外壳都透传。
   */
  onCloseAutoFocus?: (event: Event) => void
  /** 底部动作区；confirm / content 变体自动全宽排布 */
  footer?: React.ReactNode
  children?: React.ReactNode
  className?: string
  /** 内容区样式：默认带 24px 内边距；整幅内容（如分组自带 padding）传「px-0 py-0」 */
  bodyClassName?: string
  /**
   * 退出「content 变体的 33vh 下限」，让弹层随内容收缩。
   *
   * 只给内容确实很短的弹层用（错误详情、单行提示）；详情 / 列表 / 选择器不要传，
   * 否则短内容会把弹层压成一个高度忽大忽小的小壳。和 DrawerContent 的同名参数同义。
   */
  fitContent?: boolean
  /**
   * 键盘弹出时是否让 vaul 重新定位输入区（vaul 默认 true）。
   *
   * vaul 在键盘弹出时把抽屉高度写死成当时的高度、收起后再写回；这期间底部安全区
   * 从 0 变回 16px，写死的高度就比内容少 16px——内容区出现内部滚动、底部工具栏被裁。
   * 高度随内容自适应的弹层（创建任务）传 false：键盘交给 WebView 自身的 resize，
   * 抽屉按内容高度重新贴到键盘上沿。
   */
  repositionInputs?: boolean
  /**
   * 手机上也用居中对话框，而不是底部抽屉。
   *
   * 只给「叠在底部抽屉之上」的确认用：再叠一层抽屉会切掉下层标题，
   * 用户看到的像是界面被裁掉了。普通确认仍走手机抽屉。
   */
  forceDialog?: boolean
  /**
   * 不渲染可见标题：标题与说明只留给屏幕阅读器，弹层仍有可访问名称。
   *
   * 只给「tabs / 首行控件本身就是头部」的弹层用（如 @ 成员选择器），让内容从顶部开始：
   * - 桌面：头部整行收起，关闭 X 浮到右上角（top 16、size 40），与首行 44–49px 的控件垂直居中；
   *   内容顶部内距由调用方给（PickerModal 给 12px）。
   * - 手机：头部只剩 sr-only（抽屉本来就没有 X）。
   * 与 headerTop / titleAction / headerExtra 互斥：标题行都不渲染了，这些附加行没有位置。
   */
  titleHidden?: boolean
}

export function Modal({
  open,
  onOpenChange,
  variant = 'content',
  busy = false,
  maskClosable = true,
  title,
  description,
  headerTop,
  titleAction,
  titleAlign,
  headerExtra,
  footer,
  children,
  className,
  bodyClassName,
  fitContent = false,
  repositionInputs,
  forceDialog = false,
  titleHidden = false,
  onCloseAutoFocus,
}: ModalProps) {
  const desktop = useIsDesktop()
  const contentRef = React.useRef<HTMLDivElement>(null)
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const busyRef = React.useRef(busy)
  busyRef.current = busy
  // 有输入/草稿的弹层不能靠点遮罩丢掉内容。
  const canDismissByMask = maskClosable && variant !== 'edit'
  /**
   * 这次按下是不是发生在另一层弹层里（同级子弹层 / 另一层对话框）。
   *
   * 子弹层各自 portal，Radix 不把它们当成本层的嵌套分支；触摸时外点事件还会晚到——
   * 等它到达时子弹层已经关闭、DOM 也卸载了，event.target 上查不到祖先。
   * 所以在 pointerdown 捕获阶段先记下来，外点事件用它判断，不用 DOM 祖先。
   */
  const outsideStartedInLayerRef = React.useRef(false)
  React.useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      outsideStartedInLayerRef.current = Boolean(
        target?.closest?.('[data-vaul-drawer], [role="dialog"]'),
      )
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open])
  // 桌面只有 content 参与点遮罩关闭：confirm 是有后果的决定，要明确选。
  const desktopMaskDismiss = canDismissByMask && variant === 'content' && !busy

  // 桌面对话框与手机整页都不在 vaul 里，Android 返回键要在这里补：
  // 关闭路径与「取消」完全一致，busy 时忽略。
  const dialogShell = desktop || variant === 'edit' || forceDialog
  React.useEffect(() => {
    if (!open || !dialogShell) return
    return pushOverlayBackHandler(() => {
      if (!busyRef.current) onOpenChangeRef.current(false)
    })
  }, [open, dialogShell])

  const handleOpenAutoFocus = (event: Event) => {
    event.preventDefault()
    contentRef.current?.focus()
  }

  // 关闭后焦点回到打开它的元素。桌面对话框 Radix 会还一次（同一个元素，幂等）；
  // 手机抽屉关闭后 vaul 不会自己还，这里统一兜住。调用方给了 onCloseAutoFocus 就交给它。
  const openerRef = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => {
    if (onCloseAutoFocus) return
    if (open) {
      const active = document.activeElement
      openerRef.current = active instanceof HTMLElement ? active : null
      return
    }
    const opener = openerRef.current
    openerRef.current = null
    if (opener && document.contains(opener)) {
      const frame = requestAnimationFrame(() => opener.focus())
      return () => cancelAnimationFrame(frame)
    }
  }, [open, onCloseAutoFocus])

  // 手机底部抽屉的标题一律居中（与把手同一条中轴）；桌面对话框只有确认/公告类居中。
  const drawerTitleClassName = cn(
    'text-lg font-semibold leading-none tracking-tight text-foreground',
    titleAlign === 'start' ? 'text-left' : 'text-center',
  )
  const dialogTitleClassName = cn(
    'text-lg font-semibold leading-none tracking-tight text-foreground',
    titleAlign === 'start'
      ? 'text-left'
      : (variant === 'confirm' || variant === 'edit') && 'text-center',
  )
  // 说明一律左对齐：公告卡的标题、按钮居中，正文仍跟左线，长文本才好读。
  const descriptionClassName = 'mt-3 text-left text-sm leading-6 text-muted-foreground'
  // 每个变体只写自己需要的宽度规则，不要同时出现 w-full / w-auto：两个同权重
  // 任意变体类在产物里的先后顺序会随构建变化，宽度就会时对时错（真机 edit 弹层踩过）。
  const footerClassName = cn(
    'flex flex-col',
    variant === 'confirm' ? 'gap-3 [&>button]:w-full' : 'gap-2',
    // content 底部动作：两端都等宽占满整行（重置 / 应用各占一半），只有一个动作时全宽。
    // 不用分割线，靠 pt-4 留白和内容分开（弹层里用留白分组）。
    variant === 'content' && 'flex-row gap-3 pt-4 [&>*]:flex-1',
    // edit 底部动作：横排各占 50%、标准高度（h-11）、间距 8。
    variant === 'edit' && 'flex-row gap-2 [&>button]:flex-1',
  )

  const header = (
    Title: React.ComponentType<{ className?: string; children?: React.ReactNode }>,
    Description: React.ComponentType<{ className?: string; children?: React.ReactNode }>,
    titleClass: string,
    closeSlot?: React.ReactNode,
  ) => (
    <>
      {/*
       * 两栏只包「头部主体 + X」：说明和 headerExtra 在网格下方、占满整宽。
       * X 的垂直位置只跟头部主体有关——没有 headerTop 时与标题行居中，有 headerTop
       * （链接行）时与第一行顶对齐；说明/补充行不会再被 X 挤窄，也不会把 X 拽到块中间。
       */}
      <div
        className={cn(
          closeSlot && 'grid grid-cols-[minmax(0,1fr)_auto] gap-3',
          closeSlot && (headerTop ? 'items-start' : 'items-center'),
        )}
      >
        <div className="min-w-0">
          {/* 标题行上方的独立行（链接行）：不在 h2 里，屏幕阅读器读到的标题仍只有 title。 */}
          {headerTop && <div className="text-left">{headerTop}</div>}
          <div className="flex items-start gap-3">
            <Title className={cn(titleClass, 'min-w-0 flex-1')}>{title}</Title>
            {/* 与标题同行的右侧动作（状态 + 刷新）：同样放在 h2 外。 */}
            {titleAction && <div className="shrink-0">{titleAction}</div>}
          </div>
        </div>
        {closeSlot}
      </div>
      {description && <Description className={descriptionClassName}>{description}</Description>}
      {/* headerExtra 承载错误行 / 阻塞原因，跟说明一样左对齐（confirm 的标题居中不影响它）。 */}
      {headerExtra && <div className="text-left">{headerExtra}</div>}
    </>
  )

  // content 变体的关闭出口：常规头部在右上角；去标题时浮到首行右侧（同一颗按钮，只换定位）。
  const closeButton = (
    <DialogPrimitive.Close
      aria-label="关闭"
      disabled={busy}
      className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
    >
      <X size={18} />
    </DialogPrimitive.Close>
  )

  const body = (
    <>
      {children && (
        <div className={cn('min-h-0 flex-1 overflow-y-auto px-6 py-4', bodyClassName)}>
          {children}
        </div>
      )}
      {footer && (
        <footer className={cn('shrink-0 px-6 pb-6 pt-2', footerClassName)}>{footer}</footer>
      )}
    </>
  )

  if (dialogShell) {
    return (
      <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
          <DialogPrimitive.Content
            ref={contentRef}
            tabIndex={-1}
            onOpenAutoFocus={handleOpenAutoFocus}
            // 桌面 content 点遮罩关闭（有草稿的调用点传 maskClosable={false}）；
            // confirm / edit / busy 保持不关。
            onPointerDownOutside={(event) => {
              const startedInLayer = outsideStartedInLayerRef.current
              outsideStartedInLayerRef.current = false
              if (!desktopMaskDismiss || startedInLayer) event.preventDefault()
            }}
            onInteractOutside={(event) => {
              // 只放行鼠标 / 触摸点遮罩；焦点移出（切到别的窗口）不关闭。
              // 按在另一层弹层里（子弹层）的点击不算「点外面」。
              const startedInLayer = outsideStartedInLayerRef.current
              if (
                !desktopMaskDismiss ||
                startedInLayer ||
                event.detail.originalEvent.type !== 'pointerdown'
              ) {
                event.preventDefault()
              }
            }}
            onEscapeKeyDown={(event) => {
              if (busy) event.preventDefault()
            }}
            onCloseAutoFocus={onCloseAutoFocus}
            className={cn(
              'fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[calc(100%-32px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl bg-background shadow-xl outline-none',
              variant === 'content' ? 'max-w-3xl' : 'max-w-lg',
              // 桌面 content 弹层与手机抽屉同一口径：33vh 下限，短内容也有一致体量；
              // 确实要随内容收缩的短弹层用 fitContent 退出。confirm / edit 不加。
              variant === 'content' && !fitContent && 'min-h-[33vh]',
              'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
              variant === 'edit' && 'max-md:top-[12%] max-md:translate-y-0',
              className,
            )}
          >
            {titleHidden ? (
              <>
                {/* 标题只留给屏幕阅读器；X 浮到右上角，与首行的 44–49px 控件垂直居中。 */}
                <div className="sr-only">
                  <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
                  {description && (
                    <DialogPrimitive.Description>{description}</DialogPrimitive.Description>
                  )}
                </div>
                <div className="absolute right-4 top-4">{closeButton}</div>
              </>
            ) : (
              <DialogHeader
                className={cn(
                  'relative shrink-0 px-6 pt-6',
                  variant === 'confirm' && 'text-center',
                )}
              >
                {header(
                  DialogPrimitive.Title,
                  DialogPrimitive.Description,
                  dialogTitleClassName,
                  variant === 'content' ? closeButton : undefined,
                )}
              </DialogHeader>
            )}
            {body}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    )
  }

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}
      dismissible={!busy}
      repositionInputs={repositionInputs}
    >
      <DrawerContent
        ref={contentRef}
        // confirm / edit 跟着内容走（和桌面同一口径），不再吃共享外壳的下限。
        fitContent={fitContent || variant !== 'content'}
        tabIndex={-1}
        onOpenAutoFocus={handleOpenAutoFocus}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault()
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        // 只拦「点遮罩」：有草稿的弹层（canDismissByMask=false）不能靠点外面丢内容；
        // 拖拽 / 把手仍然走 vaul 的 dismissible，保持可下滑关闭。
        onPointerDownOutside={(event) => {
          const startedInLayer = outsideStartedInLayerRef.current
          outsideStartedInLayerRef.current = false
          if (busy || !canDismissByMask || startedInLayer) event.preventDefault()
        }}
        className="max-h-[85vh]"
      >
        {titleHidden ? (
          <div className="sr-only">
            <DrawerTitle>{title}</DrawerTitle>
            {description && <DrawerDescription>{description}</DrawerDescription>}
          </div>
        ) : (
          <DrawerHeader
            className={cn(
              'relative shrink-0 px-6 pt-6',
              variant === 'confirm' ? 'text-center' : 'text-left',
            )}
          >
            {header(DrawerTitle, DrawerDescription, drawerTitleClassName)}
          </DrawerHeader>
        )}
        {body}
      </DrawerContent>
    </Drawer>
  )
}

/** 弹层头部容器（仅在需要自定义结构时使用）。 */
function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col', className)} {...props} />
}
