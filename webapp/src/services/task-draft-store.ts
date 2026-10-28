/**
 * TaskDraftStore — 任务对话页输入草稿（按 Server + 账号隔离，zustand persist）
 *
 * 约定：
 * - 每个「Server + 账号」一个 store（scope 见 getAccountScope），账号/Server 之间互不可见。
 * - 每个 scope 一个 localStorage 键，里面存该账号所有任务的草稿；每次变化同步覆盖写整份快照。
 * - 只存可恢复的输入：文字、ready 附件引用、待发送的成员/职责指令；
 *   不存 previewData（图片 Base64）、暂存临时凭证的 File/明文、已选流程动作。
 * - 没有可恢复内容的草稿不落盘；发送成功 / 清空后从快照删除该任务。
 * - 写失败（配额满/隐私模式）只记日志、不降级；日志按失败周期去重。
 * - 坏 JSON / 未知 version：删键并按空草稿处理。
 *
 * 单测 / 独立预览没有账号 scope 时用 useTaskDraftStore（纯内存）；
 * 真实 App 通过 getTaskDraftStore(scope) 取带持久化的 store。
 */

import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { createStore, type StateCreator, type StoreApi } from 'zustand/vanilla'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { createDraftStorage } from './draft-storage.js'

export const DRAFT_VERSION = 1

interface TaskDraftAttachmentBase {
  id: string
  name: string
  previewData: string
  type: 'image' | 'file'
  size: number
}

export type TaskDraftAttachment =
  | (TaskDraftAttachmentBase & {
      contentRef: string
      status: 'ready'
    })
  | (TaskDraftAttachmentBase & {
      status: 'staged-temporary-credential'
      file: File
    })
  | (TaskDraftAttachmentBase & {
      status: 'staged-temporary-credential'
      /** 粘贴文本；发送时以 utf8 上送，内容原样保留不 trim */
      text: string
    })

export interface TaskDraftData {
  text: string
  attachments: TaskDraftAttachment[]
  agentChanges: TaskAgentChange[]
}

/** 模块级常量：无草稿时的默认值，避免 selector 每次返回新对象 */
const EMPTY_DRAFT: TaskDraftData = { text: '', attachments: [], agentChanges: [] }

export interface TaskDraftState {
  /** 多 Task 草稿缓存 */
  drafts: Record<string, TaskDraftData>
  /** 设置指定 Task 的文本与附件草稿（保留已暂存的成员指令） */
  setDraft: (taskId: number, text: string, attachments: TaskDraftAttachment[]) => void
  /** 设置指定 Task 的待发送成员/职责指令 */
  setDraftAgentChanges: (taskId: number, agentChanges: TaskAgentChange[]) => void
  /** 清空指定 Task 的草稿 */
  clearDraft: (taskId: number) => void
  /** 获取指定 Task 的草稿 */
  getDraft: (taskId: number) => TaskDraftData
}

export type TaskDraftStore = StoreApi<TaskDraftState>

const createDraftSlice: StateCreator<TaskDraftState> = (set, get) => ({
  drafts: {},

  setDraft: (taskId, text, attachments) =>
    set((state) => {
      const current = state.drafts[taskId]
      return {
        drafts: {
          ...state.drafts,
          [taskId]: {
            text,
            attachments,
            agentChanges: current?.agentChanges ?? EMPTY_DRAFT.agentChanges,
          },
        },
      }
    }),

  setDraftAgentChanges: (taskId, agentChanges) =>
    set((state) => {
      const current = state.drafts[taskId]
      return {
        drafts: {
          ...state.drafts,
          [taskId]: {
            text: current?.text ?? EMPTY_DRAFT.text,
            attachments: current?.attachments ?? EMPTY_DRAFT.attachments,
            agentChanges,
          },
        },
      }
    }),

  clearDraft: (taskId) =>
    set((state) => {
      if (!(taskId in state.drafts)) return state
      const drafts = { ...state.drafts }
      delete drafts[taskId]
      return { drafts }
    }),

  getDraft: (taskId) => get().drafts[taskId] || EMPTY_DRAFT,
})

/** 单测 / 独立预览用的内存 store；真实 App 用 getTaskDraftStore(scope) */
export const useTaskDraftStore = create<TaskDraftState>()(createDraftSlice)

type StoredTaskDraftAttachment = Omit<
  Extract<TaskDraftAttachment, { status: 'ready' }>,
  'previewData'
>

