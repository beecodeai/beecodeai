import { Check } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { type DateRange, DayPicker } from 'react-day-picker'
import { zhCN } from 'react-day-picker/locale'
import { Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  ALL_TIME_FILTER,
  customTimeFilter,
  presetTimeFilter,
  type SearchTimeFilter,
} from '@/lib/search-time-filter'
import type { TeamConfig } from '@/services/team-store'

interface SearchScopeDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  teams: TeamConfig[]
  teamIds: number[]
  scopeLabel: string
  timeFilter: SearchTimeFilter
  onApply: (teamIds: number[], scopeLabel: string, timeFilter: SearchTimeFilter) => void
}

function sameIds(first: number[], second: number[]): boolean {
  if (first.length !== second.length) return false
  const values = new Set(first)
  return second.every((id) => values.has(id))
}

export function SearchScopeDrawer({
  open,
  onOpenChange,
  teams,
  teamIds,
  timeFilter,
  onApply,
}: SearchScopeDrawerProps) {
  const [selectedTeamIds, setSelectedTeamIds] = useState<number[]>(teamIds)
  const [draftTimeKind, setDraftTimeKind] = useState<SearchTimeFilter['kind']>('all')
  const [customRange, setCustomRange] = useState<DateRange | undefined>()

  useEffect(() => {
    if (!open) return
    setSelectedTeamIds(teamIds)
    setDraftTimeKind(timeFilter.kind)
    setCustomRange(
      timeFilter.kind === 'custom'
        ? { from: new Date(timeFilter.createdAtFrom), to: new Date(timeFilter.createdAtTo) }
        : undefined,
    )
  }, [open, teamIds, timeFilter])

  function toggleTeam(teamId: number) {
    setSelectedTeamIds((current) =>
      current.includes(teamId) ? current.filter((id) => id !== teamId) : [...current, teamId],
    )
  }

  function chooseDay(day: Date) {
    if (!customRange?.from || customRange.to) {
      setCustomRange({ from: day })
      return
    }
    setCustomRange(
      day.getTime() < customRange.from.getTime()
        ? { from: day, to: customRange.from }
        : { from: customRange.from, to: day },
    )
  }

  function apply() {
    if (selectedTeamIds.length === 0) return
    const allSelected = sameIds(
      selectedTeamIds,
      teams.map((team) => team.id),
    )
    const single = teams.find((team) => team.id === selectedTeamIds[0])
    const label = allSelected
      ? '全部任务'
      : selectedTeamIds.length === 1 && single
        ? single.name
        : `${selectedTeamIds.length} 个团队`
    let appliedTime = ALL_TIME_FILTER
    if (draftTimeKind === 'last7' || draftTimeKind === 'last30')
      appliedTime = presetTimeFilter(draftTimeKind)
    if (draftTimeKind === 'custom') {
      if (!customRange?.from || !customRange.to) return
      appliedTime = customTimeFilter(customRange.from, customRange.to)
    }
    onApply(selectedTeamIds, label, appliedTime)
    onOpenChange(false)
  }

  const customIncomplete = draftTimeKind === 'custom' && (!customRange?.from || !customRange.to)
  const selectedLabel = useMemo(() => {
    if (selectedTeamIds.length === teams.length) return '全部任务'
    return `已选 ${selectedTeamIds.length} 个团队`
  }, [selectedTeamIds, teams.length])

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="pb-3 text-left">
          <DrawerTitle>筛选搜索</DrawerTitle>
          <DrawerDescription className="sr-only">选择搜索团队和内容时间</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 pb-2">
          <section>
            <h3 className="mb-2 text-sm font-medium text-muted-foreground">
              搜索范围 · {selectedLabel}
            </h3>
            <div className="max-h-[38vh] overflow-y-auto rounded-xl border border-border">
              {teams.length === 0 ? (
                <p className="px-3 py-8 text-center text-sm text-muted-foreground">还没有团队</p>
              ) : (
                teams.map((team, index) => {
                  const selected = selectedTeamIds.includes(team.id)
                  return (
                    <button
                      type="button"
                      key={team.id}
                      aria-pressed={selected}
                      onClick={() => toggleTeam(team.id)}
                      className={`flex w-full items-center gap-3 px-3 py-3 text-left active:bg-muted/50 ${
                        index === 0 ? '' : 'border-t border-border'
                      }`}
                    >
                      <span
                        aria-hidden
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border border-primary ${
                          selected ? 'bg-primary text-primary-foreground' : ''
                        }`}
                      >
                        {selected && <Check size={14} className="stroke-[3]" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-scroll text-[15px]">{team.name}</span>
                        <span className="block truncate text-[13px] text-muted-foreground">
                          {team.repoCount} 个代码库 · {team.openTaskCount} 个进行中
                        </span>
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </section>

          <section className="mt-5">
            <h3 className="mb-2 text-sm font-medium text-muted-foreground">内容时间</h3>
            <div className="grid grid-cols-4 gap-2">
              {(
                [
                  ['all', '不限'],
                  ['last7', '近 7 天'],
                  ['last30', '近 30 天'],
                  ['custom', '自定义'],
                ] as const
              ).map(([kind, label]) => (
                <button
                  type="button"
                  key={kind}
                  aria-pressed={draftTimeKind === kind}
                  onClick={() => setDraftTimeKind(kind)}
                  className={`rounded-lg border px-1 py-2 text-sm ${
                    draftTimeKind === kind
                      ? 'border-primary bg-primary/10 font-medium text-primary'
                      : 'border-border text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {draftTimeKind === 'custom' && (
              <div className="search-range-calendar mt-3 rounded-xl border border-border p-2">
                <p className="px-2 pb-1 text-center text-sm text-muted-foreground">
                  {!customRange?.from
                    ? '选择开始日期'
                    : customRange.to
                      ? customTimeFilter(customRange.from, customRange.to).label
                      : '选择结束日期'}
                </p>
                <DayPicker
                  mode="range"
                  locale={zhCN}
                  weekStartsOn={1}
                  selected={customRange}
                  onDayClick={chooseDay}
                />
              </div>
            )}
          </section>
        </div>

        <DrawerFooter>
          {selectedTeamIds.length === 0 && (
            <p className="text-center text-sm text-destructive">至少选择一个团队</p>
          )}
          <Button
            size="lg"
            onClick={apply}
            disabled={selectedTeamIds.length === 0 || customIncomplete}
          >
            应用筛选
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
