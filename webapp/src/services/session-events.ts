/**
 * Session Event 分发器 — V4
 *
 * Daemon 通过 WebSocket session-event 帧推送 StreamEvent。
 * 所有事件统一挂 _seq 后走 appendBlock → applyEvent 状态机路由。
 */

import type { StreamEvent } from '@/lib/schemas/index.js'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { useSessionStore } from '@/services/session-store.js'

export function handleSessionEvent(event: StreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  const sid = event.sessionId
  if (!sid) return

  const store = useSessionStore.getState()

  // seq 去重
  const lastSeq = store.lastSeq[sid] ?? -1
  if (event.seq <= lastSeq) return
  store.setLastSeq(sid, event.seq)

  store.appendMessage(sid, event)

  if (event.type === 'UserPrompt') {
    store.appendBlock(sid, {
      _seq: event.seq,
      type: 'user_prompt',
      text: event.data.text,
    } as unknown as SDKMessage)
    return
  }

  if (event.type === 'SDKMessage') {
    store.appendBlock(sid, {
      _seq: event.seq,
      ...(event.data as Record<string, unknown>),
    } as unknown as SDKMessage)
    return
  }

  if (event.type === 'SessionTerminated') {
    store.appendBlock(sid, {
      _seq: event.seq,
      type: 'SessionTerminated',
      data: event.data,
    } as unknown as SDKMessage)
    return
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

let _unsub: (() => void) | null = null

export function initSessionEvents(client: {
  onEvent: (cb: (event: StreamEvent) => void) => () => void
}): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _unsub = client.onEvent(handleSessionEvent)
}

export function cleanupSessionEvents(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
}
