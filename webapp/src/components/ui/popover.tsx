import * as PopoverPrimitive from '@radix-ui/react-popover'
import type * as React from 'react'
import { cn } from '@/lib/utils'

/**
 * Popover —— 桌面「贴着触发元素」的浮层（选择、菜单）。
 *
 * 什么时候用：
 * - 选择/筛选/菜单这类「从某个触发器就地展开」的动作，桌面用 Popover；
 * - 手机不用 Popover（触屏上小浮层难点、也放不下），继续用底部抽屉 / PickerModal。
 * 页面不要写平台判断：调用点按桌面渲染 Popover，手机渲染原组件。
 *
 * 宽度与高度：
 * - 默认 w-72（288px）；调用点用 className 覆盖（团队切换 w-64、动作菜单 w-56）；
 * - 高度由内容决定，上限 512px，且不超过 Radix 在当前视口给出的可用高度
 *   （`--radix-popover-content-available-height`）——不用写死 320px，短序列不浪费、长序列贴着
 *   可用高度撑开。
 * - 简单菜单由外壳唯一滚动；内部已经有列表滚动的选择器传 `overflow-hidden`，
 *   只让列表滚（见 picker-modal 的滚动契约）。
 *
 * 关闭：
 * - Esc、点浮层外部关闭（Radix 原生）；选中后由调用点关闭；
 * - 关闭后焦点回到触发元素（Radix 原生），键盘 Tab 不会跑到浮层外面。
 *
 * 层级：z-[70]，高于 Modal（z-50）和 PickerModal（z-60）——浮层常从弹层内部打开。
 */
export const Popover = PopoverPrimitive.Root
export const PopoverTrigger = PopoverPrimitive.Trigger
/** 菜单项点击后关闭当前浮层（不依赖调用方自己管开关）。 */
export const PopoverClose = PopoverPrimitive.Close
/** 显式锚点：触发器不在 Popover 内部（如 App 级单例菜单）时用。 */
export const PopoverAnchor = PopoverPrimitive.Anchor

export function PopoverContent({
  className,
  align = 'start',
  sideOffset = 6,
  collisionPadding = 12,
  ...props
}: React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-[70] flex max-h-[min(32rem,70vh,var(--radix-popover-content-available-height))] w-72 flex-col overflow-y-auto rounded-xl border border-border bg-background p-1 shadow-xl outline-none',
          'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}
