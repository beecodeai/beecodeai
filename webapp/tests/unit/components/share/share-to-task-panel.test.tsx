import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ShareToTaskPanel } from '@/components/share/share-to-task-panel'
import { useShareTargetStore } from '@/services/share-target-store'

const navigate = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
const openCreateTaskWithPrefill = vi.hoisted(() => vi.fn())
const readSharedItem = vi.hoisted(() => vi.fn())
const clearPendingShare = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('react-router', () => ({ useNavigate: () => navigate }))
vi.mock('@/services/create-task-store', () => ({
  useCreateTaskStore: (
    selector: (value: { openCreateTaskWithPrefill: typeof openCreateTaskWithPrefill }) => unknown,
  ) => selector({ openCreateTaskWithPrefill }),
}))
vi.mock('@/services/share-target-native', () => ({
  clearPendingShare,
  readSharedItem,
}))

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

/** 10 MiB 是编辑器的附件上限：超过它的文件不进创建层，只进提示。 */
const TEN_MIB = 10 * 1024 * 1024

const sharing = {
  id: 'share-1',
  receivedAt: 1,
  text: 'https://example.com/install/',
  subject: null,
  items: [{ uri: 'content://media/1', name: '截图.png', mimeType: 'image/png', sizeBytes: 2048 }],
}

async function clickNewTaskCard() {
  fireEvent.click(screen.getByRole('button', { name: /新建任务/ }))
  await waitFor(() => expect(openCreateTaskWithPrefill).toHaveBeenCalled())
  return openCreateTaskWithPrefill.mock.calls[0][0]
}

