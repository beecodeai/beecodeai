import { AlertCircle, BarChart3, ChevronRight, Loader2, RefreshCw } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { TokenUsage, UsageSourceReport } from '@/lib/sdk/modules/usage'
import { useUsageStore } from '@/services/usage-store'
import { combineDailyUsage, formatPercent, formatTokens } from './usage-format'

const DAY_OPTIONS = [7, 14, 30] as const

export function UsagePage() {
  const navigate = useNavigate()
  const report = useUsageStore((state) => state.report)
  const days = useUsageStore((state) => state.days)
  const loading = useUsageStore((state) => state.loading)
  const error = useUsageStore((state) => state.error)
  const refresh = useUsageStore((state) => state.refresh)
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

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader
        title="用量分析"
        backButton
        rightAction={
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => void refresh(days)}>
            {loading ? (
              <Loader2 size={15} className="mr-1.5 animate-spin" />
            ) : (
              <RefreshCw size={15} className="mr-1.5" />
            )}
            {report ? '刷新' : '生成'}
          </Button>
        }
      />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        <div className="bg-background px-4 py-3">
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
            北京时间 · 仅读取本机 Claude 与 Codex 用量日志
          </p>
        </div>

        {!report && !loading && !error && (
          <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 px-8 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <BarChart3 size={30} className="text-muted-foreground/50" />
            </div>
            <div>
              <p className="text-sm font-medium text-foreground">生成本机用量报告</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                选择统计范围后点击右上角生成。通常数秒内完成，期间页面不会被阻塞。
              </p>
            </div>
          </div>
        )}

        {!report && loading && <FirstLoadSkeleton />}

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
              {report.since} 至 {report.until} · 用时 {formatDuration(report.duration_ms)} ·{' '}
              {formatGeneratedAt(report.generated_at)}
              {loading && <span className="ml-2 text-foreground">正在刷新…</span>}
            </div>

            <SectionTitle title="来源概览" />
            <div className="grid grid-cols-2 gap-3 px-4 pb-4">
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
                      <div className="text-sm text-foreground">
                        {formatTokens(row.total_tokens)}
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        输入 {formatTokens(row.input_tokens)} · 输出{' '}
                        {formatTokens(row.output_tokens)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-sm tabular-nums text-foreground">
                        {formatPercent(row.cache_hit_rate)}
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
              subtitle={`会话口径 · 覆盖 ${formatPercent(report.attribution.session_token_coverage)}`}
            />
            <div className="bg-background">
              {report.task_usage.length === 0 ? (
                <EmptyRow text="没有匹配到 BeeCodeAI 管理的会话" />
              ) : (
                <div className="divide-y divide-border">
                  {report.task_usage.map((task) => (
                    <button
                      key={`${task.task_id}:${task.agent_id}:${task.runtime_type}`}
                      type="button"
                      onClick={() => navigate(`/home/tasks/${task.task_id}`)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-foreground">
                          {task.task_title}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {task.agent_display_name} · {task.session_count} 个会话 · 命中{' '}
                          {formatPercent(task.cache_hit_rate)}
                        </div>
                      </div>
                      <span className="text-sm tabular-nums text-foreground">
                        {formatTokens(task.total_tokens)}
                      </span>
                      <ChevronRight size={17} className="shrink-0 text-muted-foreground/50" />
                    </button>
                  ))}
                </div>
              )}
              <p className="border-t border-border px-4 py-3 text-xs leading-5 text-muted-foreground">
                已归因 {report.attribution.matched_sessions}/{report.attribution.total_sessions}{' '}
                个会话。任务数据按 session 报告统计，可能与每日总览的去重口径不同。
              </p>
            </div>
          </div>
        )}
      </div>
    </PageLayout>
  )
}

function SourceCard({ source }: { source: UsageSourceReport }) {
  const label = source.source === 'claude' ? 'Claude' : 'Codex'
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
        {formatTokens(source.totals.total_tokens)}
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        缓存命中 {formatPercent(source.totals.cache_hit_rate)}
      </p>
      <p className="mt-0.5 text-[11px] text-muted-foreground/70">
        输入 {formatTokens(source.totals.input_tokens)} · 输出{' '}
        {formatTokens(source.totals.output_tokens)}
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
          {label} · 缓存命中 {formatPercent(usage.cache_hit_rate)}
        </div>
      </div>
      <div className="text-right">
        <div className="text-sm tabular-nums text-foreground">
          {formatTokens(usage.total_tokens)}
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
