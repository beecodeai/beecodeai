/**
 * services/repo-collection.ts 单元测试
 */
import { describe, expect, it, vi } from 'vitest'

const { mockGetTask, mockListTaskEvents } = vi.hoisted(() => ({
  mockGetTask: vi.fn(),
  mockListTaskEvents: vi.fn(),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: mockGetTask }))
vi.mock('../../src/handlers/task-event-query.js', () => ({
  listTaskEvents: mockListTaskEvents,
}))

import { collectTaskRepoIds } from '../../src/services/repo-collection'

describe('collectTaskRepoIds', () => {
  it('task 不存在 → 返回空数组', () => {
    mockGetTask.mockReturnValue(undefined)
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual([])
  })

  it('任务描述包含 repo mention → 收集到', () => {
    mockGetTask.mockReturnValue({
      id: 'task-1',
      description: '参考 [@repo-a](mention://repo/repo-a) 的代码',
    })
    mockListTaskEvents.mockReturnValue([])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-a'])
  })

  it('评论事件包含 repo mention → 收集到', () => {
    mockGetTask.mockReturnValue({ id: 'task-1', description: '' })
    mockListTaskEvents.mockReturnValue([
      { id: 1, type: 'comment', content: '看 [@repo-b](mention://repo/repo-b)' },
    ])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-b'])
  })

  it('描述和评论都有 → 去重合并', () => {
    mockGetTask.mockReturnValue({
      id: 'task-1',
      description: '参考 [@repo-a](mention://repo/repo-a)',
    })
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
    mockGetTask.mockReturnValue({ id: 'task-1', description: '普通任务描述' })
    mockListTaskEvents.mockReturnValue([{ id: 1, type: 'comment', content: '普通评论' }])
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual([])
  })

  it('listTaskEvents 抛错 → 不影响描述中的收集', () => {
    mockGetTask.mockReturnValue({
      id: 'task-1',
      description: '参考 [@repo-a](mention://repo/repo-a)',
    })
    mockListTaskEvents.mockImplementation(() => {
      throw new Error('DB error')
    })
    expect(collectTaskRepoIds({} as never, 'task-1')).toEqual(['repo-a'])
  })
})
