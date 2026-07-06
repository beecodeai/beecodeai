import { cn } from '@/lib/utils'

interface PageFooterProps {
  children: React.ReactNode
  className?: string
}

export function PageFooter({ children, className }: PageFooterProps) {
  return (
    <>
      <div className={cn('px-4 py-3 border-t border-border shrink-0', className)}>{children}</div>
      {/* Bottom safe area spacer — won't override caller's padding-bottom */}
      <div className="shrink-0" style={{ height: 'var(--safe-area-bottom)' }} />
    </>
  )
}
