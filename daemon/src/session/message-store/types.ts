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

export const CONTENT_TYPE = {
  NORMALIZED: ['sdk_message', 'SessionTerminated', 'user_prompt'] as const,
  RAW: [
    'sdk_message',
    'thread_item',
    'durable_event',
    'part',
    'delta_chunk',
    'system_prompt',
    'user_prompt',
    'aggregated_text',
    'terminal',
    'error',
    'stderr',
    'control_fact',
    'unknown',
  ] as const,
} as const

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

// ─── RawFact ─────────────────────────────────────────────────────────

/**
 * 上游原始事实。各 runtime 在 converter 就地捕获，
 * 经 serializeRawForStore() 序列化后写入 store。
 */
export type RawFact = unknown

// ─── RuntimeOutput ───────────────────────────────────────────────────

/**
 * Runtime adapter 产出的 envelope。
 * raw: 单条原始事实（不为数组）；delta 逐帧 raw-only。
 * normalized: 0..N 条对外 SDKMessage。
 */
export interface RuntimeOutput {
  raw: RawFact
  normalized: unknown[]
}

// ─── resolveParser ───────────────────────────────────────────────────

export interface MessageParser {
  contentType: ContentType
}

/**
 * 根据 runtimeType + kind + contentType 确定解析器。
 * 光靠一行即唯一确定如何处理 content。
 */
export function resolveParser(
  _runtimeType: string,
  _kind: MessageKind,
  contentType: ContentType,
): MessageParser {
  return { contentType }
}
