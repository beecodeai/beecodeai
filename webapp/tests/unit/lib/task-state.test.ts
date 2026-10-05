import { describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { countTaskActivity, isTaskRunning, taskDescriptionLockReason } from '@/lib/task-state.js'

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

  it('counts comments and total events', () => {
    const events = [
      { type: 'comment' },
      { type: 'auto_follow_up' },
      { type: 'pull_request_merged' },
      { type: 'workflow_action' },
      { type: 'task_created' },
      { type: 'agents_updated' },
    ] as const
    expect(countTaskActivity(events)).toEqual({ comments: 4, events: 6 })
  })

  it('returns zero counts for an empty event list', () => {
    expect(countTaskActivity([])).toEqual({ comments: 0, events: 0 })
  })
})
