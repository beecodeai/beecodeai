/**
 * services/repo-collection.ts 单元测试
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetTask, mockUpdateTask, mockListTaskEvents } = vi.hoisted(() => ({
  mockGetTask: vi.fn(),
  mockUpdateTask: vi.fn(),
  mockListTaskEvents: vi.fn(),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: mockGetTask, updateTask: mockUpdateTask }))
vi.mock('../../src/handlers/task-event-query.js', () => ({
  listTaskEvents: mockListTaskEvents,
}))

import { collectTaskRepoIds } from '../../src/services/repo-collection'

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    description: '',
    referenced_repo_ids: [],
    ...overrides,
  }
}

describe('collectTaskRepoIds', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('task 不存在 → 返回空数组', () => {
    mockGetTask.mockReturnValue(undefined)
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual([])
  })

  // ── 字段已填充：直接读字段，不扫描事件 ──

  it('tasks 表字段已填充 → 直接返回字段值，不扫描事件', () => {
    mockGetTask.mockReturnValue(makeTask({ referenced_repo_ids: ['repo-a', 'repo-b'] }))
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-a', 'repo-b'])
    expect(mockListTaskEvents).not.toHaveBeenCalled()
  })

  it('tasks 表字段为空但无 mention → 返回空，不触发回填写入', () => {
    mockGetTask.mockReturnValue(makeTask({ referenced_repo_ids: [] }))
    mockListTaskEvents.mockReturnValue([])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual([])
    expect(mockUpdateTask).not.toHaveBeenCalled()
  })

  // ── fallback：字段为空时扫描事件 ──

  it('任务描述包含 repo mention → 收集到', () => {
    mockGetTask.mockReturnValue(
      makeTask({
        description: '参考 [@repo-a](mention://repo/repo-a) 的代码',
      }),
    )
    mockListTaskEvents.mockReturnValue([])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-a'])
  })

  it('评论事件包含 repo mention → 收集到', () => {
    mockGetTask.mockReturnValue(makeTask())
    mockListTaskEvents.mockReturnValue([
      { id: 1, type: 'comment', content: '看 [@repo-b](mention://repo/repo-b)' },
    ])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-b'])
  })

  it('描述和评论都有 → 去重合并', () => {
    mockGetTask.mockReturnValue(
      makeTask({
        description: '参考 [@repo-a](mention://repo/repo-a)',
      }),
    )
    mockListTaskEvents.mockReturnValue([
      { id: 1, type: 'comment', content: '再看 [@repo-a](mention://repo/repo-a)' },
      { id: 2, type: 'comment', content: '还有 [@repo-b](mention://repo/repo-b)' },
    ])
    const ids = collectTaskRepoIds({} as never, 'task-1')
    expect(ids).toHaveLength(2)
    expect(ids).toContain('repo-a')
    expect(ids).toContain('repo-b')
  })

  it('无任何 repo mention → 返回空数组', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '普通任务描述' }))
    mockListTaskEvents.mockReturnValue([{ id: 1, type: 'comment', content: '普通评论' }])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual([])
  })

  it('listTaskEvents 抛错 → 不影响描述中的收集', () => {
    mockGetTask.mockReturnValue(
      makeTask({
        description: '参考 [@repo-a](mention://repo/repo-a)',
      }),
    )
    mockListTaskEvents.mockImplementation(() => {
      throw new Error('DB error')
    })
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-a'])
  })

  // ── 隐式回填 ──

  it('fallback 扫描到 mention → 隐式回填 tasks 表字段', () => {
    mockGetTask.mockReturnValue(
      makeTask({
        description: '参考 [@repo-a](mention://repo/repo-a)',
      }),
    )
    mockListTaskEvents.mockReturnValue([])
    collectTaskRepoIds({} as never, 'task-1')
    expect(mockUpdateTask).toHaveBeenCalledWith({}, 'task-1', {
      referencedRepoIds: ['repo-a'],
    })
  })
})
