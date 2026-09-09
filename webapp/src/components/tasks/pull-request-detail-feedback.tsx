import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import type { PullRequestMergeResult } from '@/lib/schemas/pull-request'
import { mergeFailureText, type PullRequestErrorPresentation } from './pull-request-detail-utils'

export function InitialError({
  error,
  onRetry,
}: {
  error: PullRequestErrorPresentation
  onRetry: () => void
}) {
  return (
    <div className="space-y-3 border-t border-destructive/25 pt-4 text-sm">
      <p className="font-medium text-destructive">{error.title}</p>
      {error.guidance && <p className="text-muted-foreground">{error.guidance}</p>}
      {error.diagnostic && <Diagnostic text={error.diagnostic} />}
      <Button size="sm" variant="outline" onClick={onRetry}>
        重试
      </Button>
    </div>
  )
}

export function StaleNotice({ error }: { error: PullRequestErrorPresentation }) {
  return (
    <div className="mb-4 border-b border-amber-300 pb-3 text-sm text-amber-800 dark:text-amber-300">
      <p className="font-medium">刷新失败，当前显示的是上次结果</p>
      <p className="mt-1">{error.title}</p>
      {error.guidance && <p className="mt-1">{error.guidance}</p>}
      {error.diagnostic && <Diagnostic text={error.diagnostic} />}
    </div>
  )
}

export function MergeResultNotice({ result }: { result: PullRequestMergeResult }) {
  const merged = result.outcome === 'merged'
  return (
    <div className={`mt-4 pt-2 text-sm ${merged ? 'text-emerald-700' : 'text-amber-800'}`}>
      <p className="font-medium">{merged ? '平台已确认合并' : '平台未确认合并'}</p>
      {result.executionComputer && (
        <p className="mt-1 text-xs text-muted-foreground">
          由 {result.executionComputer.name} 执行
        </p>
      )}
      {mergeFailureText(result.cliFailureReason) && (
        <p className="mt-1">{mergeFailureText(result.cliFailureReason)}</p>
      )}
      {result.diagnostic && <Diagnostic text={result.diagnostic} />}
    </div>
  )
}

function Diagnostic({ text }: { text: string }) {
  return (
    <details className="mt-2 text-xs text-muted-foreground">
      <summary>查看技术诊断</summary>
      <p className="mt-1 break-words font-mono">{text}</p>
    </details>
  )
}

export function LoadingState() {
  return (
    <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" /> 正在查询平台最新状态…
    </div>
  )
}
