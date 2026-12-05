import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const attachSharedFiles = vi.hoisted(() => vi.fn(async () => {}))
const createTask = vi.hoisted(() => vi.fn(async () => ({ id: 7 })))

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => false }))
vi.mock('@/components/ui/modal', () => ({
  Modal: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    children?: React.ReactNode
  }) =>
    open ? (
      <div>
        <button type="button" onClick={() => onOpenChange?.(false)}>
          close-create
        </button>
        {children}
      </div>
    ) : null,
}))
vi.mock('@/components/tasks/task-message-editor', async () => {
  const React = await import('react')
  const MockEditor = React.forwardRef(function MockEditor(
    props: { text: string; children?: React.ReactNode },
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      attachSharedFiles,
      getMentionedAgentIds: () => [],
      focus: () => {},
    }))
    return (
      <div>
        <div data-testid="editor-text">{props.text}</div>
        {props.children}
      </div>
    )
  })
  return { TaskMessageEditor: MockEditor }
})
vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))
vi.mock('@/components/repo-picker', () => ({
  RepoPicker: ({ visible, onSelect }: { visible: boolean; onSelect: (repoId: number) => void }) =>
    visible ? (
      <button type="button" onClick={() => onSelect(20)}>
        pick-repo-20
      </button>
    ) : null,
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    task: {
      create: createTask,
      listPage: async () => ({ items: [], nextCursor: null }),
    },
  }),
}))

