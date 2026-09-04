import { AlertCircle, Loader2 } from 'lucide-react'
import { type FC, useEffect, useRef } from 'react'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'
import { DailyTrend } from './components/DailyTrend'
import { ModelUsage } from './components/ModelUsage'
import { SectionHeader } from './components/SectionHeader'
import { SourceOverview } from './components/SourceOverview'
import { TaskUsage } from './components/TaskUsage'
import { UsageHeader } from './components/UsageHeader'
import { combineDailyUsage, formatPercent } from './usage-format'
import { FirstLoadSkeleton } from './usage-skeleton'

export const UsagePage: FC = () => {
  const report = useUsageStore((state) => state.report)
  const days = useUsageStore((state) => state.days)
  const loading = useUsageStore((state) => state.loading)
  const error = useUsageStore((state) => state.error)
  const computerId = useUsageStore((state) => state.computerId)
  const refresh = useUsageStore((state) => state.refresh)
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)
  const ccusageLoading = useUsageStore((state) => state.ccusageLoading)
  const ccusageError = useUsageStore((state) => state.ccusageError)
  const refreshCcusage = useUsageStore((state) => state.refreshCcusage)
  const installCcusage = useUsageStore((state) => state.installCcusage)
  const wasInstalling = useRef(false)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (computerId) void refreshCcusage()
  }, [computerId, refreshCcusage])

  useEffect(() => {
    if (!computerId || !ccusageStatus?.installing) return
    wasInstalling.current = true
    const timer = window.setInterval(() => void refreshCcusage(), 2_000)
    return () => window.clearInterval(timer)
  }, [ccusageStatus?.installing, computerId, refreshCcusage])

  useEffect(() => {
    if (!ccusageStatus?.available || ccusageStatus.installing || loading) return
    if (!report || wasInstalling.current) {
      wasInstalling.current = false
      void refresh(days)
    }
  }, [ccusageStatus, days, loading, refresh, report])

  const daily = combineDailyUsage(report?.sources ?? [])
  const models = (report?.sources ?? []).flatMap((source) =>
    source.status === 'ok'
      ? source.models.map((model) => ({ ...model, source: source.source }))
      : [],
  )

  const formatDuration = (durationMs: number): string =>
    durationMs < 1_000 ? `${durationMs}ms` : `${(durationMs / 1_000).toFixed(1)} 秒`

  const formatGeneratedAt = (timestamp: number): string =>
    new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(timestamp)

  return (
    <PageLayout className="bg-muted/30">
      <UsageHeader onRefresh={() => void refresh()} />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {computerId !== 0 &&
          ((ccusageLoading && !ccusageStatus) ||
            (ccusageStatus?.available && !report && !error && loading)) && <FirstLoadSkeleton />}

        {computerId === 0 && (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-foreground">先选择一台电脑</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              选择后会自动读取这台电脑的 Runtime 用量
            </p>
          </div>
        )}

        {error && (
          <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
            <AlertCircle size={17} className="mt-0.5 shrink-0" />
            <span>
              {error}。{report ? '下方仍显示上一次成功结果。' : ''}
            </span>
          </div>
        )}

        {computerId !== 0 && ccusageError && (
          <div className="mx-4 mt-3 rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
            {ccusageError}
          </div>
        )}

        {computerId !== 0 && ccusageStatus && !ccusageStatus.available && (
          <div className="mx-4 mt-5 rounded-xl border border-border bg-background p-6 text-center shadow-sm">
            {ccusageStatus.installing ? (
              <>
                <Loader2 className="mx-auto animate-spin text-primary" size={24} />
                <p className="mt-3 font-medium">正在安装 ccusage…</p>
                <p className="mt-1 text-sm text-muted-foreground">完成后会自动生成本页报告</p>
              </>
            ) : ccusageStatus.error ? (
              <>
                <p className="font-medium">ccusage 安装失败</p>
                <p className="mt-1 text-sm text-destructive">{ccusageStatus.error}</p>
                <Button className="mt-4" onClick={() => void installCcusage()}>
                  重试
                </Button>
              </>
            ) : (
              <>
                <p className="font-medium">尚未安装用量提取工具</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  安装 ccusage 后即可读取这台电脑的 Agent Runtime 用量
                </p>
                <Button className="mt-4" onClick={() => void installCcusage()}>
                  安装 ccusage
                </Button>
              </>
            )}
          </div>
        )}

        {report && (
          <div className="animate-page-enter space-y-6 pb-6 px-4">
            <div className="text-xs text-muted-foreground">
              {report.since} 至 {report.until} · 用时 {formatDuration(report.durationMs)} ·{' '}
              {formatGeneratedAt(report.generatedAt)}
              {loading && <span className="ml-2 text-foreground">正在刷新…</span>}
            </div>

            <SectionHeader title="各 Runtime 用量" />
            <SourceOverview sources={report.sources} />

            <SectionHeader title="每日趋势" />
            <DailyTrend daily={daily} />

            <SectionHeader title="模型用量" subtitle={`${models.length} 个`} />
            <ModelUsage models={models} />

            <SectionHeader
              title="任务用量明细"
              subtitle={`按会话统计 · 覆盖 ${formatPercent(report.attribution.sessionTokenCoverage)}`}
            />
            <TaskUsage taskUsage={report.taskUsage} attribution={report.attribution} />
          </div>
        )}
      </div>
    </PageLayout>
  )
}
