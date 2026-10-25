/**
 * TeamButtonGroup — 建任务选团队
 *
 * 一套平铺胶囊：进入页面时当前团队固定第一，其余按未关闭任务数降序 → 名称补满前 4 个；
 * 点选只切选中态、不重排；从「更多…」选中的团队补到末尾。多于 4 个时末尾「更多…」
 * 打开 TeamPicker。没有「展开全部 / 收起」中间态。
 */

import { useMemo, useState } from 'react'
import { TeamPicker } from '@/components/team-picker.js'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts.js'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import { cn } from '@/lib/utils'
import type { TeamConfig } from '@/services/team-store.js'

const DEFAULT_TILE_COUNT = 4

interface TeamButtonGroupProps {
  teams: TeamConfig[]
  selectedId: number | null
  onSelect: (id: number) => void
}

export function TeamButtonGroup({ teams, selectedId, onSelect }: TeamButtonGroupProps) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const counts = useTeamOpenTaskCounts()
  // 位置只在进入页面时算一次：当前团队第一，其余按未关闭任务数 → 名称。
  // 之后计数变化、点选都不重排；新出现的团队才补到末尾。
  const [initialTeamIds] = useState(() => {
    const sorted = sortTeamsByOpenTaskCount(teams, counts)
    const pinned = selectedId == null ? undefined : teams.find((team) => team.id === selectedId)
    const ordered = pinned ? [pinned, ...sorted.filter((team) => team.id !== pinned.id)] : sorted
    return ordered.map((team) => team.id)
  })
  const orderedTeams = useMemo(() => {
    const initial = initialTeamIds
      .map((id) => teams.find((team) => team.id === id))
      .filter((team): team is TeamConfig => team !== undefined)
    const known = new Set(initialTeamIds)
    const added = sortTeamsByOpenTaskCount(
      teams.filter((team) => !known.has(team.id)),
      counts,
    )
    return [...initial, ...added]
  }, [teams, counts, initialTeamIds])

  if (teams.length === 0) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">团队</div>
        <div className="text-[15px] text-muted-foreground">暂无团队</div>
      </div>
    )
  }

  const tiled = orderedTeams.slice(0, DEFAULT_TILE_COUNT)
  const selectedOutsideList =
    selectedId != null && !tiled.some((team) => team.id === selectedId)
      ? teams.find((team) => team.id === selectedId)
      : undefined
  const chips = selectedOutsideList ? [...tiled, selectedOutsideList] : tiled
  const hiddenCount = Math.max(0, teams.length - chips.length)

  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">团队</div>
      <div className="flex flex-wrap items-center gap-2">
        {chips.map((team) => {
          const isSelected = team.id === selectedId
          return (
            <button
              key={team.id}
              type="button"
              onClick={() => onSelect(team.id)}
              className={cn(
                'shrink-0 rounded-full px-3.5 py-1.5 text-[14px] transition-colors',
                isSelected
                  ? 'bg-foreground text-background'
                  : 'border border-border text-foreground active:bg-muted/50',
              )}
            >
              {team.name}
            </button>
          )
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-foreground active:bg-muted/50"
          >
            更多…
          </button>
        )}
      </div>
      <TeamPicker
        visible={pickerOpen}
        teams={teams}
        selectedId={selectedId}
        onSelect={(id) => {
          onSelect(id)
          setPickerOpen(false)
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  )
}
