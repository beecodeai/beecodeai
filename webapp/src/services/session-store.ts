/**
 * Session Store — API-backed 内存缓存（v4.3 三类事件模型）
 *
 * Session 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * 通过 HTTP RPC 读写，按 taskId 分组存储。
 *
 * v4.3 扩展：
 *  - messages: 每个 session 的 SDK 消息流（用于历史回放）
 *  - turns: 每个 session 的对话轮次（由 session-events.ts 通过 applyEvent 派生）
 *  - smContexts: 每个 session 的状态机上下文（用于增量更新 turns）
 *  - fetchAllSessions: 启动时拉全量 sessions（仪表盘模式）
 *  - addSessionFromApi / updateSessionFromApi: 处理 session.created / session.updated 全局通知
 *  - getAgentState: 用 sessionId 反查 taskId + agentId 派生状态
 *
 * 注意：session 状态由后端 registry 管理，通过 session.updated global-event 同步到前端。
 * 前端不再从 SDK 消息推断状态，统一使用 SessionConfig.status 作为唯一的 source of truth。
 *
 * v4.2: 使用统一的 session/* API，不再使用 taskSession/*。
 */
import { produce } from 'immer'
import { create } from 'zustand'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { getClient } from '@/services/agent-client.js'
import type { StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { applyEvent } from '@/services/chat-state-machine/index.js'
import type { Turn } from '@/types/chat.js'
import { fromApi, type SessionConfig, type SessionRowResponse } from './session-store-types.js'

export type { SessionConfig, SessionRowResponse } from './session-store-types.js'
// Re-export types so external consumers can import from session-store
export {
  getAgentStateFromSessions,
  isActiveSessionStatus,
  isTerminalSessionStatus,
} from './session-store-types.js'

// ---------------------------------------------------------------------------
// Store 内部类型
// ---------------------------------------------------------------------------

/** session 的 SDK 消息流（StreamEvent）。 */
type SessionMessages = Record<string, unknown[]>
type SessionTurns = Record<string, Turn[]>
type SessionSMContexts = Record<string, StateMachineContext>

interface SessionState {
  sessions: Record<string, SessionConfig[]>
  /** 每个 session 的 SDK 消息流（按到达顺序追加，不截断） */
  messages: SessionMessages
  /** 每个 session 的订阅增量锚点 / 去重水位：已收到的最大 message seq（新协议 lastSeq）。 */
  lastSeq: Record<string, number>
  /** 每个 session 的对话轮次（由 session-events.ts 通过 applyEvent 派生） */
  turns: SessionTurns
  /** 每个 session 的状态机上下文（用于增量更新 turns） */
  smContexts: SessionSMContexts
  loading: boolean
  error: string | null
}

interface SessionActions {
  fetchSessions: (taskId: string) => Promise<void>
  /** 拉全量 sessions（无参数 = 全部），用于仪表盘模式启动 */
  fetchAllSessions: () => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionConfig['status']) => void
  addSessionOptimistic: (taskId: string, session: SessionConfig) => void
  /** 处理 session.created 全局通知：用 daemon SessionRowOut 转换后追加 */
  addSessionFromApi: (session: SessionRowResponse) => void
  /** 处理 session.updated 全局通知：daemon SessionRowOut 覆盖更新 */
  updateSessionFromApi: (session: SessionRowResponse) => void
  /** 设置 session 的完整消息流（启动 / 历史加载） */
  setMessages: (sessionId: string, messages: unknown[]) => void
  /** 设置 session 的订阅增量锚点 / 去重水位（已收到的最大 message seq）。 */
  setLastSeq: (sessionId: string, seq: number) => void
  /** 追加单条消息（实时 session-event） */
  appendMessage: (sessionId: string, message: unknown) => void
  /** 从 messages 计算 turns（启动阶段调用） */
  buildTurns: (sessionId: string) => void
  /** 增量更新 turns（实时事件调用） */
  appendTurn: (sessionId: string, event: unknown) => void
  /** 获取 session 的 turns */
  getTurns: (sessionId: string) => Turn[]
  /** 拿到所有 active/created 的 sessions（用于启动时订阅） */
  getAllActiveSessions: () => SessionConfig[]
  getActiveSessions: (taskId: string) => SessionConfig[]
  /**
   * 统一派生 (taskId, agentId) 的 Agent 状态。
   *
   * 按 agentId 找最新的 session（不管状态），以最新 session 为准：
   * - 最新 session 的 status 直接返回
   * - 无 session → idle
   *
   * 首页和详情页共用此方法，保证状态一致。
   */
  getAgentState: (taskId: string, agentId: string) => SessionConfig['status']
}

