/**
 * 记忆条目 API 类型 — 与 server/src/services/memory-entry-model.ts 的投影一致。
 *
 * 五阶段状态的取值按 kind 不同：quote = draft | unverified | verified | forgotten；
 * reinforce = draft | active | forgotten；forgot = draft | active。
 */

export type MemoryKind = 'quote' | 'reinforce' | 'forgot'
export type MemoryScope = 'user' | 'team'
export type MemoryStatus = 'draft' | 'unverified' | 'verified' | 'forgotten' | 'active'
export type MemoryDeletedReason = 'evicted' | 'manual' | 'parent-deleted' | 'parent-forgotten'

/** 列表行投影（memory/list）。 */
export interface MemoryEntryLite {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  parentId: number | null
  scope: MemoryScope
  content: string
  reinforceCount: number
  createdAt: number
  sourceTaskId: number
  sourceTaskTitle: string | null
  deletedAt: number | null
}

/** 详情主体投影（memory/get）。 */
export interface MemoryEntry {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  parentId: number | null
  scope: MemoryScope | null
  content: string
  background: string
  exposition: string
  sourceEventId: number
  sourceTaskId: number
  sourceTaskTitle: string | null
  sourceText: string
  sourceUserId: number | null
  reinforceCount: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  /** 该行自己的 deletedAt 是否非空；父条不可用时区分两种文案。 */
  selfDeleted: boolean
  deletedReason: MemoryDeletedReason | null
}

/** 子条投影：quote 的强化 / 遗忘；reinforce 的遗忘。 */
export interface MemoryChild {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  content: string
  background: string
  exposition: string
  sourceTaskId: number
  sourceTaskTitle: string | null
  createdAt: number
}

/** 该条记录自己的来源事件与用户原话。 */
export interface MemorySource {
  eventId: number
  taskId: number
  taskTitle: string | null
  text: string
  userId: number | null
  createdAt: number
}

export interface MemoryParent {
  id: number
  kind: MemoryKind
  content: string
}

export interface MemoryGetResult {
  entry: MemoryEntry
  children: MemoryChild[]
  /** 该 quote 下已删的 active 强化；父条已删 / 已遗忘时为空。 */
  deletedChildren: MemoryChild[]
  parent: MemoryParent | null
  source: MemorySource
}

export interface MemoryListParams {
  userId?: number
  teamId?: number
  kind?: MemoryKind | 'all'
  status?: MemoryStatus[] | 'all'
  parentId?: number
  includeDeleted?: boolean
}
