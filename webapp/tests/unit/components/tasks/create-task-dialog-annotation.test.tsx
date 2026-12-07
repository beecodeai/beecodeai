/**
 * 创建任务层：点描述里的图片直接进整页标注页（决策 A）。
 *
 * 只测接线与守卫：点图打开、完成关闭、Esc/⌘+Enter 不误触创建层；标注图替换本身由状态机测试覆盖。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-media-query', () => ({
  useIsDesktop: () => true,
  useDesktopZoomControls: () => true,
}))

const editorSpies = vi.hoisted(() => ({
  replaceInlineImage: vi.fn(async () => true),
  removeAttachment: vi.fn(),
  ensureReadyImage: vi.fn(() => ({ key: 'ensured-key', created: true })),
  uploadPendingImage: vi.fn(async () => true),
  focus: vi.fn(),
}))

vi.mock('@/components/tasks/task-message-editor', async () => {
  const React = await import('react')
  interface Props {
    onInlineImageAnnotate?: (item: { key: string; src: string; name: string }) => void
    onTextChange?: (text: string) => void
    onSubmitShortcut?: () => void
    children?: React.ReactNode
  }
  return {
    TaskMessageEditor: React.forwardRef(function MockEditor(props: Props, ref: React.Ref<unknown>) {
      React.useImperativeHandle(ref, () => ({
        appendText: () => undefined,
        attachSharedFiles: async () => undefined,
        insertImageAndUpload: () => null,
        insertPendingImage: () => null,
        insertReadyImage: () => null,
        ensureReadyImage: editorSpies.ensureReadyImage,
        uploadPendingImage: editorSpies.uploadPendingImage,
        replaceInlineImage: editorSpies.replaceInlineImage,
        removeAttachment: editorSpies.removeAttachment,
        blur: () => undefined,
        insertMention: () => undefined,
        insertUserMention: () => undefined,
        consumeMentionTrigger: () => undefined,
        getMentionedAgentIds: () => [],
        focus: editorSpies.focus,
      }))
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              props.onInlineImageAnnotate?.({ key: 'k1', src: 'blob:1', name: 'shot.png' })
            }
          >
            点图
          </button>
          <button type="button" onClick={() => props.onTextChange?.('图片标注原型')}>
            填标题
          </button>
          <button type="button" onClick={() => props.onSubmitShortcut?.()}>
            提交快捷键
          </button>
          {props.children}
        </div>
      )
    }),
  }
})

vi.mock('@/components/tasks/image-annotation', async () => {
  const React = await import('react')
  return {
    ImageAnnotation: React.forwardRef(function MockAnnotation(_props: unknown, _ref: unknown) {
      return <div>标注画布</div>
    }),
  }
})

vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))
vi.mock('@/components/repo-picker', () => ({ RepoPicker: () => null }))
vi.mock('@/components/attachment-preview/attachment-preview-dialog', () => ({
  AttachmentPreviewDialog: () => null,
}))

const createTask = vi.hoisted(() => vi.fn(async () => ({ id: 99 })))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    task: { create: createTask, listPage: async () => ({ items: [], nextCursor: null }) },
  }),
}))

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

describe('创建任务层：图片标注接线', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    useCreateTaskStore.setState({ open: false })
    createTask.mockClear()
    editorSpies.replaceInlineImage.mockClear()
    editorSpies.focus.mockClear()
  })

  it('点描述里的图片打开整页标注页，完成后回到创建层', async () => {
    setup()
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    expect(await screen.findByText('标注画布')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument()
    // 标注页是图像画布：桌面也保持整页（viewer），不能退回表单档的 768 卡片。
    expect(screen.getByRole('dialog')).toHaveAttribute('data-shell', 'page')

    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(screen.queryByText('标注画布')).toBeNull())
    expect(useCreateTaskStore.getState().open).toBe(true)
    // 标注页收起后焦点回到正文：手机端键盘随焦点弹回，用户接着写。
    await waitFor(() => expect(editorSpies.focus).toHaveBeenCalled())
  })

  it('标注页开着按 Esc 只关标注，创建层不关', async () => {
    setup()
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    expect(await screen.findByText('标注画布')).toBeInTheDocument()

    // 真实键盘事件从焦点元素冒泡到 document / window；标注页开着时 Esc 由整页层自己消费。
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('标注画布')).toBeNull())
    expect(useCreateTaskStore.getState().open).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(useCreateTaskStore.getState().open).toBe(false))
  })

  it('标注页开着时提交快捷键不创建任务', async () => {
    setup()
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: '填标题' }))
    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    expect(await screen.findByText('标注画布')).toBeInTheDocument()

    // 标注页是模态整页层，创建层的按钮被 aria-hidden；这里按文本取（用户实际也点不到它）。
    fireEvent.click(screen.getByText('提交快捷键'))
    expect(useCreateTaskStore.getState().open).toBe(true)
    expect(createTask).not.toHaveBeenCalled()
  })
})
