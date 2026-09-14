/**
 * Session Event 分发器 — V4
 *
 * Daemon 通过 WebSocket session-event 帧推送 StreamEvent。
 * 所有事件统一挂 _seq 后经 applySessionEvent 原子事务 → applyEvent 状态机路由。
 */

import type { StreamEvent } from '@/lib/schemas/index.js'
import { useSessionStore } from '@/services/session-store.js'

export function handleSessionEvent(event: StreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  const sid = event.sessionId
  if (!sid || !Number.isSafeInteger(event.seq) || event.seq < 0) return

  const store = useSessionStore.getState()

  if (event.type === 'UserPrompt') {
    store.applySessionEvent(sid, event.seq, {
      _seq: event.seq,
      _timestamp: event.timestamp,
      type: 'user_prompt',
      text: (event.data as { text: string }).text,
    })
    return
  }

  if (event.type === 'SDKMessage') {
    store.applySessionEvent(sid, event.seq, {
      _seq: event.seq,
      _timestamp: event.timestamp,
      ...(event.data as Record<string, unknown>),
    })
    return
  }

  if (event.type === 'SessionTerminated') {
    store.applySessionEvent(sid, event.seq, {
      _seq: event.seq,
      _timestamp: event.timestamp,
      type: 'SessionTerminated',
      data: event.data,
    })
    return
  }

  if (event.type === 'session-terminal') {
    store.applySessionEvent(sid, event.seq, {
      _seq: event.seq,
      _timestamp: event.timestamp,
      type: 'session-terminal',
      data: event.data,
    })
    return
  }

  if (event.type === 'turn-ended') {
    store.applySessionEvent(sid, event.seq, {
      _seq: event.seq,
      _timestamp: event.timestamp,
      type: 'turn-ended',
      ...(event.data as Record<string, unknown>),
    })
    return
  }

  store.applySessionEvent(sid, event.seq, {
    _seq: event.seq,
    _timestamp: event.timestamp,
    type: 'system',
    subtype: 'unknown_content',
    contentType: event.type,
    content: JSON.stringify(event, null, 2),
  })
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
