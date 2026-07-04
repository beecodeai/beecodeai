import { cn } from '@/lib/utils'

/**
 * FormCard — 表单字段的白色圆角卡片容器
 *
 * 复用 chat input bar 的 floating card 视觉语言，
 * 为表单字段提供聚焦的容器和轻微投影。
 */

interface FormCardProps {
  children: React.ReactNode
  className?: string
}

export function FormCard({ children, className }: FormCardProps) {
  return (
    <div
      className={cn(
        'mx-4 bg-white rounded-2xl shadow-[0_2px_12px_rgba(0,0,0,0.06)] overflow-hidden',
        className,
      )}
    >
      {children}
    </div>
  )
}
