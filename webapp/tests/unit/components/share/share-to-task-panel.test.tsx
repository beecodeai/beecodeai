import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ShareToTaskPanel } from '@/components/share/share-to-task-panel'
import { useShareTargetStore } from '@/services/share-target-store'

const navigate = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('react-router', () => ({ useNavigate: () => navigate }))

const taskState = vi.hoisted(() => ({
  openTaskIds: [1, 2],
  taskById: {
    1: {
      id: 1,
      title: '分享内容能力',
      repoId: 10,
      teamId: 5,
      updatedAt: 200,
      agentIds: [],
      pausedAgentIds: [],
      status: 'open',
      workflowStage: 'discussing',
      lastEventId: 3,
    },
    2: {
      id: 2,
      title: '订阅源发现',
      repoId: 11,
      teamId: 5,
      updatedAt: 100,
      agentIds: [],
      pausedAgentIds: [],
      status: 'open',
      workflowStage: 'developing',
      lastEventId: 1,
    },
  },
  loading: false,
  isUnread: () => false,
  isMentioned: () => false,
  refreshTaskLists: () => Promise.resolve(),
  lastReadEventId: {},
  lastReadEventAt: {},
}))
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (value: typeof taskState) => unknown) => selector(taskState),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: (selector: (value: unknown) => unknown) =>
    selector({ getRepo: (id: number) => ({ id, name: id === 10 ? 'demo-lib' : 'demo-feed' }) }),
}))
vi.mock('@/services/team-store', () => ({
  useTeamStore: (selector: (value: unknown) => unknown) =>
    selector({ teams: [{ id: 5, name: 'demo-team' }] }),
}))
vi.mock('@/components/tasks/use-task-agent-presentations', () => ({
  useTaskAgentPresentations: () => ({ agents: [] }),
}))
vi.mock('@/components/tasks/task-card-workflow-status', () => ({
  TaskCardWorkflowStatus: () => null,
}))

const sharing = {
  id: 'share-1',
  receivedAt: 1,
  text: 'https://example.com/install/',
  subject: null,
  items: [{ uri: 'content://media/1', name: '截图.png', mimeType: 'image/png', sizeBytes: 2048 }],
}

describe('ShareToTaskPanel', () => {
  beforeEach(() => {
    navigate.mockClear()
    useShareTargetStore.setState({ pending: null, version: 0 })
    taskState.openTaskIds = [1, 2]
    taskState.loading = false
  })

  it('列出任务与分享内容，点任务行把内容交接给该任务并进入任务', () => {
    const onClose = vi.fn()
    render(<ShareToTaskPanel sharing={sharing} onClose={onClose} />)

    expect(screen.getByText('分享内容能力')).toBeInTheDocument()
    expect(screen.getByText('订阅源发现')).toBeInTheDocument()
    // 面板不再预览分享内容。
    expect(screen.queryByText('https://example.com/install/')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('订阅源发现'))
    expect(useShareTargetStore.getState().pending).toMatchObject({
      id: 'share-1',
      taskId: 2,
      text: 'https://example.com/install/',
    })
    expect(navigate).toHaveBeenCalledWith('/home/tasks/2', { replace: true })
    expect(onClose).toHaveBeenCalled()
  })

  it('搜索按标题、代码库过滤，无结果时给清除搜索', () => {
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    const search = screen.getByPlaceholderText('搜索任务')

    fireEvent.change(search, { target: { value: 'demo-feed' } })
    expect(screen.queryByText('分享内容能力')).not.toBeInTheDocument()
    expect(screen.getByText('订阅源发现')).toBeInTheDocument()

    fireEvent.change(search, { target: { value: '不存在的词' } })
    expect(screen.getByText('没有找到相关任务')).toBeInTheDocument()
    fireEvent.click(screen.getByText('清除搜索'))
    expect(screen.getByText('分享内容能力')).toBeInTheDocument()
  })

  it('0 字节文件不算未知，照常交接', () => {
    const zeroShare = { ...sharing, items: [{ ...sharing.items[0], sizeBytes: 0 }] }
    render(<ShareToTaskPanel sharing={zeroShare} onClose={() => {}} />)
    fireEvent.click(screen.getByText('订阅源发现'))
    expect(toastError).not.toHaveBeenCalled()
    expect(useShareTargetStore.getState().pending).toMatchObject({ taskId: 2 })
  })

  it('任务列表加载中显示加载文字与转圈，不显示「还没有任务」', () => {
    taskState.openTaskIds = []
    taskState.loading = true
    const { container } = render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    expect(screen.getByText('正在加载任务…')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
  })

  it('任一条目大小未知时不进任务，提示带文件名', () => {
    const onClose = vi.fn()
    const unknownShare = {
      ...sharing,
      items: [{ ...sharing.items[0], sizeBytes: null }],
    }
    render(<ShareToTaskPanel sharing={unknownShare} onClose={onClose} />)
    fireEvent.click(screen.getByText('订阅源发现'))
    expect(toastError).toHaveBeenCalledWith('无法确定「截图.png」的大小，请改用任务电脑上的文件')
    expect(useShareTargetStore.getState().pending).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('没有可见任务时显示空态，并提示先创建任务', () => {
    taskState.openTaskIds = []
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    expect(screen.getByText('还没有任务')).toBeInTheDocument()
    expect(screen.getByText('先创建任务，再分享内容')).toBeInTheDocument()
  })
})
