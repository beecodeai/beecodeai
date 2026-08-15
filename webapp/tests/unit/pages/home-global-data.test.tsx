import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listRepos: vi.fn(),
  listCollections: vi.fn(),
  listTasks: vi.fn(),
  refreshAppData: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    agent: { list: mocks.listAgents },
    repo: { list: mocks.listRepos },
    collection: { list: mocks.listCollections },
    task: { list: mocks.listTasks },
  }),
  getServerUrl: () => 'http://server.test',
  clearServerUrl: vi.fn(),
  disconnect: vi.fn().mockResolvedValue(undefined),
  onStatus: () => () => undefined,
}))
vi.mock('@/services/app-data', () => ({ refreshAppData: mocks.refreshAppData }))

import { Profile } from '@/pages/profile'
import { TaskList } from '@/pages/tasks/list'
import { useAgentStore } from '@/services/agent-store'
import { useCollectionStore } from '@/services/collection-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listAgents.mockResolvedValue([])
  mocks.listRepos.mockResolvedValue([])
  mocks.listCollections.mockResolvedValue([])
  mocks.listTasks.mockResolvedValue([])
  mocks.refreshAppData.mockResolvedValue(undefined)
  useAgentStore.setState({ agents: [], loading: false, error: null })
  useRepoStore.setState({ repos: [], loading: false, error: null })
  useTaskStore.setState({
    tasks: {},
    eventLogs: {},
    loading: false,
    error: null,
    errorDetail: null,
  })
  useCollectionStore.setState({ collections: [], loading: false, error: null })
})

describe('Home pages consume App-owned global data', () => {
  it('does not reload shared snapshots when the hidden Profile tab mounts', async () => {
    render(
      <MemoryRouter>
        <Profile />
      </MemoryRouter>,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mocks.listAgents).not.toHaveBeenCalled()
    expect(mocks.listRepos).not.toHaveBeenCalled()
    expect(mocks.listCollections).not.toHaveBeenCalled()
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
})
