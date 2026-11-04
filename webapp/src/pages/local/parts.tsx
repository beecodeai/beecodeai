import { Check, Copy } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { StatusSummary, StatusTone } from './format'

const DOT_CLASS: Record<StatusTone, string> = {
  ok: 'bg-success',
  warn: 'bg-amber-500',
  bad: 'bg-destructive',
  idle: 'bg-muted-foreground/40',
}

const TEXT_CLASS: Record<StatusTone, string> = {
  ok: 'text-success',
  warn: 'text-amber-600',
  bad: 'text-destructive',
  idle: 'text-foreground',
}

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

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right text-foreground">{children}</span>
    </div>
  )
}

export function StatusValue({ summary }: { summary: StatusSummary }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5', TEXT_CLASS[summary.tone])}>
      <span className={cn('size-2 shrink-0 rounded-full', DOT_CLASS[summary.tone])} />
      {summary.label}
    </span>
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

/** 一行数据 + 右侧复制；点整行复制，字号按地址长度保持一行，不折行。 */
export function CopyRow({
  label,
  value,
  copied,
  onCopy,
}: {
  label: string
  value: string
  copied: boolean
  onCopy: () => void
}) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <button
        type="button"
        onClick={onCopy}
        className="flex min-w-0 items-center gap-1.5 rounded-md py-1 text-left text-foreground active:opacity-60"
        aria-label={`复制${label}`}
      >
        <span className="min-w-0 truncate font-mono text-[13px]">{value}</span>
        {copied ? (
          <Check size={14} className="shrink-0 text-success" />
        ) : (
          <Copy size={14} className="shrink-0 text-muted-foreground/60" />
        )}
      </button>
    </div>
  )
}
