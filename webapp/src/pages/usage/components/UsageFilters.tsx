import { ChevronRight, Wifi, WifiOff } from 'lucide-react'
import type { FC } from 'react'
import { Button } from '@/components/ui'
import { useMyComputers } from '@/hooks/use-my-computers'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'

const DAY_OPTIONS = [7, 14, 30] as const

interface UsageFiltersProps {
  onRefresh: () => void
  /** 打开页面级电脑选择器（顶部按钮与内容区空态按钮共用同一个）。 */
  onOpenPicker: () => void
}

/** 统计对象筛选：电脑选择 + 天数范围，沿用原版控件样式。 */
export const UsageFilters: FC<UsageFiltersProps> = ({ onRefresh, onOpenPicker }) => {
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const myComputers = useMyComputers()
  const computerId = useUsageStore((state) => state.computerId)
  const days = useUsageStore((state) => state.days)
  const pendingDays = useUsageStore((state) => state.pendingDays)
  const loading = useUsageStore((state) => state.loading)
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)

  const selectedComputer = myComputers.computers.find((computer) => computer.id === computerId)
  const selectedHealth = computerId ? healthByComputerId[computerId] : null
  const selectedReachability = selectedHealth?.reachability ?? selectedComputer?.reachability
  const isOnline = selectedReachability === 'online'

  const effectiveDays = pendingDays ?? days

  const handleDaySelect = (option: (typeof DAY_OPTIONS)[number]) => {
    useUsageStore.getState().setDays(option)
    onRefresh()
  }

  return (
    <>
      <Button className="w-full justify-between" variant="outline" onClick={onOpenPicker}>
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
        <div className="grid grid-cols-3 rounded-lg bg-muted p-1">
          {DAY_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              disabled={loading || ccusageStatus?.installing}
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
      )}
    </>
  )
}
