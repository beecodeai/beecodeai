/**
 * Session Store — V4 flat block 模型
 *
 * Session 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * turns 概念已删除，统一为 blocks 数组。
 */

import { produce } from 'immer'
import { create } from 'zustand'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { getClient } from '@/services/agent-client.js'
import type { StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { applyEvent } from '@/services/chat-state-machine/index.js'
import type { ContentBlock, SystemBlock } from '@/types/chat.js'
import { fromApi, type SessionConfig, type SessionRowResponse } from './session-store-types.js'

export type { SessionConfig, SessionRowResponse } from './session-store-types.js'
export {
  getAgentStateFromSessions,
  isActiveSessionStatus,
  isTerminalSessionStatus,
} from './session-store-types.js'

// ---------------------------------------------------------------------------
// Store 内部类型
// ---------------------------------------------------------------------------

type SessionMessages = Record<string, unknown[]>
type SessionBlocks = Record<string, ContentBlock[]>
type SessionSMContexts = Record<string, StateMachineContext>

interface SessionState {
  sessions: Record<string, SessionConfig[]>
  messages: SessionMessages
  lastSeq: Record<string, number>
  /** 每个 session 的 flat block 列表 */
  blocks: SessionBlocks
  smContexts: SessionSMContexts
  loading: boolean
  error: string | null
}

interface SessionActions {
  fetchSessions: (taskId: string) => Promise<void>
  fetchAllSessions: () => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionConfig['status']) => void
  addSessionOptimistic: (taskId: string, session: SessionConfig) => void
  addSessionFromApi: (session: SessionRowResponse) => void
  updateSessionFromApi: (session: SessionRowResponse) => void
  setMessages: (sessionId: string, messages: unknown[]) => void
  setLastSeq: (sessionId: string, seq: number) => void
  appendMessage: (sessionId: string, message: unknown) => void
  /** 增量追加 block（实时事件：SDKMessage 或 user_prompt text） */
  appendBlock: (sessionId: string, event: SDKMessage | string) => void
  /** 直接追加 SystemBlock（用于 SessionTerminated 等非 SDKMessage 事件） */
  appendSystemBlock: (
    sessionId: string,
    headline: string,
    variant: SystemBlock['variant'],
    detail?: string,
  ) => void
  /** HTTP 历史加载后重建 blocks */
  buildBlocks: (sessionId: string) => void
  getBlocks: (sessionId: string) => ContentBlock[]
  getAllActiveSessions: () => SessionConfig[]
  getActiveSessions: (taskId: string) => SessionConfig[]
  getAgentState: (taskId: string, agentId: string) => SessionConfig['status']
}

export type SessionStore = SessionState & SessionActions

