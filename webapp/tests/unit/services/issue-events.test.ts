import { beforeEach, describe, expect, it, vi } from 'vitest'

const loadTask = vi.fn().mockResolvedValue(undefined)
vi.mock('@/services/task-store', () => ({
  useTaskStore: { getState: () => ({ loadTask }) },
}))

describe('Task event refresh hints', () => {
  beforeEach(() => loadTask.mockClear())

  it('does not apply notification bodies and refreshes through HTTP', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ id: 99, task_id: 'task-1', type: 'comment', content: 'untrusted body' })
    expect(loadTask).toHaveBeenCalledWith('task-1')
  })

  it('ignores malformed hints', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ type: 'comment' })
    expect(loadTask).not.toHaveBeenCalled()
  })

  it('registers and cleans up the hint listener', async () => {
    const { initTaskEvents, cleanupTaskEvents } = await import('@/services/task-events.js')
    const unsubscribe = vi.fn()
    const onTaskEvent = vi.fn(() => unsubscribe)
    initTaskEvents({ onTaskEvent })
    expect(onTaskEvent).toHaveBeenCalledTimes(1)
    cleanupTaskEvents()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