export type SessionStore = SessionState & SessionActions

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useSessionStore = create<SessionStore>()((set, get) => ({
  sessions: {},
  messages: {},
  lastSeq: {},
  turns: {},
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
      set({
        loading: false,
        error: e instanceof Error ? e.message : '加载会话列表失败',
      })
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
      // 无参数 = 拉全量
      const list = await client.session.list({})
      const grouped: Record<string, SessionConfig[]> = {}
      for (const s of list) {
        if (!grouped[s.task_id]) grouped[s.task_id] = []
        grouped[s.task_id].push(fromApi(s))
      }
      set({ sessions: grouped, loading: false })
    } catch (e) {
      set({
        loading: false,
        error: e instanceof Error ? e.message : '加载全部会话失败',
      })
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
      // 如果 session 已存在（按 id）则不重复加
      if (existing.some((s) => s.id === session.id)) return state
      return {
        sessions: { ...state.sessions, [taskId]: [...existing, session] },
      }
    })
  },

  addSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      if (existing.some((s) => s.id === session.id)) {
        // 已存在：更新字段（避免重复）
        const replaced = existing.map((s) => (s.id === session.id ? session : s))
        return { sessions: { ...state.sessions, [taskId]: replaced } }
      }
      return {
        sessions: { ...state.sessions, [taskId]: [...existing, session] },
      }
    })
  },

  updateSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      // 找不到该 session（可能 addSessionFromApi 还没到达）：fallback 到 add
      if (!existing.some((s) => s.id === session.id)) {
        return {
          sessions: { ...state.sessions, [taskId]: [...existing, session] },
        }
      }
      const replaced = existing.map((s) => (s.id === session.id ? session : s))
      return { sessions: { ...state.sessions, [taskId]: replaced } }
    })
  },

  setMessages: (sessionId, messages) => {
    set((state) => ({
      messages: { ...state.messages, [sessionId]: messages },
    }))
  },

  appendMessage: (sessionId, message) => {
    set(
      produce((state: SessionState) => {
        if (!state.messages[sessionId]) {
          state.messages[sessionId] = []
        }
        state.messages[sessionId].push(message)
      }),
    )
  },

  setLastSeq: (sessionId, seq) => {
    set(
      produce((state: SessionState) => {
        const prev = state.lastSeq[sessionId]
        // 只向上移动水位；seq 空隙（raw 行）不回退、不要求连续。
        state.lastSeq[sessionId] = prev === undefined ? seq : Math.max(prev, seq)
      }),
    )
  },

  buildTurns: (sessionId) => {
    const messages = get().messages[sessionId] ?? []
    const smContext = createInitialSMContext()

    if (messages.length === 0) {
      // 即使没有消息，也创建 smContext（兜底 appendTurn）
      set((state) => ({
        turns: { ...state.turns, [sessionId]: [] },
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
      turns: { ...state.turns, [sessionId]: sessionData.turns },
      smContexts: { ...state.smContexts, [sessionId]: smContext },
    }))
  },

  appendTurn: (sessionId, event) => {
    let smContext = get().smContexts[sessionId]
    if (!smContext) {
      smContext = createInitialSMContext()
      set((state) => ({
        smContexts: { ...state.smContexts, [sessionId]: smContext! },
      }))
    }

    const currentTurns = get().turns[sessionId] ?? []
    const sessionData = createInitialSessionData(sessionId)
    sessionData.turns = [...currentTurns]
    sessionData.eventLog.push(event as SDKMessage)
    applyEvent(event as SDKMessage, sessionData, smContext)

    set((state) => ({
      turns: { ...state.turns, [sessionId]: sessionData.turns },
    }))
  },

  getTurns: (sessionId) => {
    return get().turns[sessionId] ?? []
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
    const sessionList = get().sessions[taskId] ?? []
    return sessionList.filter((s) => ['idle', 'turn-running'].includes(s.status))
  },

  getAgentState: (taskId, agentId) => {
    const agentSessions = (get().sessions[taskId] ?? []).filter((s) => s.agentId === agentId)
    if (agentSessions.length === 0) return 'idle'
    // 按 createdAt 降序，取最新 session（后端 registry 是 source of truth）
    agentSessions.sort((a, b) => b.createdAt - a.createdAt)
    return agentSessions[0].status
  },
}))
