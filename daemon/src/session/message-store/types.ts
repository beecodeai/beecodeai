/**
 * message-store/types — 业务模型与存储独立类型
 *
 * SessionMessage 是代码/消费者使用的完整业务模型。
 * 存储模型裁剪 sessionId（由文件名推断），保留 runtimeType 冗余确保一行自足。
 */

// ─── ContentType ─────────────────────────────────────────────────────

/** normalized 类 contentType（生命周期终态与事实 type、wire 事件名同串） */
export type NormalizedContentType = 'sdk_message' | 'SessionTerminated' | 'user_prompt'

/** raw 类 contentType */
export type RawContentType =
  | 'sdk_message'
  | 'thread_item'
  | 'durable_event'
  | 'part'
  | 'delta_chunk'
  | 'system_prompt'
  | 'user_prompt'
  | 'aggregated_text'
  | 'terminal'
  | 'error'
  | 'stderr'
  | 'control_fact'
  | 'unknown'

export type ContentType = NormalizedContentType | RawContentType

// ─── Kind ────────────────────────────────────────────────────────────

export type MessageKind = 'raw' | 'normalized'

// ─── SessionMessage 业务模型 ─────────────────────────────────────────

export interface SessionMessage {
  sessionId: number
  runtimeType: string
  seq: number
  kind: MessageKind
  contentType: ContentType
  refSeq: number | null
  content: unknown
  createdAt: number
}

/** 已提交的 normalized 行，contentType 收窄为可对外投影的三种类型。 */
export interface NormalizedSessionMessage extends Omit<SessionMessage, 'kind' | 'contentType'> {
  kind: 'normalized'
  contentType: NormalizedContentType
}
