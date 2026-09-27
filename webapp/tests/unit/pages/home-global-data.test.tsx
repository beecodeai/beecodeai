import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listRepos: vi.fn(),
  listCollections: vi.fn(),
  listUsers: vi.fn(),
  listMemoryPools: vi.fn(),
  listTasks: vi.fn(),
  refreshAppData: vi.fn(),
  refreshComputerHealthList: vi.fn(),
  switchServer: vi.fn(),
  computerState: null as unknown as {
    computers: Array<{
      id: string
      displayName: string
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
    collection: { list: mocks.listCollections },
    user: { list: mocks.listUsers },
    memoryPool: { list: mocks.listMemoryPools },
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
import { useCollectionStore } from '@/services/collection-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listAgents.mockResolvedValue([])
  mocks.listRepos.mockResolvedValue([])
  mocks.listCollections.mockResolvedValue([])
  mocks.listUsers.mockResolvedValue([])
  mocks.listMemoryPools.mockResolvedValue([])
  mocks.listTasks.mockResolvedValue([])
  mocks.refreshAppData.mockResolvedValue(undefined)
  mocks.refreshComputerHealthList.mockResolvedValue(undefined)
  mocks.computerState = {
    computers: [
      {
        id: 'computer-1',
        displayName: 'Workstation',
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
        health: { level: 'busy', text: '资源紧张' },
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
  useCollectionStore.setState({ collections: [], loading: false, error: null })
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
    expect(mocks.listCollections).not.toHaveBeenCalled()
    expect(mocks.listUsers).not.toHaveBeenCalled()
    expect(mocks.listMemoryPools).not.toHaveBeenCalled()
  })

  it('shows global user count and Profile-only counts on activation', async () => {
    useUserStore.setState({
      users: [
        {
          id: 1,
          email: 'one@example.test',
          displayName: 'One',
          status: 'active',
          isSuperAdmin: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          email: 'two@example.test',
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
    mocks.listMemoryPools.mockResolvedValue([])

    render(
      <MemoryRouter>
        <Profile active />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('button', { name: '用户' })).toHaveTextContent('2')
    expect(screen.getByRole('button', { name: '记忆池' })).toHaveTextContent('0')
    expect(mocks.listMemoryPools).toHaveBeenCalledOnce()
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
      '我的模型',
      '代码库',
      '凭证',
      '记忆池',
      '清单',
      '用户',
      '用量分析',
      '模型性能',
      '搜索服务',
      '关于',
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

    expect(screen.getByRole('button', { name: '我的模型' })).toHaveTextContent('2')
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

    expect(screen.getByRole('button', { name: '上次状态：资源紧张' })).toBeInTheDocument()

    await act(async () => {
      mocks.statusCallback?.('connected')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledWith(['computer-1'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledTimes(2)
    await act(async () => {
      mocks.statusCallback?.('disconnected')
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.refreshComputerHealthList).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: '上次状态：资源紧张' }))
    expect(screen.getByText('Computer resources')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('opens the unified Computers list when multiple Computers share the highest alert', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'computer-1',
          displayName: 'One',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'computer-2',
          displayName: 'Two',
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
          health: { level: 'critical', text: '内存高压' },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
        'computer-2': {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '磁盘不足' },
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

    fireEvent.click(screen.getByRole('button', { name: '上次状态：2 台电脑严重' }))
    expect(screen.getByText('Computers list')).toBeInTheDocument()
  })

  it('keeps another owner’s alert out of my home badge', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'theirs',
          displayName: 'Theirs',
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
          health: { level: 'ok', text: '运行正常' },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
        theirs: {
          reachability: 'online',
          resource: {},
          health: { level: 'critical', text: '内存高压' },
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

    expect(screen.queryByRole('button', { name: '上次状态：内存高压' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '上次状态：2 台电脑严重' })).not.toBeInTheDocument()
  })

  it('still surfaces my own abnormal Computer', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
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
          health: { level: 'critical', text: '内存高压' },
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

    expect(screen.getByRole('button', { name: '上次状态：内存高压' })).toBeInTheDocument()
  })

  it('passes visible tasks to SetupGuide so it shows a preparation hint, not "还没有任务"', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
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
    useTaskStore.setState({
      taskById: {
        1: {
          id: 1,
          repoId: 1,
          title: 'Shared task',
          status: 'open',
          isPinned: false,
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

    expect(
      screen.getByText('你还没有可用的代码库和自己电脑上的智能体，添加后才能创建任务'),
    ).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
  })

  it('does not stack the SetupGuide empty state with the list empty state', () => {
    mocks.computerState = {
      computers: [
        {
          id: 'mine',
          displayName: 'Mine',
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
    useRepoStore.setState({ repos: [{ id: 1, name: 'Repo' }], loading: false, error: null })
    // 公司里有 Agent（另一台电脑），但我自己没有 → 个人准备未完成
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    useCollectionStore.setState({
      collections: [],
      activeCollectionId: -2,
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
          ownerUserId: 1,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'theirs',
          displayName: 'Theirs',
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
