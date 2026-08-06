import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(),
  updateTaskAutoFollowUp: vi.fn(),
}))
vi.mock('../../src/handlers/broadcast.js', () => ({ broadcastTaskUpdated: vi.fn() }))

import { getTask, updateTaskAutoFollowUp } from '../../src/db/tasks'
import { broadcastTaskUpdated } from '../../src/handlers/broadcast'
import { handleTaskUpdateAutoFollowUp } from '../../src/handlers/task-auto-follow-up'

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'repo_1',
    num: 1,
    repo_id: 'repo',
    title: 'Task',
    description: '',
    status: 'open',
    agent_ids: ['executor', 'reviewer'],
    paused_agent_ids: [],
    executor_agent_id: 'executor',
    reviewer_agent_id: 'reviewer',
    last_event_id: 1,
    created_at: 1,
    updated_at: 1,
    closed_at: null,
    is_recurring: false,
    recurrence_rule: null,
    dtstart: null,
    last_triggered_at: null,
    recurring_agent_ids: [],
    next_run_at: null,
    workflow_stage: 'developing',
    privileged_mode: false,
    credential_ids: [],
    referenced_repo_ids: [],
    auto_follow_up_enabled: false,
    auto_follow_up_last_activity_at: null,
    ...overrides,
  }
}

const ctx = { registry: {} as never, requestId: 'test' }

beforeEach(() => vi.clearAllMocks())

describe('task/updateAutoFollowUp', () => {
  it('allows Boss to enable and starts a full observation period', async () => {
    const current = task()
    const updated = task({ auto_follow_up_enabled: true, auto_follow_up_last_activity_at: 500 })
    vi.mocked(getTask).mockReturnValue(current)
    vi.mocked(updateTaskAutoFollowUp).mockReturnValue(updated)
    vi.spyOn(Date, 'now').mockReturnValue(500)

    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: current.id,
        enabled: true,
        author_id: 'boss',
        author_type: 'human',
      }),
    ).resolves.toMatchObject({ auto_follow_up_enabled: true })
    expect(updateTaskAutoFollowUp).toHaveBeenCalledWith(expect.anything(), current.id, true, 500)
    expect(broadcastTaskUpdated).toHaveBeenCalledOnce()
  })

  it('allows the reviewer to disable even when also executor', async () => {
    const current = task({
      executor_agent_id: 'same',
      reviewer_agent_id: 'same',
      agent_ids: ['same'],
      auto_follow_up_enabled: true,
      auto_follow_up_last_activity_at: 100,
    })
    const updated = task({
      executor_agent_id: 'same',
      reviewer_agent_id: 'same',
      agent_ids: ['same'],
    })
    vi.mocked(getTask).mockReturnValue(current)
    vi.mocked(updateTaskAutoFollowUp).mockReturnValue(updated)

    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: current.id,
        enabled: false,
        author_id: 'same',
        author_type: 'agent',
        author_task_id: current.id,
      }),
    ).resolves.toMatchObject({ auto_follow_up_enabled: false })
  })

  it('allows a paused reviewer to disable and rejects Agent disable when reviewer is unassigned', async () => {
    const pausedReviewer = task({
      agent_ids: ['executor'],
      paused_agent_ids: ['reviewer'],
      auto_follow_up_enabled: true,
    })
    vi.mocked(getTask).mockReturnValue(pausedReviewer)
    vi.mocked(updateTaskAutoFollowUp).mockReturnValue(
      task({ agent_ids: ['executor'], paused_agent_ids: ['reviewer'] }),
    )

    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: pausedReviewer.id,
        enabled: false,
        author_id: 'reviewer',
        author_type: 'agent',
        author_task_id: pausedReviewer.id,
      }),
    ).resolves.toMatchObject({ auto_follow_up_enabled: false })

    vi.mocked(getTask).mockReturnValue(
      task({ reviewer_agent_id: null, auto_follow_up_enabled: true }),
    )
    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: pausedReviewer.id,
        enabled: false,
        author_id: 'reviewer',
        author_type: 'agent',
        author_task_id: pausedReviewer.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })

  it('rejects Agent enable and non-reviewer disable', async () => {
    const current = task({ auto_follow_up_enabled: true })
    vi.mocked(getTask).mockReturnValue(current)

    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: current.id,
        enabled: true,
        author_id: 'executor',
        author_type: 'agent',
        author_task_id: current.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: current.id,
        enabled: false,
        author_id: 'executor',
        author_type: 'agent',
        author_task_id: current.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })

  it('is idempotent when the requested state already matches', async () => {
    const current = task({ auto_follow_up_enabled: true, auto_follow_up_last_activity_at: 100 })
    vi.mocked(getTask).mockReturnValue(current)

    await expect(
      handleTaskUpdateAutoFollowUp(ctx, {
        id: current.id,
        enabled: true,
        author_id: 'boss',
        author_type: 'human',
      }),
    ).resolves.toMatchObject({ auto_follow_up_last_activity_at: 100 })
    expect(updateTaskAutoFollowUp).not.toHaveBeenCalled()
    expect(broadcastTaskUpdated).not.toHaveBeenCalled()
  })
})
