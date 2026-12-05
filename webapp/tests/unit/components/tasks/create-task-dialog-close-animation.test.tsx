import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => false }))
// 始终渲染：用 data-open 观察「关闭时弹层是否还在」，而不是按 open 决定挂不挂载。
vi.mock('@/components/ui/modal', () => ({
  Modal: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    children?: React.ReactNode
  }) => (
    <div data-testid="create-task-sheet" data-open={String(open)}>
      <button type="button" onClick={() => onOpenChange?.(false)}>
        close-create
      </button>
      {children}
    </div>
  ),
}))
vi.mock('@/components/tasks/task-message-editor', () => ({
  TaskMessageEditor: () => <div data-testid="create-task-editor" />,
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

function setup() {
  useTeamStore.setState({
    teams: [
      {
        id: 1,
        name: 'T1',
        description: null,
        ownerUserId: 1,
        repoCount: 1,
        openTaskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    activeTeamId: 1,
    fetchTeams: async () => undefined,
  } as never)
  useRepoStore.setState({
    repos: [
      {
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
      },
    ],
    loading: false,
    fetchRepos: async () => undefined,
  } as never)
  useAgentStore.setState({ agents: [], fetchAgents: async () => undefined } as never)
  useUserStore.setState({ users: [] } as never)
  useCreateTaskStore.setState({ open: true })
}

describe('创建任务弹层：关闭时保持挂载以播放收起动画', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    useCreateTaskStore.setState({ open: false })
  })

  it('关闭时把 open 交给弹层，而不是把弹层直接卸载', () => {
    setup()
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )

    expect(screen.getByTestId('create-task-sheet')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'close-create' }))

    expect(useCreateTaskStore.getState().open).toBe(false)
    // 弹层还在，只是 open=false：抽屉才有机会播完收起动画。
    const sheet = screen.getByTestId('create-task-sheet')
    expect(sheet).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('create-task-editor')).toBeInTheDocument()
  })
})
