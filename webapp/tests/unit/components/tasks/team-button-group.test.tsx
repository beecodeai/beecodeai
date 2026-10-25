import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamButtonGroup } from '@/components/tasks/team-button-group'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useTaskStore } from '@/services/task-store'
import type { TeamConfig } from '@/services/team-store'

const teams = [
  { id: 1, name: '团队一' },
  { id: 2, name: '团队二' },
  { id: 3, name: '团队三' },
  { id: 4, name: '团队四' },
  { id: 5, name: '团队五' },
  { id: 6, name: '团队六' },
] as unknown as TeamConfig[]

function task(id: number, teamId: number, status: 'open' | 'closed' = 'open'): TaskConfig {
  return { id, teamId, status } as unknown as TaskConfig
}

function chipRow(): HTMLElement {
  return screen.getByText('团队').nextElementSibling as HTMLElement
}

function chipNames(): string[] {
  return within(chipRow())
    .getAllByRole('button')
    .map((button) => button.textContent ?? '')
}

function ControlledTeamGroup({
  initialSelectedId,
  teamList,
  onSelect,
}: {
  initialSelectedId: number
  teamList: TeamConfig[]
  onSelect?: (id: number) => void
}) {
  const [selectedId, setSelectedId] = useState<number | null>(initialSelectedId)
  return (
    <TeamButtonGroup
      teams={teamList}
      selectedId={selectedId}
      onSelect={(id) => {
        setSelectedId(id)
        onSelect?.(id)
      }}
    />
  )
}

describe('TeamButtonGroup 排序', () => {
  beforeEach(() => {
    useTaskStore.setState({
      taskById: {
        1: task(1, 2),
        2: task(2, 2),
        3: task(3, 2),
        4: task(4, 3),
        5: task(5, 4),
        6: task(6, 4),
      },
    })
  })

  it('进入时当前团队固定第一；计数变化不重排', () => {
    const { rerender } = render(
      <ControlledTeamGroup initialSelectedId={1} teamList={teams.slice(0, 3)} />,
    )
    expect(chipNames()).toEqual(['团队一', '团队二', '团队三'])

    useTaskStore.setState({
      taskById: {
        1: task(1, 3),
        2: task(2, 3),
        3: task(3, 3),
        4: task(4, 3),
        5: task(5, 3),
      },
    })
    rerender(<ControlledTeamGroup initialSelectedId={1} teamList={teams.slice(0, 3)} />)
    expect(chipNames()).toEqual(['团队一', '团队二', '团队三'])
  })

  it('点选只切选中态，不换位', () => {
    render(<ControlledTeamGroup initialSelectedId={1} teamList={teams.slice(0, 3)} />)
    fireEvent.click(within(chipRow()).getByRole('button', { name: '团队三' }))
    expect(chipNames()).toEqual(['团队一', '团队二', '团队三'])
    expect(within(chipRow()).getByRole('button', { name: '团队三' })).toHaveClass('bg-foreground')
  })

  it('从「更多…」选中的团队补到末尾，不把原第一挤走', () => {
    const onSelect = vi.fn()
    render(<ControlledTeamGroup initialSelectedId={1} teamList={teams} onSelect={onSelect} />)
    fireEvent.click(within(chipRow()).getByRole('button', { name: '更多…' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByText('团队六').closest('button') as HTMLButtonElement)
    expect(onSelect).toHaveBeenCalledWith(6)
    expect(chipNames()).toEqual(['团队一', '团队二', '团队四', '团队三', '团队六', '更多…'])
  })
})
