/**
 * 记忆条目的领域模型：常量、类型、相似度、输入校验与状态判定（不含 SQL）。
 */
import { objectNotFound } from '../business-shared.js'
import type { ServerOrm } from '../db/database.js'
import type { memoryEntries } from '../db/schema.js'
import { RpcError } from '../errors.js'
import type { RepoReadActor } from '../repo-visibility.js'
import { estimateTokens } from './token-estimator.js'

export const MEMORY_SCOPE_CAPACITY_TOKENS = 16_000
export const MEMORY_MAX_REINFORCES = 5
export const MEMORY_CONTENT_MAX_TOKENS = 40
export const MEMORY_SOURCE_TEXT_MAX_TOKENS = 40
export const MEMORY_EXPOSITION_MAX_TOKENS = 60
export const MEMORY_BACKGROUND_MAX_TOKENS = 100
export const MEMORY_SIMILARITY_MIN = 0.67

export type MemoryKind = 'quote' | 'reinforce' | 'forgot'
export type MemoryScope = 'user' | 'team'
export type MemoryStatus = 'draft' | 'unverified' | 'verified' | 'forgotten' | 'active'
export type MemoryDeletedReason = 'evicted' | 'manual' | 'parent-deleted' | 'parent-forgotten'
export interface MemoryAuthor {
  type: 'user' | 'agent' | 'system'
  id: number | null
  taskId: number | null
}
export interface MemoryActor {
  userId: number
  isSuperAdmin: boolean
}

export type MemoryRow = typeof memoryEntries.$inferSelect
export type Tx = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
export type MemoryDb = ServerOrm | Tx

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
  firstRecalledAt: number | null
  firstRecalledTaskId: number | null
  lastRecalledAt: number | null
  lastRecalledTaskId: number | null
}
export interface MemoryChildView {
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
export interface MemorySourceView {
  eventId: number
  taskId: number
  taskTitle: string | null
  text: string
  userId: number | null
  createdAt: number
}
export interface MemoryEntryView {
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
  /** 该行自己的 deletedAt 是否非空；用于区分父条已删的两种文案。 */
  selfDeleted: boolean
  deletedReason: MemoryDeletedReason | null
  firstRecalledAt: number | null
  firstRecalledTaskId: number | null
  lastRecalledAt: number | null
  lastRecalledTaskId: number | null
}
export interface MemoryGetResult {
  entry: MemoryEntryView
  children: MemoryChildView[]
  /** 该 quote 下已删的 active 强化，用于进入恢复；父条已删 / 已遗忘时为空。 */
  deletedChildren: MemoryChildView[]
  parent: { id: number; kind: MemoryKind; content: string } | null
  source: MemorySourceView
}
export interface EffectiveReinforce {
  id: number
  content: string
  exposition: string
}
export interface EffectiveMemory {
  id: number
  status: MemoryStatus
  content: string
  exposition: string
  reinforces: EffectiveReinforce[]
}
export interface EffectiveMemoryGroup {
  scope: MemoryScope
  memories: EffectiveMemory[]
}

// 字符相似度：去掉空白与标点后，按字符二元组求 Dice 系数；不引入 tokenizer/embedding。
function ignoredForSimilarity(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  if (code <= 0x20) return true
  if (code >= 0x21 && code <= 0x2f) return true
  if (code >= 0x3a && code <= 0x40) return true
  if (code >= 0x5b && code <= 0x60) return true
  if (code >= 0x7b && code <= 0x7e) return true
  if (code >= 0x2000 && code <= 0x206f) return true
  if (code >= 0x3000 && code <= 0x303f) return true
  if (code >= 0xff01 && code <= 0xff0f) return true
  if (code >= 0xff1a && code <= 0xff20) return true
  if (code >= 0xff3b && code <= 0xff40) return true
  if (code >= 0xff5b && code <= 0xff65) return true
  return false
}
function bigrams(value: string): Map<string, number> {
  const chars = Array.from(value).filter((ch) => !ignoredForSimilarity(ch))
  const map = new Map<string, number>()
  if (chars.length < 2) {
    if (chars.length === 1) map.set(chars[0] as string, 1)
    return map
  }
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const key = String(chars[index]) + String(chars[index + 1])
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return map
}
export function diceSimilarity(left: string, right: string): number {
  const a = bigrams(left)
  const b = bigrams(right)
  let totalA = 0
  for (const value of a.values()) totalA += value
  let totalB = 0
  for (const value of b.values()) totalB += value
  if (totalA === 0 && totalB === 0) return 1
  if (totalA === 0 || totalB === 0) return 0
  let intersection = 0
  for (const [key, value] of a) intersection += Math.min(value, b.get(key) ?? 0)
  return (2 * intersection) / (totalA + totalB)
}

export function fieldLimit(label: string, value: string, max: number): void {
  const tokens = estimateTokens(value)
  if (tokens > max)
    throw new RpcError('MEMORY_FIELD_LIMIT', `${label} 不能超过 ${max} tokens，当前 ${tokens}`)
}
export function permissionDenied(message: string): never {
  throw new RpcError('PermissionDenied', message)
}
export function notFound(id: number): never {
  return objectNotFound('memory', id)
}
export function tokenCountOf(content: string, exposition: string): number {
  return estimateTokens(content + exposition)
}

export function isEffectiveQuoteStatus(status: string | null): boolean {
  return status === 'unverified' || status === 'verified'
}
export function isEffectiveTarget(kind: MemoryKind, status: string | null): boolean {
  if (kind === 'quote') return isEffectiveQuoteStatus(status)
  if (kind === 'reinforce') return status === 'active'
  return false
}

export interface EvictedMemory {
  id: number
  content: string
}

export function assertAuthorCanWrite(author: MemoryAuthor): { agentId: number; taskId: number } {
  if (author.type !== 'agent' || author.id === null || author.taskId === null)
    throw new RpcError('AuthenticationRequired', '仅智能体可以写入记忆')
  return { agentId: author.id, taskId: author.taskId }
}

export interface RecordMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  eventId: number
  content: string
  sourceText: string
  background: string
  exposition: string
  scope?: MemoryScope
  reinforceId?: number
  forgetId?: number
}
export interface RecordedMemory {
  id: number
  kind: MemoryKind
  status: 'draft'
}

export interface ReviewMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
  action: 'accept' | 'reject'
}
export interface ReviewedMemory {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  deleted: boolean
  /** 本次 accept 为了腾容量自动淘汰掉的条目（供结果评论披露）。 */
  evicted: EvictedMemory[]
}

export interface ListMemoryInput {
  author: MemoryAuthor
  actor: RepoReadActor
  userId?: number
  teamId?: number
  kind?: MemoryKind | 'all'
  status?: MemoryStatus[] | 'all'
  parentId?: number
  includeDeleted?: boolean
}

export interface DeleteMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
}

export interface RestoreMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
}
export interface RestoredMemory {
  id: number
  kind: MemoryKind
  status: MemoryStatus
}
