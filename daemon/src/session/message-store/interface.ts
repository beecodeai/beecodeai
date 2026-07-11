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
  /**
   * 追加一条 raw + 0..N 条 normalized。
   * 事务内写入，提交后返回分配的 seq。
   */
  append(raw: AppendEntry, normalized: AppendEntry[]): AppendResult

  /**
   * 分页查询 normalized 消息（倒序翻页）。
   * beforeSeq: 翻页锚点；limit: 每页条数。
   */
  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult

  /**
   * 查询 seq > afterSeq 的所有 normalized 消息。
   * 用于 WS subscribe replay。
   */
  listNormalizedAfter(afterSeq: number): SessionMessage[]

  /**
   * 获取当前 store 中的最大 seq（含 raw 行）。
   * 用于 snapshotSeq。
   */
  maxSeq(): number

  /** 关闭 store 连接 */
  close(): void
}
