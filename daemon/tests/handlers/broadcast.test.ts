/**
 * handlers/broadcast.ts 单元测试（v4.3 三类事件模型）
 *
 * 验证便捷广播函数正确调用 broadcastToAll / broadcastToTaskSubscribers。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/handlers/ws-stream.js', () => ({
  broadcastToAll: vi.fn(),
  broadcastToTaskSubscribers: vi.fn(),
}))

import {
  broadcastSessionCreated,
  broadcastSessionUpdated,
  broadcastTaskCreated,
  broadcastTaskEvent,
} from '../../src/handlers/broadcast'
import { broadcastToAll, broadcastToTaskSubscribers } from '../../src/handlers/ws-stream'
import type { TaskEvent } from '../../src/schemas/task-events'
import type { SessionRowOut } from '../../src/schemas/wire-outbound/sessions'
import type { TaskRowOut } from '../../src/schemas/wire-outbound/tasks'

const task: TaskRowOut = {
  id: 'repo1_1',
  num: 1,
  repo_id: 'repo1',
  title: 'Test',
  status: 'open',
  labels: [],
  agent_ids: [],
  last_event_id: 0,
  created_at: 0,
  updated_at: 0,
  closed_at: null,
  is_recurring: false,
  recurrence_rule: null,
  dtstart: null,
  last_triggered_at: null,
  recurring_agent_ids: [],
  next_run_at: null,
  stage: null,
}

const session: SessionRowOut = {
  id: 's1',
  task_id: 'repo1_1',
  agent_id: 'a1',
  workdir: '/tmp',
  status: 'active',
  opened: true,
  created_at: 0,
  ended_at: null,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('broadcast — 全局通知', () => {
  it('broadcastTaskCreated 调用 broadcastToAll 推送 task.created', () => {
    broadcastTaskCreated(task)
    expect(broadcastToAll).toHaveBeenCalledWith({ type: 'task.created', task })
  })

  it('broadcastSessionCreated 调用 broadcastToAll 推送 session.created', () => {
    broadcastSessionCreated(session)
    expect(broadcastToAll).toHaveBeenCalledWith({ type: 'session.created', session })
  })

  it('broadcastSessionUpdated 调用 broadcastToAll 推送 session.updated', () => {
    broadcastSessionUpdated(session)
    expect(broadcastToAll).toHaveBeenCalledWith({ type: 'session.updated', session })
  })
})

describe('broadcast — per-task 推送', () => {
  it('broadcastTaskEvent 调用 broadcastToTaskSubscribers 推送完整 TaskEvent', () => {
    const event: TaskEvent = {
      id: 42,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'hello',
    }
    broadcastTaskEvent(event)
    expect(broadcastToTaskSubscribers).toHaveBeenCalledWith('repo1_1', event)
  })

  it('broadcastTaskEvent 对所有 TaskEvent 类型都推送（不只 comment）', () => {
    const event: TaskEvent = {
      id: 1,
      task_id: 'repo1_1',
      type: 'task_created',
      author_id: null,
      author_type: 'system',
      created_at: 0,
      new_title: 'T',
      repo_id: 'repo1',
    }
    broadcastTaskEvent(event)
    expect(broadcastToTaskSubscribers).toHaveBeenCalledWith('repo1_1', event)
  })
})
