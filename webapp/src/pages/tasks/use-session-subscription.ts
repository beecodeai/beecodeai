import { useCallback, useEffect, useState } from 'react'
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
  const relayState = sessionId ? (states[sessionId] ?? null) : null
  const canSubscribe = Boolean(sessionId && session)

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
        setStates((previous) => ({ ...previous, [sid]: next }))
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

  return {
    sessionFailed: false,
    loadPhase: relayState?.kind === 'subscribing' ? 'ws-subscribe' : relayState ? 'done' : 'idle',
    loadTiming: {},
    messagesError: relayState?.kind === 'unavailable' ? relayState.diagnostic : null,
    relayState,
    retryLoad,
  }
}
