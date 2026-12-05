import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
vi.mock('@/components/tasks/task-message-editor', () => ({
  TaskMessageEditor: ({ onTextChange }: { onTextChange: (value: string) => void }) => (
    <button type="button" onClick={() => onTextChange('关闭前的草稿')}>
      type-draft
    </button>
  ),
}))
vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))
vi.mock('@/components/repo-picker', () => ({ RepoPicker: () => null }))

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
const draftKey = `beecodeai:createTaskDraft:${scope}`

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

describe('创建任务层：关闭即保存', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
    useCreateTaskStore.setState({ open: false })
  })

  it('关闭时保存当前输入，不再出现保留确认', async () => {
    setup()
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'type-draft' }))
    fireEvent.click(screen.getByRole('button', { name: 'close-create' }))

    await waitFor(() => expect(useCreateTaskStore.getState().open).toBe(false))
    expect(screen.queryByText('保留当前内容？')).toBeNull()
    expect(screen.queryByRole('button', { name: '保留草稿' })).toBeNull()
    expect(getCreateTaskDraftStore(scope).getState().description).toBe('关闭前的草稿')
    const stored = localStorage.getItem(draftKey)
    expect(stored).not.toBeNull()
    expect(JSON.parse(stored as string).state.description).toBe('关闭前的草稿')
  })
})
