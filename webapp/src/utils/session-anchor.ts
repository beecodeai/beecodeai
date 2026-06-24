/**
 * Session 增量订阅锚点工具
 *
 * 从 store 的 messages 中提取增量定位信息（uuid 优先于 seq），
 * 用于 subscribe RPC 的增量重放。
 */

import { useSessionStore } from '@/services/session-store.js'

export interface IncrementalAnchor {
  /** 最后一条消息的 UUID（兼容 HTTP 和 WS 两种来源） */
  lastUUID?: string
  /** 最后一条消息的 seq（仅 WS 来源有，HTTP 来源为 -1） */
  lastSeq: number
}

/** 从 store 的 messages 中获取增量定位锚点 */
export function getIncrementalAnchor(sessionId: string): IncrementalAnchor {
  const messages = useSessionStore.getState().messages[sessionId]
  if (!messages || messages.length === 0) return { lastSeq: -1 }
  const last = messages[messages.length - 1] as Record<string, unknown>
  // UUID 兼容两种来源：WS StreamEvent 在 data.uuid，HTTP SessionMessage 直接有 uuid
  const lastUUID = (last.data as Record<string, unknown>)?.uuid ?? last.uuid
  const lastSeq = (last.seq as number) ?? -1
  return { lastUUID: typeof lastUUID === 'string' ? lastUUID : undefined, lastSeq }
}
