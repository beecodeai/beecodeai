import { act, fireEvent, render, screen } from '@testing-library/react'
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
    expect(
      screen
        .getAllByRole('button', { name: /引用/ })
        .map((node) => node.getAttribute('aria-label')),
    ).toEqual(['引用 beta', '引用 alpha', '引用 gamma'])
    expect(screen.getAllByRole('button', { name: '设为执行者' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '设为审查者' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '设为执行者' })[1]).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getAllByRole('button', { name: '设为审查者' })[0]).toHaveAttribute(
      'aria-pressed',
      'true',
    )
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

  it('closes when the task is closed remotely', () => {
    const onClose = vi.fn()
    const props = {
      open: true,
      agents,
      onClose,
      onMention: vi.fn(),
      onAssignRole: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    }
    const { rerender } = render(<TaskAgentSheet {...props} task={task as any} />)

    rerender(<TaskAgentSheet {...props} task={{ ...task, status: 'closed' } as any} />)

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('不同操作类别可分别排队，同类按钮在请求完成前禁用', async () => {
    let resolveExecutor: () => void = () => undefined
    const onAssignRole = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveExecutor = resolve
          }),
      )
      .mockResolvedValue(undefined)
    const onPause = vi.fn().mockResolvedValue(undefined)
    render(
      <TaskAgentSheet
        open
        task={task as any}
        agents={agents}
        onClose={vi.fn()}
        onMention={vi.fn()}
        onAssignRole={onAssignRole}
        onPause={onPause}
        onResume={vi.fn()}
      />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: '设为执行者' })[0])

    expect(
      screen
        .getAllByRole('button', { name: '设为执行者' })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true)
    expect(
      screen
        .getAllByRole('button', { name: '设为审查者' })
        .every((button) => !(button as HTMLButtonElement).disabled),
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '待命 alpha' }))
    expect(onPause).toHaveBeenCalledWith('alpha')

    await act(async () => resolveExecutor())
  })
})
