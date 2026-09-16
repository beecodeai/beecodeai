import { ChevronRight, Wifi, WifiOff } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import type { PickerItem } from '@/components/picker-modal'
import { PickerModal } from '@/components/picker-modal'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'

const DAY_OPTIONS = [7, 14, 30] as const

interface UsageFiltersProps {
  onRefresh: () => void
}

/** 统计对象筛选：电脑选择 + 天数范围。随内容一起滚动，不固定在顶部。 */
export const UsageFilters: FC<UsageFiltersProps> = ({ onRefresh }) => {
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const computerId = useUsageStore((state) => state.computerId)
  const selectComputer = useUsageStore((state) => state.selectComputer)
  const days = useUsageStore((state) => state.days)
  const pendingDays = useUsageStore((state) => state.pendingDays)
  const loading = useUsageStore((state) => state.loading)
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)

  const selectedComputer = computers.find((computer) => computer.id === computerId)
  const selectedHealth = computerId ? healthByComputerId[computerId] : null
  const selectedReachability = selectedHealth?.reachability ?? selectedComputer?.reachability
  const isOnline = selectedReachability === 'online'

  const computerItems: PickerItem[] = computers.map((computer) => {
    const health = healthByComputerId[computer.id]
    const reachability = health?.reachability ?? computer.reachability
    return {
      id: computer.id,
      label: computer.name,
      subtitle: reachability === 'online' ? '在线' : '离线',
    }
  })

  const effectiveDays = pendingDays ?? days

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  const handleDaySelect = (option: (typeof DAY_OPTIONS)[number]) => {
    useUsageStore.getState().setDays(option)
    onRefresh()
  }

  return (
    <>
      <section className="rounded-2xl bg-background shadow-sm">
        <button
          type="button"
          className="flex w-full items-center gap-2 px-4 py-3.5 text-left"
          onClick={() => setComputerPickerOpen(true)}
        >
          <div className="min-w-0">
            <div className="text-xs text-muted-foreground">统计电脑</div>
            <div className="mt-0.5 flex items-center gap-2 text-base font-semibold text-foreground">
              <span className="truncate">{selectedComputer?.name ?? '选择电脑'}</span>
              {computerId !== 0 && (
                <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal">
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
          </div>
          <ChevronRight size={18} className="ml-auto shrink-0 text-muted-foreground/60" />
        </button>

        {computerId !== 0 && (
          <div className="mx-3.5 mb-3.5 grid grid-cols-3 gap-0.5 rounded-[11px] bg-muted p-[3px]">
            {DAY_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                disabled={loading || ccusageStatus?.installing}
                onClick={() => handleDaySelect(option)}
                className={`rounded-lg py-1.5 text-sm font-medium transition-colors ${
                  effectiveDays === option
                    ? 'bg-background font-semibold text-primary shadow-sm'
                    : 'text-muted-foreground'
                }`}
              >
                {option} 天
              </button>
            ))}
          </div>
        )}
      </section>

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
