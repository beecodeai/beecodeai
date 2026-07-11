/**
 * message-store/interface — Store 接口契约
 *
 * per-session SQLite store 的抽象接口。
 * 实现类负责：连接管理、WAL 配置、写入序列化、读取查询。
 */

import type { MessageKind, SessionMessage } from './types'

// ─── Append 参数 ─────────────────────────────────────────────────────

export interface AppendEntry {
  runtimeType: string
  kind: MessageKind
  contentType: string
  refSeq: number | null
  content: string
  createdAt?: number
}

export interface AppendResult {
  /** raw 行分配的 seq */
  rawSeq: number
  /** normalized 行分配的 seq 列表 */
  normalizedSeqs: number[]
}

// ─── 查询参数 ────────────────────────────────────────────────────────

export interface ListNormalizedPageParams {
  /** 分页锚点：只返回 seq < beforeSeq 的行，倒序取 limit 条后反转 */
  beforeSeq: number
  limit: number
}

export interface ListNormalizedPageResult {
  messages: SessionMessage[]
  /** 是否有更早的消息 */
  hasMore: boolean
}

// ─── Store 接口 ──────────────────────────────────────────────────────

export interface IMessageStore {
  append(raw: AppendEntry, normalized: AppendEntry[]): AppendResult

  /** 在已有 raw 行后追加 normalized 行（ref_seq 指向 rawSeq，不创建新 raw） */
  appendNormalized(rawSeq: number, normalized: AppendEntry[]): number[]

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult
  listNormalizedAfter(afterSeq: number): SessionMessage[]
  maxSeq(): number
  close(): void
}
