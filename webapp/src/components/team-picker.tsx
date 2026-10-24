/**
 * TeamPicker — 团队单选底部弹层（新建任务 / 任务详情换团队共用）。
 *
 * 只做 TeamConfig → PickerItem 的领域映射；弹层骨架、高度、当前项置灰统一在 PickerModal。
 */
import { useMemo } from 'react'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import type { TeamConfig } from '@/services/team-store.js'

interface TeamPickerProps {
  visible: boolean
  teams: TeamConfig[]
  selectedId?: number | null
  onSelect: (teamId: number) => void
  onClose: () => void
}

export function TeamPicker({ visible, teams, selectedId, onSelect, onClose }: TeamPickerProps) {
  const items = useMemo<PickerItem[]>(
    () =>
      [...teams]
        .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
        .map((team) => ({
          id: team.id,
          label: team.name,
          subtitle: team.description || undefined,
          disabled: team.id === selectedId,
          disabledDescription: team.id === selectedId ? '当前' : '',
        })),
    [teams, selectedId],
  )
  return (
    <PickerModal
      visible={visible}
      title="选择团队"
      items={items}
      emptyText="暂无团队"
      onSelect={(item) => onSelect(Number(item.id))}
      onClose={onClose}
    />
  )
}
