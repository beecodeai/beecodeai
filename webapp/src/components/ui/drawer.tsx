import * as React from 'react'
import { Drawer as VaulDrawer } from 'vaul'
import { cn } from '@/lib/utils'

const Drawer = VaulDrawer.Root
const DrawerTrigger = VaulDrawer.Trigger
const DrawerClose = VaulDrawer.Close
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

const DrawerContent = React.forwardRef<
  React.ElementRef<typeof VaulDrawer.Content>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Content>
>(({ className, children, style, ...props }, ref) => (
  <DrawerPortal>
    <DrawerOverlay />
    <VaulDrawer.Content
      ref={ref}
      className={cn(
        'fixed inset-x-0 bottom-0 z-50 mt-24 flex flex-col rounded-t-xl border border-border bg-background',
        // 底部弹层统一高度规则：
        // - 所有弹层必须有下限，统一 min-h-[30vh]，保证短内容也有一致体量与可点区域；禁止 min-h-0。
        // - 常规弹层上限 max-h-[70vh]（选择器 / 列表 / 表单），超出由内容区内部滚动。
        // - 内容很长的抽屉（详情 / 日志 / 筛选等，内容随数据增长）上限 max-h-[85vh]；具体清单以各组件处的覆盖为准。
        // - 若 85vh 仍不够，说明它不该是弹层，应改成独立页面。
        // 调用方不要随手改高度；共享组件默认行为是契约，改动前先 grep 全部调用方。
        'min-h-[30vh] max-h-[70vh]',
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
      <div className="mx-auto mt-4 h-1.5 w-12 rounded-full bg-muted" />
      {children}
    </VaulDrawer.Content>
  </DrawerPortal>
))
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
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerOverlay,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
}
