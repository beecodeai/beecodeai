import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DRAFT_VERSION,
  getTaskDraftStore,
  resetTaskDraftStoresForTest,
  type TaskDraftAttachment,
} from '@/services/task-draft-store.js'

const scope = 'https://example.test:1|42'
const key = `beecodeai:taskDrafts:${scope}`

const image: TaskDraftAttachment = {
  id: 'img-1',
  contentRef: 'mention://attachment/img-1.png',
  name: '截图.png',
  previewData: 'data:image/png;base64,secret-preview',
  type: 'image',
  size: 120,
  status: 'ready',
}

interface StoredValue {
  state: {
    drafts: Record<
      string,
      {
        text: string
        attachments: Array<Record<string, unknown>>
        agentChanges: Array<Record<string, unknown>>
      }
    >
  }
  version: number
}

function stored(): StoredValue {
  const raw = localStorage.getItem(key)
  if (raw === null) throw new Error('missing draft key')
  return JSON.parse(raw) as StoredValue
}

describe('task-draft persistence', () => {
  beforeEach(() => {
    localStorage.clear()
    resetTaskDraftStoresForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('每次 setDraft 同步写同一个键，覆盖而不是追加', () => {
    const store = getTaskDraftStore(scope)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    store.getState().setDraft(1, '第一版', [])
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(stored().version).toBe(DRAFT_VERSION)
    expect(stored().state.drafts['1'].text).toBe('第一版')

    store.getState().setDraft(1, '第二版', [])
    expect(setItem).toHaveBeenCalledTimes(2)
    expect(stored().state.drafts['1'].text).toBe('第二版')
    expect(Object.keys(stored().state.drafts)).toEqual(['1'])
  })

  it('重建 store 能恢复多个任务的正文和成员操作', () => {
    const store = getTaskDraftStore(scope)
    // v2 起附件就在正文里（内联节点序列化出来的 Markdown），不再有独立附件数组
    store.getState().setDraft(1, '任务一的草稿\n\n![截图.png](mention://attachment/img-1.png)', [])
    store
      .getState()
      .setDraftAgentChanges(1, [{ action: 'assign_role', role: 'executor', toAgentId: 75 }])
    store.getState().setDraft(2, '任务二的草稿', [])
    resetTaskDraftStoresForTest()

    const reloaded = getTaskDraftStore(scope)
    expect(reloaded.getState().getDraft(1)).toMatchObject({
      text: '任务一的草稿\n\n![截图.png](mention://attachment/img-1.png)',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 75 }],
    })
    expect(reloaded.getState().getDraft(1).attachments).toEqual([])
    expect(reloaded.getState().getDraft(2).text).toBe('任务二的草稿')
  })

  it('不再落附件数组：URL 和暂存临时凭证明文都不进快照', () => {
    const store = getTaskDraftStore(scope)
    store.getState().setDraft(1, '请查一下', [
      image,
      {
        id: 'staged',
        name: 'secret.txt',
        previewData: '',
        type: 'file',
        size: 10,
        status: 'staged-temporary-credential',
        text: 'secret-plaintext',
      },
    ])

    const draft = stored().state.drafts['1']
    expect(draft.text).toBe('请查一下')
    expect(draft).not.toHaveProperty('attachments')
    expect(JSON.stringify(stored())).not.toContain('secret-preview')
    expect(JSON.stringify(stored())).not.toContain('secret-plaintext')
    expect(JSON.stringify(stored())).not.toContain('img-1')
  })

  it('不同 scope 互不串（同一个 taskId）', () => {
    const a = getTaskDraftStore('https://a.test:1|1')
    const b = getTaskDraftStore('https://b.test:1|1')
    a.getState().setDraft(1, 'A 的草稿', [])
    b.getState().setDraft(1, 'B 的草稿', [])
    resetTaskDraftStoresForTest()

    expect(getTaskDraftStore('https://a.test:1|1').getState().getDraft(1).text).toBe('A 的草稿')
    expect(getTaskDraftStore('https://b.test:1|1').getState().getDraft(1).text).toBe('B 的草稿')
  })

  it('空草稿不落盘，clearDraft 从快照删除该任务', () => {
    const store = getTaskDraftStore(scope)
    store.getState().setDraft(1, '   ', [])
    expect(stored().state.drafts).toEqual({})

    store.getState().setDraft(1, '有内容', [])
    expect(stored().state.drafts['1']?.text).toBe('有内容')
    store.getState().clearDraft(1)
    expect(stored().state.drafts).toEqual({})
  })

  it('坏 JSON：删键并按空草稿处理', () => {
    localStorage.setItem(key, '{not-json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const store = getTaskDraftStore(scope)
    expect(store.getState().drafts).toEqual({})
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('未知 version：删键并按空草稿处理', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: { drafts: { '1': { text: '旧草稿', attachments: [], agentChanges: [] } } },
        version: 999,
      }),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const store = getTaskDraftStore(scope)
    expect(store.getState().drafts).toEqual({})
    expect(localStorage.getItem(key)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('坏字段：忽略未知成员操作，保留正文（附件不再单独存）', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          drafts: {
            '1': {
              text: 'ok',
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
              agentChanges: [
                { action: 'assign_agent', agentId: 3 },
                { action: 'unknown', agentId: 4 },
                { action: 'assign_role', role: 'executor' },
              ],
            },
          },
        },
        version: DRAFT_VERSION,
      }),
    )

    const store = getTaskDraftStore(scope)
    expect(store.getState().getDraft(1).text).toBe('ok')
    expect(store.getState().getDraft(1).attachments).toEqual([])
    expect(store.getState().getDraft(1).agentChanges).toEqual([
      { action: 'assign_agent', agentId: 3 },
    ])
  })

  it('v1 → v2 迁移：保留正文和成员操作，丢掉独立附件数组', () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          drafts: {
            '1': {
              text: '旧草稿',
              attachments: [
                {
                  id: 'img-1',
                  contentRef: 'mention://attachment/img-1.png',
                  name: '截图.png',
                  size: 120,
                  type: 'image',
                  status: 'ready',
                },
              ],
              agentChanges: [{ action: 'assign_agent', agentId: 3 }],
            },
          },
        },
        version: 1,
      }),
    )

    const store = getTaskDraftStore(scope)
    const draft = store.getState().getDraft(1)
    expect(draft.text).toBe('旧草稿')
    expect(draft.attachments).toEqual([])
    expect(draft.agentChanges).toEqual([{ action: 'assign_agent', agentId: 3 }])
    // 迁移后按新版本落盘，不再带附件数组
    expect(stored().state.drafts['1']).toEqual({
      text: '旧草稿',
      agentChanges: [{ action: 'assign_agent', agentId: 3 }],
    })
  })

  it('写失败：不抛、内存继续、100 次失败只记 1 条 warn，恢复时补 1 条并计数', () => {
    const store = getTaskDraftStore(scope)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    for (let i = 0; i < 100; i += 1) {
      expect(() => store.getState().setDraft(1, `fail-${i}`, [])).not.toThrow()
    }
    expect(store.getState().getDraft(1).text).toBe('fail-99')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info).not.toHaveBeenCalled()

    setItem.mockRestore()
    store.getState().setDraft(1, 'ok', [])
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]?.[0]).toContain('100')
    expect(stored().state.drafts['1'].text).toBe('ok')
  })
})
