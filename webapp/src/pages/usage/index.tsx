import { AlertCircle, Wrench } from 'lucide-react'
import { type FC, useEffect } from 'react'
import { useNavigate } from 'react-router'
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
  const navigate = useNavigate()
  const report = useUsageStore((state) => state.report)
  const days = useUsageStore((state) => state.days)
  const loading = useUsageStore((state) => state.loading)
  const error = useUsageStore((state) => state.error)
  const computerId = useUsageStore((state) => state.computerId)
  const refresh = useUsageStore((state) => state.refresh)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (computerId && !report && !loading && !error) void refresh(days)
  }, [computerId, days, error, loading, refresh, report])

  const daily = combineDailyUsage(report?.sources ?? [])
  const models = (report?.sources ?? []).flatMap((source) =>
    source.status === 'ok'
      ? source.models.map((model) => ({ ...model, source: source.source }))
      : [],
  )
  const ccusageUnavailable =
    report !== null &&
    report.sources.length > 0 &&
    report.sources.every((source) => source.status === 'unavailable')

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
        {computerId !== 0 && !report && !error && <FirstLoadSkeleton />}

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

        {ccusageUnavailable && (
          <div className="mx-4 mt-4 rounded-xl border border-border bg-background p-5 text-center shadow-sm">
            <Wrench size={22} className="mx-auto text-muted-foreground" />
            <p className="mt-3 text-sm font-semibold text-foreground">ccusage 当前不可用</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              请前往电脑管理安装或升级 ccusage，完成后返回刷新
            </p>
            <Button
              className="mt-4"
              variant="outline"
              onClick={() => navigate(`/computers/${computerId}`)}
            >
              前往电脑管理
            </Button>
          </div>
        )}

        {report && !ccusageUnavailable && (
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
