/**
 * services/credential-collection.ts 单元测试
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetTask, mockUpdateTask, mockListTaskEvents, mockGetRepo } = vi.hoisted(() => ({
  mockGetTask: vi.fn(),
  mockUpdateTask: vi.fn(),
  mockListTaskEvents: vi.fn(),
  mockGetRepo: vi.fn(),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: mockGetTask, updateTask: mockUpdateTask }))
vi.mock('../../src/db/repos.js', () => ({ getRepo: mockGetRepo }))
vi.mock('../../src/handlers/task-event-query.js', () => ({
  listTaskEvents: mockListTaskEvents,
}))

import { collectTaskCredentialIds } from '../../src/services/credential-collection'

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    repo_id: 'repo-1',
    description: '',
    credential_ids: [],
    ...overrides,
  }
}

describe('collectTaskCredentialIds', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetRepo.mockReturnValue({ credential_ids: [] })
  })

  it('task 不存在 → 返回空数组', () => {
    mockGetTask.mockReturnValue(undefined)
    expect(collectTaskCredentialIds({} as never, 'task-1')).toEqual([])
  })

  // ── 字段已填充：直接读字段，不扫描事件 ──

  it('tasks 表字段已填充 → 直接返回字段值，不扫描事件', () => {
    mockGetTask.mockReturnValue(makeTask({ credential_ids: ['ds1', 'ds2'] }))
    const result = collectTaskCredentialIds({} as never, 'task-1')
    expect(result).toContain('ds1')
    expect(result).toContain('ds2')
    expect(mockListTaskEvents).not.toHaveBeenCalled()
  })

  it('tasks 表字段为空但无 mention → 返回空，不触发回填写入', () => {
    mockGetTask.mockReturnValue(makeTask({ credential_ids: [] }))
    mockListTaskEvents.mockReturnValue([])
    expect(collectTaskCredentialIds({} as never, 'task-1')).toEqual([])
    expect(mockUpdateTask).not.toHaveBeenCalled()
  })

  // ── fallback：字段为空时扫描事件 ──

  it('任务描述包含 credential mention → 收集到', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '参考 [@ds1](mention://credential/ds1)' }))
    mockListTaskEvents.mockReturnValue([])
    const result = collectTaskCredentialIds({} as never, 'task-1')
    expect(result).toContain('ds1')
  })

  it('评论事件包含 credential mention → 收集到', () => {
    mockGetTask.mockReturnValue(makeTask())
    mockListTaskEvents.mockReturnValue([
      { id: 1, type: 'comment', content: '用 [@ds2](mention://credential/ds2)' },
    ])
    const result = collectTaskCredentialIds({} as never, 'task-1')
    expect(result).toContain('ds2')
  })

  it('描述和评论都有 → 去重合并', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '参考 [@ds1](mention://credential/ds1)' }))
    mockListTaskEvents.mockReturnValue([
      { id: 1, type: 'comment', content: '再看 [@ds1](mention://credential/ds1)' },
      { id: 2, type: 'comment', content: '还有 [@ds2](mention://credential/ds2)' },
    ])
    const ids = collectTaskCredentialIds({} as never, 'task-1')
    expect(ids).toContain('ds1')
    expect(ids).toContain('ds2')
  })

  it('无任何 credential mention → 返回空', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '普通描述' }))
    mockListTaskEvents.mockReturnValue([{ id: 1, type: 'comment', content: '普通评论' }])
    expect(collectTaskCredentialIds({} as never, 'task-1')).toEqual([])
  })

  it('listTaskEvents 抛错 → 不影响描述中的收集', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '参考 [@ds1](mention://credential/ds1)' }))
    mockListTaskEvents.mockImplementation(() => {
      throw new Error('DB error')
    })
    const result = collectTaskCredentialIds({} as never, 'task-1')
    expect(result).toContain('ds1')
  })

  // ── repo 关联凭据合并 ──

  it('repo 关联的 credential 也合入结果', () => {
    mockGetTask.mockReturnValue(makeTask({ credential_ids: ['ds1'] }))
    mockGetRepo.mockReturnValue({ credential_ids: ['ds2', 'ds3'] })
    const result = collectTaskCredentialIds({} as never, 'task-1')
    expect(result).toContain('ds1')
    expect(result).toContain('ds2')
    expect(result).toContain('ds3')
  })

  // ── 隐式回填 ──

  it('fallback 扫描到 mention → 隐式回填 tasks 表字段', () => {
    mockGetTask.mockReturnValue(makeTask({ description: '参考 [@ds1](mention://credential/ds1)' }))
    mockListTaskEvents.mockReturnValue([])
    collectTaskCredentialIds({} as never, 'task-1')
    expect(mockUpdateTask).toHaveBeenCalledWith({}, 'task-1', {
      credentialIds: ['ds1'],
    })
  })
})
