import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { SessionDesiredReason } from '@/lib/schemas/sessions'
import type { SessionPresentation } from '@/services/session-presentation'
import type { useSessionLifecycleActions } from './use-session-lifecycle-actions'

export function SessionLoadingPage({
  error,
  loading,
  onRetry,
}: {
  error?: string
  loading: boolean
  onRetry: () => void
}) {
  return (
    <PageLayout>
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <span>{error ? 'Session 加载失败' : 'Session 加载中'}</span>
        {error && (
          <Button variant="ghost" size="sm" disabled={loading} onClick={onRetry}>
            {loading ? '重试中...' : '重试'}
          </Button>
        )}
      </div>
    </PageLayout>
  )
}

export function SessionNotFoundPage({ onBack }: { onBack: () => void }) {
  return (
    <PageLayout>
      <div className="flex items-center px-4 py-3 border-b border-border">
        <Button variant="ghost" size="icon" onClick={onBack}>
          <span className="sr-only">返回</span>←
        </Button>
        <span className="ml-2 font-semibold">会话</span>
      </div>
      <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
        <p className="text-muted-foreground text-sm">会话不存在</p>
        <Button variant="ghost" size="sm" onClick={onBack}>
          返回任务
        </Button>
      </div>
    </PageLayout>
  )
}

export function SessionActionBar({
  desiredReason,
  presentation,
  lifecycle,
}: {
  desiredReason: SessionDesiredReason
  presentation: SessionPresentation
  lifecycle: ReturnType<typeof useSessionLifecycleActions>
}) {
  if (desiredReason === 'abandon') return null
  return (
    <div
      className="shrink-0 border-t border-border bg-white px-4 py-3 rounded-t-xl shadow-lg"
      style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}
    >
      <div className="flex gap-3">
        {presentation.canInterrupt && (
          <Button
            variant="ghost"
            className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
            onClick={() => lifecycle.setShowInterruptDialog(true)}
            disabled={lifecycle.isInterrupting}
          >
            {lifecycle.isInterrupting ? '中断中...' : '中断会话'}
          </Button>
        )}
        {presentation.canClose && (
          <Button
            variant="ghost"
            className="flex-1 bg-red-50 hover:bg-red-100 text-red-600 rounded-full"
            onClick={() => lifecycle.setShowCloseDialog(true)}
            disabled={lifecycle.isClosing}
          >
            {lifecycle.isClosing ? '关闭中...' : '关闭 Session'}
          </Button>
        )}
        <Button
          variant="ghost"
          className="flex-1 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-full"
          onClick={() => lifecycle.setShowAbandonDialog(true)}
          disabled={lifecycle.isAbandoning || !presentation.canAbandon}
        >
          {lifecycle.isAbandoning ? '废弃中...' : '废弃 Session'}
        </Button>
      </div>
    </div>
  )
}
