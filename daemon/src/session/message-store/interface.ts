/**
 * message-store/interface — Store 接口契约
 *
 * per-session SQLite store 的抽象接口。
 * 实现类负责：连接管理、WAL 配置、写入序列化、读取查询。
 */

import type {
  MessageKind,
  NormalizedContentType,
  NormalizedSessionMessage,
  SessionMessage,
} from './types'

// ─── Append 参数 ─────────────────────────────────────────────────────

export interface AppendEntry {
  runtimeType: string
  kind: MessageKind
  contentType: string
  refSeq: number | null
  content: string
  createdAt?: number
}

/** 写入 normalized 行的受限输入，阻止 raw content_type 混入对外事件流。 */
export interface NormalizedAppendEntry extends Omit<AppendEntry, 'kind' | 'contentType'> {
  kind: 'normalized'
  contentType: NormalizedContentType
}

export interface AppendResult {
  /** raw 行分配的 seq */
  rawSeq: number
  /** normalized 行分配的 seq 列表 */
  normalizedSeqs: number[]
  /** 事务实际提交的 normalized 行，供实时路径与 replay 共用投影。 */
  normalizedMessages: NormalizedSessionMessage[]
  /** 本次事务提交的末尾 seq（inclusive）。 */
  committedThrough: number
}

/** 与原始事实同表持久化的 daemon 控制事实。 */
export interface ControlFactAppendEntry {
  runtimeType: string
  content: string
  createdAt?: number
}

// ─── 查询参数 ────────────────────────────────────────────────────────

export interface ListNormalizedPageParams {
  /** 分页锚点：只返回 seq < beforeSeq 的行，倒序取 limit 条后反转 */
  beforeSeq: number
  limit: number
}

export interface ListNormalizedPageResult {
  messages: NormalizedSessionMessage[]
  /** 是否有更早的消息 */
  hasMore: boolean
}

// ─── Store 接口 ──────────────────────────────────────────────────────

export interface IMessageStore {
  append(
    raw: AppendEntry,
    normalized: NormalizedAppendEntry[],
    controlFacts?: ControlFactAppendEntry[],
  ): AppendResult

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult
  listNormalizedAfter(afterSeq: number): NormalizedSessionMessage[]
  /** Projector 专用：读取完整 seq 区间，不隐藏 raw/control 行。 */
  listAfter(afterSeq: number, throughSeq: number): SessionMessage[]
  maxSeq(): number
  close(): void
}
