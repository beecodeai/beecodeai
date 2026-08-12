import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

const db = vi.hoisted(() => ({ transaction: vi.fn((cb) => cb({})) }))
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => db) }))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(),
  isTaskAutoFollowUpObservable: vi.fn(() => true),
  listAutoFollowUpCandidates: vi.fn(() => []),
  updateTaskAutoFollowUpActivityAt: vi.fn(),
}))
vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEventSync: vi.fn((event) => ({ ...event, id: 10 })),
}))
vi.mock('../../src/handlers/broadcast.js', () => ({ broadcastTaskEvent: vi.fn() }))

const coordinator = vi.hoisted(() => ({
  onTaskEventsCommitted: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn(() => coordinator),
}))

import {
  getTask,
  isTaskAutoFollowUpObservable,
  listAutoFollowUpCandidates,
  updateTaskAutoFollowUpActivityAt,
} from '../../src/db/tasks'
import { broadcastTaskEvent } from '../../src/handlers/broadcast'
import { handleTaskEventSync } from '../../src/handlers/task-event'
import {
  AUTO_FOLLOW_UP_PROMPT,
  isAutoFollowUpSchedulerRunning,
  runAutoFollowUpOnce,
  startAutoFollowUpScheduler,
  stopAutoFollowUpScheduler,
} from '../../src/services/auto-follow-up-scheduler'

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
    auto_follow_up_enabled: true,
    auto_follow_up_last_activity_at: 100,
    ...overrides,
  }
}

const ctx = { registry: {} as never, requestId: 'test' }

beforeEach(() => {
  stopAutoFollowUpScheduler()
  vi.clearAllMocks()
  db.transaction.mockImplementation((cb) => cb({}))
  vi.mocked(isTaskAutoFollowUpObservable).mockReturnValue(true)
})

describe('auto follow-up scheduler', () => {
  it('states that the reviewer may close auto follow-up after verification', () => {
    expect(AUTO_FOLLOW_UP_PROMPT).toContain('reviewer 可以在核验后执行关闭自动跟进')
  })

  it('starts and stops idempotently', () => {
    vi.useFakeTimers()
    startAutoFollowUpScheduler(ctx, 100, 500)
    startAutoFollowUpScheduler(ctx, 100, 500)
    expect(isAutoFollowUpSchedulerRunning()).toBe(true)

    stopAutoFollowUpScheduler()
    stopAutoFollowUpScheduler()
    expect(isAutoFollowUpSchedulerRunning()).toBe(false)
    vi.useRealTimers()
  })

  it('writes the fixed system comment and advances the activity time atomically', async () => {
    const due = task()
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([due])
    vi.mocked(getTask).mockReturnValue(due)
    vi.spyOn(Date, 'now').mockReturnValue(1_000)

    await runAutoFollowUpOnce(ctx, 500)

    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: due.id,
        author_type: 'system',
        content: AUTO_FOLLOW_UP_PROMPT.replaceAll('{executor}', 'executor'),
      }),
      expect.anything(),
    )
    const reminder = vi.mocked(handleTaskEventSync).mock.calls[0]?.[0]
    expect(
      reminder && 'content' in reminder ? reminder.content.match(/mention:\/\/agent\//g) : [],
    ).toHaveLength(1)
    expect(updateTaskAutoFollowUpActivityAt).toHaveBeenCalledWith(expect.anything(), due.id, 1_000)
    expect(broadcastTaskEvent).toHaveBeenCalledOnce()
    expect(coordinator.onTaskEventsCommitted).not.toHaveBeenCalled()
  })

  it('re-arms an observable task with a null timer without sending a reminder', async () => {
    const unarmed = task({ auto_follow_up_last_activity_at: null })
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([unarmed])
    vi.mocked(getTask).mockReturnValue(unarmed)
    vi.spyOn(Date, 'now').mockReturnValue(1_000)

    await runAutoFollowUpOnce(ctx, 500)

    expect(updateTaskAutoFollowUpActivityAt).toHaveBeenCalledWith(
      expect.anything(),
      unarmed.id,
      1_000,
    )
    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })

  it('pauses an unobservable task without an active executor', async () => {
    const unobservable = task({
      agent_ids: ['reviewer'],
      executor_agent_id: 'executor',
      auto_follow_up_last_activity_at: 100,
    })
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([unobservable])
    vi.mocked(getTask).mockReturnValue(unobservable)
    vi.mocked(isTaskAutoFollowUpObservable).mockReturnValue(false)

    await runAutoFollowUpOnce(ctx, 500)

    expect(updateTaskAutoFollowUpActivityAt).toHaveBeenCalledWith(
      expect.anything(),
      unobservable.id,
      null,
    )
    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })

  it('does not remind after a concurrent activity moved the timer past the cutoff', async () => {
    const scanned = task({ auto_follow_up_last_activity_at: 100 })
    const fresh = task({ auto_follow_up_last_activity_at: 900 })
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([scanned])
    vi.mocked(getTask).mockReturnValue(fresh)
    vi.spyOn(Date, 'now').mockReturnValue(1_000)

    await runAutoFollowUpOnce(ctx, 500)

    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })

  it('isolates one task failure and continues processing the next task', async () => {
    const first = task({ id: 'repo_1' })
    const second = task({ id: 'repo_2' })
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([first, second])
    vi.mocked(getTask).mockImplementation((_db, id) => (id === first.id ? first : second))
    vi.mocked(handleTaskEventSync)
      .mockImplementationOnce(() => {
        throw new Error('broken task')
      })
      .mockImplementationOnce((event) => ({ ...event, id: 11 }))
    vi.spyOn(Date, 'now').mockReturnValue(1_000)

    await runAutoFollowUpOnce(ctx, 500)

    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
    expect(broadcastTaskEvent).toHaveBeenCalledOnce()
  })

  it('prevents overlapping ticks from processing the same due task twice', async () => {
    const due = task()
    vi.mocked(listAutoFollowUpCandidates).mockReturnValue([due])
    vi.mocked(getTask).mockReturnValue(due)
    let release: (() => void) | undefined
    coordinator.onTaskEventsCommitted.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    vi.spyOn(Date, 'now').mockReturnValue(1_000)

    const first = runAutoFollowUpOnce(ctx, 500)
    await Promise.resolve()
    await runAutoFollowUpOnce(ctx, 500)
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)

    release?.()
    await first
  })
})
