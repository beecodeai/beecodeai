import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearCreateTaskDraft,
  DRAFT_VERSION,
  draftHasContent,
  getCreateTaskDraftStore,
  resetCreateTaskDraftStoresForTest,
} from '@/services/create-task-draft-store.js'

const scope = 'https://example.test:1'
const key = `beecodeai:createTaskDraft:${scope}`

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    description: '描述',
    teamId: 2,
    repoId: 12,
    recurring: {
      isRecurring: false,
      triggerMode: 'manual',
      draft: { kind: 'manual' },
      recurringAgentId: null,
    },
    agentChanges: [],
    ...overrides,
  }
}

function stored() {
  const raw = localStorage.getItem(key)
  return raw === null ? null : JSON.parse(raw)
}

describe('create-task-draft-store', () => {
  beforeEach(() => {
    localStorage.clear()
    resetCreateTaskDraftStoresForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('每次 setDraft 同步写一次同一个键，覆盖而不是追加', () => {
    const store = getCreateTaskDraftStore(scope)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    store.getState().setDraft(snapshot())
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(stored().version).toBe(DRAFT_VERSION)
    expect(stored().state.description).toBe('描述')

    store.getState().setDraft(snapshot({ description: '新描述' }))
    expect(setItem).toHaveBeenCalledTimes(2)
    expect(stored().state.description).toBe('新描述')
    // 附件引用在正文里，草稿只存正文和表单字段
    expect(Object.keys(stored().state).sort()).toEqual(
      ['agentChanges', 'description', 'recurring', 'repoId', 'teamId'].sort(),
    )
  })

  it('重建 store 能从 localStorage 恢复（模拟重新打开页面）', () => {
    getCreateTaskDraftStore(scope).getState().setDraft(snapshot())
    resetCreateTaskDraftStoresForTest()

    const reloaded = getCreateTaskDraftStore(scope)
    expect(reloaded.getState().description).toBe('描述')
    expect(reloaded.getState().teamId).toBe(2)
    expect(reloaded.getState().repoId).toBe(12)
  })

  it('旧版本（带 attachments 的 v2 草稿）直接清掉，不做迁移', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: snapshot({
          description: '旧草稿',
          attachments: [
            {
              id: 'a',
              contentRef: 'mention://attachment/a.png',
              name: 'a.png',
              size: 1,
              type: 'image',
              status: 'ready',
            },
          ],
        }),
        version: 2,
      }),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState().description).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('clearCreateTaskDraft 清内存并删键', () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft(snapshot())
    clearCreateTaskDraft(store)

    expect(store.getState().description).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('不同 scope 互不串', () => {
    const a = getCreateTaskDraftStore('https://a.test:1')
    const b = getCreateTaskDraftStore('https://b.test:1')
    a.getState().setDraft(snapshot({ description: 'A 的草稿' }))
    b.getState().setDraft(snapshot({ description: 'B 的草稿' }))

    expect(a.getState().description).toBe('A 的草稿')
    expect(b.getState().description).toBe('B 的草稿')
    expect(localStorage.getItem('beecodeai:createTaskDraft:https://a.test:1')).not.toBeNull()
    expect(localStorage.getItem('beecodeai:createTaskDraft:https://b.test:1')).not.toBeNull()
  })

  it('坏 JSON：删键并按空草稿处理', () => {
    localStorage.setItem(key, '{not-json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState().description).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('未知 version：删键并按空草稿处理', () => {
    localStorage.setItem(key, JSON.stringify({ state: snapshot(), version: 999 }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState().description).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('坏字段：保留可用字段，忽略非法 teamId', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: { description: 'ok', teamId: '2', repoId: null },
        version: DRAFT_VERSION,
      }),
    )

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState()).toMatchObject({
      description: 'ok',
      teamId: null,
      repoId: null,
    })
  })

  it('写失败：不抛、内存继续、100 次失败只记 1 条 warn，恢复时补 1 条并计数', () => {
    const store = getCreateTaskDraftStore(scope)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    for (let i = 0; i < 100; i += 1) {
      expect(() => store.getState().setDraft(snapshot({ description: `fail-${i}` }))).not.toThrow()
    }
    expect(store.getState().description).toBe('fail-99')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info).not.toHaveBeenCalled()

    setItem.mockRestore()
    store.getState().setDraft(snapshot({ description: 'ok' }))
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]?.[0]).toContain('100')
    expect(stored().state.description).toBe('ok')

    setItem.mockRestore()
  })
})

describe('draftHasContent', () => {
  const empty = {
    description: '',
    agentChanges: [],
    recurring: { isRecurring: false },
  }

  it('只有团队 / 代码库不算内容：重开不恢复落点', () => {
    expect(draftHasContent(empty)).toBe(false)
    expect(draftHasContent({ ...empty, description: '   \n  ' })).toBe(false)
  })

  it('正文、成员变更、重复设置任一存在就算内容', () => {
    expect(draftHasContent({ ...empty, description: '修一下登录' })).toBe(true)
    expect(draftHasContent({ ...empty, agentChanges: [{}] })).toBe(true)
    expect(draftHasContent({ ...empty, recurring: { isRecurring: true } })).toBe(true)
  })
})
