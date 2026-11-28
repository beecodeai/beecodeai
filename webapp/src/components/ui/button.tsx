import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'
import { cn } from '@/lib/utils'

// 注意：基类没有 [&_svg]:size-* 与 gap-*；带图标的按钮需自行给图标 `size-*`，
// 并加 `gap-*`，否则图标按固有尺寸渲染且与文字贴在一起。
const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap rounded-[var(--radius)] text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-primary-foreground hover:opacity-90 active:opacity-80',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-muted active:opacity-80',
        ghost: 'text-foreground hover:bg-accent hover:text-accent-foreground active:opacity-80',
        outline:
          'border border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground active:opacity-80',
        // 破坏性动作统一浅红：实心红在确认弹层里太重（boss 反馈），全站只留这一种写法。
        // 危险动作：复用会话确认「关闭对话」已有的浅红设计（bg-red-50 / text-red-600），不再自造 tint。
        destructive: 'bg-red-50 text-red-600 hover:bg-red-100 active:opacity-80',
      },
      size: {
        sm: 'h-8 px-3 text-xs rounded-md',
        default: 'h-10 px-4 py-2',
        lg: 'h-11 px-6 text-base rounded-md',
        icon: 'h-10 w-10 min-h-[var(--touch-target-min)] min-w-[var(--touch-target-min)]',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'default',
    },
  },
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />
    )
  },
)
Button.displayName = 'Button'

export { Button, buttonVariants }
