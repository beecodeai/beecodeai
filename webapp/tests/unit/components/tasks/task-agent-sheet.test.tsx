import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet'

const task = {
  status: 'open' as const,
  agentIds: ['alpha'],
  pausedAgentIds: ['beta'],
  executorAgentId: 'alpha',
  reviewerAgentId: 'beta',
}
const agents = [
  {
    id: 'gamma',
    providerId: 'p3',
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'beta',
    providerId: 'p2',
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'alpha',
    providerId: 'p1',
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

describe('TaskAgentSheet', () => {
  it('lists task members first and exposes management only for members', () => {
    render(
      <TaskAgentSheet
        open
        task={task as any}
        agents={agents}
        onClose={vi.fn()}
        onMention={vi.fn()}
        onAssignRole={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
      />,
    )

    expect(screen.getByText('@智能体')).toBeInTheDocument()
    expect(screen.getAllByText(/alpha|beta|gamma/).map((node) => node.textContent)).toEqual(
      expect.arrayContaining(['alpha', 'beta', 'gamma']),
    )
    expect(screen.getAllByRole('button', { name: '设为执行者' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '设为审查者' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '恢复 beta' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设为执行者 gamma' })).not.toBeInTheDocument()
  })

  it('clicking identity mentions and closes while management keeps the sheet open', () => {
    const onClose = vi.fn()
    const onMention = vi.fn()
    const onAssignRole = vi.fn()
    render(
      <TaskAgentSheet
        open
        task={task as any}
        agents={agents}
        onClose={onClose}
        onMention={onMention}
        onAssignRole={onAssignRole}
        onPause={vi.fn()}
        onResume={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '引用 gamma' }))
    expect(onMention).toHaveBeenCalledWith('gamma')
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getAllByRole('button', { name: '设为执行者' })[0])
    expect(onAssignRole).toHaveBeenCalledWith('beta', 'executor')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
