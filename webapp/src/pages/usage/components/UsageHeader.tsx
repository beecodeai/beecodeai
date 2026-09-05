import { ChevronRight, Loader2, RefreshCw, Wifi, WifiOff } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { PageHeader } from '@/components/page-header'
import type { PickerItem } from '@/components/picker-modal'
import { PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'
import { formatDuration, formatRelativeTime } from '../usage-format'

const DAY_OPTIONS = [7, 14, 30] as const

interface UsageHeaderProps {
  onRefresh: () => void
}

export const UsageHeader: FC<UsageHeaderProps> = ({ onRefresh }) => {
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const computerId = useUsageStore((state) => state.computerId)
  const selectComputer = useUsageStore((state) => state.selectComputer)
  const days = useUsageStore((state) => state.days)
  const pendingDays = useUsageStore((state) => state.pendingDays)
  const loading = useUsageStore((state) => state.loading)
  const report = useUsageStore((state) => state.report)
  const error = useUsageStore((state) => state.error)
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)
  const ccusageLoading = useUsageStore((state) => state.ccusageLoading)
  const installCcusage = useUsageStore((state) => state.installCcusage)

  const selectedComputer = computers.find((computer) => computer.id === computerId)
  const selectedHealth = computerId ? healthByComputerId[computerId] : null
  const selectedReachability = selectedHealth?.reachability ?? selectedComputer?.reachability
  const isOnline = selectedReachability === 'online'

  const computerItems: PickerItem[] = computers.map((computer) => {
    const health = healthByComputerId[computer.id]
    const reachability = health?.reachability ?? computer.reachability
    const online = reachability === 'online'
    return {
      id: computer.id,
      label: computer.name,
      subtitle: online ? '在线' : '离线',
    }
  })

  const isGenerating = loading || (!!computerId && ccusageStatus?.available && !report && !error)
  const effectiveDays = pendingDays ?? days
  const ccusageVersion = ccusageStatus?.version?.replace(/^ccusage\s+v?/i, '')

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (!report) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [report])

  const handleDaySelect = (option: (typeof DAY_OPTIONS)[number]) => {
    useUsageStore.getState().setDays(option)
    onRefresh()
  }

  return (
    <>
      <PageHeader
        title="用量概览"
        backButton="/home?tab=profile"
        rightAction={
          computerId !== 0 ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={isGenerating || !ccusageStatus?.available}
              onClick={onRefresh}
            >
              {isGenerating ? (
                <Loader2 size={15} className="mr-1.5 animate-spin" />
              ) : (
                <RefreshCw size={15} className="mr-1.5" />
              )}
              {report ? '刷新' : isGenerating ? '生成中' : '生成'}
            </Button>
          ) : undefined
        }
      />

      <div className="bg-background px-4 py-3 space-y-3">
        <Button
          className="w-full justify-between"
          variant="outline"
          onClick={() => setComputerPickerOpen(true)}
        >
          <div className="flex items-center gap-2">
            <span>{selectedComputer?.name ?? '选择电脑'}</span>
            {computerId !== 0 && (
              <span className="flex items-center gap-1 text-[11px]">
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
                  key={option}
                  type="button"
                  disabled={loading || !ccusageStatus?.available || ccusageStatus.installing}
                  onClick={() => handleDaySelect(option)}
                  className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                    effectiveDays === option
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground'
                  }`}
                >
                  {option} 天
                </button>
              ))}
            </div>

            {ccusageStatus?.available && (
              <div className="border-t border-border pt-3 text-xs text-muted-foreground">
                <div className="flex min-h-8 items-center justify-between gap-3">
                  <span className={ccusageStatus.error ? 'text-destructive' : undefined}>
                    {ccusageStatus.error
                      ? `升级失败：${ccusageStatus.error}`
                      : `ccusage ${ccusageVersion ? `v${ccusageVersion}` : ''}`}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={ccusageStatus.installing || ccusageLoading}
                    onClick={() => void installCcusage()}
                  >
                    {ccusageStatus.installing ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : ccusageStatus.error ? (
                      '重试'
                    ) : (
                      '升级'
                    )}
                  </Button>
                </div>
                {pendingDays ? (
                  <p className="min-h-7 leading-7 text-primary">正在生成 {pendingDays} 天报告…</p>
                ) : report ? (
                  <p className="min-h-7 whitespace-nowrap leading-7">
                    {report.since} 至 {report.until} · 用时 {formatDuration(report.durationMs)} ·{' '}
                    {formatRelativeTime(report.generatedAt, now)}
                  </p>
                ) : null}
              </div>
            )}
          </>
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
    </>
  )
}
