import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearCreateTaskDraft,
  DRAFT_VERSION,
  getCreateTaskDraftStore,
  resetCreateTaskDraftStoresForTest,
} from '@/services/create-task-draft-store.js'

const scope = 'https://example.test:1'
const key = `beecodeai:createTaskDraft:${scope}`

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    title: '标题',
    description: '描述',
    teamId: 2,
    repoId: 12,
    attachments: [
      {
        id: 'att-1',
        contentRef: 'mention://attachment/att-1.png',
        name: 'a.png',
        size: 100,
        type: 'image' as const,
        status: 'ready' as const,
      },
    ],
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
    expect(stored().state.title).toBe('标题')

    store.getState().setDraft(snapshot({ title: '新标题' }))
    expect(setItem).toHaveBeenCalledTimes(2)
    expect(stored().state.title).toBe('新标题')
    expect(Object.keys(stored().state)).toEqual([
      'title',
      'description',
      'teamId',
      'repoId',
      'attachments',
    ])
  })

  it('重建 store 能从 localStorage 恢复（模拟重新打开页面）', () => {
    getCreateTaskDraftStore(scope).getState().setDraft(snapshot())
    resetCreateTaskDraftStoresForTest()

    const reloaded = getCreateTaskDraftStore(scope)
    expect(reloaded.getState().title).toBe('标题')
    expect(reloaded.getState().description).toBe('描述')
    expect(reloaded.getState().teamId).toBe(2)
    expect(reloaded.getState().repoId).toBe(12)
    expect(reloaded.getState().attachments).toEqual([
      {
        id: 'att-1',
        contentRef: 'mention://attachment/att-1.png',
        name: 'a.png',
        size: 100,
        type: 'image',
        status: 'ready',
      },
    ])
  })

  it('只落 ready 附件引用，裁掉 previewData 和暂存凭证', () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      ...snapshot(),
      attachments: [
        {
          id: 'ready',
          contentRef: 'mention://attachment/ready.png',
          name: 'ready.png',
          size: 10,
          type: 'image',
          status: 'ready',
          previewData: 'data:image/png;base64,secret',
        },
        {
          id: 'staged',
          contentRef: '',
          name: 'credential.txt',
          size: 10,
          type: 'file',
          status: 'staged-temporary-credential',
          previewData: '',
          file: new File(['secret'], 'credential.txt'),
        },
      ],
    } as never)

    expect(stored().state.attachments).toEqual([
      {
        id: 'ready',
        contentRef: 'mention://attachment/ready.png',
        name: 'ready.png',
        size: 10,
        type: 'image',
        status: 'ready',
      },
    ])
    expect(JSON.stringify(stored())).not.toContain('secret')
  })

  it('clearCreateTaskDraft 清内存并删键', () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft(snapshot())
    clearCreateTaskDraft(store)

    expect(store.getState().title).toBe('')
    expect(store.getState().attachments).toEqual([])
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('不同 scope 互不串', () => {
    const a = getCreateTaskDraftStore('https://a.test:1')
    const b = getCreateTaskDraftStore('https://b.test:1')
    a.getState().setDraft(snapshot({ title: 'A 的草稿' }))
    b.getState().setDraft(snapshot({ title: 'B 的草稿' }))

    expect(a.getState().title).toBe('A 的草稿')
    expect(b.getState().title).toBe('B 的草稿')
    expect(localStorage.getItem('beecodeai:createTaskDraft:https://a.test:1')).not.toBeNull()
    expect(localStorage.getItem('beecodeai:createTaskDraft:https://b.test:1')).not.toBeNull()
  })

  it('坏 JSON：删键并按空草稿处理', () => {
    localStorage.setItem(key, '{not-json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState().title).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('未知 version：删键并按空草稿处理', () => {
    localStorage.setItem(key, JSON.stringify({ state: snapshot(), version: 999 }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState().title).toBe('')
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('坏字段：忽略非法附件、保留可用字段', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          title: 'ok',
          description: 42,
          teamId: '2',
          repoId: null,
          attachments: [
            {
              id: 'good',
              contentRef: 'mention://attachment/x.png',
              name: 'x.png',
              size: 1,
              type: 'image',
            },
            { id: 'bad' },
          ],
        },
        version: DRAFT_VERSION,
      }),
    )

    const store = getCreateTaskDraftStore(scope)
    expect(store.getState()).toMatchObject({
      title: 'ok',
      description: '',
      teamId: null,
      repoId: null,
    })
    expect(store.getState().attachments.map((att) => att.id)).toEqual(['good'])
  })

  it('写失败：不抛、内存继续、100 次失败只记 1 条 warn，恢复时补 1 条并计数', () => {
    const store = getCreateTaskDraftStore(scope)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    for (let i = 0; i < 100; i += 1) {
      expect(() => store.getState().setDraft(snapshot({ title: `fail-${i}` }))).not.toThrow()
    }
    expect(store.getState().title).toBe('fail-99')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info).not.toHaveBeenCalled()

    setItem.mockRestore()
    store.getState().setDraft(snapshot({ title: 'ok' }))
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]?.[0]).toContain('100')
    expect(stored().state.title).toBe('ok')

    setItem.mockRestore()
  })
})
