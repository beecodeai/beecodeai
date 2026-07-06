import { cn } from '@/lib/utils'

interface PageFooterProps {
  children: React.ReactNode
  className?: string
}

export function PageFooter({ children, className }: PageFooterProps) {
  return (
    <div
      className={cn('px-4 py-3 border-t border-border shrink-0', className)}
      style={{ paddingBottom: 'calc(12px + var(--safe-area-bottom))' }}
    >
      {children}
    </div>
  )
}
