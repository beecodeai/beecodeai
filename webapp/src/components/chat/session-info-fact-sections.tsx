import { Check, Copy, GitBranch } from 'lucide-react'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-api'

export type WorkdirFact =
  | { status: 'loading' }
  | { status: 'available'; value: string }
  | { status: 'unavailable'; reason: 'not_running' | 'preparing' | 'ended' | 'failed' }
  | { status: 'offline' | 'deleted' | 'error'; message: string }

export type ResourceFact =
  | { status: 'loading' }
  | { status: 'available'; currentBytes: number; processCount: number }
  | { status: 'empty' }
  | { status: 'offline' | 'deleted' | 'error' | 'hidden'; message: string }
  | {
      status: 'stale'
      currentBytes: number
      processCount: number
      fetchedAt: number
      message: string
    }

export function ResourceFactSection({
  fact,
  onRetry,
}: {
  fact?: ResourceFact
  onRetry?: () => void
}) {
  if (!fact) return null
  const values = resourceValues(fact)
  return (
    <FactBlock>
      <div className="grid grid-cols-2 gap-3">
        <LabeledValue label="当前对话内存" value={values.memory} />
        <LabeledValue label="当前对话进程" value={values.processes} />
      </div>
      {values.message && <FactMessage>{values.message}</FactMessage>}
      {fact.status !== 'loading' &&
        fact.status !== 'available' &&
        fact.status !== 'hidden' &&
        onRetry && <RetryButton onClick={onRetry} />}
    </FactBlock>
  )
}

export function ContextUsageSection({
  usage,
  compactionCount,
}: {
  usage: { used: number; total: number; left?: number; percent?: number } | null
  compactionCount?: number
}) {
  const valid = usage && usage.total > 0
  const percent = valid
    ? Math.min(100, Math.max(0, usage.percent ?? (usage.used / usage.total) * 100))
    : 0
  return (
    <FactBlock>
      <div className="flex items-end justify-between gap-3">
        <LabeledValue
          label="上下文用量"
          value={valid ? `${formatTokens(usage.used)} / ${formatTokens(usage.total)}` : '暂无'}
        />
        <span className="text-sm font-medium tabular-nums text-foreground">
          {valid ? `${Math.round(percent)}%` : '暂无'}
        </span>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-primary transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="mt-2 flex justify-between gap-3 text-xs text-muted-foreground">
        <span>已使用 {valid ? formatTokens(usage.used) : '暂无'}</span>
        <span>
          剩余 {valid ? formatTokens(usage.left ?? Math.max(usage.total - usage.used, 0)) : '暂无'}
        </span>
      </p>
      {typeof compactionCount === 'number' && (
        <div className="mt-2 flex items-center justify-between gap-3 text-xs">
          <span className="text-muted-foreground">上下文压缩</span>
          <span className="font-medium tabular-nums text-foreground">{compactionCount} 次</span>
        </div>
      )}
    </FactBlock>
  )
}

export function WorkdirFactSection({
  fact,
  onRetry,
}: {
  fact?: WorkdirFact
  onRetry?: () => void
}) {
  const { copy, copied } = useClipboard()
  if (!fact) return null
  const message = fact.status === 'unavailable' ? workdirUnavailableMessage(fact.reason) : null
  return (
    <FactBlock>
      <div className="flex items-start justify-between gap-3">
        <LabeledValue
          label="工作目录"
          value={
            fact.status === 'available'
              ? fact.value
              : fact.status === 'loading'
                ? '加载中…'
                : '暂无'
          }
          mono={fact.status === 'available'}
        />
        {fact.status === 'available' && (
          <button
            type="button"
            aria-label="复制工作目录"
            onClick={() => copy(fact.value)}
            className="mt-5 inline-flex shrink-0 items-center gap-1 text-xs text-primary"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制'}
          </button>
        )}
      </div>
      {message && <FactMessage>{message}</FactMessage>}
      {(fact.status === 'offline' || fact.status === 'deleted' || fact.status === 'error') && (
        <FactMessage>{fact.message}</FactMessage>
      )}
      {fact.status !== 'loading' && fact.status !== 'available' && onRetry && (
        <RetryButton onClick={onRetry} />
      )}
    </FactBlock>
  )
}

export function GitStatusSection({
  info,
  message,
}: {
  info?: Extract<GitStatusResult, { status: 'git' }> | null
  message?: string | null
}) {
  return (
    <FactBlock>
      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <GitBranch size={14} className="shrink-0" />
        <span className="shrink-0 text-xs font-normal text-muted-foreground">Git 分支</span>
        <span className="min-w-0 text-scroll">
          {info ? getGitBranchLabel(info.branch) : '暂无'}
        </span>
        {info && <span className="shrink-0">· {info.changes.length} 个改动文件</span>}
      </div>
      {info && info.changes.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {info.changes.map((change) => (
            <div
              key={`${change.code}-${change.oldPath ?? ''}-${change.path}`}
              className="flex gap-2 font-mono text-xs leading-relaxed text-muted-foreground"
            >
              <span className="w-5 shrink-0 text-foreground">{change.code}</span>
              <span className="min-w-0 break-all">
                {change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}
              </span>
            </div>
          ))}
        </div>
      )}
      {info?.isClean && <FactMessage>工作区干净</FactMessage>}
      {message && <FactMessage>Git 状态读取失败：{message}</FactMessage>}
    </FactBlock>
  )
}

export function LabeledValue({
  label,
  value,
  mono = false,
  align = 'left',
}: {
  label: string
  value: string
  mono?: boolean
  align?: 'left' | 'right'
}) {
  return (
    <div className={align === 'right' ? 'text-right' : undefined}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`mt-1 break-all text-sm text-foreground ${mono ? 'font-mono' : ''}`}>
        {value}
      </div>
    </div>
  )
}

function FactBlock({ children }: { children: React.ReactNode }) {
  return <div className="border-t border-border px-4 py-4">{children}</div>
}

function FactMessage({ children }: { children: React.ReactNode }) {
  return <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{children}</p>
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={onClick}>
      重试
    </Button>
  )
}

function workdirUnavailableMessage(
  reason: Extract<WorkdirFact, { status: 'unavailable' }>['reason'],
) {
  if (reason === 'preparing') return '编程引擎正在准备，暂无工作目录'
  if (reason === 'ended') return '当前编程引擎已结束，工作目录不可用'
  if (reason === 'failed') return '编程引擎启动或运行失败，工作目录不可用'
  return '无当前运行中的编程引擎，工作目录不可用'
}

function resourceValues(fact: ResourceFact): {
  memory: string
  processes: string
  message?: string
} {
  if (fact.status === 'available') {
    return { memory: formatBytes(fact.currentBytes), processes: `${fact.processCount} 个` }
  }
  if (fact.status === 'stale') {
    return {
      memory: formatBytes(fact.currentBytes),
      processes: `${fact.processCount} 个`,
      message: fact.message,
    }
  }
  if (fact.status === 'loading') return { memory: '加载中…', processes: '加载中…' }
  if (fact.status === 'empty') return { memory: '暂无', processes: '暂无' }
  return { memory: '暂无', processes: '暂无', message: fact.message }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000
    return `${Number.isInteger(value) ? value : value.toFixed(1)}M`
  }
  return tokens >= 1000 ? `${Math.floor(tokens / 1000)}k` : String(tokens)
}
