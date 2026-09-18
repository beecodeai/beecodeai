import { describe, expect, it } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'
import { fromApi, preserveParentTitle } from '@/services/task-store-types'

const base: TaskResponse = {
  id: 3,
  repoId: 1,
  title: 'Child',
  status: 'open',
  agentIds: [],
  workflowStage: 'discussing',
  lastEventId: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
}

describe('parent title mapping', () => {
  it('maps parentTaskId and parentTitle from task/get', () => {
    const config = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    expect(config.parentTaskId).toBe(5)
    expect(config.parentTitle).toBe('父任务')
  })

  it('defaults parentTaskId and parentTitle when absent (task/list)', () => {
    const config = fromApi(base)
    expect(config.parentTaskId).toBeNull()
    expect(config.parentTitle).toBeNull()
  })

  it('keeps parentTitle when a list snapshot omits it for the same parent', () => {
    const prev = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    const next = fromApi({ ...base, parentTaskId: 5 })
    expect(preserveParentTitle(next, prev).parentTitle).toBe('父任务')
  })

  it('drops parentTitle when the parent changed or was removed', () => {
    const prev = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    expect(preserveParentTitle(fromApi({ ...base, parentTaskId: 6 }), prev).parentTitle).toBeNull()
    expect(preserveParentTitle(fromApi(base), prev).parentTitle).toBeNull()
  })
})