import { CreateTaskDialog } from '@/components/tasks/create-task-dialog'
import { useAgentStore } from '@/services/agent-store'
import {
  getCreateTaskDraftStore,
  resetCreateTaskDraftStoresForTest,
} from '@/services/create-task-draft-store'
import { type CreateTaskPrefill, useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

const scope = 'anonymous'
const team = {
  id: 1,
  name: 'T1',
  description: null,
  ownerUserId: 1,
  repoCount: 1,
  openTaskCount: 0,
  createdAt: 0,
  updatedAt: 0,
}
const repo = {
  id: 10,
  teamId: 1,
  teamName: 'T1',
  name: 'R10',
  repoType: 'git',
  computerId: null,
  gitUrl: 'https://example.com/a/b.git',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  initSource: 'database',
  workdirCacheSource: 'database',
  pinnedAt: null,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
}

function setup(prefill: CreateTaskPrefill) {
  useTeamStore.setState({
    teams: [team],
    activeTeamId: 1,
    fetchTeams: async () => undefined,
  } as never)
  useRepoStore.setState({
    repos: [repo, { ...repo, id: 20, name: 'R20' }],
    loading: false,
    fetchRepos: async () => undefined,
  } as never)
  useAgentStore.setState({ agents: [], fetchAgents: async () => undefined } as never)
  useUserStore.setState({ users: [] } as never)
  useCreateTaskStore.setState({ open: false, prefill: null })
  useCreateTaskStore.getState().openCreateTaskWithPrefill(prefill)
}

const basePrefill: CreateTaskPrefill = {
  text: '分享的文字',
  files: [],
  skippedFileNames: [],
}

describe('创建任务层：分享预填', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    attachSharedFiles.mockClear()
  })

  it('预填追加在草稿后面，StrictMode 下也不会被草稿覆盖', async () => {
    getCreateTaskDraftStore(scope)
      .getState()
      .setDraft({
        description: '之前的草稿',
        teamId: null,
        repoId: null,
        recurring: {
          isRecurring: false,
          triggerMode: 'manual',
          draft: { kind: 'manual' },
          recurringAgentId: null,
        },
        agentChanges: [],
      })
    setup({ ...basePrefill, files: [new File(['x'], '截图.png', { type: 'image/png' })] })

    render(
      <StrictMode>
        <MemoryRouter>
          <CreateTaskDialog />
        </MemoryRouter>
      </StrictMode>,
    )

    await waitFor(() =>
      // toHaveTextContent 会把换行压成空格，这里只断言两段都在、且草稿在前面。
      expect(screen.getByTestId('editor-text')).toHaveTextContent(/之前的草稿\s+分享的文字/),
    )
    await waitFor(() => expect(attachSharedFiles).toHaveBeenCalledTimes(1))
    expect(attachSharedFiles.mock.calls[0][0].map((file: File) => file.name)).toEqual(['截图.png'])
  })

  it('一个超过上限的文件：点名，出口是在任务里上传', async () => {
    setup({ ...basePrefill, skippedFileNames: ['recording.mp4'] })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    expect(
      screen.getByText(
        '「recording.mp4」超过 10 MiB，这次先不上传；建好任务、分配执行者后，在任务里上传。',
      ),
    ).toBeInTheDocument()
  })

  it('多个超过上限的文件：只给数量', async () => {
    setup({ ...basePrefill, skippedFileNames: ['recording.mp4', 'demo.mov'] })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    expect(
      screen.getByText('2 个文件超过 10 MiB，这次先不上传；建好任务、分配执行者后，在任务里上传。'),
    ).toBeInTheDocument()
  })

  it('没有分享时正常打开，不显示大文件提示', async () => {
    useCreateTaskStore.setState({ open: false, prefill: null })
    useCreateTaskStore.getState().openCreateTask()
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/这次先不上传/)).toBeNull()
    expect(attachSharedFiles).not.toHaveBeenCalled()
  })

  it('第二次打开（预填只带提示和回调）：正文不重复追加，附件不再挂一次，大文件提示还在', async () => {
    useCreateTaskStore.setState({ open: false, prefill: null })
    useCreateTaskStore.getState().openCreateTaskWithPrefill({
      text: '分享的文字',
      files: [new File(['x'], '截图.png', { type: 'image/png' })],
      skippedFileNames: ['recording.mp4'],
      onCreated: vi.fn(),
    })
    const { unmount } = render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    await waitFor(() => expect(attachSharedFiles).toHaveBeenCalledTimes(1))
    // 取消创建层：草稿里保留预填内容。
    fireEvent.click(screen.getByRole('button', { name: 'close-create' }))
    unmount()

    // 再点卡：分享面板只带大文件提示 + onCreated，不重复带正文和文件。
    const onCreated = vi.fn()
    useCreateTaskStore.setState({ open: false, prefill: null })
    useCreateTaskStore.getState().openCreateTaskWithPrefill({
      text: '',
      files: [],
      skippedFileNames: ['recording.mp4'],
      onCreated,
    })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByTestId('editor-text')).toHaveTextContent(/分享的文字/))
    expect(attachSharedFiles).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/recording.mp4」超过 10 MiB/)).toBeInTheDocument()
  })

  it('草稿里已经带上这段分享时不再追加（重复打开不会出现两遍）', async () => {
    getCreateTaskDraftStore(scope)
      .getState()
      .setDraft({
        description: '两段录屏一起带上\n\n第二条分享：排期确认',
        teamId: null,
        repoId: null,
        recurring: {
          isRecurring: false,
          triggerMode: 'manual',
          draft: { kind: 'manual' },
          recurringAgentId: null,
        },
        agentChanges: [],
      })
    setup({ ...basePrefill, text: '第二条分享：排期确认' })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getByTestId('editor-text')).toHaveTextContent(/第二条分享：排期确认/),
    )
    const text = screen.getByTestId('editor-text').textContent ?? ''
    expect(text.match(/第二条分享：排期确认/g)).toHaveLength(1)
  })

  it('切换代码库不影响已预填的正文和附件', async () => {
    setup({ ...basePrefill, files: [new File(['x'], '截图.png', { type: 'image/png' })] })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    await waitFor(() => expect(attachSharedFiles).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('editor-text')).toHaveTextContent('分享的文字')

    fireEvent.click(screen.getByText('R10'))
    fireEvent.click(screen.getByRole('button', { name: 'pick-repo-20' }))

    await waitFor(() => expect(screen.getByText('R20')).toBeInTheDocument())
    expect(screen.getByTestId('editor-text')).toHaveTextContent('分享的文字')
    expect(attachSharedFiles).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' })).toBeEnabled()
  })

  it('创建成功后回调分享面板，创建层关闭', async () => {
    const onCreated = vi.fn()
    setup({ ...basePrefill, onCreated })
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByTestId('editor-text')).toHaveTextContent('分享的文字'))

    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(7))
    await waitFor(() => expect(useCreateTaskStore.getState().open).toBe(false))
  })
})
