/**
 * CreateTaskDraftStore — 创建任务页草稿快照（zustand + persist）
 *
 * 约定：
 * - 每个「Server + 账号」一个 store：persist 的 name 带 scope，账号之间互不可见。
 * - 每次变化同步写一份整份快照到 localStorage（覆盖同一个键，只保留最新一份，不存历史）。
 * - 只存已上传附件引用（status: 'ready'）；不存图片预览 Base64、不存暂存临时凭证的 File/明文。
 * - 写失败（配额满/隐私模式）只记日志、不降级；日志按失败周期去重，避免每个字符刷一条。
 * - 坏 JSON / 未知 version：删键并按空草稿处理。
 */

import { createJSONStorage, persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import {
  DEFAULT_RECURRING_STATE,
  type RecurringFormState,
} from '@/components/tasks/recurring-settings'
import type { TaskAgentChange } from '@/lib/sdk/modules/task'
import { createDraftStorage } from './draft-storage.js'

export const DRAFT_VERSION = 2

export interface CreateTaskDraftAttachment {
  id: string
  contentRef: string
  name: string
  size: number
  type: 'image' | 'file'
  status: 'ready'
}

export interface CreateTaskDraftSnapshot {
  description: string
  teamId: number | null
  repoId: number | null
  attachments: CreateTaskDraftAttachment[]
  recurring: RecurringFormState
  agentChanges: TaskAgentChange[]
}

export interface CreateTaskDraftState extends CreateTaskDraftSnapshot {
  /** 写入最新整份草稿（persist 在同一个 set 内同步落盘） */
  setDraft: (snapshot: CreateTaskDraftSnapshot) => void
  /** 清空内存草稿（是否删落盘由 clearCreateTaskDraft 负责） */
  reset: () => void
}

/**
 * 草稿是否有内容（正文 / 附件 / 成员变更 / 重复设置）。
 *
 * 一个定义两处用：关闭时要不要弹「保留当前内容」；重开时落点要不要跟着草稿一起恢复。
 * 落点本身不算内容——只换了团队 / 代码库就关闭，下次打开跟随当前团队，不恢复这次的选择。
 */
export function draftHasContent(draft: {
  description: string
  attachments: ReadonlyArray<unknown>
  agentChanges: ReadonlyArray<unknown>
  recurring: Pick<RecurringFormState, 'isRecurring'>
}): boolean {
  return (
    draft.description.trim().length > 0 ||
    draft.attachments.length > 0 ||
    draft.agentChanges.length > 0 ||
    draft.recurring.isRecurring
  )
}

const EMPTY_SNAPSHOT: CreateTaskDraftSnapshot = {
  description: '',
  teamId: null,
  repoId: null,
  attachments: [],
  recurring: DEFAULT_RECURRING_STATE,
  agentChanges: [],
}

function normalizeAttachments(value: unknown): CreateTaskDraftAttachment[] {
  if (!Array.isArray(value)) return []
  const result: CreateTaskDraftAttachment[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const att = item as Partial<CreateTaskDraftAttachment>
    if (
      typeof att.id !== 'string' ||
      typeof att.contentRef !== 'string' ||
      typeof att.name !== 'string' ||
      typeof att.size !== 'number' ||
      (att.type !== 'image' && att.type !== 'file')
    ) {
      continue
    }
    result.push({
      id: att.id,
      contentRef: att.contentRef,
      name: att.name,
      size: att.size,
      type: att.type,
      status: 'ready',
    })
  }
  return result
}

function normalizeAgentChanges(value: unknown): TaskAgentChange[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is TaskAgentChange => {
    if (!item || typeof item !== 'object') return false
    const change = item as Partial<TaskAgentChange>
    if (change.action === 'assign_agent') return typeof change.agentId === 'number'
    if (change.action === 'assign_role')
      return (
        (change.role === 'executor' || change.role === 'reviewer') &&
        typeof change.toAgentId === 'number'
      )
    return false
  })
}

function normalizeSnapshot(value: unknown): CreateTaskDraftSnapshot {
  if (!value || typeof value !== 'object') return EMPTY_SNAPSHOT
  const raw = value as Partial<CreateTaskDraftSnapshot>
  return {
    description: typeof raw.description === 'string' ? raw.description : '',
    teamId: typeof raw.teamId === 'number' ? raw.teamId : null,
    repoId: typeof raw.repoId === 'number' ? raw.repoId : null,
    attachments: normalizeAttachments(raw.attachments),
    recurring:
      raw.recurring && typeof raw.recurring === 'object'
        ? { ...DEFAULT_RECURRING_STATE, ...raw.recurring }
        : DEFAULT_RECURRING_STATE,
    agentChanges: normalizeAgentChanges(raw.agentChanges),
  }
}

function createDraftStore(scope: string) {
  const key = `beecodeai:createTaskDraft:${scope}`
  const safeStorage = createDraftStorage('create-task-draft')
  /** 未知 version 时，等持久化回调里删键 */
  let dropStoredValue = false

  return createStore<CreateTaskDraftState>()(
    persist(
      (set) => ({
        ...EMPTY_SNAPSHOT,
        setDraft: (snapshot) => set(snapshot),
        reset: () => set(EMPTY_SNAPSHOT),
      }),
      {
        name: key,
        version: DRAFT_VERSION,
        storage: createJSONStorage(() => safeStorage),
        partialize: (state) => ({
          description: state.description,
          recurring: state.recurring,
          agentChanges: state.agentChanges,
          teamId: state.teamId,
          repoId: state.repoId,
          // 只落 ready 附件引用：即使运行期混入 previewData/暂存凭证字段，也按白名单裁掉
          attachments: state.attachments
            .filter((att) => att.status === 'ready')
            .map((att) => ({
              id: att.id,
              contentRef: att.contentRef,
              name: att.name,
              size: att.size,
              type: att.type,
              status: 'ready' as const,
            })),
        }),
        merge: (persisted, current) => ({ ...current, ...normalizeSnapshot(persisted) }),
        migrate: (persisted, version) => {
          if (version === DRAFT_VERSION) return normalizeSnapshot(persisted)
          dropStoredValue = true
          return EMPTY_SNAPSHOT
        },
        onRehydrateStorage: () => (_state, error) => {
          if (error) {
            console.warn('[create-task-draft] 草稿读取失败，已删除', error)
            safeStorage.removeItem(key)
            return
          }
          if (dropStoredValue) {
            console.warn('[create-task-draft] 草稿版本不匹配，已删除')
            safeStorage.removeItem(key)
          }
        },
      },
    ),
  )
}

export type CreateTaskDraftStore = ReturnType<typeof createDraftStore>

/** 每个 scope 一个 store，切换账号/Server 互不影响 */
const stores = new Map<string, CreateTaskDraftStore>()

/** 按 scope 取（或创建）草稿 store；创建时 persist 同步从 localStorage 恢复 */
export function getCreateTaskDraftStore(scope: string): CreateTaskDraftStore {
  const cached = stores.get(scope)
  if (cached) return cached
  const store = createDraftStore(scope)
  stores.set(scope, store)
  return store
}

/** 清空草稿：内存 + 落盘键。用于「不保留」/ 创建成功 / 内容清空 */
export function clearCreateTaskDraft(store: CreateTaskDraftStore): void {
  store.getState().reset()
  store.persist.clearStorage()
}

/** 仅测试用：清掉 store 缓存，模拟重新打开页面（重新从 localStorage 恢复） */
export function resetCreateTaskDraftStoresForTest(): void {
  stores.clear()
}
