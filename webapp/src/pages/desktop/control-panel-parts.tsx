import { Check, ChevronRight, Copy } from 'lucide-react'
import { Button, Switch } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { Failure, Tone } from './control-panel-model'

/** 控制面各区块共用的展示件：状态点、卡片、行、复制按钮、失败块、开关行、地址行。 */

export function Dot({ tone }: { tone: Tone }) {
  const color =
    tone === 'ok'
      ? 'bg-success'
      : tone === 'warn'
        ? 'bg-amber-500'
        : tone === 'bad'
          ? 'bg-destructive'
          : 'bg-muted-foreground/40'
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} />
}

export function Muted({ children }: { children: React.ReactNode }) {
  return <span className="text-[14px] leading-5 text-muted-foreground">{children}</span>
}

export function Mono({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-scroll max-w-[280px] font-mono text-xs leading-5 text-foreground">
      {children}
    </span>
  )
}

export function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
      {children}
    </div>
  )
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-xl font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  )
}

export function Row({
  label,
  children,
  action,
}: {
  label: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="grid min-h-14 grid-cols-[100px_1fr_auto] items-center gap-3 px-5 py-3.5">
      <p className="text-[17px] leading-6 text-foreground">{label}</p>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

export function CopyButton({ value }: { value: string }) {
  const { copy, copied } = useClipboard()
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`复制 ${value}`}
      className="size-9 shrink-0 text-primary"
      onClick={() => void copy(value)}
    >
      {copied ? <Check size={17} /> : <Copy size={17} />}
    </Button>
  )
}

export function DetailBlock({ detail }: { detail: string }) {
  const { copy, copied } = useClipboard()
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-destructive">详细信息</p>
        <Button variant="ghost" size="sm" onClick={() => void copy(detail)}>
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-destructive">
        {detail}
      </pre>
    </div>
  )
}

export function FailureBanner({ failure }: { failure: Pick<Failure, 'summary' | 'detail'> }) {
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4">
      <p className="text-[15px] leading-6 text-destructive">{failure.summary}</p>
      <div className="mt-3">
        <DetailBlock detail={failure.detail} />
      </div>
    </div>
  )
}

export function ProgressBar() {
  return (
    <div className="relative mt-4 h-1 w-full overflow-hidden rounded-full bg-muted">
      <div className="absolute inset-y-0 animate-indeterminate-bar rounded-full bg-primary/60" />
    </div>
  )
}

export function SwitchRow({
  label,
  description,
  checked,
  disabled,
  hint,
  onCheckedChange,
}: {
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  hint?: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 py-3.5">
      <div className="min-w-0">
        <p className="text-[17px] leading-6 text-foreground">{label}</p>
        <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">{description}</p>
        {hint ? <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{hint}</p> : null}
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  )
}

export function LinkRow({
  label,
  description,
  onClick,
}: {
  label: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left hover:bg-muted/50"
      onClick={onClick}
    >
      <span>
        <span className="block text-[17px] leading-6 text-foreground">{label}</span>
        <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
          {description}
        </span>
      </span>
      <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
    </button>
  )
}

export function AddressRow({ url, label }: { url: string; label: string }) {
  return (
    <div className="flex items-start gap-3 px-5 py-3.5">
      <div className="min-w-0 flex-1">
        <p className="text-scroll font-mono text-[15px] leading-6 text-foreground">{url}</p>
        <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">{label}</p>
      </div>
      <CopyButton value={url} />
    </div>
  )
}
