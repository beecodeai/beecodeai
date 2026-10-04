import { describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { isTaskRunning, taskDescriptionLockReason } from '@/lib/task-state.js'

type TaskStateFields = Pick<TaskConfig, 'status' | 'agentIds' | 'pausedAgentIds'>

function task(overrides: Partial<TaskStateFields> = {}): TaskStateFields {
  return { status: 'open', agentIds: [], pausedAgentIds: [], ...overrides }
}

describe('task-state', () => {
  it('treats an open task with any assigned or paused Agent as running', () => {
    expect(isTaskRunning(task({ agentIds: [1] }))).toBe(true)
    expect(isTaskRunning(task({ pausedAgentIds: [1] }))).toBe(true)
    expect(isTaskRunning(task())).toBe(false)
  })

  it('allows description edits only for backlog tasks', () => {
    expect(taskDescriptionLockReason(task())).toBeNull()
    expect(taskDescriptionLockReason(task({ agentIds: [1] }))).toBe(
      '任务已开始运行，描述不可修改；如需变更请在任务评论中说明',
    )
    expect(taskDescriptionLockReason(task({ status: 'closed' }))).toBe('任务已关闭，描述不可修改')
  })
})
