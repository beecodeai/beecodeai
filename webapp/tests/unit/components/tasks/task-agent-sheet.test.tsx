import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { useComputerStore } from '@/services/computer-store'

const task = {
  id: 7,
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
    modelId: null,
    modelApi: 'anthropic.messages' as const,
    reasoningEffort: null,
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
    modelId: null,
    modelApi: 'anthropic.messages' as const,
    reasoningEffort: null,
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
    modelId: 'claude-sonnet-4[1m]',
    modelApi: 'anthropic.messages' as const,
    reasoningEffort: null,
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

type SheetProps = Parameters<typeof TaskAgentSheet>[0]

function renderSheet(overrides: Partial<SheetProps> = {}) {
  const onToggleChange = vi.fn()
  const props: SheetProps = {
    open: true,
    task: task as unknown as SheetProps['task'],
    agents,
    pendingChanges: [],
    mentionedAgentIds: [],
    onClose: vi.fn(),
    onMention: vi.fn(),
    onToggleChange,
    onToggleMentionedRole: vi.fn(),
    ...overrides,
  }
  const view = render(<TaskAgentSheet {...props} />)
  return { view, onToggleChange, props }
}

describe('TaskAgentSheet', () => {
  beforeEach(() => {
    useComputerStore.setState({ computers: [] })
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

    renderSheet({
      agents: [
        {
          ...agents[2],
          modelProviderName: 'team-models',
          modelKind: 'provider',
          modelName: 'claude-sonnet-4[1m]',
        },
      ],
    })

    expect(screen.getByText('工作电脑 · team-models · claude-sonnet-4[1m]')).toBeInTheDocument()
  })

  it('shows built-in and server-provided model info without a local Provider list', () => {
    const builtinAgent = {
      ...agents[0],
      id: 4,
      name: 'Builtin',
      providerId: null,
      builtinModel: 'sonnet',
      modelKind: 'builtin',
      modelName: 'sonnet',
    }
    const sharedProviderAgent = {
      ...agents[1],
      id: 5,
      name: 'Shared Provider',
      providerId: 999,
      modelKind: 'provider',
      modelProviderName: null,
      modelName: 'deepseek-chat',
    }
    const defaultModelAgent = {
      ...agents[2],
      id: 6,
      name: 'Default Model',
      providerId: 23,
      modelId: null,
      modelKind: 'provider',
      modelProviderName: 'empty-models',
      modelName: null,
    }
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
    renderSheet({ agents: [builtinAgent, sharedProviderAgent, defaultModelAgent] })

    expect(screen.getByText('工作电脑 · 内置模型 · sonnet')).toBeInTheDocument()
    expect(screen.getByText('工作电脑 · deepseek-chat')).toBeInTheDocument()
    expect(screen.getByText('工作电脑 · empty-models · 默认')).toBeInTheDocument()
  })

  it('底部弹层维持 33–70vh，两个 tab panel 同格叠放、非激活 invisible', () => {
    renderSheet()

    // 高度收在 PickerModal 外壳（手机 33–70vh），Sheet 自己不再写高度
    const sheet = screen.getByRole('dialog')
    expect(sheet).toBeInTheDocument()
    expect(document.querySelector('[class*="max-h-[70vh]"]')).not.toBeNull()

    const grid = document.querySelector('.grid.grid-cols-1') as HTMLElement
    const panels = Array.from(grid.children) as HTMLElement[]
    expect(panels).toHaveLength(2)
    for (const panel of panels) {
      expect(panel).toHaveClass('col-start-1', 'row-start-1')
    }
    // 默认「智能体」tab：用户 panel 隐藏、智能体 panel 可见
    expect(panels[0]).toHaveClass('invisible')
    expect(panels[1]).not.toHaveClass('invisible')

    fireEvent.click(screen.getByRole('tab', { name: '用户' }))
    expect(panels[0]).not.toHaveClass('invisible')
    expect(panels[1]).toHaveClass('invisible')
  })

  it('uses the app body scale for an agent name and keeps its metadata secondary', () => {
    renderSheet()

    const name = screen.getByText('Alpha')
    expect(name).toHaveClass('text-[17px]', 'leading-5')
    expect(screen.getAllByText(/未知电脑 · /)[0]).toHaveClass(
      'text-[13px]',
      'leading-4',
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
    const { props, view } = renderSheet({ agents: trackedAgents })
    const readsAfterInitialRender = idReads

    view.rerender(<TaskAgentSheet {...props} task={{ ...task } as unknown as SheetProps['task']} />)

    expect(idReads).toBe(readsAfterInitialRender)
  })

  it('lists task members first and exposes management only for members', () => {
    renderSheet()

    expect(screen.getByText('@ 团队成员')).toBeInTheDocument()
    expect(
      screen
        .getAllByRole('button', { name: /引用/ })
        .map((node) => node.getAttribute('aria-label')),
    ).toEqual(['引用 Alpha', '引用 Beta', '引用 Gamma'])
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
  })

  it('puts mentioned Agents first and sorts each section by order then name', () => {
    renderSheet({
      agents: [
        { ...agents[0], id: 6, name: '未成员', order: 1 },
        { ...agents[0], id: 4, name: '已提乙', order: 2 },
        { ...agents[0], id: 5, name: '已提甲', order: 2 },
        { ...agents[1], order: 3 },
        { ...agents[2], order: 1 },
      ],
      mentionedAgentIds: [4, 5],
    })

    expect(
      screen
        .getAllByRole('button', { name: /引用/ })
        .map((node) => node.getAttribute('aria-label')),
    ).toEqual(['引用 已提甲', '引用 已提乙', '引用 Alpha', '引用 Beta', '引用 未成员'])
  })

  it('shows role buttons only for a nonmember mentioned in the current draft', () => {
    const onToggleMentionedRole = vi.fn()
    renderSheet({ mentionedAgentIds: [3], onToggleMentionedRole })

    expect(screen.getByRole('button', { name: '设 Gamma 为执行者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 Gamma 为审查者' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停用 Gamma' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '设 Gamma 为执行者' }))
    expect(onToggleMentionedRole).toHaveBeenCalledWith(3, 'executor')
  })

  it('does not show role buttons for a mentioned first member of an empty task', () => {
    renderSheet({
      task: {
        ...task,
        agentIds: [],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      } as unknown as SheetProps['task'],
      mentionedAgentIds: [3],
    })

    expect(screen.queryByRole('button', { name: '设 Gamma 为执行者' })).not.toBeInTheDocument()
  })

  it('shows role buttons for multiple mentioned agents of an empty task', () => {
    renderSheet({
      task: {
        ...task,
        agentIds: [],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      } as unknown as SheetProps['task'],
      mentionedAgentIds: [2, 3],
    })

    expect(screen.getByRole('button', { name: '设 Beta 为执行者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 Beta 为审查者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 Gamma 为执行者' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设 Gamma 为审查者' })).toBeInTheDocument()
  })

  it('does not reserve the pause column when the list has no member to pause', () => {
    renderSheet({
      task: {
        ...task,
        agentIds: [],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      } as unknown as SheetProps['task'],
      mentionedAgentIds: [2, 3],
    })

    const row = screen.getByRole('button', { name: '引用 Beta' }).parentElement
    expect(row).toHaveClass('grid-cols-[minmax(0,1fr)_2.75rem_2.75rem]')
    // 名字 / 执行者 / 审查者三列，行尾不再多一个空占位。
    expect(row?.children).toHaveLength(3)
  })

  it('keeps member and mentioned nonmember role columns aligned', () => {
    renderSheet({ mentionedAgentIds: [3] })

    const memberRow = screen.getByRole('button', { name: '引用 Alpha' }).parentElement
    const nonmemberRow = screen.getByRole('button', { name: '引用 Gamma' }).parentElement
    expect(memberRow).toHaveClass('grid-cols-[minmax(0,1fr)_2.75rem_2.75rem_2.75rem]')
    expect(nonmemberRow).toHaveClass('grid-cols-[minmax(0,1fr)_2.75rem_2.75rem_2.75rem]')
    expect(nonmemberRow?.lastElementChild).toHaveAttribute('aria-hidden', 'true')
  })

  it('clicking identity mentions and closes while management keeps the sheet open', () => {
    const onClose = vi.fn()
    const onMention = vi.fn()
    const { onToggleChange } = renderSheet({ onClose, onMention })

    fireEvent.click(screen.getByRole('button', { name: '引用 Gamma' }))
    expect(onMention).toHaveBeenCalledWith(3)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onToggleChange).not.toHaveBeenCalled()
  })

  it('stages a role change instead of applying it immediately', () => {
    const { onToggleChange } = renderSheet()

    fireEvent.click(screen.getByRole('button', { name: '设 Beta 为执行者' }))

    expect(onToggleChange).toHaveBeenCalledWith({
      action: 'assign_role',
      role: 'executor',
      toAgentId: 2,
    })
  })

  it('does not stage a role change when the agent already holds that role', () => {
    const { onToggleChange } = renderSheet()

    fireEvent.click(screen.getByRole('button', { name: '设 Alpha 为执行者' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Beta 为审查者' }))

    expect(onToggleChange).not.toHaveBeenCalled()
  })

  it('cancels a staged role change by clicking the same staged button again', () => {
    const pendingChanges: TaskAgentChange[] = [
      { action: 'assign_role', role: 'executor', toAgentId: 2 },
    ]
    const { onToggleChange } = renderSheet({ pendingChanges })

    const button = screen.getByRole('button', { name: '设 Beta 为执行者（待发送）' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button)

    expect(onToggleChange).toHaveBeenCalledWith({
      action: 'assign_role',
      role: 'executor',
      toAgentId: 2,
    })
  })

  it('previews staged pause as the target state and cancels by clicking again', () => {
    const pendingChanges: TaskAgentChange[] = [{ action: 'pause_agent', agentId: 1 }]
    const { onToggleChange } = renderSheet({ pendingChanges })

    // Alpha 生效中 + 暂存停用 → 预览显示为可恢复（目标态）并带待发送标记
    const button = screen.getByRole('button', { name: '恢复 Alpha（待发送）' })
    fireEvent.click(button)
    expect(onToggleChange).toHaveBeenCalledWith({ action: 'pause_agent', agentId: 1 })
  })

  it('previews staged resume as the target state', () => {
    const pendingChanges: TaskAgentChange[] = [{ action: 'resume_agent', agentId: 2 }]
    renderSheet({ pendingChanges })

    // Beta 已停用 + 暂存恢复 → 预览显示为启用中（停用按钮 + 待发送标记）
    expect(screen.getByRole('button', { name: '停用 Beta（待发送）' })).toBeInTheDocument()
  })

  it('stages a pause or resume through the status button without applying it', () => {
    const { onToggleChange } = renderSheet()

    fireEvent.click(screen.getByRole('button', { name: '停用 Alpha' }))
    expect(onToggleChange).toHaveBeenCalledWith({ action: 'pause_agent', agentId: 1 })

    fireEvent.click(screen.getByRole('button', { name: '恢复 Beta' }))
    expect(onToggleChange).toHaveBeenCalledWith({ action: 'resume_agent', agentId: 2 })
  })

  it('closes when the task is closed remotely', () => {
    const onClose = vi.fn()
    const { props } = renderSheet({ onClose })
    const { rerender } = render(<TaskAgentSheet {...props} />)

    rerender(
      <TaskAgentSheet
        {...props}
        task={{ ...task, status: 'closed' } as unknown as SheetProps['task']}
      />,
    )

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  const humans = [
    {
      id: 11,
      account: 'owner@example.com',
      displayName: 'Owner',
      status: 'active' as const,
      isSuperAdmin: false,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: 12,
      account: 'member@example.com',
      displayName: 'Member',
      status: 'active' as const,
      isSuperAdmin: false,
      createdAt: 0,
      updatedAt: 0,
    },
  ]

  it('keeps the sheet title for screen readers and shows both centred tabs', () => {
    renderSheet()

    // 标题现在由 PickerModal 外壳渲染（可访问名称）
    expect(screen.getByRole('dialog')).toHaveAccessibleName('@ 团队成员')
    expect(screen.getByRole('tab', { name: '智能体' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '用户' })).toHaveAttribute('aria-selected', 'false')
  })

  it('switches to the user tab, lists users and updates the search placeholder', () => {
    renderSheet({ humans })

    fireEvent.click(screen.getByRole('tab', { name: '用户' }))

    expect(screen.getByRole('tab', { name: '用户' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Owner')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('搜索用户')).toBeInTheDocument()
  })

  it('shows an empty hint when search has no match', () => {
    renderSheet()

    fireEvent.change(screen.getByPlaceholderText('搜索智能体'), {
      target: { value: '不存在的智能体' },
    })

    expect(screen.getByText('没有匹配的智能体')).toBeInTheDocument()
  })

  it('shows an empty hint when the user tab has no candidates', () => {
    renderSheet({ humans: [] })

    fireEvent.click(screen.getByRole('tab', { name: '用户' }))

    expect(screen.getByText('暂无可选的用户')).toBeInTheDocument()
  })
})

describe('TaskAgentSheet 头部', () => {
  it('tabs 即头部：标题只给屏幕阅读器，两个 tab 三向等距', () => {
    renderSheet()

    expect(screen.getByText('@ 团队成员').closest('.sr-only')).not.toBeNull()

    const tablist = screen.getByRole('tablist', { name: '@ 成员类型' })
    expect(tablist).toHaveClass('justify-evenly')
    // 不能再退回两等分栅格：那样左右空隙会被半栏宽度吃掉。
    expect(tablist).not.toHaveClass('grid-cols-2')
  })

  it('两个 tab 带 16px 透明热区，标签很窄时也能点到', () => {
    renderSheet()

    const heat = Array.from(document.querySelectorAll('[role="tab"] > span[aria-hidden]'))
    expect(heat).toHaveLength(2)
    for (const node of heat) {
      expect(node).toHaveClass('absolute', 'inset-y-0', '-left-4', '-right-4')
    }
  })
})
