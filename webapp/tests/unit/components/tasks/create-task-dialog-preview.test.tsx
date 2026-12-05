import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 桌面分支：创建层是整层 div，Esc 由组件自己的 window 监听处理。
vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

vi.mock('@/components/tasks/task-message-editor', () => ({
  TaskMessageEditor: ({
    onAttachmentPreview,
  }: {
    onAttachmentPreview?: (target: {
      kind: 'text'
      attachmentSrc: string
      filename: string
      typeFilename: string
    }) => void
  }) => (
    <div>
      <button
        type="button"
        onClick={() =>
          onAttachmentPreview?.({
            kind: 'text',
            attachmentSrc: 'mention://attachment/1.md',
            filename: '需求说明.md',
            typeFilename: '1.md',
          })
        }
      >
        点附件
      </button>
    </div>
  ),
}))

// 用真实「role=dialog」模拟整屏预览层：Esc 判据（hasVisibleDialog）依赖它。
vi.mock('@/components/attachment-preview/attachment-preview-dialog', () => ({
  AttachmentPreviewDialog: ({
    target,
    onClose,
    nested,
    onPreviewRequest,
  }: {
    target: { filename?: string } | null
    onClose: () => void
    nested?: boolean
    onPreviewRequest?: (target: {
      kind: 'text'
      attachmentSrc: string
      filename: string
      typeFilename: string
    }) => void
  }) =>
    target ? (
      <div role="dialog" aria-label="附件预览">
        <span>{target.filename}</span>
        {nested ? <span>nested</span> : null}
        <button type="button" onClick={onClose}>
          关闭预览
        </button>
        <button
          type="button"
          onClick={() =>
            onPreviewRequest?.({
              kind: 'text',
              attachmentSrc: 'mention://attachment/2.md',
              filename: '下一层.md',
              typeFilename: '2.md',
            })
          }
        >
          再点一层
        </button>
      </div>
    ) : null,
}))

vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))
vi.mock('@/components/repo-picker', () => ({ RepoPicker: () => null }))

import { CreateTaskDialog } from '@/components/tasks/create-task-dialog'
import { useAgentStore } from '@/services/agent-store'
import { resetCreateTaskDraftStoresForTest } from '@/services/create-task-draft-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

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

function setup() {
  useTeamStore.setState({
    teams: [team],
    activeTeamId: 1,
    fetchTeams: async () => undefined,
  } as never)
  useRepoStore.setState({
    repos: [repo],
    loading: false,
    fetchRepos: async () => undefined,
  } as never)
  useAgentStore.setState({ agents: [], fetchAgents: async () => undefined } as never)
  useUserStore.setState({ users: [] } as never)
  useCreateTaskStore.setState({ open: true })
}

function renderDialog() {
  return render(
    <MemoryRouter>
      <CreateTaskDialog />
    </MemoryRouter>,
  )
}

describe('创建任务层：附件预览接线', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    useCreateTaskStore.setState({ open: false })
  })

  it('编辑器点了附件就打开预览层；预览里还能开下一层', async () => {
    setup()
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '点附件' }))
    expect(await screen.findByRole('dialog', { name: '附件预览' })).toHaveTextContent('需求说明.md')
    expect(screen.queryByText('nested')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '再点一层' }))
    expect(await screen.findByText('下一层.md')).toBeInTheDocument()
    expect(screen.getByText('nested')).toBeInTheDocument()
  })

  it('预览开着按 Esc 只关预览，不关创建层；预览关掉后再按 Esc 才关创建层', async () => {
    setup()
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '点附件' }))
    expect(await screen.findByRole('dialog', { name: '附件预览' })).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    // 预览层自己负责关；创建层不受影响。
    expect(useCreateTaskStore.getState().open).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '附件预览' })).toBeNull())
    expect(useCreateTaskStore.getState().open).toBe(true)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(useCreateTaskStore.getState().open).toBe(false))
  })
})
