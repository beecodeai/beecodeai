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
    computerId: 'computer-a',
    displayName: 'Gamma',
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
    computerId: 'computer-a',
    displayName: 'Beta',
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
    computerId: 'computer-a',
    displayName: 'Alpha',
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
  it('limits the sheet to a 30–70vh viewport and scrolls only the agent list', () => {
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

    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveClass('min-h-[30vh]', 'max-h-[70vh]')

    const agentList = screen.getByRole('button', { name: '引用 alpha' }).parentElement
      ?.parentElement
    expect(agentList).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto')
  })

  it('uses the app body scale for an agent name and keeps its metadata secondary', () => {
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

    const name = screen.getByText('computer-a（未知 Computer） / alpha')
    expect(name).toHaveClass('text-[17px]', 'leading-6')
    expect(screen.getByText('p1')).toHaveClass(
      'mt-0.5',
      'text-[13px]',
      'leading-5',
      'text-slate-400',
    )
  })

  it('父组件无关更新时不重新渲染 Sheet 列表', () => {
    let idReads = 0
    const trackedAgents = agents.map((agent) => ({
      ...agent,
      get id() {
        idReads += 1
        return agent.id
      },
    }))
    const props = {
      open: true,
      task: task as any,
      agents: trackedAgents,
      onClose: vi.fn(),
      onMention: vi.fn(),
      onAssignRole: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    }
    const { rerender } = render(<TaskAgentSheet {...props} />)
    const readsAfterInitialRender = idReads

    rerender(<TaskAgentSheet {...props} task={{ ...task } as any} />)

    expect(idReads).toBe(readsAfterInitialRender)
  })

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
    expect(screen.getByRole('button', { name: '设 beta 为执行者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 alpha 为执行者' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '设 beta 为审查者' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '恢复 beta' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设 gamma 为执行者' })).not.toBeInTheDocument()
  })

  it('keeps an external Agent mentionable but never exposes execution controls', () => {
    render(
      <TaskAgentSheet
        open
        task={{ ...task, agentIds: ['external'] } as any}
        agents={
          [
            ...agents,
            {
              ...agents[0],
              id: 'external',
              runtimeType: 'external',
              messageDeliveryScript: 'await fetch("https://example.com")',
            },
          ] as any
        }
        onClose={vi.fn()}
        onMention={vi.fn()}
        onAssignRole={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: '引用 external' })).toBeInTheDocument()
    expect(screen.getByText('外部 Agent')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设 external 为执行者' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '待命 external' })).not.toBeInTheDocument()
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

    fireEvent.click(screen.getByRole('button', { name: '设 beta 为执行者' }))
    expect(onAssignRole).toHaveBeenCalledWith('beta', 'executor')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not submit a role mutation when the agent already holds that role', () => {
    const onAssignRole = vi.fn()
    render(
      <TaskAgentSheet
        open
        task={task as any}
        agents={agents}
        onClose={vi.fn()}
        onMention={vi.fn()}
        onAssignRole={onAssignRole}
        onPause={vi.fn()}
        onResume={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '设 alpha 为执行者' }))
    fireEvent.click(screen.getByRole('button', { name: '设 beta 为审查者' }))

    expect(onAssignRole).not.toHaveBeenCalled()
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

  it('不同操作类别可分别排队，同类按钮阻止冲突但不整列变暗', async () => {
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

    fireEvent.click(screen.getByRole('button', { name: '设 beta 为执行者' }))

    const executorButtons = screen.getAllByRole('button', { name: /为执行者/ })
    expect(executorButtons.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true)
    expect(executorButtons.every((button) => button.getAttribute('aria-disabled') === 'true')).toBe(
      true,
    )
    expect(
      executorButtons.every((button) => !button.className.includes('disabled:opacity-50')),
    ).toBe(true)
    expect(
      screen
        .getAllByRole('button', { name: /为审查者/ })
        .every((button) => !(button as HTMLButtonElement).disabled),
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '待命 alpha' }))
    expect(onPause).toHaveBeenCalledWith('alpha')

    await act(async () => resolveExecutor())
  })

  it('待命请求中保持发起时文案，仅当前按钮显示 loading', async () => {
    let resolvePause: () => void = () => undefined
    const onPause = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePause = resolve
        }),
    )
    const props = {
      open: true,
      agents,
      onClose: vi.fn(),
      onMention: vi.fn(),
      onAssignRole: vi.fn(),
      onPause,
      onResume: vi.fn(),
    }
    const { rerender } = render(<TaskAgentSheet {...props} task={task as any} />)

    fireEvent.click(screen.getByRole('button', { name: '待命 alpha' }))

    expect(
      screen.getByRole('button', { name: '待命 alpha' }).querySelector('.animate-spin'),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: '恢复 beta' }).querySelector('.animate-spin'),
    ).toBeNull()
    expect(screen.getByRole('button', { name: '恢复 beta' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: '恢复 beta' })).not.toBeDisabled()

    rerender(
      <TaskAgentSheet
        {...props}
        task={{ ...task, agentIds: [], pausedAgentIds: ['alpha', 'beta'] } as any}
      />,
    )

    expect(screen.getByRole('button', { name: '待命 alpha' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复 alpha' })).not.toBeInTheDocument()

    await act(async () => resolvePause())

    expect(screen.getByRole('button', { name: '恢复 alpha' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '恢复 alpha' }).querySelector('.animate-spin'),
    ).toBeNull()
  })
})
