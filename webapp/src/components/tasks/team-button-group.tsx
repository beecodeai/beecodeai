/**
 * TeamButtonGroup — 建任务选团队
 *
 * 一套平铺胶囊：当前选中团队固定第一，其余按未关闭任务数降序 → 名称补满前 4 个；
 * 多于 4 个时末尾「更多…」打开 TeamPicker。没有「展开全部 / 收起」中间态。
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
  const orderedTeams = useMemo(() => {
    const sorted = sortTeamsByOpenTaskCount(teams, counts)
    const selected = selectedId == null ? undefined : teams.find((team) => team.id === selectedId)
    return selected ? [selected, ...sorted.filter((team) => team.id !== selected.id)] : sorted
  }, [teams, selectedId, counts])

  if (teams.length === 0) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">团队</div>
        <div className="text-[15px] text-muted-foreground">暂无团队</div>
      </div>
    )
  }

  const tiled = orderedTeams.slice(0, DEFAULT_TILE_COUNT)
  const hiddenCount = Math.max(0, teams.length - tiled.length)

  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">团队</div>
      <div className="flex flex-wrap items-center gap-2">
        {tiled.map((team) => {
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
