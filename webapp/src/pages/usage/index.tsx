import { AlertCircle, Loader2 } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { NoComputersState } from '@/components/no-computers-state'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { SelectComputerState } from '@/components/select-computer-state'
import { Button } from '@/components/ui'
import { useMyComputers } from '@/hooks/use-my-computers'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'
import { DailyTrend } from './components/DailyTrend'
import { ModelUsage } from './components/ModelUsage'
import { SectionLabel } from './components/SectionLabel'
import { SourceOverview } from './components/SourceOverview'
import { TaskUsage } from './components/TaskUsage'
import { UsageFilters } from './components/UsageFilters'
import { UsageHeader } from './components/UsageHeader'
import { UsageMeta } from './components/UsageMeta'
import {
  combineDailyUsage,
  combineUsageModels,
  formatPercent,
  sortUsageSources,
} from './usage-format'
import { FirstLoadSkeleton } from './usage-skeleton'

export const UsagePage: FC = () => {
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const report = useUsageStore((state) => state.report)
  const days = useUsageStore((state) => state.days)
  const loading = useUsageStore((state) => state.loading)
  const error = useUsageStore((state) => state.error)
  const computerId = useUsageStore((state) => state.computerId)
  const refresh = useUsageStore((state) => state.refresh)
  const selectComputer = useUsageStore((state) => state.selectComputer)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const myComputers = useMyComputers()
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)
  const ccusageLoading = useUsageStore((state) => state.ccusageLoading)
  const ccusageError = useUsageStore((state) => state.ccusageError)
  const refreshCcusage = useUsageStore((state) => state.refreshCcusage)
  const installCcusage = useUsageStore((state) => state.installCcusage)
  const wasInstalling = useRef(false)
  const noMyComputers =
    myComputers.loaded && !myComputers.error && myComputers.computers.length === 0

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

  const computerItems: PickerItem[] = myComputers.computers.map((computer) => {
    const health = healthByComputerId[computer.id]
    const reachability = health?.reachability ?? computer.reachability
    return {
      id: computer.id,
      label: computer.name,
      subtitle: reachability === 'online' ? '在线' : '离线',
    }
  })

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
    if (!computerId || loading) return
    // 该电脑不属于我时不查询；失败后不自动重试（刷新按钮/切换天数仍可手动重试）
    if (!myComputers.computers.some((computer) => computer.id === computerId)) return
    if (error && !wasInstalling.current) return
    if (!report || wasInstalling.current) {
      wasInstalling.current = false
      void refresh(days)
    }
  }, [computerId, days, error, loading, refresh, report, myComputers.computers])

  const sources = sortUsageSources(report?.sources ?? [])
  const models = combineUsageModels(report?.sources ?? [])
  const daily = combineDailyUsage(report?.sources ?? [])

  return (
    <PageLayout className="bg-muted/30">
      <UsageHeader onRefresh={() => void refresh()} />

      <div
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(var(--safe-area-bottom) + 24px)' }}
      >
        {/* 筛选与报告信息沿用原版整块白底样式，随内容一起滚动 */}
        <div className="space-y-3 bg-background px-4 py-3">
          <UsageFilters
            onRefresh={() => void refresh()}
            onOpenPicker={() => setComputerPickerOpen(true)}
          />
          <UsageMeta />
        </div>

        <div className="space-y-4 px-4 pt-4">
          {computerId !== 0 &&
            ((ccusageLoading && !ccusageStatus) || (!report && !error && loading)) && (
              <FirstLoadSkeleton />
            )}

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
                description="选择一台电脑，查看它的用量统计"
                onSelect={() => setComputerPickerOpen(true)}
              />
            )}

          {error && (
            <div className="flex items-start gap-2 rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
              <AlertCircle size={17} className="mt-0.5 shrink-0" />
              <span>
                {error}。{report ? '下方仍显示上一次成功结果。' : ''}
              </span>
            </div>
          )}

          {computerId !== 0 && ccusageError && (
            <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
              {ccusageError}
            </div>
          )}

          {computerId !== 0 && ccusageStatus && !ccusageStatus.available && (
            <div className="rounded-2xl bg-background p-6 text-center shadow-sm">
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

              {/* 各 Runtime 独立小卡片，不加分区标题 */}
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
                  subtitle={`按会话统计 · 覆盖 ${formatPercent(report.attribution.sessionTokenCoverage)}`}
                />
                <TaskUsage taskUsage={report.taskUsage} attribution={report.attribution} />
              </section>
            </div>
          )}
        </div>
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
