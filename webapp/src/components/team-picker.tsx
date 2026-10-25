/**
 * TeamPicker — 团队单选底部弹层（新建任务 / 任务详情换团队共用）。
 *
 * 只做 TeamConfig → PickerItem 的领域映射；弹层骨架、高度、当前项置顶统一在 PickerModal。
 * 排序：未关闭任务数降序 → 名称（与建任务胶囊、首页抽屉同一口径）。
 */
import { useMemo } from 'react'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts.js'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import type { TeamConfig } from '@/services/team-store.js'

interface TeamPickerProps {
  visible: boolean
  teams: TeamConfig[]
  selectedId?: number | null
  onSelect: (teamId: number) => void
  onClose: () => void
}

export function TeamPicker({ visible, teams, selectedId, onSelect, onClose }: TeamPickerProps) {
  const counts = useTeamOpenTaskCounts()
  const items = useMemo<PickerItem[]>(
    () =>
      sortTeamsByOpenTaskCount(teams, counts).map((team) => ({
        id: team.id,
        label: team.name,
        subtitle: team.description || undefined,
        disabled: team.id === selectedId,
        disabledDescription: team.id === selectedId ? '当前' : '',
      })),
    [teams, counts, selectedId],
  )
  return (
    <PickerModal
      visible={visible}
      title="选择团队"
      items={items}
      selectedId={selectedId}
      emptyText="暂无团队"
      onSelect={(item) => onSelect(Number(item.id))}
      onClose={onClose}
    />
  )
}
