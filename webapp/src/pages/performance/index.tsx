import { ChevronRight, Loader2, RefreshCw, Wifi, WifiOff } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { NoComputersState } from '@/components/no-computers-state'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { SelectComputerState } from '@/components/select-computer-state'
import { Button } from '@/components/ui'
import { useMyComputers } from '@/hooks/use-my-computers'
import { useComputerStore } from '@/services/computer-store'
import { type PerformanceView, useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'
import { ProblemRequests } from './problem-requests'
import { RequestDetailDrawer } from './request-detail'
import { RequestList } from './request-list'
import { SpeedView } from './speed-view'
import { TrafficView } from './traffic-view'

const DAY_OPTIONS: ReadonlyArray<{ value: 1 | 7 | 30; label: string }> = [
  { value: 1, label: '近 24 小时' },
  { value: 7, label: '近 7 天' },
  { value: 30, label: '近 30 天' },
]

const VIEW_OPTIONS: ReadonlyArray<{ value: PerformanceView; label: string }> = [
  { value: 'speed', label: '响应速度' },
  { value: 'traffic', label: '流量' },
]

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
          ? '用 Agent 发起一次对话后，这里会自动出现请求速度与流量。'
          : '到 模型 → 编辑 Provider → 打开「使用本机模型网关」，该 Provider 的请求就会被观测。'}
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

export const PerformancePage: FC = () => {
  const [pickerOpen, setPickerOpen] = useState(false)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const computerId = useModelPerformanceStore((state) => state.computerId)
  const selectComputer = useModelPerformanceStore((state) => state.selectComputer)
  const days = useModelPerformanceStore((state) => state.days)
  const setDays = useModelPerformanceStore((state) => state.setDays)
  const view = useModelPerformanceStore((state) => state.view)
  const setView = useModelPerformanceStore((state) => state.setView)
  const summary = useModelPerformanceStore((state) => state.summary)
  const loading = useModelPerformanceStore((state) => state.loading)
  const error = useModelPerformanceStore((state) => state.error)
  const refresh = useModelPerformanceStore((state) => state.refresh)
  const selected = useModelPerformanceStore((state) => state.selected)
  const closeRecord = useModelPerformanceStore((state) => state.closeRecord)
  const providers = useProviderStore((state) => state.providers)
  const fetchProviders = useProviderStore((state) => state.fetchProviders)
  const hasEnabledGateway = providers.some((provider) => provider.localGatewayEnabled)
  const myComputers = useMyComputers()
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

  useEffect(() => {
    if (providers.length === 0) void fetchProviders()
  }, [providers.length, fetchProviders])

  useEffect(() => {
    if (!computerId || summary || loading) return
    // 该电脑不属于我时不查询；失败后不自动重试（刷新按钮/切换天数仍可手动重试）
    if (!myComputers.computers.some((computer) => computer.id === computerId)) return
    if (error) return
    void refresh(days)
  }, [computerId, days, error, loading, refresh, summary, myComputers.computers])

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

  const handleDaySelect = (value: 1 | 7 | 30) => {
    setDays(value)
    void refresh(value)
  }

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader
        title="模型性能"
        backButton="/home?tab=profile"
        rightAction={
          computerId !== 0 ? (
            <Button size="sm" variant="ghost" disabled={loading} onClick={() => void refresh()}>
              {loading ? (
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
                {DAY_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    disabled={loading}
                    onClick={() => handleDaySelect(option.value)}
                    className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                      days === option.value
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 rounded-lg bg-muted p-1">
                {VIEW_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setView(option.value)}
                    className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                      view === option.value
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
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
                description="选择一台电脑，查看它的模型请求速度与流量"
                onSelect={() => setPickerOpen(true)}
              />
            )}

          {computerId !== 0 && loading && !summary && (
            <div className="rounded-2xl bg-background px-6 py-10 text-center shadow-sm">
              <Loader2 className="mx-auto animate-spin text-primary" size={22} />
              <p className="mt-3 text-sm text-muted-foreground">正在读取…</p>
            </div>
          )}

          {error && (
            <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
              {error}。{summary ? '下方仍显示上一次成功结果。' : ''}
            </div>
          )}

          {summary && summary.totals.requests === 0 && summary.totals.otherRequests === 0 ? (
            <EmptyGatewayState hasEnabledGateway={hasEnabledGateway} />
          ) : (
            <>
              {summary && view === 'speed' && <SpeedView summary={summary} />}
              {summary && view === 'traffic' && <TrafficView summary={summary} />}
              {summary && <ProblemRequests />}
              {summary && <RequestList />}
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
