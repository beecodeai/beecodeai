import { afterEach, describe, expect, it, vi } from 'vitest'

const createTask = vi.fn()
const changeRepo = vi.fn()
const getTask = vi.fn()
const getEvents = vi.fn()
const listTasks = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      create: createTask,
      changeRepo,
      get: getTask,
      getEvents,
      list: listTasks,
    },
  }),
}))

import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

const unknown = () => Object.assign(new Error('timeout'), { code: 'OutcomeUnknown' })

const taskResponse = (id: number, repoId = 'repo-git') => ({
  id,
  repoId,
  title: String(id),
  status: 'open' as const,
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  lastEventId: 0,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
})

afterEach(() => {
  createTask.mockReset()
  changeRepo.mockReset()
  getTask.mockReset()
  getEvents.mockReset().mockResolvedValue([])
  listTasks.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {}, loading: false })
  useSessionStore.setState({ sessions: {}, messages: {}, lastSeq: {}, blocks: {}, smContexts: {} })
})

describe('Task central mutation wiring', () => {
  it('creates once and reconciles the Task list without replaying an unknown outcome', async () => {
    createTask.mockRejectedValue(unknown())
    listTasks.mockResolvedValue([taskResponse(101)])

    await expect(
      useTaskStore.getState().addTask({ repoId: 'repo-git', title: 'created' }),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })

    expect(createTask).toHaveBeenCalledTimes(1)
    expect(listTasks).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState().tasks[101]).toBeDefined()
  })

  it('returns resetRequired without changing the current Task snapshot', async () => {
    const current = taskResponse(101)
    useTaskStore.setState({ tasks: { 101: current } })
    changeRepo.mockResolvedValue({ task: current, resetRequired: true })

    await expect(useTaskStore.getState().changeRepo(101, 'target')).resolves.toMatchObject({
      resetRequired: true,
    })
    expect(changeRepo).toHaveBeenCalledWith({
      id: 101,
      repoId: 'target',
    })
    expect(useTaskStore.getState().tasks[101]?.repoId).toBe('repo-git')
  })

  it('sends confirmReset, stores the changed Repo, and removes deleted Session caches', async () => {
    const changed = taskResponse(101, 'target')
    changeRepo.mockResolvedValue({ task: changed, resetRequired: false })
    useSessionStore.setState({
      sessions: { 101: [{ id: 'session-old', taskId: 101 }] as never },
      messages: { 'session-old': [{ type: 'message' }] },
      lastSeq: { 'session-old': 3 },
      blocks: { 'session-old': [] },
      smContexts: { 'session-old': {} as never },
    })

    await expect(useTaskStore.getState().changeRepo(101, 'target', true)).resolves.toMatchObject({
      resetRequired: false,
    })
    expect(changeRepo).toHaveBeenCalledWith({
      id: 101,
      repoId: 'target',
      confirmReset: true,
    })
    expect(useTaskStore.getState().tasks[101]?.repoId).toBe('target')
    expect(useSessionStore.getState().sessions[101]).toEqual([])
    expect(useSessionStore.getState().messages['session-old']).toBeUndefined()
    expect(useSessionStore.getState().lastSeq['session-old']).toBeUndefined()
    expect(useSessionStore.getState().blocks['session-old']).toBeUndefined()
    expect(useSessionStore.getState().smContexts['session-old']).toBeUndefined()
  })

  it('reloads the original Task after an unknown change outcome without replaying', async () => {
    changeRepo.mockRejectedValue(unknown())
    getTask.mockResolvedValue(taskResponse(101))

    await expect(useTaskStore.getState().changeRepo(101, 'target')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })

    expect(changeRepo).toHaveBeenCalledTimes(1)
    expect(getTask).toHaveBeenCalledWith({ id: 101 })
  })
})