interface StoredTaskDraft {
  text: string
  attachments: StoredTaskDraftAttachment[]
  agentChanges: TaskAgentChange[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasDraftContent(draft: {
  text: string
  attachments: readonly unknown[]
  agentChanges: readonly unknown[]
}): boolean {
  return (
    draft.text.trim().length > 0 || draft.attachments.length > 0 || draft.agentChanges.length > 0
  )
}

function normalizeAttachment(value: unknown): TaskDraftAttachment | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.contentRef !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.size !== 'number' ||
    (value.type !== 'image' && value.type !== 'file')
  ) {
    return null
  }
  return {
    id: value.id,
    contentRef: value.contentRef,
    name: value.name,
    size: value.size,
    type: value.type,
    status: 'ready',
    previewData: '',
  }
}

function normalizeAgentChange(value: unknown): TaskAgentChange | null {
  if (!isRecord(value)) return null
  const action = value.action
  if (action === 'assign_role') {
    if (
      (value.role === 'executor' || value.role === 'reviewer') &&
      typeof value.toAgentId === 'number'
    ) {
      return { action, role: value.role, toAgentId: value.toAgentId }
    }
    return null
  }
  if (
    action === 'assign_agent' ||
    action === 'pause_agent' ||
    action === 'resume_agent' ||
    action === 'remove_agent'
  ) {
    if (typeof value.agentId === 'number') return { action, agentId: value.agentId }
  }
  return null
}

function normalizeDraft(value: unknown): TaskDraftData | null {
  if (!isRecord(value)) return null
  const text = typeof value.text === 'string' ? value.text : ''
  const attachments = Array.isArray(value.attachments)
    ? value.attachments
        .map(normalizeAttachment)
        .filter((att): att is TaskDraftAttachment => att !== null)
    : []
  const agentChanges = Array.isArray(value.agentChanges)
    ? value.agentChanges
        .map(normalizeAgentChange)
        .filter((change): change is TaskAgentChange => change !== null)
    : []
  if (!hasDraftContent({ text, attachments, agentChanges })) return null
  return { text, attachments, agentChanges }
}

function normalizeDrafts(value: unknown): Record<string, TaskDraftData> {
  if (!isRecord(value)) return {}
  const drafts: Record<string, TaskDraftData> = {}
  for (const [taskId, raw] of Object.entries(value)) {
    const draft = normalizeDraft(raw)
    if (draft) drafts[taskId] = draft
  }
  return drafts
}

function toStoredDraft(draft: TaskDraftData): StoredTaskDraft | null {
  const attachments = draft.attachments
    .filter(
      (att): att is Extract<TaskDraftAttachment, { status: 'ready' }> => att.status === 'ready',
    )
    .map((att) => ({
      id: att.id,
      contentRef: att.contentRef,
      name: att.name,
      size: att.size,
      type: att.type,
      status: 'ready' as const,
    }))
  const stored = { text: draft.text, attachments, agentChanges: draft.agentChanges }
  return hasDraftContent(stored) ? stored : null
}

function createDraftStore(scope: string): TaskDraftStore {
  const key = `beecodeai:taskDrafts:${scope}`
  const safeStorage = createDraftStorage('task-draft')
  /** 未知 version 时，等持久化回调里删键 */
  let dropStoredValue = false

  const store = createStore<TaskDraftState>()(
    persist(createDraftSlice, {
      name: key,
      version: DRAFT_VERSION,
      storage: createJSONStorage(() => safeStorage),
      partialize: (state) => {
        const drafts: Record<string, StoredTaskDraft> = {}
        for (const [taskId, draft] of Object.entries(state.drafts)) {
          const stored = toStoredDraft(draft)
          if (stored) drafts[taskId] = stored
        }
        return { drafts }
      },
      merge: (persisted, current) => ({
        ...current,
        drafts: normalizeDrafts(isRecord(persisted) ? persisted.drafts : undefined),
      }),
      migrate: (persisted, version) => {
        if (version === DRAFT_VERSION) {
          return persisted as { drafts: Record<string, StoredTaskDraft> }
        }
        dropStoredValue = true
        return { drafts: {} }
      },
      onRehydrateStorage: () => (_state, error) => {
        if (error) {
          console.warn('[task-draft] 草稿读取失败，已删除', error)
          safeStorage.removeItem(key)
          return
        }
        if (dropStoredValue) {
          console.warn('[task-draft] 草稿版本不匹配，已删除')
          safeStorage.removeItem(key)
        }
      },
    }),
  )
  return store as TaskDraftStore
}

/** 每个 scope 一个 store，切换账号/Server 互不影响 */
const stores = new Map<string, TaskDraftStore>()

/** 按 scope 取（或创建）草稿 store；创建时 persist 同步从 localStorage 恢复 */
export function getTaskDraftStore(scope: string): TaskDraftStore {
  const cached = stores.get(scope)
  if (cached) return cached
  const store = createDraftStore(scope)
  stores.set(scope, store)
  return store
}

/** 仅测试用：清掉 store 缓存，模拟重新打开页面（重新从 localStorage 恢复） */
export function resetTaskDraftStoresForTest(): void {
  stores.clear()
}