export const useSessionStore = create<SessionStore>()((set, get) => ({
  sessions: {},
  messages: {},
  lastSeq: {},
  blocks: {},
  smContexts: {},
  loading: false,
  error: null,

  fetchSessions: async (taskId) => {
    set({ loading: true, error: null })
    try {
      const client = getClient()
      if (!client) {
        set({ loading: false, error: '客户端未连接' })
        return
      }
      const list = await client.session.list({ task_id: taskId })
      set((state) => ({
        sessions: { ...state.sessions, [taskId]: list.map(fromApi) },
        loading: false,
      }))
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : '加载会话列表失败' })
    }
  },

  fetchAllSessions: async () => {
    set({ loading: true, error: null })
    try {
      const client = getClient()
      if (!client) {
        set({ loading: false, error: '客户端未连接' })
        return
      }
      const list = await client.session.list({})
      const grouped: Record<string, SessionConfig[]> = {}
      for (const s of list) {
        if (!grouped[s.task_id]) grouped[s.task_id] = []
        grouped[s.task_id].push(fromApi(s))
      }
      set({ sessions: grouped, loading: false })
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : '加载全部会话失败' })
    }
  },

  updateSessionStatus: (sessionId, status) => {
    set((state) => {
      const next: Record<string, SessionConfig[]> = {}
      for (const [taskId, sessionList] of Object.entries(state.sessions)) {
        next[taskId] = sessionList.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                status,
                endedAt: status === 'ended' || status === 'failed' ? Date.now() : s.endedAt,
              }
            : s,
        )
      }
      return { sessions: next }
    })
  },

  addSessionOptimistic: (taskId, session) => {
    set((state) => {
      const existing = state.sessions[taskId] ?? []
      if (existing.some((s) => s.id === session.id)) return state
      return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
    })
  },

  addSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      if (existing.some((s) => s.id === session.id)) {
        return {
          sessions: {
            ...state.sessions,
            [taskId]: existing.map((s) => (s.id === session.id ? session : s)),
          },
        }
      }
      return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
    })
  },

  updateSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      if (!existing.some((s) => s.id === session.id)) {
        return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
      }
      return {
        sessions: {
          ...state.sessions,
          [taskId]: existing.map((s) => (s.id === session.id ? session : s)),
        },
      }
    })
  },

  setMessages: (sessionId, messages) => {
    set((state) => ({ messages: { ...state.messages, [sessionId]: messages } }))
  },

  appendMessage: (sessionId, message) => {
    set(
      produce((state: SessionState) => {
        if (!state.messages[sessionId]) state.messages[sessionId] = []
        state.messages[sessionId].push(message)
      }),
    )
  },

  setLastSeq: (sessionId, seq) => {
    set(
      produce((state: SessionState) => {
        const prev = state.lastSeq[sessionId]
        state.lastSeq[sessionId] = prev === undefined ? seq : Math.max(prev, seq)
      }),
    )
  },

  appendBlock: (sessionId, event) => {
    let smContext = get().smContexts[sessionId]
    if (!smContext) {
      smContext = createInitialSMContext()
      set((state) => ({ smContexts: { ...state.smContexts, [sessionId]: smContext! } }))
    }

    const currentBlocks = get().blocks[sessionId] ?? []
    const sessionData = createInitialSessionData(sessionId)
    sessionData.blocks = [...currentBlocks]

    if (typeof event === 'string') {
      // UserPrompt text → create UserMessageBlock directly
      applyEvent({ type: 'user_prompt', text: event }, sessionData, smContext)
    } else {
      sessionData.eventLog.push(event as SDKMessage)
      applyEvent(event as SDKMessage, sessionData, smContext)
    }

    set((state) => ({
      blocks: { ...state.blocks, [sessionId]: sessionData.blocks },
    }))
  },

  appendSystemBlock: (sessionId, headline, variant, detail) => {
    set(
      produce((state: SessionState) => {
        if (!state.blocks[sessionId]) state.blocks[sessionId] = []
        state.blocks[sessionId].push({
          type: 'system',
          id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          variant,
          headline,
          detail,
        } as SystemBlock)
      }),
    )
  },

  buildBlocks: (sessionId) => {
    const messages = get().messages[sessionId] ?? []
    const smContext = createInitialSMContext()

    if (messages.length === 0) {
      set((state) => ({
        blocks: { ...state.blocks, [sessionId]: [] },
        smContexts: { ...state.smContexts, [sessionId]: smContext },
      }))
      return
    }

    const sessionData = createInitialSessionData(sessionId)

    for (const msg of messages) {
      sessionData.eventLog.push(msg as SDKMessage)
      applyEvent(msg as SDKMessage, sessionData, smContext)
    }

    set((state) => ({
      blocks: { ...state.blocks, [sessionId]: sessionData.blocks },
      smContexts: { ...state.smContexts, [sessionId]: smContext },
    }))
  },

  getBlocks: (sessionId) => {
    return get().blocks[sessionId] ?? []
  },

  getAllActiveSessions: () => {
    const result: SessionConfig[] = []
    for (const list of Object.values(get().sessions)) {
      for (const s of list) {
        if (s.status !== 'ended' && s.status !== 'failed') result.push(s)
      }
    }
    return result
  },

  getActiveSessions: (taskId) => {
    return (get().sessions[taskId] ?? []).filter((s) => ['idle', 'turn-running'].includes(s.status))
  },

  getAgentState: (taskId, agentId) => {
    const agentSessions = (get().sessions[taskId] ?? []).filter((s) => s.agentId === agentId)
    if (agentSessions.length === 0) return 'idle'
    agentSessions.sort((a, b) => b.createdAt - a.createdAt)
    return agentSessions[0].status
  },
}))