describe('ShareToTaskPanel', () => {
  beforeEach(() => {
    navigate.mockClear()
    toastError.mockClear()
    openCreateTaskWithPrefill.mockClear()
    clearPendingShare.mockReset().mockResolvedValue(undefined)
    readSharedItem
      .mockReset()
      .mockImplementation(
        async (item: { name: string; mimeType: string }) =>
          new File(['x'], item.name, { type: item.mimeType }),
      )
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

  it('「新建任务」是任务列表第一张卡，点它把文字和小文件预填进创建层', async () => {
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)

    const card = screen.getByRole('button', { name: /新建任务/ })
    const firstTask = screen.getByText('分享内容能力')
    expect(card.compareDocumentPosition(firstTask) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 卡片不提醒大文件，只有一句固定副行。
    expect(screen.getByText('用这条分享新建任务，内容会预填好')).toBeInTheDocument()

    const prefill = await clickNewTaskCard()
    expect(prefill.text).toBe('https://example.com/install/')
    expect(prefill.files.map((file: File) => file.name)).toEqual(['截图.png'])
    expect(prefill.skippedFileNames).toEqual([])
  })

  it('超过 10 MiB 的文件不读成 File，只进创建层的提示', async () => {
    const bigShare = {
      ...sharing,
      items: [
        {
          uri: 'content://media/2',
          name: 'recording.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 231 * 1024 * 1024,
        },
      ],
    }
    render(<ShareToTaskPanel sharing={bigShare} onClose={() => {}} />)

    const prefill = await clickNewTaskCard()
    expect(prefill.files).toEqual([])
    expect(prefill.skippedFileNames).toEqual(['recording.mp4'])
    expect(readSharedItem).not.toHaveBeenCalled()
  })

  it('只有大文件时也打开创建层，正文用文件名兜底', async () => {
    const bigShare = {
      ...sharing,
      text: null,
      items: [
        {
          uri: 'content://media/2',
          name: 'recording.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 231 * 1024 * 1024,
        },
      ],
    }
    render(<ShareToTaskPanel sharing={bigShare} onClose={() => {}} />)

    const prefill = await clickNewTaskCard()
    expect(prefill.text).toBe('recording.mp4')
    expect(prefill.skippedFileNames).toEqual(['recording.mp4'])
    // 大文件不是错误：不弹红色错误提示。
    expect(toastError).not.toHaveBeenCalled()
  })

  it('搜索按标题、代码库过滤，无结果时给清除搜索', () => {
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    const search = screen.getByPlaceholderText('搜索任务')

    fireEvent.change(search, { target: { value: 'demo-feed' } })
    expect(screen.queryByText('分享内容能力')).not.toBeInTheDocument()
    expect(screen.getByText('订阅源发现')).toBeInTheDocument()
    // 搜索是找已有任务，不显示新建任务卡。
    expect(screen.queryByRole('button', { name: /新建任务/ })).not.toBeInTheDocument()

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

  it('任务列表加载中显示加载文字与转圈，不显示新建任务卡', () => {
    taskState.openTaskIds = []
    taskState.loading = true
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    expect(screen.getByText('正在加载任务…')).toBeInTheDocument()
    expect(document.querySelector('.animate-spin')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /新建任务/ })).not.toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
  })

  it('任一条目大小未知时不进任务，也不打开创建层', () => {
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

    fireEvent.click(screen.getByRole('button', { name: /新建任务/ }))
    expect(openCreateTaskWithPrefill).not.toHaveBeenCalled()
  })

  it('没有任何可见任务时只有新建任务卡，不再显示空态说明', () => {
    taskState.openTaskIds = []
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: /新建任务/ })).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
    expect(screen.queryByText('先创建任务，再分享内容')).not.toBeInTheDocument()
  })

  it('分享含超过上限的文件时，卡片副行也不变', () => {
    const bigShare = {
      ...sharing,
      items: [
        {
          uri: 'content://media/2',
          name: 'recording.mp4',
          mimeType: 'video/mp4',
          sizeBytes: TEN_MIB + 1,
        },
      ],
    }
    render(<ShareToTaskPanel sharing={bigShare} onClose={() => {}} />)
    expect(screen.getByText('用这条分享新建任务，内容会预填好')).toBeInTheDocument()
  })

  it('取消创建层后再点卡：只重开草稿，不再追加正文和附件，回调与大文件提示仍在', async () => {
    const bigShare = {
      ...sharing,
      items: [
        ...sharing.items,
        {
          uri: 'content://media/2',
          name: 'recording.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 231 * 1024 * 1024,
        },
      ],
    }
    render(<ShareToTaskPanel sharing={bigShare} onClose={() => {}} />)

    const first = await clickNewTaskCard()
    expect(first.text).toBe('https://example.com/install/')
    expect(first.files.map((file: File) => file.name)).toEqual(['截图.png'])

    openCreateTaskWithPrefill.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /新建任务/ }))
    await waitFor(() => expect(openCreateTaskWithPrefill).toHaveBeenCalledTimes(1))
    const second = openCreateTaskWithPrefill.mock.calls[0][0]
    expect(second.text).toBe('')
    expect(second.files).toEqual([])
    expect(second.skippedFileNames).toEqual(['recording.mp4'])
    expect(typeof second.onCreated).toBe('function')
    expect(readSharedItem).toHaveBeenCalledTimes(1)
  })

  it('读取一直不返回时准备态超时退出，卡片恢复并提示重新分享', async () => {
    vi.useFakeTimers()
    try {
      // 分享来源进程退出 / URI 授权失效时，读取可能永远不 settle。
      readSharedItem.mockImplementation(() => new Promise<File>(() => {}))
      render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)

      fireEvent.click(screen.getByRole('button', { name: /新建任务/ }))
      expect(screen.getByText('正在准备…')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
      })

      expect(toastError).toHaveBeenCalledWith('无法读取「截图.png」，请重新分享')
      expect(screen.queryByText('正在准备…')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /新建任务/ })).not.toHaveAttribute(
        'aria-busy',
        'true',
      )
      // 文件没读到也照常打开创建层：正文还在，用户不必重来。
      expect(openCreateTaskWithPrefill).toHaveBeenCalledTimes(1)
      expect(openCreateTaskWithPrefill.mock.calls[0][0].text).toBe('https://example.com/install/')
      expect(openCreateTaskWithPrefill.mock.calls[0][0].files).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('准备文件时卡片给「正在准备…」和转圈，完成后才打开创建层', async () => {
    let resolveRead: (file: File) => void = () => {}
    readSharedItem.mockImplementation(
      () =>
        new Promise<File>((resolve) => {
          resolveRead = resolve
        }),
    )
    render(<ShareToTaskPanel sharing={sharing} onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: /新建任务/ }))
    expect(screen.getByText('正在准备…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /新建任务/ })).toHaveAttribute('aria-busy', 'true')
    expect(openCreateTaskWithPrefill).not.toHaveBeenCalled()

    resolveRead(new File(['x'], '截图.png', { type: 'image/png' }))
    await waitFor(() => expect(openCreateTaskWithPrefill).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('正在准备…')).not.toBeInTheDocument()
  })
})
