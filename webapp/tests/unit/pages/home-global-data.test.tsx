import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listRepos: vi.fn(),
  listTeams: vi.fn(),
  listUsers: vi.fn(),
  listMemories: vi.fn(),
  listTasks: vi.fn(),
  refreshAppData: vi.fn(),
  refreshComputerHealthList: vi.fn(),
  switchServer: vi.fn(),
  computerState: null as unknown as {
    computers: Array<{
      id: string
      displayName: string
      reachability: 'unknown' | 'online' | 'offline'
      ownerUserId: number | null
      lastSeenAt: number | null
      deletedAt: number | null
      createdAt: number
      updatedAt: number
    }>
    healthByComputerId: Record<string, unknown>
    loaded: boolean
    loading: boolean
    error: string | null
  },
  statusCallback: null as
    | ((status: 'connected' | 'connecting' | 'reconnecting' | 'disconnected') => void)
    | null,
}))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ switchServer: mocks.switchServer, user: { id: 1 } }),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    agent: { list: mocks.listAgents },
    repo: { list: mocks.listRepos },
    team: { list: mocks.listTeams },
    user: { list: mocks.listUsers },
    memory: { list: mocks.listMemories },
    task: { list: mocks.listTasks },
  }),
  getServerUrl: () => 'http://server.test',
  clearServerUrl: vi.fn(),
  disconnect: vi.fn().mockResolvedValue(undefined),
  onStatus: (callback: typeof mocks.statusCallback) => {
    mocks.statusCallback = callback
    return () => {
      mocks.statusCallback = null
    }
  },
}))
vi.mock('@/services/app-data', () => ({ refreshAppData: mocks.refreshAppData }))
// 走真实 useClipboard（Web 分支降级到 copy-to-clipboard），验证「复制错误信息」收口。
const mockCopyToClipboard = vi.hoisted(() => vi.fn())
vi.mock('copy-to-clipboard', () => ({
  default: (text: string) => mockCopyToClipboard(text),
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: unknown) => unknown) =>
    selector({
      ...mocks.computerState,
      refreshComputerHealthList: mocks.refreshComputerHealthList,
    }),
}))

