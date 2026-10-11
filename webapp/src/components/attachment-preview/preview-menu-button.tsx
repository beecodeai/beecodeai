import * as PopoverPrimitive from '@radix-ui/react-popover'
import type { ReactNode } from 'react'

interface MenuButtonProps {
  children: ReactNode
  onClick: () => void
  /** 复制类动作要就地显示「已复制」，点击后不关闭 Popover。 */
  closeOnClick?: boolean
  /** 导出等长耗时动作进行中时禁用，避免重复触发。 */
  disabled?: boolean
}

/** 预览/操作菜单的菜单项：统一样式；默认点击后关闭 Popover。 */
export function MenuButton({
  children,
  onClick,
  closeOnClick = true,
  disabled = false,
}: MenuButtonProps) {
  const button = (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm text-slate-700 transition-all hover:bg-slate-50 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50"
    >
      {children}
    </button>
  )
  if (!closeOnClick) return button
  return <PopoverPrimitive.Close asChild>{button}</PopoverPrimitive.Close>
}
