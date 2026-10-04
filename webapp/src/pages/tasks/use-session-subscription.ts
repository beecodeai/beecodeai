import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionLastStatus } from '@/lib/schemas/sessions.js'
import { getClient } from '@/services/agent-client.js'
import { useSessionStore } from '@/services/session-store.js'
import type { SessionConfig } from '@/services/session-store-types.js'
import { type SessionRelayState, subscriptionRegistry } from '@/services/subscription-registry.js'

export type LoadPhase = 'idle' | 'ws-subscribe' | 'done'
export interface LoadTiming {
  wsDurationMs?: number
  wsStartTime?: number
}

interface Options {
  sessionId: number | undefined
  session: SessionConfig | undefined
  taskId: number | undefined
}

function isSessionStarting(status: SessionLastStatus): boolean {
  return status === null || status === 'preparing'
}

export function useSessionSubscription({ sessionId, session }: Options): {
  sessionFailed: false
  loadPhase: LoadPhase
  loadTiming: LoadTiming
  messagesError: string | null
  relayState: SessionRelayState | null
  retryLoad: () => void
} {
  const [states, setStates] = useState<Record<number, SessionRelayState>>({})
  const [retryToken, setRetryToken] = useState(0)
  const sessionStatusRef = useRef<SessionLastStatus>(session?.lastStatus ?? null)
  const relayState = sessionId ? (states[sessionId] ?? null) : null
  const canSubscribe = Boolean(sessionId && session)
  const sessionStarting = isSessionStarting(session?.lastStatus ?? null)

  useEffect(() => {
    sessionStatusRef.current = session?.lastStatus ?? null
  }, [session?.lastStatus])

  useEffect(() => {
    void retryToken
    if (!sessionId || !canSubscribe) return
    const sid = sessionId
    const client = getClient()
    if (!client) return
    void subscriptionRegistry.register({
      sessionId: sid,
      client,
      getLastSeq: () => useSessionStore.getState().lastSeq[sid] ?? 0,
      onState: (next) => {
        if (next.kind === 'unavailable' && next.reason === 'session-deleted')
          useSessionStore.getState().removeSession(sid)
        // 新建会话的 message store 在运行时启动时才创建，启动窗口内的 store-not-found 是
        // 预期瞬态，展示为「编程引擎启动中」；其余情况保留显式错误。
        const display =
          next.kind === 'unavailable' &&
          next.reason === 'store-not-found' &&
          isSessionStarting(sessionStatusRef.current)
            ? ({ kind: 'starting' } as const)
            : next
        setStates((previous) => ({ ...previous, [sid]: display }))
      },
    })
    return () => {
      void subscriptionRegistry.unregister(sid)
    }
  }, [sessionId, canSubscribe, retryToken])

  const retryLoad = useCallback(() => {
    if (!sessionId) return
    void subscriptionRegistry
      .unregister(sessionId)
      .finally(() => setRetryToken((value) => value + 1))
  }, [sessionId])

  // 离开「编程引擎启动中」窗口就重订阅一次：就绪 → 成功转 live；终态 → 失败并按失败时状态
  // （ref 已更新为终态）展示显式错误。必须放在 retryLoad 之后，避免 deps 在 render 期求值 TDZ。
  useEffect(() => {
    if (relayState?.kind !== 'starting' || sessionStarting) return
    retryLoad()
  }, [relayState?.kind, retryLoad, sessionStarting])

  return {
    sessionFailed: false,
    loadPhase: relayState?.kind === 'subscribing' ? 'ws-subscribe' : relayState ? 'done' : 'idle',
    loadTiming: {},
    messagesError: relayState?.kind === 'unavailable' ? relayState.diagnostic : null,
    relayState,
    retryLoad,
  }
}
