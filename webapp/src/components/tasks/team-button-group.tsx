/**
 * TeamButtonGroup — 建任务选团队
 *
 * 与代码库胶囊同一交互：默认 4 个，其余「展开全部 N」就地展开/收起，不弹层。
 */

import { useState } from 'react'
import { cn } from '@/lib/utils'
import type { TeamConfig } from '@/services/team-store.js'

const DEFAULT_TILE_COUNT = 4

interface TeamButtonGroupProps {
  teams: TeamConfig[]
  selectedId: number | null
  onSelect: (id: number) => void
}

export function TeamButtonGroup({ teams, selectedId, onSelect }: TeamButtonGroupProps) {
  const [expanded, setExpanded] = useState(false)

  if (teams.length === 0) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">团队</div>
        <div className="text-[15px] text-muted-foreground">暂无团队</div>
      </div>
    )
  }

  const tiled = expanded ? teams : teams.slice(0, DEFAULT_TILE_COUNT)
  const hiddenCount = Math.max(0, teams.length - tiled.length)
  const selectedOutsideList =
    selectedId !== null && !tiled.some((team) => team.id === selectedId)
      ? teams.find((team) => team.id === selectedId)
      : undefined
  const chips = selectedOutsideList ? [...tiled, selectedOutsideList] : tiled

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
            onClick={() => setExpanded(true)}
            className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-foreground active:bg-muted/50"
          >
            展开全部 {teams.length}
          </button>
        )}
        {expanded && teams.length > DEFAULT_TILE_COUNT && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-muted-foreground active:bg-muted/50"
          >
            收起
          </button>
        )}
      </div>
    </div>
  )
}
