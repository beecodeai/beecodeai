/**
 * Session 增量订阅锚点工具
 *
 * 从 store 的 messages 中提取增量定位 UUID，用于 subscribe RPC 的增量重放。
 * 跳过来自 subagent 注入的消息（parent_tool_use_id 非 null），
 * 确保 lastUUID 始终来自主 session 数据源，能在 buffer 中找到。
 */

import { useSessionStore } from '@/services/session-store.js'

export interface IncrementalAnchor {
  /** 最后一条非 subagent 注入消息的 UUID */
  lastUUID?: string
}

/** 从 store 的 messages 中获取增量定位锚点（跳过 subagent 注入消息） */
export function getIncrementalAnchor(sessionId: string): IncrementalAnchor {
  const messages = useSessionStore.getState().messages[sessionId]
  if (!messages || messages.length === 0) return {}

  // 从后往前找第一条非 subagent 注入的消息（parent_tool_use_id 为 null/undefined）
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>
    if (msg.parent_tool_use_id == null) {
      const uuid = (msg.data as Record<string, unknown>)?.uuid ?? msg.uuid
      if (typeof uuid === 'string') return { lastUUID: uuid }
      break
    }
  }
  return {}
}
