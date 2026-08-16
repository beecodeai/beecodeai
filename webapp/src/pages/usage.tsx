import { AlertCircle, ChevronRight, Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import type { TokenUsage, UsageSourceReport } from '@/lib/sdk/modules/usage'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'
import { combineDailyUsage, formatPercent, formatTokens } from './usage-format'

const DAY_OPTIONS = [7, 14, 30] as const

export function UsagePage() {
  const navigate = useNavigate()
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const computerId = useUsageStore((state) => state.computerId)
  const selectComputer = useUsageStore((state) => state.selectComputer)
  const report = useUsageStore((state) => state.report)
  const days = useUsageStore((state) => state.days)
  const loading = useUsageStore((state) => state.loading)
  const error = useUsageStore((state) => state.error)
  const refresh = useUsageStore((state) => state.refresh)
  const selectedComputer = computers.find((computer) => computer.id === computerId)
  const computerItems: PickerItem[] = computers.map((computer) => ({
    id: computer.id,
    label: computer.name,
    subtitle: `#${computer.id}`,
  }))
  const isGenerating = loading || (!!computerId && !report && !error)
  const daily = useMemo(() => combineDailyUsage(report?.sources ?? []), [report])
  const models = useMemo(
    () =>
      (report?.sources ?? []).flatMap((source) =>
        source.status === 'ok'
          ? source.models.map((model) => ({ ...model, source: source.source }))
          : [],
      ),
    [report],
  )

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (computerId && !report && !loading && !error) void refresh(days)
  }, [computerId, days, error, loading, refresh, report])

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader
        title="用量分析"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            size="sm"
            variant="ghost"
            disabled={isGenerating}
            onClick={() => void refresh(days)}
          >
            {isGenerating ? (
              <Loader2 size={15} className="mr-1.5 animate-spin" />
            ) : (
              <RefreshCw size={15} className="mr-1.5" />
            )}
            {report ? '刷新' : isGenerating ? '生成中' : '生成'}
          </Button>
        }
      />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        <div className="bg-background px-4 py-3">
          <Button
            className="mb-3 w-full justify-between"
            variant="outline"
            onClick={() => setComputerPickerOpen(true)}
          >
            <span>{selectedComputer?.name ?? '选择电脑'}</span>
            <ChevronRight size={16} />
          </Button>
          <div className="grid grid-cols-3 rounded-lg bg-muted p-1">
            {DAY_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                disabled={loading}
                onClick={() => useUsageStore.setState({ days: option })}
                className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                  days === option
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground'
                }`}
              >
                {option} 天
              </button>
            ))}
          </div>
          <p className="mt-2 text-center text-xs text-muted-foreground">
            北京时间 · 读取所选电脑的 Claude 与 Codex 用量日志
          </p>
        </div>

        {computerId && !report && !error && <FirstLoadSkeleton />}

        {!computerId && (
          <div className="px-6 py-12 text-center text-sm text-muted-foreground">
            请选择电脑后生成用量报告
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

        {report && (
          <div className="animate-page-enter pb-4">
            <div className="px-4 py-3 text-xs text-muted-foreground">
              {report.since} 至 {report.until} · 用时 {formatDuration(report.durationMs)} ·{' '}
              {formatGeneratedAt(report.generatedAt)}
              {loading && <span className="ml-2 text-foreground">正在刷新…</span>}
            </div>

            <SectionTitle title="来源概览" />
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              {report.sources.map((source) => (
                <SourceCard key={source.source} source={source} />
              ))}
            </div>

            <SectionTitle title="每日用量" subtitle="Claude + Codex" />
            {daily.length === 0 ? (
              <EmptyRow text="没有可用的每日数据" />
            ) : (
              <div className="divide-y divide-border bg-background">
                {daily.map((row) => (
                  <div key={row.date} className="flex items-center gap-3 px-4 py-3">
                    <div className="w-16 text-sm font-medium text-foreground">
                      {row.date.slice(5)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm text-foreground">{formatTokens(row.totalTokens)}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        输入 {formatTokens(row.inputTokens)} · 输出 {formatTokens(row.outputTokens)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-sm tabular-nums text-foreground">
                        {formatPercent(row.cacheHitRate)}
                      </div>
                      <div className="text-[11px] text-muted-foreground">缓存命中</div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <SectionTitle title="模型" subtitle={`${models.length} 个`} />
            {models.length === 0 ? (
              <EmptyRow text="没有可用的模型数据" />
            ) : (
              <div className="divide-y divide-border bg-background">
                {models.map((model) => (
                  <UsageRow
                    key={`${model.source}:${model.model}`}
                    title={model.model}
                    label={model.source === 'claude' ? 'Claude' : 'Codex'}
                    usage={model}
                  />
                ))}
              </div>
            )}

            <SectionTitle
              title="任务归因"
              subtitle={`会话口径 · 覆盖 ${formatPercent(report.attribution.sessionTokenCoverage)}`}
            />
            <div className="bg-background">
              {report.taskUsage.length === 0 ? (
                <EmptyRow text="没有匹配到 BeeCodeAI 管理的会话" />
              ) : (
                <div className="divide-y divide-border">
                  {report.taskUsage.map((task) => (
                    <button
                      key={`${task.taskId}:${task.agentId}:${task.runtimeType}`}
                      type="button"
                      onClick={() => navigate(`/home/tasks/${task.taskId}`)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-foreground">
                          {task.taskTitle}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {task.agentName} · {task.sessionCount} 个会话 · 命中{' '}
                          {formatPercent(task.cacheHitRate)}
                        </div>
                      </div>
                      <span className="text-sm tabular-nums text-foreground">
                        {formatTokens(task.totalTokens)}
                      </span>
                      <ChevronRight size={17} className="shrink-0 text-muted-foreground/50" />
                    </button>
                  ))}
                </div>
              )}
              <p className="border-t border-border px-4 py-3 text-xs leading-5 text-muted-foreground">
                已归因 {report.attribution.matchedSessions}/{report.attribution.totalSessions}{' '}
                个会话。任务数据按 session 报告统计，可能与每日总览的去重口径不同。
              </p>
            </div>
          </div>
        )}
      </div>
      <PickerModal
        visible={computerPickerOpen}
        title="选择电脑"
        items={computerItems}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') selectComputer(item.id)
        }}
        onClose={() => setComputerPickerOpen(false)}
        emptyText="暂无电脑"
      />
    </PageLayout>
  )
}

function SourceCard({ source }: { source: UsageSourceReport }) {
  const label = source.source === 'claude' ? 'Claude' : 'Codex'
  if (source.status === 'unavailable') {
    return (
      <div className="rounded-xl border border-border bg-background p-3">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">未安装 ccusage</p>
      </div>
    )
  }
  if (source.status === 'error') {
    return (
      <div className="rounded-xl border border-destructive/20 bg-background p-3">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        <p className="mt-2 line-clamp-3 text-xs leading-5 text-destructive">{source.error}</p>
      </div>
    )
  }
  return (
    <div className="rounded-xl border border-border bg-background p-3">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-bold tabular-nums text-foreground">
        {formatTokens(source.totals.totalTokens)}
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        缓存命中 {formatPercent(source.totals.cacheHitRate)}
      </p>
      <p className="mt-1 text-[11px] text-muted-foreground/70">
        输入 {formatTokens(source.totals.inputTokens)} · 输出{' '}
        {formatTokens(source.totals.outputTokens)}
      </p>
    </div>
  )
}

function UsageRow({ title, label, usage }: { title: string; label: string; usage: TokenUsage }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-foreground">{title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {label} · 缓存命中 {formatPercent(usage.cacheHitRate)}
        </div>
      </div>
      <div className="text-right">
        <div className="text-sm tabular-nums text-foreground">
          {formatTokens(usage.totalTokens)}
        </div>
        <div className="text-[11px] text-muted-foreground">总 Token</div>
      </div>
    </div>
  )
}

function SectionTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="flex items-center justify-between border-y border-border bg-muted/40 px-4 py-2.5">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {subtitle && <span className="text-xs text-muted-foreground">{subtitle}</span>}
    </div>
  )
}

function EmptyRow({ text }: { text: string }) {
  return <p className="bg-background px-4 py-6 text-center text-sm text-muted-foreground">{text}</p>
}

function FirstLoadSkeleton() {
  return (
    <div className="space-y-3 p-4 animate-pulse">
      <div className="grid grid-cols-2 gap-3">
        <div className="h-28 rounded-xl bg-muted" />
        <div className="h-28 rounded-xl bg-muted" />
      </div>
      <div className="h-12 rounded-lg bg-muted" />
      <div className="h-12 rounded-lg bg-muted" />
      <div className="h-12 rounded-lg bg-muted" />
    </div>
  )
}

function formatDuration(durationMs: number): string {
  return durationMs < 1_000 ? `${durationMs}ms` : `${(durationMs / 1_000).toFixed(1)} 秒`
}

function formatGeneratedAt(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(timestamp)
}
