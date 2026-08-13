import { afterEach, describe, expect, it, vi } from 'vitest'

const createTask = vi.fn()
const copyTask = vi.fn()
const listTasks = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      create: createTask,
      copy: copyTask,
      list: listTasks,
    },
  }),
}))

import { useTaskStore } from '@/services/task-store.js'

const unknown = () => Object.assign(new Error('timeout'), { code: 'OutcomeUnknown' })

const taskResponse = (id: string) => ({
  id,
  num: 1,
  repo_id: 'repo-git',
  title: id,
  status: 'open' as const,
  agent_ids: [],
  paused_agent_ids: [],
  executor_agent_id: null,
  reviewer_agent_id: null,
  workflow_stage: 'discussing' as const,
  privileged_mode: false,
  last_event_id: 0,
  created_at: 1,
  updated_at: 1,
  closed_at: null,
})

afterEach(() => {
  createTask.mockReset()
  copyTask.mockReset()
  listTasks.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {}, loading: false })
})

describe('Task create/copy OutcomeUnknown production wiring', () => {
  it('creates once and reconciles the Task list without replaying', async () => {
    createTask.mockRejectedValue(unknown())
    listTasks.mockResolvedValue([taskResponse('task-created')])

    await expect(
      useTaskStore.getState().addTask({ repoId: 'repo-git', title: 'created' }),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })

    expect(createTask).toHaveBeenCalledTimes(1)
    expect(listTasks).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState().tasks['task-created']).toBeDefined()
  })

  it('copies once and reconciles the Task list because the new id is unknown', async () => {
    copyTask.mockRejectedValue(unknown())
    listTasks.mockResolvedValue([taskResponse('task-copy')])

    await expect(useTaskStore.getState().copyTask('source', 'target')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })

    expect(copyTask).toHaveBeenCalledTimes(1)
    expect(listTasks).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState().tasks['task-copy']).toBeDefined()
  })
})
