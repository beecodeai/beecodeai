import { Check, Copy, GitBranch } from 'lucide-react'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-api'
import { cn } from '@/lib/utils'

export type WorkdirFact =
  | { status: 'loading' }
  | { status: 'available'; value: string }
  | { status: 'unavailable'; reason: 'not_running' | 'preparing' | 'ended' | 'failed' }
  | { status: 'offline' | 'deleted' | 'error'; message: string }

export type ResourceFact =
  | { status: 'loading' }
  | { status: 'available'; currentBytes: number; processCount: number }
  | { status: 'empty' }
  | { status: 'offline' | 'deleted' | 'error'; message: string }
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
  const canRetry =
    fact.status === 'empty' ||
    fact.status === 'offline' ||
    fact.status === 'deleted' ||
    fact.status === 'error' ||
    fact.status === 'stale'
  return (
    <FactSection title="内存与进程">
      {fact.status === 'loading' && <FactMessage>正在加载资源…</FactMessage>}
      {fact.status === 'available' && (
        <FactMessage>{formatResource(fact.currentBytes, fact.processCount)}</FactMessage>
      )}
      {fact.status === 'empty' && <FactMessage>无当前活跃资源记录</FactMessage>}
      {fact.status === 'stale' && (
        <>
          <FactMessage>
            上次数据（{new Date(fact.fetchedAt).toLocaleString()}）：
            {formatResource(fact.currentBytes, fact.processCount)}
          </FactMessage>
          <FactMessage>{fact.message}</FactMessage>
        </>
      )}
      {(fact.status === 'offline' || fact.status === 'deleted' || fact.status === 'error') && (
        <FactMessage>{fact.message}</FactMessage>
      )}
      {canRetry && onRetry && <RetryButton onClick={onRetry} />}
    </FactSection>
  )
}

export function ContextUsageSection({
  usage,
  message,
}: {
  usage: { used: number; total: number } | null
  message?: string | null
}) {
  if (!usage || usage.total <= 0) {
    return message ? (
      <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
        <span className="text-sm font-medium text-foreground">上下文用量</span>
        <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{message}</p>
      </div>
    ) : null
  }
  const ratio = usage.used / usage.total
  return (
    <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-sm font-medium text-foreground">上下文用量</span>
        <span className="text-xs text-muted-foreground">
          {Math.round(usage.used / 1000)}k/{Math.round(usage.total / 1000)}k
        </span>
      </div>
      <div className="h-2 bg-muted rounded-full overflow-hidden">
        <div
          className={cn(
            'h-full rounded-full transition-all',
            ratio > 0.8 ? 'bg-destructive' : ratio > 0.5 ? 'bg-yellow-500' : 'bg-primary',
          )}
          style={{ width: `${Math.min(100, ratio * 100)}%` }}
        />
      </div>
    </div>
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
  return (
    <FactSection title="工作目录">
      {fact.status === 'loading' && <FactMessage>正在加载工作目录…</FactMessage>}
      {fact.status === 'unavailable' && (
        <FactMessage>{workdirUnavailableMessage(fact.reason)}</FactMessage>
      )}
      {(fact.status === 'offline' || fact.status === 'deleted' || fact.status === 'error') && (
        <FactMessage>{fact.message}</FactMessage>
      )}
      {fact.status === 'available' && (
        <>
          <div className="flex justify-end mb-1">
            <button
              type="button"
              onClick={() => copy(fact.value)}
              className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 active:scale-95 transition-all"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          <p className="text-sm text-foreground font-mono break-all whitespace-pre-wrap">
            {fact.value}
          </p>
        </>
      )}
      {fact.status !== 'loading' && fact.status !== 'available' && onRetry && (
        <RetryButton onClick={onRetry} />
      )}
    </FactSection>
  )
}

export function GitStatusSection({
  info,
  message,
}: {
  info?: Extract<GitStatusResult, { status: 'git' }> | null
  message?: string | null
}) {
  const changes = info?.changes
    .map(
      (change) => `${change.code} ${change.oldPath ? `${change.oldPath} -> ` : ''}${change.path}`,
    )
    .join('\n')
  return (
    <>
      {message && (
        <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
          <p className="text-xs text-muted-foreground">Git 状态读取失败：{message}</p>
        </div>
      )}
      {info && (
        <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
          <div className="flex items-center gap-2 mb-1">
            <GitBranch size={14} className="text-muted-foreground" />
            <span
              className={cn(
                'text-sm font-medium',
                info.isClean ? 'text-green-600' : 'text-yellow-600',
              )}
            >
              {getGitBranchLabel(info.branch)}
            </span>
          </div>
          {changes ? (
            <pre className="mt-2 text-xs text-muted-foreground whitespace-pre overflow-x-auto font-mono leading-relaxed">
              {changes}
            </pre>
          ) : (
            <p className="text-xs text-muted-foreground">工作目录干净</p>
          )}
        </div>
      )}
    </>
  )
}

function FactSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
      <div className="text-sm font-medium text-foreground mb-1">{title}</div>
      {children}
    </div>
  )
}

function FactMessage({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground leading-relaxed">{children}</p>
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
  if (reason === 'preparing') return 'Runtime 正在准备，暂无工作目录'
  if (reason === 'ended') return '当前 Runtime 已结束，工作目录不可用'
  if (reason === 'failed') return 'Runtime 启动或运行失败，工作目录不可用'
  return '无当前运行中的 Runtime，工作目录不可用'
}

function formatResource(bytes: number, processCount: number): string {
  const memory =
    bytes === 0
      ? '0 B'
      : bytes >= 1024 * 1024 * 1024
        ? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${memory} · ${processCount} 个进程`
}
