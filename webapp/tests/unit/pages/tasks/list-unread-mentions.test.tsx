import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))
vi.mock('@/services/agent-client', () => ({
  onStatus: () => () => {},
  getClient: () => null,
}))

import type { TaskConfig } from '@/lib/schemas/task-events'
import { TaskList } from '@/pages/tasks/list'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { MINE_TEAM_ID, useTeamStore } from '@/services/team-store'

function makeTask(overrides: Partial<TaskConfig>): TaskConfig {
  return {
    id: 1,
    repoId: 1,
    teamId: 1,
    title: 'Test Task',
    description: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    closedAt: null,
    isRecurring: false,
    pinnedAt: null,
    recurrenceRule: null,
    dtstart: null,
    timezone: 'UTC',
    lastTriggeredAt: null,
    recurringAgentIds: [],
    nextRunAt: null,
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

/** jsdom 没有 matchMedia；按手机处理，团队列表走 Drawer。 */
function mockMobileViewport() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

function renderList() {
  return render(
    <MemoryRouter>
      <TaskList />
    </MemoryRouter>,
  )
}

function openTeamSheet() {
  const heading = screen.getByRole('heading', { name: /验收团队|我的任务/ })
  const trigger = heading.closest('button')
  if (!trigger) throw new Error('team trigger not found')
  fireEvent.click(trigger)
  return screen.getByRole('dialog')
}

beforeEach(() => {
  mockMobileViewport()
  useRepoStore.setState({
    repos: [
      { id: 1, teamId: 1, name: '验收代码库', repoType: 'git', gitUrl: 'x', localPath: null },
    ],
    loading: false,
    error: null,
  })
  useAgentStore.setState({ agents: [{ id: 11 }], loaded: true, loading: false, error: null })
  useTeamStore.setState({
    teams: [
      { id: 1, name: '验收团队' },
      { id: 2, name: '第二团队' },
    ],
    activeTeamId: 1,
  })
  useTaskStore.setState({
    taskById: {},
    openTaskIds: [],
    closedPageIds: [],
    lastReadEventId: {},
    lastReadEventAt: {},
  })
})

describe('首页未读 @ 标记', () => {
  it('别的团队有未读 @：左上角亮；团队行里别的团队亮、当前团队不亮', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, teamId: 1, title: '已读任务', lastMentionEventId: 5 }),
        2: makeTask({ id: 2, teamId: 2, title: '别的团队任务', lastMentionEventId: 7 }),
      },
      openTaskIds: [1, 2],
      lastReadEventId: { 1: 5 },
    })

    renderList()
    expect(screen.getByTestId('home-elsewhere-mention')).toBeInTheDocument()

    const sheet = openTeamSheet()
    expect(within(sheet).getByTestId('team-unread-mention-2')).toBeInTheDocument()
    expect(within(sheet).queryByTestId('team-unread-mention-1')).not.toBeInTheDocument()
  })

  it('只有当前团队有未读 @：左上角不亮，团队行当前团队亮', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, teamId: 1, title: '当前团队任务', lastMentionEventId: 5 }),
      },
      openTaskIds: [1],
      lastReadEventId: {},
    })

    renderList()
    expect(screen.queryByTestId('home-elsewhere-mention')).not.toBeInTheDocument()

    const sheet = openTeamSheet()
    expect(within(sheet).getByTestId('team-unread-mention-1')).toBeInTheDocument()
    expect(within(sheet).queryByTestId('team-unread-mention-2')).not.toBeInTheDocument()
  })

  it('我的任务 / 全部任务：左上角不亮，团队行照常标', () => {
    useTeamStore.setState({ activeTeamId: MINE_TEAM_ID })
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, teamId: 1, title: '我的任务', watching: true, lastMentionEventId: 5 }),
      },
      openTaskIds: [1],
      lastReadEventId: {},
    })

    renderList()
    expect(screen.queryByTestId('home-elsewhere-mention')).not.toBeInTheDocument()

    const sheet = openTeamSheet()
    expect(within(sheet).getByTestId('team-unread-mention-1')).toBeInTheDocument()
    // 我的任务 / 全部任务是虚拟行，不显示团队标记
    expect(within(sheet).queryByTestId('team-unread-mention--2')).not.toBeInTheDocument()
    expect(within(sheet).queryByTestId('team-unread-mention--1')).not.toBeInTheDocument()
  })
})
