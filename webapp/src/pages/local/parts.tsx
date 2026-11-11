import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export function Card({
  title,
  children,
  actions,
  className,
}: {
  title: string
  children: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <section className={cn('rounded-xl border border-border bg-background px-4 py-3.5', className)}>
      <h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
      <div className="mt-1.5">{children}</div>
      {actions ? <div className="mt-3 flex gap-2">{actions}</div> : null}
    </section>
  )
}

export function Hint({
  children,
  tone = 'muted',
}: {
  children: ReactNode
  tone?: 'muted' | 'error'
}) {
  return (
    <p
      className={cn(
        'mt-1.5 text-xs leading-5',
        tone === 'error' ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      {children}
    </p>
  )
}
