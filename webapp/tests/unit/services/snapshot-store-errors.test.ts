import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listRepos: vi.fn(),
  listCollections: vi.fn(),
  listProviders: vi.fn(),
  listTasks: vi.fn(),
  listSessions: vi.fn(),
  listTaskPage: vi.fn(),
  listSessionPage: vi.fn(),
  getTask: vi.fn(),
  getTaskEvents: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    agent: { list: mocks.listAgents },
    repo: { list: mocks.listRepos },
    collection: { list: mocks.listCollections },
    modelProvider: { list: mocks.listProviders },
    task: {
      list: mocks.listTasks,
      listPage: mocks.listTaskPage,
      get: mocks.getTask,
      getEvents: mocks.getTaskEvents,
    },
    session: { list: mocks.listSessions, listPage: mocks.listSessionPage },
  }),
}))

import { useAgentStore } from '@/services/agent-store'
import { useCollectionStore } from '@/services/collection-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'

type SnapshotOptions = { throwOnError?: boolean }
type SnapshotLoad = (options?: SnapshotOptions) => Promise<void>

const operations: Array<[string, ReturnType<typeof vi.fn>, SnapshotLoad]> = [
  ['Agents', mocks.listAgents, useAgentStore.getState().fetchAgents as SnapshotLoad],
  ['Repositories', mocks.listRepos, useRepoStore.getState().fetchRepos as SnapshotLoad],
  [
    'Collections',
    mocks.listCollections,
    useCollectionStore.getState().fetchCollections as SnapshotLoad,
  ],
  ['Providers', mocks.listProviders, useProviderStore.getState().fetchProviders as SnapshotLoad],
  [
    'Tasks',
    mocks.listTaskPage,
    ((options?: SnapshotOptions) =>
      useTaskStore.getState().refreshTaskLists(undefined, options)) as SnapshotLoad,
  ],
  [
    'Sessions',
    mocks.listSessionPage,
    ((options?: SnapshotOptions) =>
      useSessionStore.getState().fetchLatestSessionSummaries([1], options)) as SnapshotLoad,
  ],
]

beforeEach(() => {
  vi.clearAllMocks()
})

describe('App snapshot store failure contract', () => {
  it.each(operations)(
    '%s keeps existing page callers non-throwing after recording an error',
    async (_, api, load) => {
      api.mockRejectedValue(new Error('snapshot unavailable'))

      await expect(load()).resolves.toBeUndefined()
    },
  )

  it.each(operations)('%s rejects for the App bootstrap when requested', async (_, api, load) => {
    api.mockRejectedValue(new Error('snapshot unavailable'))

    await expect(load({ throwOnError: true })).rejects.toThrow('snapshot unavailable')
  })

  it('keeps page-level Task loads non-throwing but lets App bootstrap request rejection', async () => {
    mocks.getTask.mockRejectedValue(new Error('events unavailable'))

    await expect(useTaskStore.getState().loadTask('task-1')).resolves.toBeUndefined()
    await expect(
      useTaskStore.getState().loadTask('task-1', { throwOnError: true }),
    ).rejects.toThrow('events unavailable')
  })
})
