import { create } from 'zustand'
import type { SessionStatus } from '@/lib/schemas/sessions'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

export interface SessionStatusEntry {
  loading: boolean
  value: SessionStatus | null
  errorCode: string | null
  error: string | null
}

interface SessionStatusState {
  statusBySessionId: Record<number, SessionStatusEntry>
  refreshSessionStatus(sessionId: number): Promise<void>
  removeSessions(sessionIds: number[]): void
  reset(): void
}

const inFlight = new Map<number, Promise<void>>()
const requestTokens = new Map<number, symbol>()
let clientGeneration = 0
let activeClient: ReturnType<typeof getClient> = null

const initialState = {
  statusBySessionId: {} as Record<number, SessionStatusEntry>,
}

export const useSessionStatusStore = create<SessionStatusState>()((set) => ({
  ...initialState,
  refreshSessionStatus(sessionId) {
    const client = getClient()
    if (client !== activeClient) {
      activeClient = client
      clientGeneration += 1
      inFlight.clear()
      requestTokens.clear()
      set(initialState)
    }

    const existing = inFlight.get(sessionId)
    if (existing) return existing

    const requestGeneration = clientGeneration
    const requestToken = Symbol(sessionId)
    requestTokens.set(sessionId, requestToken)
    const request = (async () => {
      set((state) => ({
        statusBySessionId: {
          ...state.statusBySessionId,
          [sessionId]: { loading: true, value: null, errorCode: null, error: null },
        },
      }))
      try {
        if (!client) throw new Error('未连接 Server')
        const value = await client.session.status({ sessionId })
        if (requestGeneration !== clientGeneration || requestTokens.get(sessionId) !== requestToken)
          return
        set((state) => ({
          statusBySessionId: {
            ...state.statusBySessionId,
            [sessionId]: { loading: false, value, errorCode: null, error: null },
          },
        }))
      } catch (error) {
        if (requestGeneration !== clientGeneration || requestTokens.get(sessionId) !== requestToken)
          return
        set((state) => ({
          statusBySessionId: {
            ...state.statusBySessionId,
            [sessionId]: {
              loading: false,
              value: null,
              errorCode: isSdkError(error) ? error.code : null,
              error: error instanceof Error ? error.message : '加载 Session 状态失败',
            },
          },
        }))
      } finally {
        if (requestTokens.get(sessionId) === requestToken) {
          requestTokens.delete(sessionId)
          inFlight.delete(sessionId)
        }
      }
    })()

    inFlight.set(sessionId, request)
    return request
  },
  removeSessions(sessionIds) {
    if (sessionIds.length === 0) return
    const removed = new Set(sessionIds)
    for (const sessionId of removed) {
      requestTokens.delete(sessionId)
      inFlight.delete(sessionId)
    }
    set((state) => ({
      statusBySessionId: Object.fromEntries(
        Object.entries(state.statusBySessionId).filter(
          ([sessionId]) => !removed.has(Number(sessionId)),
        ),
      ),
    }))
  },
  reset() {
    activeClient = getClient()
    clientGeneration += 1
    inFlight.clear()
    requestTokens.clear()
    set(initialState)
  },
}))