import { Profile } from '@/pages/profile'
import { TaskList } from '@/pages/tasks/list'
import { useAgentStore } from '@/services/agent-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTaskStore } from '@/services/task-store'
import { MINE_TEAM_ID, useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listAgents.mockResolvedValue([])
  mocks.listRepos.mockResolvedValue([])
  mocks.listTeams.mockResolvedValue({ items: [] })
  mocks.listUsers.mockResolvedValue([])
  mocks.listMemories.mockResolvedValue([])
  mocks.listTasks.mockResolvedValue([])
  mocks.refreshAppData.mockResolvedValue(undefined)
  mocks.refreshComputerHealthList.mockResolvedValue(undefined)
  mockCopyToClipboard.mockResolvedValue(true)
  mocks.computerState = {
    computers: [
      {
        id: 'computer-1',
        displayName: 'Workstation',
        reachability: 'online',
        ownerUserId: 1,
        lastSeenAt: 1,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    healthByComputerId: {
      'computer-1': {
        reachability: 'online',
        resource: {},
        health: { level: 'busy', text: '资源紧张', issueKeys: ['disk-tight'] },
        error: null,
        fetchedAt: 1,
        loading: false,
      },
    },
    loaded: true,
    loading: false,
    error: null,
  }
  mocks.statusCallback = null
  useAgentStore.setState({ agents: [], loaded: true, loading: false, error: null })
  // 已批准的管理入口顺序包含 Gitea；未配置场景由 profile 用例单独覆盖。
  useServerFeaturesStore.setState({ giteaEnabled: true })
  useRepoStore.setState({ repos: [], loading: false, error: null })
  useTaskStore.setState({
    tasks: {},
    taskById: {},
    openTaskIds: [],
    closedPageIds: [],
    closedTotal: 0,
    eventLogs: {},
    loading: false,
    error: null,
    errorDetail: null,
  })
  useTeamStore.setState({ teams: [], loading: false, error: null })
  useProviderStore.setState({ providers: [], loading: false, error: null })
  useUserStore.setState({ users: [], loading: false, error: null })
})

describe('Home pages consume App-owned global data', () => {
  it('makes the long Profile page scrollable within the home content area', () => {
    render(
      <MemoryRouter>
        <Profile active={false} />
      </MemoryRouter>,
    )

    const profile = screen.getByRole('main')
    expect(profile).toHaveClass('flex-1', 'overflow-auto')
    expect(profile).toHaveStyle({ paddingBottom: 'var(--safe-area-bottom)' })
    expect(screen.getByRole('button', { name: '个人设置' })).toBeInTheDocument()
  })

  it('does not reload shared snapshots when the hidden Profile tab mounts', async () => {
    render(
      <MemoryRouter>
        <Profile active={false} />
      </MemoryRouter>,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mocks.listAgents).not.toHaveBeenCalled()
    expect(mocks.listRepos).not.toHaveBeenCalled()
    expect(mocks.listTeams).not.toHaveBeenCalled()
    expect(mocks.listUsers).not.toHaveBeenCalled()
    expect(mocks.listMemories).not.toHaveBeenCalled()
  })

  it('shows global user count and Profile-only counts on activation', async () => {
    useUserStore.setState({
      users: [
        {
          id: 1,
          account: 'one@example.test',
          displayName: 'One',
          status: 'active',
          isSuperAdmin: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          account: 'two@example.test',
          displayName: 'Two',
          status: 'active',
          isSuperAdmin: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loading: false,
      error: null,
    })
    mocks.listMemories.mockResolvedValue([])

    render(
      <MemoryRouter>
        <Profile active />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('button', { name: '用户' })).toHaveTextContent('2')
    expect(screen.getByRole('button', { name: '记忆' })).toHaveTextContent('0')
    expect(mocks.listMemories).toHaveBeenCalledOnce()
  })

  it('keeps every management entry in the approved continuous order', () => {
    render(
      <MemoryRouter>
        <Profile active={false} />
      </MemoryRouter>,
    )

    expect(
      screen.getAllByRole('button').map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      '个人设置',
      '智能体',
      '电脑',
      '模型',
      '代码库',
      '凭证',
      '记忆',
      '团队',
      '用户',
      '内置 Gitea',
      '用量统计',
      '帮助中心',
    ])
  })

  it('counts active self-configured Providers instead of their model IDs', () => {
    useProviderStore.setState({
      providers: [
        {
          id: 1,
          name: 'One',
          modelApis: ['openai.chat'],
          models: [{ id: 'a' }, { id: 'b' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          name: 'Two',
          modelApis: ['anthropic.messages'],
          models: [{ id: 'c' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    render(
      <MemoryRouter>
        <Profile active={false} />
      </MemoryRouter>,
    )

    expect(screen.getByRole('button', { name: '模型' })).toHaveTextContent('2')
  })

  it('does not reload Tasks when TaskList mounts', async () => {
    render(
      <MemoryRouter>
        <TaskList />
      </MemoryRouter>,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mocks.listTasks).not.toHaveBeenCalled()
  })

  // 回归 #43869 B1：closed 缓存必须在 activeTeamId 变化时失效，
  // 覆盖 collection-store 自身切换（不经 handleSelectCollection）的路径。
  it('invalidates the closed-task cache when the active collection changes', () => {
    render(
      <MemoryRouter>
        <TaskList />
      </MemoryRouter>,
    )
    act(() => {
      useTaskStore.setState({ closedPageIds: [1, 2], closedTotal: 2, closedLoaded: true })
    })
    act(() => {
      useTeamStore.getState().setActiveTeam(424242)
    })

    expect(useTaskStore.getState().closedPageIds).toEqual([])
    expect(useTaskStore.getState().closedTotal).toBe(0)
    expect(useTaskStore.getState().closedLoaded).toBe(false)
  })

  it('retries a TaskList load error through the unified App refresh', () => {
    useTaskStore.setState({ error: 'snapshot unavailable', errorDetail: 'details' })
    render(
      <MemoryRouter>
        <TaskList />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }))

    expect(mocks.refreshAppData).toHaveBeenCalledOnce()
    expect(mocks.listTasks).not.toHaveBeenCalled()
  })

  it('copies the TaskList error report through the unified clipboard', async () => {
    useTaskStore.setState({ error: 'snapshot unavailable', errorDetail: 'details' })
    render(
      <MemoryRouter>
        <TaskList />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制错误信息' }))

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledOnce())
    const copied = mockCopyToClipboard.mock.calls[0][0] as string
    expect(copied).toContain('艺爪编程错误报告')
    expect(copied).toContain('snapshot unavailable')
    expect(copied).toContain('details')
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
  })

  it('refreshes Computer health on connection and every 60 seconds, then opens the abnormal Computer resources page', async () => {
    vi.useFakeTimers()
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
          <Route path="/resources/:computerId" element={<div>Computer resources</div>} />
        </Routes>
      </MemoryRouter>,
    )

    await act(async () => {
      mocks.statusCallback?.('connected')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledWith(['computer-1'])
    expect(screen.getByRole('button', { name: '资源紧张' })).toBeInTheDocument()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledTimes(2)
    await act(async () => {
      mocks.statusCallback?.('disconnected')
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledTimes(2)

    await act(async () => {
      mocks.statusCallback?.('connected')
    })
    fireEvent.click(screen.getByRole('button', { name: '资源紧张' }))
    expect(screen.getByText('Computer resources')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('opens the unified Computers list when multiple Computers share the highest alert', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'computer-1',
          displayName: 'One',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'computer-2',
          displayName: 'Two',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      healthByComputerId: {
        'computer-1': {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '内存高压', issueKeys: ['host-memory-high'] },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
        'computer-2': {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '磁盘不足', issueKeys: ['disk-full'] },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
      },
      loaded: true,
      loading: false,
      error: null,
    }
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
          <Route path="/computers" element={<div>Computers list</div>} />
        </Routes>
      </MemoryRouter>,
    )

    act(() => {
      mocks.statusCallback?.('connected')
    })
    fireEvent.click(screen.getByRole('button', { name: '2 台电脑严重' }))
    expect(screen.getByText('Computers list')).toBeInTheDocument()
  })

  it('keeps another owner’s alert out of my home badge', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'theirs',
          displayName: 'Theirs',
          reachability: 'online',
          ownerUserId: 2,
          lastSeenAt: 2,
          deletedAt: null,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      healthByComputerId: {
        mine: {
          reachability: 'online',
          resource: {},
          health: { level: 'ok', text: '运行正常', issueKeys: [] },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
        theirs: {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '内存高压', issueKeys: ['host-memory-high'] },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
      },
      loaded: true,
      loading: false,
      error: null,
    }
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.queryByRole('button', { name: '内存高压' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '2 台电脑严重' })).not.toBeInTheDocument()
  })

  it('still surfaces my own abnormal Computer', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      healthByComputerId: {
        mine: {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '内存高压', issueKeys: ['host-memory-high'] },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
      },
      loaded: true,
      loading: false,
      error: null,
    }
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
        </Routes>
      </MemoryRouter>,
    )

    act(() => {
      mocks.statusCallback?.('connected')
    })
    expect(screen.getByRole('button', { name: '内存高压' })).toBeInTheDocument()
  })

  it('passes visible tasks to SetupGuide so it shows a preparation hint, not "还没有任务"', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      healthByComputerId: {},
      loaded: true,
      loading: false,
      error: null,
    }
    // 首页已有可见任务；个人资源（项目/自己电脑上的 Agent）都未就绪
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: 'Team',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
    useTaskStore.setState({
      taskById: {
        1: {
          id: 1,
          repoId: 1,
          teamId: 1,
          title: 'Shared task',
          status: 'open',
          agentIds: [],
          pausedAgentIds: [],
          // 当前用户 id=1；「我的任务」视图按创建的/负责的/关注的客户端筛选。
          createdByUserId: 1,
          createdAt: 1,
          updatedAt: 1,
          lastEventId: 0,
        },
      },
      openTaskIds: [1],
      closedPageIds: [],
      closedTotal: 0,
      error: null,
      errorDetail: null,
    })

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('你还没有可用的代码库和智能体，添加后才能创建任务')).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
  })

  it('does not stack the SetupGuide empty state with the list empty state', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      healthByComputerId: {},
      loaded: true,
      loading: false,
      error: null,
    }
    // 没有代码库、也没有任务 → 不能创建任务，只由 SetupGuide 承担空态
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    useTeamStore.setState({
      teams: [],
      activeTeamId: MINE_TEAM_ID,
      loading: false,
      error: null,
    })

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
        </Routes>
      </MemoryRouter>,
    )

    // 只由 SetupGuide 承担空态
    expect(screen.getByText('还没有任务')).toBeInTheDocument()
    expect(screen.queryByText('我的任务为空')).not.toBeInTheDocument()
    expect(screen.queryByText('暂无任务')).not.toBeInTheDocument()
  })

  it('polls health only for my Computers', async () => {
    vi.useFakeTimers()
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          reachability: 'online',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'theirs',
          displayName: 'Theirs',
          reachability: 'online',
          ownerUserId: 2,
          lastSeenAt: 2,
          deletedAt: null,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      healthByComputerId: {},
      loaded: true,
      loading: false,
      error: null,
    }
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskList />} />
        </Routes>
      </MemoryRouter>,
    )

    await act(async () => {
      mocks.statusCallback?.('connected')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledWith(['mine'])
    vi.useRealTimers()
  })
})
