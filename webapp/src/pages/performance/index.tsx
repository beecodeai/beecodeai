import { AlertCircle, ChevronRight, Loader2, RefreshCw, Wifi, WifiOff } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { NoComputersState } from '@/components/no-computers-state'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { SelectComputerState } from '@/components/select-computer-state'
import { Button } from '@/components/ui'
import { useMyComputers } from '@/hooks/use-my-computers'
import type {
  CcusageStatus,
  UsageDailyRow,
  UsageReport,
  UsageSourceReport,
} from '@/lib/sdk/modules/usage'
import { DailyTrend } from '@/pages/usage/components/DailyTrend'
import { ModelUsage } from '@/pages/usage/components/ModelUsage'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { SourceOverview } from '@/pages/usage/components/SourceOverview'
import { TaskUsage } from '@/pages/usage/components/TaskUsage'
import { UsageMeta } from '@/pages/usage/components/UsageMeta'
import {
  combineDailyUsage,
  combineUsageModels,
  formatPercent,
  sortUsageSources,
  type UsageModelWithSource,
} from '@/pages/usage/usage-format'
import { FirstLoadSkeleton } from '@/pages/usage/usage-skeleton'
import { useComputerStore } from '@/services/computer-store'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'
import { useUsageStore } from '@/services/usage-store'
import { RequestDetailDrawer } from './request-detail'
import { RequestList } from './request-list'
import { SpeedView } from './speed-view'
import { TrafficView } from './traffic-view'

type StatsTab = 'usage' | 'speed' | 'traffic'

const TABS: ReadonlyArray<{ value: StatsTab; label: string }> = [
  { value: 'usage', label: 'Token 用量' },
  { value: 'speed', label: '模型速度' },
  { value: 'traffic', label: '网络流量' },
]

/** 性能两个 Tab 用滚动窗口；Token 用量是 ccusage 的日历天，两套天数各自独立。 */
const PERF_DAY_OPTIONS: ReadonlyArray<{ value: 1 | 7 | 30; label: string }> = [
  { value: 1, label: '近 24 小时' },
  { value: 7, label: '近 7 天' },
  { value: 30, label: '近 30 天' },
]
const USAGE_DAY_OPTIONS = [7, 14, 30] as const

/** 两种空态：未开启任何 Provider（引导开启）与已开启但暂无数据（引导发起对话）。 */
const EmptyGatewayState: FC<{ hasEnabledGateway: boolean }> = ({ hasEnabledGateway }) => {
  const navigate = useNavigate()
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl bg-background px-6 py-14 text-center shadow-sm">
      <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-3xl bg-muted text-2xl">
        {hasEnabledGateway ? '💬' : '📡'}
      </div>
      <p className="text-base font-medium text-foreground">
        {hasEnabledGateway ? '已开启，还没有数据' : '还没有开启的模型网关'}
      </p>
      <p className="mt-2 max-w-xs text-sm leading-6 text-muted-foreground">
        {hasEnabledGateway
          ? '用智能体发起一次对话后，这里会自动出现各模型的表现统计。'
          : '到 模型 → 编辑模型配置 → 打开「使用本机模型网关」，该模型配置的请求就会被观测。'}
      </p>
      {!hasEnabledGateway && (
        <Button size="sm" className="mt-5" onClick={() => navigate('/models')}>
          去开启
        </Button>
      )}
      <p className="mt-4 text-[11px] text-muted-foreground">数据仅存本机，不上传</p>
    </div>
  )
}

