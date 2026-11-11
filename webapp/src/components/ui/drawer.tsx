import * as React from 'react'
import { Drawer as VaulDrawer } from 'vaul'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'

type DrawerRootProps = React.ComponentPropsWithoutRef<typeof VaulDrawer.Root>

/**
 * 底部抽屉的统一入口（vaul Root 的包装）。
 *
 * Android 系统返回键在这里一处接管：抽屉打开且受控时注册覆盖层返回处理器，
 * handler 走 onOpenChange(false)——与点遮罩、按 Esc 完全同一条关闭路径，
 * 关闭或卸载时自动注销。调用方不要再各自 pushOverlayBackHandler：会重复注册，
 * 且嵌套弹层重注册的顺序会错乱、返回时关错层。
 *
 * 只依赖 open 注册（回调用 ref 读）：调用方普遍传内联 onOpenChange，
 * 若把它写进依赖，每次渲染都会注销后重注册，把父抽屉顶到覆盖层栈顶。
 */
function Drawer({ open, onOpenChange, ...props }: DrawerRootProps) {
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  React.useEffect(() => {
    if (open !== true || !onOpenChangeRef.current) return
    return pushOverlayBackHandler(() => onOpenChangeRef.current?.(false))
  }, [open])

  return <VaulDrawer.Root open={open} onOpenChange={onOpenChange} {...props} />
}

const DrawerTrigger = VaulDrawer.Trigger
const DrawerPortal = VaulDrawer.Portal

const DrawerOverlay = React.forwardRef<
  React.ElementRef<typeof VaulDrawer.Overlay>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Overlay>
>(({ className, ...props }, ref) => (
  <VaulDrawer.Overlay
    ref={ref}
    className={cn('fixed inset-0 z-50 bg-black/50', className)}
    {...props}
  />
))
DrawerOverlay.displayName = 'DrawerOverlay'

type DrawerContentProps = React.ComponentPropsWithoutRef<typeof VaulDrawer.Content> & {
  /** 覆盖遮罩样式（默认 bg-black/50）；只给需要更浅遮罩的个别弹层用 */
  overlayClassName?: string
  /** 桌面弹层不需要拖拽把手（鼠标下没有下拉关闭的手势）。 */
  hideHandle?: boolean
  /** 桌面弹层按内容贴合：没有触摸手势，30vh 下限只会留下空白。 */
  fitContent?: boolean
}

const DrawerContent = React.forwardRef<
  React.ElementRef<typeof VaulDrawer.Content>,
  DrawerContentProps
>(
  (
    {
      className,
      children,
      style,
      overlayClassName,
      hideHandle = false,
      fitContent = false,
      ...props
    },
    ref,
  ) => (
    <DrawerPortal>
      <DrawerOverlay className={overlayClassName} />
      <VaulDrawer.Content
        ref={ref}
        className={cn(
          'fixed inset-x-0 bottom-0 z-50 mt-24 flex flex-col rounded-t-xl border border-border bg-background outline-none',
          // 底部弹层统一高度规则：
          // - 所有触屏弹层必须有下限，统一 min-h-[30vh]，保证短内容也有一致体量与可点区域；禁止 min-h-0。
          //   唯一例外是桌面变体 fitContent（鼠标没有下拉手势、宽屏上留白很难看），见 control-panel 退出确认。
          // - 常规弹层上限 max-h-[70vh]（选择器 / 列表 / 表单），超出由内容区内部滚动。
          // - 内容很长的抽屉（详情 / 日志 / 筛选等，内容随数据增长）上限 max-h-[85vh]；具体清单以各组件处的覆盖为准。
          // - 若 85vh 仍不够，说明它不该是弹层，应改成独立页面。
          // 调用方不要随手改高度；共享组件默认行为是契约，改动前先 grep 全部调用方。
          // 默认 30vh 下限；桌面变体（fitContent，鼠标没有下拉手势）按内容贴合。
          'min-h-[30vh] max-h-[70vh]',
          fitContent && 'min-h-0',
          className,
        )}
        style={{
          ...style,
          paddingBottom: safeAreaPadding('bottom', style?.paddingBottom),
          paddingLeft: safeAreaPadding('left', style?.paddingLeft),
          paddingRight: safeAreaPadding('right', style?.paddingRight),
        }}
        {...props}
      >
        {hideHandle ? null : <div className="mx-auto mt-4 h-1.5 w-12 rounded-full bg-muted" />}
        {children}
      </VaulDrawer.Content>
    </DrawerPortal>
  ),
)
DrawerContent.displayName = 'DrawerContent'

function safeAreaPadding(
  edge: 'bottom' | 'left' | 'right',
  value: React.CSSProperties['paddingBottom'],
): string {
  const safeArea = `max(var(--safe-area-${edge}), 0px)`
  if (value == null) return safeArea
  return `calc(${safeArea} + ${typeof value === 'number' ? `${value}px` : value})`
}

function DrawerHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('px-4 pt-4 text-center sm:text-left', className)} {...props} />
}

function DrawerFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-2 p-4 pt-2', className)} {...props} />
}

const DrawerTitle = React.forwardRef<
  React.ElementRef<typeof VaulDrawer.Title>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Title>
>(({ className, ...props }, ref) => (
  <VaulDrawer.Title
    ref={ref}
    className={cn('text-lg font-semibold leading-none tracking-tight text-foreground', className)}
    {...props}
  />
))
DrawerTitle.displayName = 'DrawerTitle'

const DrawerDescription = React.forwardRef<
  React.ElementRef<typeof VaulDrawer.Description>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Description>
>(({ className, ...props }, ref) => (
  <VaulDrawer.Description
    ref={ref}
    className={cn('text-sm text-muted-foreground', className)}
    {...props}
  />
))
DrawerDescription.displayName = 'DrawerDescription'

export {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerOverlay,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
}
