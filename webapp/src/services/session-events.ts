/**
 * Session Event 分发器 — V4
 *
 * Daemon 通过 WebSocket session-event 帧推送 StreamEvent。
 *
 * 三类 StreamEvent:
 *  - UserPrompt → 直接 append Turn (UserMessageBlock via createBlock)
 *  - SDKMessage → appendMessage + applyEvent (状态机路由)
 *  - SessionTerminated → appendMessage (for now, future: SystemBlock)
 */

import type { StreamEvent } from '@/lib/schemas/index.js'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { useSessionStore } from '@/services/session-store.js'

// ---------------------------------------------------------------------------
// 事件处理
// ---------------------------------------------------------------------------

/**
 * 处理 daemon 推送的 session-event 帧。
 *
 * UserPrompt 事件直接创建 UserMessageBlock；
 * SDKMessage 事件走状态机 applyEvent 路由。
 */
export function handleSessionEvent(event: StreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  const sid = event.sessionId
  if (!sid) return

  const store = useSessionStore.getState()

  // seq 去重
  const lastSeq = store.lastSeq[sid] ?? -1
  if (event.seq <= lastSeq) return
  store.setLastSeq(sid, event.seq)

  // UserPrompt → direct block creation
  if (event.type === 'UserPrompt') {
    store.appendMessage(sid, event)
    store.appendBlock(sid, event.data.text)
    return
  }

  // SDKMessage → state machine (attach seq for stable block IDs)
  if (event.type === 'SDKMessage') {
    store.appendMessage(sid, event)
    const msgWithSeq = { _seq: event.seq, ...(event.data as Record<string, unknown>) }
    store.appendBlock(sid, msgWithSeq as unknown as SDKMessage)
    return
  }

  // SessionTerminated → SystemBlock (never dropped)
  if (event.type === 'SessionTerminated') {
    store.appendMessage(sid, event)
    const reason = event.data.reason
    const err = event.data.error
    const headline =
      reason === 'dead'
        ? `会话终止 · ${err?.code ?? 'UNKNOWN'}: ${err?.message ?? ''}`
        : '会话已关闭'
    store.appendSystemBlock(
      sid,
      headline,
      reason === 'dead' ? 'error' : 'info',
      JSON.stringify(event.data, null, 2),
    )
    return
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

let _unsub: (() => void) | null = null

/** 注册 SDK 消息流监听器 */
export function initSessionEvents(client: {
  onEvent: (cb: (event: StreamEvent) => void) => () => void
}): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _unsub = client.onEvent(handleSessionEvent)
}

/** 清理 SDK 消息流监听器 */
export function cleanupSessionEvents(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
}
