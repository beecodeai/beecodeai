import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const createTask = vi.hoisted(() => vi.fn(async () => ({ id: 7 })))
const toastError = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))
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
// 编辑器只暴露发送所需的两个能力：正文 + 已 @ 的 Agent。
vi.mock('@/components/tasks/task-message-editor', async () => {
  const React = await import('react')
  const MockEditor = React.forwardRef(function MockEditor(
    props: {
      text: string
      children?: React.ReactNode
      leadingActions?: React.ReactNode
    },
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      // 和真实编辑器一致：@ 了谁由正文里的 mention 链接决定。
      getMentionedAgentIds: () => (props.text.includes('mention://agent/5') ? [5] : []),
      focus: () => {},
    }))
    return (
      <div>
        <div data-testid="editor-text">{props.text}</div>
        {props.leadingActions}
        {props.children}
      </div>
    )
  })
  return { TaskMessageEditor: MockEditor }
})
vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
// 选择层只报「有没有打开」，用来断言发送被拦下时它和 toast 一起出现。
vi.mock('@/components/tasks/task-agent-sheet', () => ({
  TaskAgentSheet: ({ open }: { open: boolean }) =>
    open ? <div data-testid="agent-sheet-open" /> : null,
}))
vi.mock('@/components/repo-picker', () => ({ RepoPicker: () => null }))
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
import { useCreateTaskStore } from '@/services/create-task-store'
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

/** 打开创建层；isRecurring 通过草稿注入，避免在测试里操作重复设置弹层。 */
function setup({
  isRecurring,
  description = '重复任务正文',
}: {
  isRecurring: boolean
  description?: string
}) {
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
  getCreateTaskDraftStore(scope)
    .getState()
    .setDraft({
      description,
      teamId: 1,
      repoId: 10,
      recurring: {
        isRecurring,
        triggerMode: 'manual',
        draft: { kind: 'manual' },
      },
      agentChanges: [],
    })
  useCreateTaskStore.setState({ open: true })
}

function renderDialog() {
  render(
    <MemoryRouter>
      <CreateTaskDialog />
    </MemoryRouter>,
  )
}

describe('创建任务：重复任务缺默认智能体的提醒', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    createTask.mockClear()
    toastError.mockClear()
    useCreateTaskStore.setState({ open: false })
  })

  it('重复任务没 @ 智能体：点发送弹 toast 并打开选择层，不创建任务', async () => {
    setup({ isRecurring: true })
    renderDialog()

    const send = await screen.findByRole('button', { name: '发送（Ctrl/⌘Enter）' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)

    expect(toastError).toHaveBeenCalledWith('重复任务需要 @ 一个智能体')
    expect(screen.getByTestId('agent-sheet-open')).toBeTruthy()
    expect(createTask).not.toHaveBeenCalled()
  })

  it('普通任务没 @ 智能体：直接创建，不弹提醒', async () => {
    setup({ isRecurring: false })
    renderDialog()

    const send = await screen.findByRole('button', { name: '发送（Ctrl/⌘Enter）' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)

    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1))
    expect(toastError).not.toHaveBeenCalled()
    expect(screen.queryByTestId('agent-sheet-open')).toBeNull()
  })

  it('@ 提醒态：重复任务缺 agent 时亮，带 @ 草稿和普通任务不亮', async () => {
    // 重复 + 缺 agent：提醒态（浅蓝底 + 主色），title 说明是「添加默认智能体」
    setup({ isRecurring: true })
    renderDialog()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '添加默认智能体' }).className).toContain(
        'bg-[#EAF3FE]',
      ),
    )
    cleanup()

    // 重复 + 草稿里已有 @：打开就同步，不能误亮
    setup({
      isRecurring: true,
      description: '重复任务正文 [@验收 CodeBuddy](mention://agent/5)',
    })
    renderDialog()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '添加成员' }).className).not.toContain(
        'bg-[#EAF3FE]',
      ),
    )
    cleanup()

    // 普通任务：常态，不亮
    setup({ isRecurring: false })
    renderDialog()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '添加成员' }).className).not.toContain(
        'bg-[#EAF3FE]',
      ),
    )
  })
})
