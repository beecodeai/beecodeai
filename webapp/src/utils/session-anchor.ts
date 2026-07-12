/**
 * Session 增量订阅锚点工具
 *
 * 从 sessionStore 的 `lastSeq[sid]`（已收到的最大 message seq）取出增量起点，
 * 用于 WS subscribe 的 `lastSeq` 参数。daemon 据此从 store replay `seq > lastSeq`
 * 的 normalized 行。
 *
 * 旧协议用 `lastUUID`（且需跳过 subagent 注入消息）；新协议统一用 `seq`，
 * 与主 session / subagent 消息无关——subagent 消息天然携带在主 session 历史里，
 * 不再需要任何跳过逻辑。
 */

import { useSessionStore } from '@/services/session-store.js'

export interface IncrementalAnchor {
  /** 已收到的最大 message seq；未订阅过为 0（从头 replay）。 */
  lastSeq: number
}

/** 从 store 获取增量订阅锚点（默认 0）。 */
export function getIncrementalAnchor(sessionId: string): IncrementalAnchor {
  const lastSeq = useSessionStore.getState().lastSeq[sessionId]
  return { lastSeq: lastSeq ?? 0 }
}
