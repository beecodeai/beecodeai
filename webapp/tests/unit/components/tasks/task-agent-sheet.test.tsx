import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'

const task = {
  status: 'open' as const,
  agentIds: [1],
  pausedAgentIds: [2],
  executorAgentId: 1,
  reviewerAgentId: 2,
}
const agents = [
  {
    id: 3,
    computerId: 11,
    name: 'Gamma',
    providerId: 23,
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 2,
    computerId: 11,
    name: 'Beta',
    providerId: 22,
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 1,
    computerId: 11,
    name: 'Alpha',
    providerId: 21,
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

describe('TaskAgentSheet', () => {
  beforeEach(() => {
    useComputerStore.setState({ computers: [] })
    useProviderStore.setState({ providers: [] })
  })

  it('shows the computer, Model Provider name, and configured model below each Agent name', () => {
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: '工作电脑',
          reachability: 'online',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useProviderStore.setState({
      providers: [
        {
          id: 21,
          name: 'team-models',
          env: { ANTHROPIC_MODEL: 'claude-sonnet-4 [1m]' },
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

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

    expect(screen.getByText('工作电脑 · team-models · claude-sonnet-4')).toBeInTheDocument()
  })

  it('keeps built-in and missing model configuration states explicit', () => {
    const builtinAgent = {
      ...agents[0],
      id: 4,
      name: 'Builtin',
      providerId: null,
      builtinModel: 'sonnet',
    }
    const missingProviderAgent = { ...agents[1], id: 5, name: 'Missing Provider', providerId: 999 }
    const missingModelAgent = { ...agents[2], id: 6, name: 'Missing Model', providerId: 23 }
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: '工作电脑',
          reachability: 'online',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useProviderStore.setState({
      providers: [
        {
          id: 23,
          name: 'empty-models',
          env: {},
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    render(
      <TaskAgentSheet
        open
        task={task as any}
        agents={[builtinAgent, missingProviderAgent, missingModelAgent]}
        onClose={vi.fn()}
        onMention={vi.fn()}
        onAssignRole={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
      />,
    )

    expect(screen.getByText('工作电脑 · 内置模型 · sonnet')).toBeInTheDocument()
    expect(screen.getByText('工作电脑 · 模型配置不存在')).toBeInTheDocument()
    expect(screen.getByText('工作电脑 · empty-models · 模型未配置')).toBeInTheDocument()
  })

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

    const agentList = screen.getByRole('button', { name: '引用 Alpha' }).parentElement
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

    const name = screen.getByText('Alpha')
    expect(name).toHaveClass('text-[17px]', 'leading-5')
    expect(screen.getAllByText(/未知 Computer · 模型配置不存在/)[0]).toHaveClass(
      'text-[13px]',
      'leading-4',
      'text-slate-400',
    )
    expect(screen.getAllByText(/未知 Computer · 模型配置不存在/)[0]).not.toHaveClass('mt-0.5')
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
    ).toEqual(['引用 Beta', '引用 Alpha', '引用 Gamma'])
    expect(screen.getByRole('button', { name: '设 Beta 为执行者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 Alpha 为执行者' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '设 Beta 为审查者' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '恢复 Beta' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设 Gamma 为执行者' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加 3' })).not.toBeInTheDocument()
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

    fireEvent.click(screen.getByRole('button', { name: '引用 Gamma' }))
    expect(onMention).toHaveBeenCalledWith(3)
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '设 Beta 为执行者' }))
    expect(onAssignRole).toHaveBeenCalledWith(2, 'executor')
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

    fireEvent.click(screen.getByRole('button', { name: '设 Alpha 为执行者' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Beta 为审查者' }))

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

    fireEvent.click(screen.getByRole('button', { name: '设 Beta 为执行者' }))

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
    fireEvent.click(screen.getByRole('button', { name: '停用 Alpha' }))
    expect(onPause).toHaveBeenCalledWith(1)

    await act(async () => resolveExecutor())
  })

  it('停用请求中保持发起时文案，仅当前按钮显示 loading', async () => {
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

    fireEvent.click(screen.getByRole('button', { name: '停用 Alpha' }))

    expect(
      screen.getByRole('button', { name: '停用 Alpha' }).querySelector('.animate-spin'),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: '恢复 Beta' }).querySelector('.animate-spin'),
    ).toBeNull()
    expect(screen.getByRole('button', { name: '恢复 Beta' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: '恢复 Beta' })).not.toBeDisabled()

    rerender(
      <TaskAgentSheet {...props} task={{ ...task, agentIds: [], pausedAgentIds: [1, 2] } as any} />,
    )

    expect(screen.getByRole('button', { name: '停用 Alpha' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复 Alpha' })).not.toBeInTheDocument()

    await act(async () => resolvePause())

    expect(screen.getByRole('button', { name: '恢复 Alpha' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '恢复 Alpha' }).querySelector('.animate-spin'),
    ).toBeNull()
  })
})
