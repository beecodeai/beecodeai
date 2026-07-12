/**
 * Session Event 分发器 (v4.3 三类事件模型 — per-session SDK 消息流)
 *
 * Daemon 通过 WebSocket session-event 帧推送 SDK 消息（StreamEvent）。
 * 每条消息：
 *  1. 追加到 sessionStore.messages[sid]（用于详情页历史回放）
 *  2. 调用 applyEvent 更新 turns（用于详情页展示）
 *
 * 注意：session 状态由后端 registry 管理，通过 session.updated global-event 同步到前端。
 * 前端不再从 SDK 消息推断状态，避免与后端状态不一致。
 *
 * 仪表盘模式下，全局注册一次 onEvent 回调，所有 session 的消息都走这里。
 */

import type { StreamEvent } from '@/lib/schemas/index.js'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { useSessionStore } from '@/services/session-store.js'

// ---------------------------------------------------------------------------
// 事件处理
// ---------------------------------------------------------------------------

/**
 * 处理 daemon 推送的 session-event 帧（SDK 消息流）。
 *
 * 导出用于测试。生产代码请使用 initSessionEvents / cleanupSessionEvents。
 */
export function handleSessionEvent(event: StreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  const sid = event.sessionId
  if (!sid) return

  const store = useSessionStore.getState()

  // 去重：仅丢弃 seq <= 已收到水位 的事件。raw 行造成的 seq 空隙无害——
  // 只向上移动水位，不要求连续。
  const lastSeq = store.lastSeq[sid] ?? -1
  if (event.seq <= lastSeq) return
  store.setLastSeq(sid, event.seq)

  // 1. 追加到 messages（详情页历史）
  store.appendMessage(sid, event)

  // 2. 调用 applyEvent 更新 turns
  if (event.type === 'SDKMessage') {
    const msg = event.data as SDKMessage
    store.appendTurn(sid, msg)
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

let _unsub: (() => void) | null = null

/**
 * 注册 SDK 消息流监听器（仪表盘模式：全局一次，所有 session 共用）。
 * 在 SDK client 初始化后、app-init 启动订阅之前调用。
 */
export function initSessionEvents(client: {
  onEvent: (cb: (event: StreamEvent) => void) => () => void
}): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _unsub = client.onEvent(handleSessionEvent)
}

/** 清理 SDK 消息流监听器。 */
export function cleanupSessionEvents(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
}
