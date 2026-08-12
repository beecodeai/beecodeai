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

vi.mock('../../src/services/pull-request-link-enrichment.js', () => ({
  enrichTaskEventForWire: vi.fn(async (event) => ({ ...event, pull_request_links: [] })),
  hasCommentContent: (event: TaskEvent) =>
    'content' in event && typeof event.content === 'string' && event.content.trim().length > 0,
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
import { enrichTaskEventForWire } from '../../src/services/pull-request-link-enrichment'

const task: TaskRowOut = {
  id: 'repo1_1',
  num: 1,
  repo_id: 'repo1',
  title: 'Test',
  status: 'open',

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
  workflow_stage: 'discussing',
  privileged_mode: false,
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
  it('broadcastTaskEvent 推送异步 wire projection', async () => {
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
    await vi.waitFor(() => expect(broadcastToTaskSubscribers).toHaveBeenCalledTimes(1))
    expect(enrichTaskEventForWire).toHaveBeenCalledWith(event)
    expect(broadcastToTaskSubscribers).toHaveBeenCalledWith('repo1_1', {
      ...event,
      pull_request_links: [],
    })
  })

  it('preserves a workflow action comment as an empty PR projection when enrichment fails', async () => {
    vi.mocked(enrichTaskEventForWire).mockRejectedValueOnce(new Error('enrichment failed'))
    const event: TaskEvent = {
      id: 43,
      task_id: 'repo1_1',
      type: 'workflow_action',
      workflow_action: 'request-review',
      author_id: 'agent',
      author_type: 'agent',
      author_task_id: 'repo1_1',
      created_at: 0,
      old_stage: 'developing',
      new_stage: 'reviewing',
      content: '[PR](https://github.com/acme/app/pull/12)',
    }

    broadcastTaskEvent(event)

    await vi.waitFor(() => expect(broadcastToTaskSubscribers).toHaveBeenCalledTimes(1))
    expect(broadcastToTaskSubscribers).toHaveBeenCalledWith('repo1_1', {
      ...event,
      pull_request_links: [],
    })
  })

  it('broadcastTaskEvent 对所有 TaskEvent 类型都推送（不只 comment）', async () => {
    const event: TaskEvent = {
      id: 1,
      task_id: 'repo1_1',
      type: 'task_created',
      author_id: null,
      author_type: 'system',
      created_at: 0,
      title: 'T',
      repo_id: 'repo1',
    }
    broadcastTaskEvent(event)
    await vi.waitFor(() => expect(broadcastToTaskSubscribers).toHaveBeenCalledTimes(1))
    expect(broadcastToTaskSubscribers).toHaveBeenCalledWith('repo1_1', {
      ...event,
      pull_request_links: [],
    })
  })

  it('serializes each task so a slower first enrichment cannot overtake it', async () => {
    let releaseFirst: (() => void) | undefined
    vi.mocked(enrichTaskEventForWire)
      .mockImplementationOnce(
        (event) =>
          new Promise((resolve) => {
            releaseFirst = () => resolve({ ...event, pull_request_links: [] })
          }),
      )
      .mockImplementationOnce(async (event) => ({ ...event, pull_request_links: [] }))
    const first = {
      id: 11,
      task_id: 'repo1_1',
      type: 'comment' as const,
      author_id: null,
      author_type: 'human' as const,
      created_at: 0,
      content: 'first',
    }
    const second = { ...first, id: 12, content: 'second' }

    broadcastTaskEvent(first)
    broadcastTaskEvent(second)
    await vi.waitFor(() => expect(enrichTaskEventForWire).toHaveBeenCalledTimes(1))
    expect(broadcastToTaskSubscribers).not.toHaveBeenCalled()

    releaseFirst!()
    await vi.waitFor(() => expect(broadcastToTaskSubscribers).toHaveBeenCalledTimes(2))
    expect(vi.mocked(broadcastToTaskSubscribers).mock.calls.map(([, event]) => event.id)).toEqual([
      11, 12,
    ])
  })
})