/** 用量统计 — 一个电脑一次选，三个 Tab 看 Token 用量 / 模型速度 / 网络流量。 */
export const PerformancePage: FC = () => {
  const [tab, setTab] = useState<StatsTab>('usage')
  const [pickerOpen, setPickerOpen] = useState(false)

  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const computerId = useModelPerformanceStore((state) => state.computerId)
  const selectComputer = useModelPerformanceStore((state) => state.selectComputer)
  const perfDays = useModelPerformanceStore((state) => state.days)
  const setPerfDays = useModelPerformanceStore((state) => state.setDays)
  const summary = useModelPerformanceStore((state) => state.summary)
  const perfLoading = useModelPerformanceStore((state) => state.loading)
  const perfError = useModelPerformanceStore((state) => state.error)
  const refreshPerformance = useModelPerformanceStore((state) => state.refresh)
  const selected = useModelPerformanceStore((state) => state.selected)
  const closeRecord = useModelPerformanceStore((state) => state.closeRecord)
  const providers = useProviderStore((state) => state.providers)
  const fetchProviders = useProviderStore((state) => state.fetchProviders)
  const hasEnabledGateway = providers.some((provider) => provider.localGatewayEnabled)
  const myComputers = useMyComputers()
  const noMyComputers =
    myComputers.loaded && !myComputers.error && myComputers.computers.length === 0

  const usageReport = useUsageStore((state) => state.report)
  const usageDays = useUsageStore((state) => state.days)
  const usagePendingDays = useUsageStore((state) => state.pendingDays)
  const usageLoading = useUsageStore((state) => state.loading)
  const usageError = useUsageStore((state) => state.error)
  const usageCccStatus = useUsageStore((state) => state.ccusageStatus)
  const usageCccLoading = useUsageStore((state) => state.ccusageLoading)
  const usageCccError = useUsageStore((state) => state.ccusageError)
  const refreshUsage = useUsageStore((state) => state.refresh)
  const refreshCcusage = useUsageStore((state) => state.refreshCcusage)
  const installCcusage = useUsageStore((state) => state.installCcusage)
  const setUsageDays = useUsageStore((state) => state.setDays)
  const wasInstalling = useRef(false)

  const effectiveUsageDays = usagePendingDays ?? usageDays

  useEffect(() => {
    // 仅在尚未取回列表时补拉；已有结果（哪怕为空或失败）不再重复请求，避免把失败态冲掉
    if (!myComputers.loaded && !myComputers.loading) void fetchComputers()
  }, [myComputers.loaded, myComputers.loading, fetchComputers])

  // 只有唯一一台我的电脑时自动选中；多台时保持空态，由用户主动选。
  // 已选电脑不属于我（换账号/转走残留）时同样回落，避免继续查询别人的机器。
  useEffect(() => {
    if (!myComputers.loaded) return
    if (myComputers.computers.some((computer) => computer.id === computerId)) return
    selectComputer(myComputers.computers.length === 1 ? myComputers.computers[0].id : 0)
  }, [computerId, myComputers.loaded, myComputers.computers, selectComputer])

  useEffect(() => {
    if (providers.length === 0) void fetchProviders()
  }, [providers.length, fetchProviders])

  // ccusage 状态只在 Token 用量 Tab 需要。
  useEffect(() => {
    if (tab !== 'usage' || !computerId) return
    void refreshCcusage(computerId)
  }, [tab, computerId, refreshCcusage])

  useEffect(() => {
    if (tab !== 'usage' || !computerId || !usageCccStatus?.installing) return
    wasInstalling.current = true
    const timer = window.setInterval(() => void refreshCcusage(computerId), 2_000)
    return () => window.clearInterval(timer)
  }, [tab, computerId, usageCccStatus?.installing, refreshCcusage])

  useEffect(() => {
    if (tab !== 'usage' || !computerId || usageLoading) return
    // 该电脑不属于我时不查询；失败后不自动重试（刷新按钮/切换天数仍可手动重试）
    if (!myComputers.computers.some((computer) => computer.id === computerId)) return
    if (usageError && !wasInstalling.current) return
    if (!usageReport || wasInstalling.current) {
      wasInstalling.current = false
      void refreshUsage(computerId, effectiveUsageDays)
    }
  }, [
    tab,
    computerId,
    effectiveUsageDays,
    usageError,
    usageLoading,
    usageReport,
    refreshUsage,
    myComputers.computers,
  ])

  useEffect(() => {
    if (tab === 'usage' || !computerId || perfLoading) return
    if (!myComputers.computers.some((computer) => computer.id === computerId)) return
    if (perfError) return
    if (!summary) void refreshPerformance(perfDays)
  }, [
    tab,
    computerId,
    perfDays,
    perfError,
    perfLoading,
    summary,
    refreshPerformance,
    myComputers.computers,
  ])

  const selectedComputer = myComputers.computers.find((computer) => computer.id === computerId)
  const selectedHealth = computerId ? healthByComputerId[computerId] : null
  const reachability = selectedHealth?.reachability ?? selectedComputer?.reachability
  const isOnline = reachability === 'online'

  const computerItems: PickerItem[] = myComputers.computers.map((computer) => {
    const health = healthByComputerId[computer.id]
    const itemReachability = health?.reachability ?? computer.reachability
    return {
      id: computer.id,
      label: computer.name,
      subtitle: itemReachability === 'online' ? '在线' : '离线',
    }
  })

  const activeLoading =
    tab === 'usage' ? usageLoading || (!!computerId && !usageReport && !usageError) : perfLoading

  const handleRefresh = () => {
    if (tab === 'usage') void refreshUsage(computerId, effectiveUsageDays)
    else void refreshPerformance(perfDays)
  }

  const sources = sortUsageSources(usageReport?.sources ?? [])
  const models = combineUsageModels(usageReport?.sources ?? [])
  const daily = combineDailyUsage(usageReport?.sources ?? [])

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader
        title="用量统计"
        backButton="/home?tab=profile"
        rightAction={
          computerId !== 0 ? (
            <Button size="sm" variant="ghost" disabled={activeLoading} onClick={handleRefresh}>
              {activeLoading ? (
                <Loader2 size={15} className="mr-1.5 animate-spin" />
              ) : (
                <RefreshCw size={15} className="mr-1.5" />
              )}
              刷新
            </Button>
          ) : undefined
        }
      />

      <div
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(var(--safe-area-bottom) + 24px)' }}
      >
        <div className="space-y-3 bg-background px-4 py-3">
          <Button
            className="w-full justify-between"
            variant="outline"
            onClick={() => setPickerOpen(true)}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate">{selectedComputer?.name ?? '选择电脑'}</span>
              {computerId !== 0 && (
                <span className="flex shrink-0 items-center gap-1 text-[11px]">
                  {isOnline ? (
                    <Wifi size={10} className="text-green-500" />
                  ) : (
                    <WifiOff size={10} className="text-muted-foreground" />
                  )}
                  <span className={isOnline ? 'text-green-500' : 'text-muted-foreground'}>
                    {isOnline ? '在线' : '离线'}
                  </span>
                </span>
              )}
            </div>
            <ChevronRight size={16} />
          </Button>

          {computerId !== 0 && (
            <>
              <div className="grid grid-cols-3 rounded-lg bg-muted p-1">
                {TABS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setTab(option.value)}
                    className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                      tab === option.value
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>

              {tab === 'usage' ? (
                <div className="grid grid-cols-3 rounded-lg bg-muted p-1">
                  {USAGE_DAY_OPTIONS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      disabled={usageLoading || usageCccStatus?.installing}
                      onClick={() => {
                        setUsageDays(option)
                        void refreshUsage(computerId, option)
                      }}
                      className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                        effectiveUsageDays === option
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground'
                      }`}
                    >
                      {option} 天
                    </button>
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-3 rounded-lg bg-muted p-1">
                  {PERF_DAY_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      disabled={perfLoading}
                      onClick={() => {
                        setPerfDays(option.value)
                        void refreshPerformance(option.value)
                      }}
                      className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                        perfDays === option.value
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground'
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )}

              {tab === 'usage' && <UsageMeta computerId={computerId} />}
            </>
          )}
        </div>

        <div className="space-y-4 px-4 pt-4">
          {myComputers.error && (
            <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
              加载电脑列表失败：{myComputers.error}
            </div>
          )}

          {!myComputers.error && !myComputers.loaded && (
            <div className="rounded-2xl bg-background px-6 py-10 text-center shadow-sm">
              <Loader2 className="mx-auto animate-spin text-primary" size={22} />
              <p className="mt-3 text-sm text-muted-foreground">正在加载电脑…</p>
            </div>
          )}

          {noMyComputers && <NoComputersState />}

          {!myComputers.error &&
            myComputers.loaded &&
            computerId === 0 &&
            myComputers.computers.length > 1 && (
              <SelectComputerState
                description="选择一台电脑，查看用量与模型表现"
                onSelect={() => setPickerOpen(true)}
              />
            )}

          {tab === 'usage' && computerId !== 0 && (
            <UsageTabContent
              computerId={computerId}
              days={effectiveUsageDays}
              report={usageReport}
              loading={usageLoading}
              error={usageError}
              ccusageStatus={usageCccStatus}
              ccusageLoading={usageCccLoading}
              ccusageError={usageCccError}
              installCcusage={installCcusage}
              sources={sources}
              models={models}
              daily={daily}
            />
          )}

          {tab !== 'usage' && computerId !== 0 && (
            <>
              {perfLoading && !summary && (
                <div className="rounded-2xl bg-background px-6 py-10 text-center shadow-sm">
                  <Loader2 className="mx-auto animate-spin text-primary" size={22} />
                  <p className="mt-3 text-sm text-muted-foreground">正在读取…</p>
                </div>
              )}

              {perfError && (
                <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
                  {perfError}。{summary ? '下方仍显示上一次成功结果。' : ''}
                </div>
              )}

              {summary && summary.totals.requests === 0 && summary.totals.otherRequests === 0 ? (
                <EmptyGatewayState hasEnabledGateway={hasEnabledGateway} />
              ) : (
                <>
                  {summary && tab === 'speed' && <SpeedView summary={summary} />}
                  {summary && tab === 'traffic' && <TrafficView summary={summary} />}
                  {summary && <RequestList />}
                </>
              )}
            </>
          )}
        </div>
      </div>

      <RequestDetailDrawer record={selected} onClose={closeRecord} />

      <PickerModal
        visible={pickerOpen}
        title="选择电脑"
        items={computerItems}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') selectComputer(item.id)
        }}
        onClose={() => setPickerOpen(false)}
        emptyText="暂无电脑"
      />
    </PageLayout>
  )
}

/** Token 用量的全部内容；只在 Token 用量 Tab 激活时渲染。 */
const UsageTabContent: FC<{
  computerId: number
  days: number
  report: UsageReport | null
  loading: boolean
  error: string | null
  ccusageStatus: CcusageStatus | null
  ccusageLoading: boolean
  ccusageError: string | null
  installCcusage: (computerId: number) => Promise<void>
  sources: UsageSourceReport[]
  models: UsageModelWithSource[]
  daily: UsageDailyRow[]
}> = ({
  computerId,
  days,
  report,
  loading,
  error,
  ccusageStatus,
  ccusageLoading,
  ccusageError,
  installCcusage,
  sources,
  models,
  daily,
}) => {
  const firstLoading = (ccusageLoading && !ccusageStatus) || (!report && !error && loading)
  return (
    <>
      {firstLoading && <FirstLoadSkeleton />}

      {error && (
        <div className="flex items-start gap-2 rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle size={17} className="mt-0.5 shrink-0" />
          <span>
            {error}。{report ? '下方仍显示上一次成功结果。' : ''}
          </span>
        </div>
      )}

      {ccusageError && (
        <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
          {ccusageError}
        </div>
      )}

      {ccusageStatus && !ccusageStatus.available && (
        <div className="rounded-2xl bg-background p-6 text-center shadow-sm">
          {ccusageStatus.installing ? (
            <>
              <Loader2 className="mx-auto animate-spin text-primary" size={24} />
              <p className="mt-3 font-medium">正在安装统计工具…</p>
              <p className="mt-1 text-sm text-muted-foreground">完成后会自动生成本页报告</p>
            </>
          ) : ccusageStatus.error ? (
            <>
              <p className="font-medium">统计工具安装失败</p>
              <p className="mt-1 text-sm text-destructive">{ccusageStatus.error}</p>
              <Button className="mt-4" onClick={() => void installCcusage(computerId)}>
                重试
              </Button>
            </>
          ) : (
            <>
              <p className="font-medium">统计工具未安装</p>
              <p className="mt-1 text-sm text-muted-foreground">
                安装后即可统计这台电脑上 AI 的 token 用量
              </p>
              <p className="mt-1 text-xs text-muted-foreground/70">统计工具：ccusage</p>
              <Button className="mt-4" onClick={() => void installCcusage(computerId)}>
                安装统计工具
              </Button>
            </>
          )}
        </div>
      )}

      {report && (
        <div className="animate-page-enter space-y-5">
          {report.warnings && report.warnings.length > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3">
              <p className="text-sm font-semibold text-amber-800">
                用量统计有 {report.warnings.length} 条告警
              </p>
              <ul className="mt-1 space-y-0.5 text-xs leading-5 text-amber-700">
                {report.warnings.slice(0, 3).map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}

          {/* 各编程引擎独立小卡片，不加分区标题 */}
          <SourceOverview sources={sources} />

          <section>
            <SectionLabel title="每日趋势" subtitle={`近 ${days} 天`} />
            <DailyTrend daily={daily} until={report.until} />
          </section>

          <section>
            <SectionLabel title="模型用量" subtitle={`${models.length} 个`} />
            <ModelUsage models={models} />
          </section>

          <section>
            <SectionLabel
              title="任务用量明细"
              subtitle={`按对话统计 · 覆盖 ${formatPercent(report.attribution.sessionTokenCoverage)}`}
            />
            <TaskUsage taskUsage={report.taskUsage} attribution={report.attribution} />
          </section>
        </div>
      )}
    </>
  )
}
